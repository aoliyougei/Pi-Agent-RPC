// Installed image only. Run with --expose-gc and mode base | idle | mixed | sizes.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {monitorEventLoopDelay} from 'node:perf_hooks';
import {setTimeout as wait} from 'node:timers/promises';
const mode=process.argv[2], count=Number(process.argv[3]??100);
const home=fs.mkdtempSync('/tmp/activity-perf-'), cwd=home+'/work', dir=cwd+'/.pi/sessions';
process.env.HOME=home; process.env.PI_CODING_AGENT_DIR=home+'/agent';
fs.mkdirSync(dir,{recursive:true});fs.mkdirSync(home+'/agent/extensions',{recursive:true});
const fixture=fs.readFileSync(new URL('./fixtures/phase2-acceptance-extension.ts',import.meta.url),'utf8');
fs.writeFileSync(home+'/agent/extensions/mock.ts',fixture.replace('queueMicrotask(emit)','setTimeout(emit,20)'));
const M=1048576, timestamp='2026-01-01T00:00:00Z', file=dir+'/history.jsonl';
let reads=0,bytes=0;
// Count completed worker scans by the actual descriptor offset on Linux, excluding header probes.
const open=fs.promises.open;
fs.promises.open=async(...args)=>{
  const h=await open(...args);
  if(args[0]===file){const close=h.close.bind(h);h.close=async()=>{
    const pos=Number(fs.readFileSync(`/proc/self/fdinfo/${h.fd}`,'utf8').match(/pos:\s*(\d+)/)[1]);
    if(pos)reads++; bytes+=pos;return close();
  };}
  return h;
};syncBuiltinESMExports();
const dist=process.env.ACTIVITY_TEST_DIST??'/usr/local/lib/node_modules/@aoliyougei/pi-web-agent-server/dist';
const {createAgentServer}=await import(dist+'/server.js');
const {createAgentRouteAdapter}=await import(dist+'/runtime/agent-adapter.js');
const {getRpcSession}=await import(dist+'/runtime/session-runtime.js');
const token=crypto.randomUUID(),app=createAgentServer({token,agent:createAgentRouteAdapter(),version:{protocolVersion:1}});
await app.listen('127.0.0.1',0);
const base=`http://127.0.0.1:${app.address().port}/internal/v1/api/`,headers={authorization:`Bearer ${token}`,'content-type':'application/json'};
async function request(path,body){
  const r=await fetch(base+path,{headers,...body&&{method:'POST',body:JSON.stringify(body)}});
  const s=await r.text();assert.equal(r.status,200,s.slice(0,120));return s;
}
await request('cwd/validate',{cwd});
const history='sessions/history', scope='?cwd='+encodeURIComponent(cwd);
const analytics=()=>request(history+'/analytics'+scope);
const detail=()=>request(history+scope+'&tail=50&deferMedia&deferThinking');
function generate(size,kind){
  const fd=fs.openSync(file,'w');let n=0,k=0,b=0,parentId=null;
  const put=o=>{b+=fs.writeSync(fd,JSON.stringify(o)+'\n')};
  put({type:'session',version:3,id:'history',cwd,timestamp});
  const message=m=>{const id='n'+ ++n;put({id,parentId,timestamp,type:'message',message:{timestamp:Date.parse(timestamp),...m}});parentId=id};
  message({role:'user',content:'test'});
  const block=kind==='image'?{type:'image',mimeType:'image/png',data:'A'.repeat(128*1024)}:{type:'text',text:'a'.repeat(kind==='text'?8192:10)};
  while(b<size*M){
    k++;const name=kind==='paths'?'read':['read','edit','bash','write','extra'][k%5];
    const id='c'+k;
    message({role:'assistant',provider:'phase2',model:'echo',api:'phase2-test',stopReason:'toolUse',content:[{type:'toolCall',name,id,arguments:{path:'src/f'+(kind==='paths'?k:k%300)}}]});
    message({role:'toolResult',toolName:name,toolCallId:id,isError:k%7===0,content:[block]});
  }
  fs.closeSync(fd);return k;
}
const q=(a,p)=>+(a.slice().sort((a,b)=>a-b)[Math.ceil(a.length*p)-1]).toFixed(2);
async function measure(label,n,op){
  global.gc(); const mem=process.memoryUsage();let rss=mem.rss,heap=mem.heapUsed;
  const sample=()=>{const m=process.memoryUsage();rss=Math.max(rss,m.rss);heap=Math.max(heap,m.heapUsed)};
  const timer=setInterval(sample,5),loop=monitorEventLoopDelay({resolution:2});loop.enable();await wait(8);
  const cpu=process.cpuUsage(),start=performance.now(),rows=[];reads=bytes=0;
  for(let i=0;i<n;i++){rows.push(await op());sample()}
  const wall=performance.now()-start,usage=process.cpuUsage(cpu);await wait(5);loop.disable();clearInterval(timer);
  const stats={};for(const key of Object.keys(rows[0])){const a=rows.map(r=>r[key]);stats[key]=[q(a,.5),q(a,.95),q(a,.99)]}
  const cpuMs=(usage.user+usage.system)/1000;
  console.log(JSON.stringify({label,n,...stats,cpuMs:+(cpuMs/n).toFixed(1),cpuPct:Math.round(cpuMs/wall*100),loop:[loop.percentile(95),loop.percentile(99),loop.max].map(x=>+(x/1e6).toFixed(1)),rss:[mem.rss,rss].map(x=>Math.round(x/M)),heap:[mem.heapUsed,heap].map(x=>Math.round(x/M)),reads,bytes}));
}
async function chat(){
  const {sessionId:id}=JSON.parse(await request('agent/new',{cwd,type:'ensure_session',provider:'phase2',modelId:'echo'}));
  const sse=await fetch(base+'agent/'+id+'/events',{headers});assert.equal(sse.status,200);
  const reader=sse.body.getReader();let buffered='';
  async function next(type){for(;;){
    while(buffered.includes('\n\n')){const i=buffered.indexOf('\n\n'), frame=buffered.slice(0,i);buffered=buffered.slice(i+2);
      const line=frame.split('\n').find(l=>l.startsWith('data: '));if(line&&JSON.parse(line.slice(6)).type===type)return;}
    const part=await reader.read();assert(!part.done);buffered+=Buffer.from(part.value).toString();
  }}
  await next('connected');
  const run=async mixed=>{
    const t=performance.now();await request('agent/'+id,{type:'prompt',message:'ping'});
    const ack=performance.now()-t,work=mixed?analytics():null;
    await next('message_update');const first=performance.now()-t;
    await next('prompt_done');const done=performance.now()-t;
    if(work)assert(JSON.parse(await work).complete);
    return {ack,first,done};
  };
  for(let i=0;i<5;i++)await run(false);
  await measure(mode+'-prompt',count,()=>run(mode==='mixed'));
  await reader.cancel();
  await getRpcSession(id)?.shutdown();
}
try {
  if(mode==='sharing'){
    const calls=generate(10,'dense');
    const other=dir+'/other.jsonl';
    fs.writeFileSync(other,JSON.stringify({type:'session',version:3,id:'other',cwd,timestamp})+'\n');
    const controller=new AbortController();
    const start=()=>fetch(base+history+'/analytics'+scope,{headers,signal:controller.signal}).catch(e=>e.name);
    const first=start();const survivor=analytics();
    await wait(30);
    const competing=await fetch(base+'sessions/other/analytics'+scope,{headers});
    assert.equal(competing.status,429);assert.equal((await competing.json()).error.code,'analytics_busy');
    controller.abort();assert.equal(await first,'AbortError');
    assert.equal(JSON.parse(await survivor).tools.total,calls);
    assert.equal(reads,1);assert.equal(bytes,fs.statSync(file).size);
    const last=new AbortController();const cancelled=fetch(base+history+'/analytics'+scope,{headers,signal:last.signal}).catch(e=>e.name);
    await wait(100);last.abort();assert.equal(await cancelled,'AbortError');await wait(150);
    const partial=bytes-fs.statSync(file).size;assert(partial<fs.statSync(file).size);
    assert.equal(JSON.parse(await request('sessions/other/analytics'+scope)).tools.total,0);
    console.log({sharedFullReads:1,partial,competing:competing.status,slotReused:true});
  }else if(mode==='sizes'){
    for(const [size,kind] of [[1,'text'],[10,'text'],[50,'text'],[100,'text'],[50,'image'],[10,'dense'],[6,'paths']]){
      const calls=generate(size,kind),before=fs.statSync(file).mtimeMs;
      const run=async()=>{const t=performance.now(),s=await analytics(),ms=performance.now()-t;const a=JSON.parse(s);
        assert.equal(a.tools.total,calls);assert(a.complete);assert.equal(a.source,'session_file');return {ms,body:Buffer.byteLength(s)}};
      await run();await measure(`${size}-${kind}-${calls}`,count,run);
      assert.equal(reads,count);assert.equal(bytes,fs.statSync(file).size*count);assert(!getRpcSession('history'));assert.equal(fs.statSync(file).mtimeMs,before);
    }
    await request('agent/history',{type:'get_state',cwd});assert(getRpcSession('history')?.isAlive());
    await measure('runtime',count,async()=>{const t=performance.now();const data=JSON.parse(await analytics());assert.equal(data.source,'runtime');return {ms:performance.now()-t}});assert.equal(bytes,0);
  }else{
    generate(Number(process.argv[4]??10),process.argv[5]??'text');
    if(mode!=='mixed'){
      for(let i=0;i<5;i++)await detail();
      await measure(mode+'-detail',count,async()=>{const t=performance.now();await detail();return {ms:performance.now()-t}});
    }
    await chat();
  }
} finally {await getRpcSession('history')?.shutdown();await app.close();fs.rmSync(home,{recursive:true,force:true});}
