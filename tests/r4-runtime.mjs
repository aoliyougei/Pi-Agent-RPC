// Run inside the installed, network-none image. Only the loopback substitute can answer.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
const home = mkdtempSync('/tmp/r4-'), agent = join(home, 'agent');
mkdirSync(agent);
process.env.HOME = home;
process.env.PI_CODING_AGENT_DIR = agent;
const { SessionManager, ModelRuntime } = await import('/usr/local/lib/node_modules/@earendil-works/pi-coding-agent/dist/index.js');
const ultra = 'google-ai-ultra', id = 'gemini-helium';
const token = randomBytes(32).toString('hex');
writeFileSync(join(home, 'token'), token, { mode: 0o400 });
const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json', connection: 'close' };
const url = 'http://127.0.0.1:18284/internal/v1';
let child, calls = 0;
const server = createServer((req, res) => {
  calls++; req.resume();
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const delta of [{role:'assistant', content:'answered'}, {}]) {
    res.write(`data: ${JSON.stringify({id:'fixture',object:'chat.completion.chunk',choices:[{index:0,delta,finish_reason:delta.role?null:'stop'}]})}\n\n`);
  }
  res.end('data: [DONE]\n\n');
});
async function call(path, body, ok = true) {
  const r = await fetch(url + path, { headers, method: body ? 'POST' : 'GET', body: JSON.stringify(body), signal: AbortSignal.timeout(10000) });
  const data = await r.json();
  if (ok) assert.equal(r.status, 200, `${path}: ${data.error?.code}`);
  return data;
}
async function until(fn) {
  for (let i=0;i<200;i++) { if (await fn()) return; await delay(50); }
  throw Error('timeout');
}
async function start() {
  child = spawn('pi-agent-rpc', [], {cwd:home, stdio:'ignore', env:{...process.env, PI_AGENT_RPC_HOST:'127.0.0.1', PI_AGENT_RPC_PORT:'18284', PI_AGENT_RPC_TOKEN_FILE:join(home,'token')}});
  await until(() => call('/version').then(() => true, () => false));
  console.log('version',JSON.stringify(await call('/version')));
}
async function stop() {
  if (!child || child.exitCode !== null) return;
  const exit = once(child,'exit'); child.kill('SIGTERM'); assert.deepEqual(await exit,[0,null]);
}
try {
  server.listen(0,'127.0.0.1'); await once(server,'listening');
  const models = join(agent,'models.json');
  const config = JSON.stringify({providers:{local:{api:'openai-completions',apiKey:randomBytes(16).toString('hex'),baseUrl:`http://127.0.0.1:${server.address().port}/v1`,models:[{id:'echo',name:'Echo',contextWindow:8192,maxTokens:512}]}}});
  writeFileSync(models,config);
  writeFileSync(join(agent,'settings.json'),JSON.stringify({defaultProvider:'local',defaultModel:'echo',compaction:{enabled:false}}));
  const auth = join(agent,'auth.json');
  const original = JSON.stringify({[ultra]:{type:'oauth',access:randomBytes(16).toString('hex'),refresh:randomBytes(16).toString('hex'),expires:Date.now()+3600000}});
  writeFileSync(auth,original,{mode:0o600});
  await start();
  const providers = await call('/api/auth/providers');
  const listed = providers.oauthProviders.some(p=>p.id===ultra);
  console.log('default Ultra OAuth listed:',listed);
  assert.equal(listed,false);
  {
    assert.ok(providers.apiKeyProviders.some(p=>p.id==='google'));
    assert.ok(providers.oauthProviders.some(p=>p.id==='openai-codex'));
    const login = await fetch(`${url}/api/auth/login/${ultra}`,{headers,signal:AbortSignal.timeout(4000)});
    const events = await login.text(); assert.ok(events.includes('Unknown provider') && !events.includes('https://'));
    const runtime = await ModelRuntime.create();
    assert.equal(runtime.getProvider(ultra),undefined);
    assert.ok(runtime.getProvider('google-vertex'));
    assert.ok(runtime.getProvider('google').auth.apiKey);
    runtime.registerNativeProvider({...runtime.getProvider('google'),id:ultra});
    assert.ok(runtime.getProvider(ultra));
    console.log('PASS removed login, Google, Vertex, other OAuth and same-name native registration');
  }
  const sid = (await call('/api/agent/new',{type:'ensure_session',cwd:home,provider:'local',modelId:'echo'})).sessionId;
  const cmd = async(type,args={},ok=true)=>call(`/api/agent/${sid}`,{type,...args},ok);
  const state = async()=> (await cmd('get_state')).data;
  await cmd('prompt',{message:'historical marker'}); await until(async()=>!(await state()).isPromptRunning);
  assert.equal(calls,1); calls=0;
  const file = (await state()).sessionFile;
  await stop(); SessionManager.open(file).appendModelChange(ultra,id);
  const before = readFileSync(file,'utf8');
  for (const available of [true,false,true]) {
    writeFileSync(models,available ? config : '{}');
    if (!available) assert.equal((await (await ModelRuntime.create()).getAvailable()).length,0);
    await start();
    const detail = await call(`/api/sessions/${sid}`);
    assert.ok(JSON.stringify(detail.context.messages).includes('historical marker'));
    assert.deepEqual(detail.context.model,{provider:ultra,modelId:id});
    assert.deepEqual(detail.modelAvailability,{provider:ultra,modelId:id,source:'history',status:'unknown'});
    assert.deepEqual(await call(`/api/sessions/${sid}/state?pendingExtensionUi=full`),{running:false});
    const result = await cmd('prompt',{message:'must not execute'},false);
    await until(async()=>!(await state()).isPromptRunning);
    console.log('fallback available:',available,'rejected:',result.error?.code,'substitute calls:',calls);
    assert.equal(calls,0); assert.equal(result.accepted,false); assert.equal(result.error.code,'prompt_rejected');
    assert.ok(result.error.message.includes(`${ultra}/${id}`));
    assert.deepEqual((await state()).model,{provider:ultra,id});
    assert.deepEqual((await state()).modelAvailability,{provider:ultra,modelId:id,source:'runtime',status:'unavailable',placeholder:true,reason:'provider_unavailable'});
    for (const type of ['compact','steer','follow_up']) {
      const failure = await cmd(type,type==='compact'?{}:{message:'blocked'},false);
      assert.ok(failure.error.message.includes(`${ultra}/${id}`));
    }
    const naming = await call(`/api/sessions/${sid}/auto-name`,{},false);
    assert.ok(JSON.stringify(naming.error).includes(`${ultra}/${id}`));
    assert.equal(calls,0);
    assert.ok(readFileSync(file,'utf8')===before); assert.ok(readFileSync(auth,'utf8')===original);
    await stop();
  }
  await start(); await cmd('set_model',{provider:'local',modelId:'echo'});
  await cmd('prompt',{message:'explicit switch'}); await until(async()=>!(await state()).isPromptRunning);
  assert.equal(calls,1); await stop(); await start();
  assert.deepEqual((await state()).model,{provider:'local',id:'echo'});
  assert.equal((await state()).modelAvailability.status,'configured');
  const snapshot = await call(`/api/sessions/${sid}`);
  assert.deepEqual(snapshot.modelAvailability,(await state()).modelAvailability);
  assert.deepEqual(snapshot.stats.usageBreakdown,(await cmd('get_session_stats')).data.usageBreakdown);
  assert.ok(readFileSync(auth,'utf8')===original);
  console.log('PASS explicit switch, calls:',calls,'cold restart, historical credential unchanged');
  await stop();
  SessionManager.open(file).appendModelChange(ultra,id);
  mkdirSync(join(agent,'extensions'),{recursive:true});
  const extension = readFileSync(new URL('./fixtures/phase2-acceptance-extension.ts',import.meta.url),'utf8')
    .replace('registerProvider("phase2"', `registerProvider("${ultra}"`).replace('id: "echo"', `id: "${id}"`);
  writeFileSync(join(agent,'extensions','local.ts'),extension);
  // The fixture supplies API-key auth, not a handler for the unrelated legacy OAuth grant.
  await start();
  const incompatible = await cmd('prompt',{message:'credential mismatch'},false);
  assert.equal(incompatible.error.code,'prompt_rejected');
  assert.equal(calls,1); await stop();
  assert.ok(readFileSync(auth,'utf8')===original);
  renameSync(auth,join(home,'preserved-fixture.json'));
  await start(); await cmd('prompt',{message:'extension-only'});
  await until(async()=>!(await state()).isPromptRunning);
  assert.equal((await cmd('get_last_assistant_text')).data.text,'echo:extension-only');
  assert.equal(calls,1);
  console.log('PASS extension re-supplied original model; no additional substitute requests');
} finally { await stop(); server.close(); rmSync(home,{recursive:true,force:true}); }
