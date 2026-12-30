import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, statSync, rmSync, truncateSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { ActivityBudget, SessionActivity, serializeActivity } from '../dist/dependencies/session-activity.js';
import { readSessionActivity } from '../dist/dependencies/session-activity-reader.js';
import { scan, closeIdleActivityWorker } from '../dist/dependencies/session-activity-scan.js';
import { batches, WideRecord } from '../dist/dependencies/session-activity-transfer.js';
import { computeSessionStats } from '../dist/dependencies/session-stats.js';
import { createAgentServer } from '../dist/server.js';
import { getRpcSession } from '../dist/runtime/session-runtime.js';

const call = (id, name, path) => ({type:'toolCall', id, name, arguments:{path,command:'PRIVATE'}});
const assistant = (id,parentId,...content) => ({type:'message',id,parentId,message:{role:'assistant',content}});
const result = (id,parentId,toolCallId,toolName,isError) => ({type:'message',id,parentId,message:{role:'toolResult',toolCallId,toolName,isError,content:[{type:'text',text:'PRIVATE'}],nestedCalls:{calls:[call('hidden','read','PRIVATE')]}}});
const budget = () => new ActivityBudget(new AbortController().signal);
async function aggregate(entries, pending) {
  const a = new SessionActivity('fixture',pending?'runtime':'session_file','/work',budget(),new Date().toISOString(),pending);
  for (const entry of entries) await a.add(entry);
  const data = JSON.parse(serializeActivity(await a.finish()));
  const {tools,files} = data;
  assert.equal(tools.total, tools.success + tools.errorResults + tools.unresolved);
  assert.equal(tools.total, computeSessionStats(entries).toolCalls);
  assert.equal(tools.total, tools.byName.reduce((n,x)=>n+x.calls,tools.otherCalls??0));
  for (const row of [files,...files.byPath]) for (const op of ['reads','edits','writes']) {
    const counts = row[op];
    assert.equal(counts.attempts,counts.success+counts.errors+counts.unresolved);
  }
  assert(!JSON.stringify(data).includes('PRIVATE'));
  return data;
}

test('all entries, parallel and sibling IDs, duplicates, conflict, orphan, pending and malformed calls', async () => {
  const data=await aggregate([
    assistant('a',null,call('1','read','./f'),call('2','custom'),call('3','bash')),
    result('b','a','2','custom',true),result('c','b','1','read',false),result('d','c','1','read',false),
    {type:'compaction',id:'e',parentId:'d'},assistant('f','e',call('x','edit','/work/f')),
    result('g','f','x','edit',true),result('h','g','x','edit',false),
    assistant('i','e',call('x','write','f'),{type:'toolCall',argumentsError:'PRIVATE'}),
    result('j','i','x','write',false),result('k','e','x','write',false),
  ],new Set(['3','1']));
  assert.equal(data.complete,true);
  assert.deepEqual(data.diagnostics,{malformedCalls:1,duplicateResults:2,orphanResults:1,ambiguousCalls:1,skippedEntries:0});
  assert.deepEqual(data.tools.byName.map(x=>x.name),['bash','custom','edit','read','write',null]);
  assert.deepEqual([data.tools.success,data.tools.errorResults,data.tools.unresolved,data.tools.pending],[2,1,3,1]);
  assert.equal(data.files.uniqueFiles,1);
  assert.equal(data.files.byPath[0].edits.unresolved,1);
});

test('unknown result flags, mismatched names and duplicate ancestor IDs cannot fabricate success',async()=>{
  const entries=[assistant('a',null,call('q','read','a'),call('q','read','b'),call('q','read','c'),call('b','read'),call('c','write')),
    result('b','a','q','read',false),result('c','b','b','read'),result('d','c','c','read',false)];
  const data=await aggregate(entries);
  assert.equal(data.tools.unresolved,5);
  assert.equal(data.diagnostics.ambiguousCalls,5);
  assert.equal(data.files.unattributedOperations,2);
});

