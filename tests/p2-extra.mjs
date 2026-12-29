// Generate a supplemental client only; never rewrite the server or the scored script.
import fs from 'node:fs';
import assert from 'node:assert/strict';
let s=fs.readFileSync('p2-preflight.mjs','utf8');
function patch(a,b){assert.ok(s.includes(a)); s=s.replace(a,b);}
patch('async function request(path, body) {',`let wire;
async function request(path, body) {
  const start=performance.now();`);
patch('return res.json();',`const reader=res.body.getReader();const chunks=[];let first;
  for(;;){const {done,value}=await reader.read();if(done)break;first??=performance.now();chunks.push(value);}
  const bytes=Buffer.concat(chunks);wire={ttfb:first-start,bodyBytes:bytes.length};return JSON.parse(bytes);`);
patch('report({scale,run,kind,index,ms','report({scale,run,kind,index,...wire,ms');
patch('S:1000,M:', 'G:10000,S:1000,M:');
patch('i%64',"scale==='G'?i:i%64");
patch('verify(stats,n)', 'verify(stats,n,scale)');
patch('verify(stats,count);','verify(stats,count,scale);');
patch('b.byModel.length,64',"b.byModel.length,scale==='G'?10000:64");
patch('await cmd(\'get_state\');',`const init=performance.now(), startInit=cpu();await cmd('get_state'); report({scale,kind:'init',...wire,ms:performance.now()-init,cpuMs:(cpu()-startInit)/1000,peakKiB:peak()});`);
fs.writeFileSync('extra-client.mjs',s,{flag:'wx'});
