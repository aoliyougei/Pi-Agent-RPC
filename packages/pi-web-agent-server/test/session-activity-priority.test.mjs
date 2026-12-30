import assert from 'node:assert/strict';
import test from 'node:test';
import {setTimeout as wait} from 'node:timers/promises';
import {SessionRuntime} from '../dist/runtime/session-runtime.js';
import {ActivityPriority, notifyAcceptedPrompt, promptUntil} from '../dist/dependencies/session-activity-priority.js';
import {scan, closeIdleActivityWorker} from '../dist/dependencies/session-activity-scan.js';
import {ActivityBudget} from '../dist/dependencies/session-activity.js';
import {batches} from '../dist/dependencies/session-activity-transfer.js';
import {createAgentServer} from '../dist/server.js';

test('only admitted prompts signal once; rejected, duplicate and non-prompt requests do not', async t => {
  let finish;
  const runtime = new SessionRuntime({sessionId:'priority',isBashRunning:false,isStreaming:false,extensionRunner:{},
    sessionManager:{getCwd:()=>'/tmp'},agent:{state:{}},getContextUsage:()=>null,getSteeringMessages:()=>[],getFollowUpMessages:()=>[],dispose(){},
    prompt(message,options){
      if(message==='reject'){options.preflightResult(false);return Promise.reject(new Error('rejected'))}
      options.preflightResult(true);
      return new Promise(resolve=>{finish=resolve});
    }});
  const token=crypto.randomUUID();
  const server=createAgentServer({token,version:{protocolVersion:1},agent:{send:async(id,command)=>id==='priority'?{found:true,data:await runtime.send(command)}:{found:false}}});
  await server.listen('127.0.0.1',0);
  t.after(async()=>{finish?.();await server.close();await runtime.destroy()});
  const send=async(message,status,{key=crypto.randomUUID(),id='priority',auth=token,body={type:'prompt',message}}={})=>{
    const res=await fetch(`http://127.0.0.1:${server.address().port}/internal/v1/api/agent/${id}`,{method:'POST',
      headers:{authorization:`Bearer ${auth}`,'content-type':'application/json','x-request-id':key},body:JSON.stringify(body)});
    await res.text();assert.equal(res.status,status);
  };
  const stamp=()=>Atomics.load(promptUntil,0),initial=stamp();
  await send('ping',401,{auth:'wrong'});await send('ping',404,{id:'missing'});
  await send('ping',400,{body:{type:'prompt'}});await send('reject',500);
  await send('ping',200,{body:{type:'get_state'}});assert.equal(stamp(),initial);
  const key=crypto.randomUUID();await send('ping',200,{key});const accepted=stamp();assert(accepted>initial);
  await send('ping',200,{key});await send('other',409,{key});finish();await wait(10);assert.equal(stamp(),accepted);
});

test('yield allowance is finite, per scan, and disabled near the deadline',()=>{
  const end=performance.now()+5000;
  const gate=new ActivityPriority(promptUntil,end);
  for(let i=0;i<40;i++){notifyAcceptedPrompt();assert.equal(gate.delay(),3)}
  notifyAcceptedPrompt();assert.equal(gate.delay(),0);
  assert.equal(new ActivityPriority(promptUntil,end).delay(),3);
  assert.equal(new ActivityPriority(promptUntil,performance.now()+100).delay(),0);
});

test('only Runtime finalization shortens subsequent slices without renewing the deadline', async t => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const signal = new AbortController().signal;
  const runtime = new ActivityBudget(signal);
  const other = new ActivityBudget(signal);
  const end = runtime.end;
  now = 1;
  assert.equal(runtime.due(), false);
  runtime.beginRuntimeFinalization();
  for (let i = 0; i < 2; i++) {
    await runtime.yield();
    await other.yield();
    now += 0.375;
    assert.equal(runtime.due(), false);
    now += 0.125;
    assert.equal(runtime.due(), true);
    assert.equal(other.due(), false);
  }
  assert.equal(runtime.end, end);
  now = end;
  assert.throws(() => runtime.check(), {code:'analytics_timeout'});
});

test('sustained signals cannot starve projection, extend cutoff or resume after abort',async t=>{
  const entries=Array.from({length:4096},(_,i)=>({type:'message',id:'n'+i,parentId:null,message:{role:'assistant',content:[{type:'toolCall',id:'c'+i,name:'read',arguments:{path:'f'}}]}}));
  const input={runtime:true,id:'priority',cwd:'/tmp',snapshotAt:new Date().toISOString(),count:entries.length,pending:false};
  const timer=setInterval(notifyAcceptedPrompt,3);notifyAcceptedPrompt();
  t.after(async()=>{clearInterval(timer);await closeIdleActivityWorker()});
  const run=(c,ms=5000)=>scan(input,c.signal,()=>true,performance.now()+ms,batches(entries,undefined,new ActivityBudget(c.signal)));
  assert.equal(JSON.parse(await run(new AbortController())).tools.total,4096);
  const c=new AbortController(),p=run(c);setTimeout(()=>c.abort(),10);await assert.rejects(p,{name:'AbortError'});
  await assert.rejects(run(new AbortController(),1),{code:'analytics_timeout'});
  assert.equal(JSON.parse(await run(new AbortController())).tools.total,4096);
});