test('branch workspace isolation, Windows semantics, invalid and local reset',async()=>{
  const ssh=(id,target,windows=false)=>({type:'custom',id,parentId:null,customType:'pi-ssh-remote-state',data:{version:2,target,remotePlatform:windows?'windows':'unix',remoteCwd:windows?'D:\\project':'/srv',remoteHome:windows?'D:\\home':'/home',remoteShell:windows?'pwsh':'bash'}});
  const {files}=await aggregate([ssh('s','PRIVATE-1'),ssh('t','PRIVATE-2'),ssh('u','PRIVATE-3',true),ssh('v',''),
    assistant('a','s',call('a','read','f')),assistant('b','t',call('b','read','f')),assistant('c','u',call('c','read','src/../f')),
    assistant('d','v',call('d','edit','f')),{type:'custom',customType:'pi-ssh-local-state',data:{version:1},id:'l',parentId:'s'},assistant('e','l',call('e','write','f'))]);
  assert.deepEqual(files.byPath.map(f=>[f.workspaceId,f.path]),[['local-1','/work/f'],['ssh-1','/srv/f'],['ssh-2','/srv/f'],['ssh-3','D:\\project\\f']]);
  assert.equal(files.unattributedOperations,1);
});

test('deterministic top 100 and byte cap preserve totals and coverage',async()=>{
  const rows=Array.from({length:101},(_,i)=>assistant('a'+i,null,call('x','tool'+i),call('y','read','z'.repeat(3500)+i)));
  const data=await aggregate(rows);
  assert.equal(data.tools.byName.length,100);
  assert.equal(data.tools.otherCalls,2);
  assert.equal(data.files.uniqueFiles,101);
  assert(data.files.byPathTruncated && data.files.byPath.length<100 && data.tools.byNameTruncated && data.complete);
  assert(Buffer.byteLength(JSON.stringify(data))<=256*1024);
});

