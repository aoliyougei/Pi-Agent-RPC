// Run each compiled variant in a fresh Node process. Synthetic, no session files.
import assert from 'node:assert/strict';
const { computeSessionStats } = await import(process.argv[2] ?? '../packages/pi-web-agent-server/dist/dependencies/session-stats.js');
const entries = Array.from({length:100000}, (_,i)=>({type:'usage', kind:'cache_warm', provider:'fixture', model:`m${i%64}`, usage:{input:1,output:2,cacheRead:3,cacheWrite:4,cost:{total:0.0001}}}));
for (let run=0;run<4;run++) {
  const start=performance.now(), cpu=process.cpuUsage();
  const {tokens,usageBreakdown:b,cost}=computeSessionStats(entries);
  const elapsed=performance.now()-start, {user,system}=process.cpuUsage(cpu);
  assert.equal(tokens.total,1000000);
  if (b) {
    assert.equal(b.byModel.length,64);
    assert.equal(b.byPurpose[0].usageCount,100000);
    assert.ok(Math.abs(cost-b.byModel.reduce((n,x)=>n+x.cost,0)) <= 1e-9+1e-9*Math.abs(cost));
  }
  console.log({run,elapsedMs:elapsed,cpuMs:(user+system)/1000,maxRSSKiB:process.resourceUsage().maxRSS});
}
