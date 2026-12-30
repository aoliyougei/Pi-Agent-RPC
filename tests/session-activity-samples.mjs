// Installed-image HTTP fixtures. Only synthetic sessions, never open the user's agent directory.
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
const root=mkdtempSync('/tmp/r1-sample-');
process.env.HOME=root;process.env.PI_CODING_AGENT_DIR=root+'/agent';
const dir=root+'/agent/sessions/example';mkdirSync(dir,{recursive:true});
const {createAgentServer}=await import('/usr/local/lib/node_modules/@aoliyougei/pi-web-agent-server/dist/server.js');
const token=crypto.randomUUID(), app=createAgentServer({token,version:{protocolVersion:1}});
const headers={authorization:`Bearer ${token}`,'x-request-id':'r1-sample'};
const timestamp='2026-01-01T00:00:00.000Z';
const call=(name,id)=>({type:'toolCall',name,id,arguments:{path:`src/${id}.ts`}});
const message=(id,parentId,message)=>({type:'message',id,parentId,timestamp,message});
const history=[message('a',null,{role:'assistant',content:[call('read','x'),call('write','y'),call('edit','x2')]}),
  message('b','a',{role:'toolResult',toolName:'read',toolCallId:'x',isError:false,content:[]}),
  message('c','b',{role:'toolResult',toolName:'write',toolCallId:'y',isError:true,content:[]})];
const many=Array.from({length:101},(_,i)=>[call('read','p'+i),call('ext'+i,'e'+i)]).flat();
const examples={};
try {
  await app.listen('127.0.0.1',0);
  for(const [id,entries] of Object.entries({success:history,empty:[],partial:history,truncated:[message('d',null,{role:'assistant',content:many})],error:[]})){
    const input=[{type:'session',version:id==='error'?2:3,id,cwd:'/project',timestamp},...entries].map(o=>JSON.stringify(o)).join('\n')+(id==='partial'?'\n{':'\n');
    writeFileSync(`${dir}/${id}.jsonl`,input);
    const r=await fetch(`http://127.0.0.1:${app.address().port}/internal/v1/api/sessions/${id}/analytics`,{headers});
    const data=await r.json();assert.equal(r.status,id==='error'?422:200);
    examples[id]={status:r.status,body:data};
  }
  assert.equal(examples.success.body.tools.total,3);assert.equal(examples.empty.body.tools.total,0);
  assert.equal(examples.partial.body.incompleteReason,'incomplete_tail');
  assert(examples.truncated.body.files.byPathTruncated && examples.truncated.body.tools.byNameTruncated);
  assert.equal(examples.error.body.error.code,'analytics_unsupported_format');
  console.log(JSON.stringify(examples,null,2));
} finally {await app.close();rmSync(root,{recursive:true,force:true});}