function temp(t) {
  const root=mkdtempSync(join(tmpdir(),'analytics-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const dir=join(root,'.pi/sessions'); mkdirSync(dir,{recursive:true});
  const file=join(dir,'session.jsonl');
  const header=JSON.stringify({type:'session',version:3,id:'fixture',cwd:root,timestamp:new Date().toISOString()})+'\n';
  return {root,dir,file,header};
}

test('HTTP authorization, cold read-only/no start, partial/empty/legacy/damaged/oversized and duplicate identities',async t=>{
  const {root,dir,file,header}=temp(t);
  process.env.PI_CODING_AGENT_DIR=join(root,'agent');
  const token=crypto.randomUUID(),server=createAgentServer({token,version:{protocolVersion:1}});
  await server.listen('127.0.0.1',0); t.after(()=>server.close());
  const url=`http://127.0.0.1:${server.address().port}/internal/v1/api/`,headers={authorization:`Bearer ${token}`,'content-type':'application/json','x-request-id':'abc'};
  const query=async(status,code)=>{
    const r=await fetch(url+'sessions/fixture/analytics?cwd='+encodeURIComponent(root),{headers});
    const data=await r.json(); assert.equal(r.status,status,JSON.stringify(data));
    if(code){assert.equal(data.error.code,code);assert.equal(data.error.requestId,'abc');}
    else assert.equal(r.headers.get('cache-control'),'no-store');
    assert.equal(getRpcSession('fixture'),undefined);
    return data;
  };
  assert.equal((await fetch(url+'sessions/fixture/analytics')).status,401);
  await query(403,'invalid_request');
  assert.equal((await fetch(url+'cwd/validate',{method:'POST',headers,body:JSON.stringify({cwd:root})})).status,200);
  await query(404,'session_not_found');
  writeFileSync(file,header); assert.equal((await query(200)).tools.total,0);
  const valid=header+JSON.stringify(assistant('a',null,call('x','read','é')));
  for(const [text,reason] of [[valid,undefined],[valid+'\n{','incomplete_tail'],[valid+'\n{\n{','malformed_entries']]){
    writeFileSync(file,text);const before=statSync(file,{bigint:true}); const data=await query(200);
    assert.equal(data.source,'session_file');assert.equal(data.tools.pending,undefined);assert.equal(data.incompleteReason,reason);
    assert.equal(data.complete,!reason);assert.equal(readFileSync(file,'utf8'),text);assert.equal(statSync(file,{bigint:true}).mtimeNs,before.mtimeNs);
  }
  const old=valid.replace('"version":3','"version":2');writeFileSync(file,old);await query(422,'analytics_unsupported_format');assert.equal(readFileSync(file,'utf8'),old);
  writeFileSync(file,header+'{bad\n');await query(422,'analytics_unavailable');
  writeFileSync(file,header+'x'.repeat(4*1024**2+1));await query(422,'analytics_limit_exceeded');
  truncateSync(file,129*1024**2);await query(422,'analytics_limit_exceeded');
  writeFileSync(file,header);writeFileSync(join(dir,'duplicate.jsonl'),header);await query(409,'session_id_conflict');
});

test('one shared task, eight subscribers; independent abort, identity change and last cancellation cleanup',async t=>{
  const {file,header}=temp(t);
  const big=header+Array.from({length:12000},(_,i)=>JSON.stringify(assistant('a'+i,null,call('t','read','file'+i)))).join('\n');
  writeFileSync(file,big);
  const read=(signal=new AbortController().signal)=>readSessionActivity('fixture',file,signal,()=>true);
  const controller=new AbortController();
  const first=read(controller.signal);
  await delay(10);
  const otherFile=file+'.other';writeFileSync(otherFile,header);
  await assert.rejects(readSessionActivity('fixture',otherFile,new AbortController().signal,()=>true),{code:'analytics_busy'});
  const others=Array.from({length:7},()=>read());
  await delay(10);
  await assert.rejects(read(),{code:'analytics_busy'});
  controller.abort();await assert.rejects(first,{name:'AbortError'});
  const replies=await Promise.all(others);assert.equal(new Set(replies).size,1);assert.equal(JSON.parse(replies[0]).tools.total,12000);
  const changing=read();await delay(10);appendFileSync(file,'\n');await assert.rejects(changing,{code:'analytics_session_changed'});
  const last=new AbortController();const aborted=read(last.signal);await delay(10);last.abort();await assert.rejects(aborted,{name:'AbortError'});
  writeFileSync(file,header);
  for(let i=0;;i++) {
    try { assert.equal(JSON.parse(await read()).tools.total,0); break; }
    catch(e) { if(e.code!=='analytics_busy'||i>=50)throw e; await delay(10); }
  }
});

test('bounded runtime transfer matches full DFS across batches without sending messages or outputs', async t => {
  t.after(closeIdleActivityWorker);
  const pending = new Set(['dup', 'wait']);
  const entries = [assistant('a', null, call('dup','read','x')),
    ...Array.from({length:130},(_,i)=>assistant('n'+i,'a',{type:'text',text:'PRIVATE'})),
    result('b','a','dup','read',false), assistant('c','b',call('dup','read','x')),
    result('d','c','dup','read',false), result('e','d','dup','read',true),
    {type:'compaction',id:'f',parentId:'a',summary:'PRIVATE'},
    assistant('g','f',{type:'thinking',thinking:'PRIVATE'},call('wait','edit','y')),
    assistant('h','f',call('cmd','bash','PRIVATE'))];
  assert.throws(()=>[...batches([assistant('z','a',call('x','write','x'.repeat(21000)))],pending,budget())],WideRecord);
  const expected = await aggregate(entries,pending);
  const input = { runtime:true,id:'fixture',cwd:'/work',count:entries.length,pending:true,snapshotAt:expected.snapshotAt };
  const run = (stream,signal=new AbortController().signal)=>scan(input,signal,()=>true,performance.now()+5000,stream);
  let pulls=0;
  function* stream() {
    for (const batch of batches(entries,pending,budget())) {
      pulls++;
      assert(batch.length<=64*7 && !JSON.stringify(batch).includes('PRIVATE'));
      yield batch;
    }
  }
  assert.deepEqual(JSON.parse(await run(stream())),expected);
  assert.equal(pulls,3);
  const c=new AbortController();
  function* interrupted(){yield stream().next().value; c.abort();}
  await assert.rejects(run(interrupted(),c.signal),{name:'AbortError'});
  await assert.rejects(run([].values()),{code:'analytics_unavailable'});
  assert.deepEqual(JSON.parse(await run(stream())),expected);
});

test('adjacent result packing keeps both nodes, status, pending, and sibling links', async t => {
  t.after(closeIdleActivityWorker);
  const entries = [];
  for (let i = 0; i < 100; i++) {
    const id = 't' + i;
    entries.push(assistant('a'+i, i ? 'r'+(i-1) : null, call(id,'read','x')),
      result('r'+i,'a'+i,id,'read',i%2===0));
  }
  const pending = new Set(['t1','wait']);
  const dense = [...batches(entries,pending,budget())];
  assert(dense.length < 4 && dense.flat().length <= 900);
  entries.push(result('s','a1','t1','read',true),assistant('p','r2',call('wait','write','y')),
    result('m','r0','wait','write',false),assistant('u','r0',call('x','edit','x')),
    result('v','u','x','read',false),assistant('w','v',call('z','edit','x')),result('f','w','z','edit',undefined));
  const expected = await aggregate(entries,pending);
  const input = {runtime:true,id:'fixture',cwd:'/work',count:entries.length,pending:true,snapshotAt:expected.snapshotAt};
  const run = stream => scan(input,new AbortController().signal,()=>true,performance.now()+5000,stream);
  const first = batches(entries,pending,budget()).next().value;
  await assert.rejects(run([first.slice(0,7)].values()),{code:'analytics_unavailable'});
  const json = await run(batches(entries,pending,budget()));
  assert.deepEqual(JSON.parse(json),expected);
  assert.equal(expected.tools.pending,1);
});

test('runtime projection preserves workspace branches, split calls, malformed blocks and result flags', async t => {
  t.after(closeIdleActivityWorker);
  const ssh = (id,target,windows=false)=>({id,parentId:null,type:'custom',customType:'pi-ssh-remote-state',data:{
    target,version:2,configFile:'/PRIVATE',remoteCwd:windows?'D:\\project':'/srv',remotePlatform:windows?'windows':'unix',
    remoteHome:windows?'D:\\PRIVATE':'/PRIVATE',remoteShell:windows?'pwsh':'bash'}});
  const pending = new Set(['c65','c66']);
  const entries = [ssh('w','PRIVATE-a'),ssh('x','PRIVATE-b'),ssh('y','PRIVATE-a'),ssh('z','PRIVATE-c',true),ssh('bad',''),
    assistant('a','w',null,...Array.from({length:140},(_,i)=>call('c'+i,'read','f')),false,
      {type:'toolCall',name:'write',argumentsError:'PRIVATE',arguments:{path:'PRIVATE'}}, {type:'toolCall'}),
    result('r','a','c65','read',false),result('s','a','c64','read',undefined),
    result('t','a',undefined,'write',true),assistant('b','x',call('k','edit','f')),
    assistant('d','y',call('l','read','f')),assistant('e','z',call('n','write','dir/../f')),
    assistant('u','bad',call('lost','read','f')),assistant('orphan','missing',false,call('q','read','f')),
    {type:'custom',id:'local',parentId:'x',customType:'pi-ssh-local-state',data:{version:1}},
    assistant('l','local',call('r','edit','f')), {type:'message',id:'m',parentId:null,message:null},false];
  const snapshotAt = new Date().toISOString();
  const full = new SessionActivity('fixture','runtime','/work',budget(),snapshotAt,pending);
  for (const entry of entries) await full.add(entry);
  const expected = JSON.parse(serializeActivity(await full.finish()));
  const input = {runtime:true,id:'fixture',cwd:'/work',count:entries.length,pending:true,snapshotAt};
  const chunks = [...batches(entries,pending,budget())];
  assert(chunks.length>=3 && chunks.every(x=>x.length<=64*7));
  assert(!JSON.stringify(chunks).includes('PRIVATE'));
  const json = await scan(input,new AbortController().signal,()=>true,performance.now()+5000,chunks.values());
  assert.deepEqual(JSON.parse(json),expected);
  await assert.rejects(scan(input,new AbortController().signal,()=>true,performance.now()+5000,
    [...chunks.slice(0,-1),chunks.at(-1).slice(0,-7)].values()),{code:'analytics_unavailable'});
  assert.equal(expected.tools.pending,1);
  assert.equal(expected.files.uniqueFiles,4);
  assert.equal(expected.diagnostics.skippedEntries,4);
});

test('budget failure and timeout do not return partial success',async t=>{
  assert.throws(()=>budget().charge(65*1024**2),{code:'analytics_limit_exceeded'});
  const many=Array.from({length:2049},(_,i)=>call('c'+i,'name'+i));
  await assert.rejects(aggregate([assistant('a',null,...many)]),{code:'analytics_limit_exceeded'});
  const timer=budget();t.mock.method(performance,'now',()=>Number.MAX_SAFE_INTEGER);
  assert.throws(()=>timer.check(),{code:'analytics_timeout'});
});
