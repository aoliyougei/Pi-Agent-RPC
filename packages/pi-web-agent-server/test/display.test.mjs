import assert from 'node:assert/strict';
import test from 'node:test';
import {computeSessionStats} from '../dist/dependencies/session-stats.js';
import * as catalog from '../dist/dependencies/models-cache.js';

const rates = {input: 0, output: 2, cacheRead: 1, cacheWrite: 3};
test('effective chat metadata restricts fields and rejects misleading pricing', () => {
  const tier = {...rates, inputTokensAbove: 100};
  const cost = {...rates, imageOutput: 4, tiers: [tier]};
  const model = {id:'a', contextWindow:20, maxTokens:5, reasoning:false, input:['text','image','private'], rank:0, label:'A\nB', headers:{private:1}};
  const project = cost => catalog.modelMetadata({...model, cost}, 'a');
  assert.deepEqual(project({...cost, secret:'hidden', tiers:[{...tier,headers:{}}]}), {
    type:'chat', contextWindow:20, maxTokens:5, reasoning:false, input:['text','image'], rank:0, label:'AB', providerRecommended:true,
    pricing:{currency:'USD',unitTokens:1000000,...cost},
  });
  for (const bad of [undefined, {}, {...rates,input:-1}, {...rates, output:NaN}, {...cost, tiers:[tier,tier]}, {...cost, tiers:[null]}, {...cost,tiers:[{...tier,inputTokensAbove:-1}]}]) assert.equal(project(bad).pricing, undefined);
});

test('one file pass conserves both breakdowns including routed usage, missing and zero totals', () => {
  const usage = {input:2, output:3, cacheRead:4, cacheWrite:5, reasoning:2, imageOutput:1, totalTokens:99};
  const zero = {...usage,cost:{total:0,totalFromProvider:true}};
  const paid = {...usage,cost:{total:0.25}};
  const entries = [
    {type:'message',message:{role:'assistant',provider:'a/b',model:'virtual',responseModel:'c',usage:zero}},
    {type:'message',message:{role:'toolResult',usage}},
    {type:'compaction',usage:paid}, {type:'branch_summary',usage:{...usage,cost:{total:Infinity}}},
    {type:'usage',provider:'a',model:'b/c',kind:'cache_warm',usage:zero},
    {type:'usage',provider:'a/b',model:'c',kind:'subagent',usage:paid},
    {type:'usage',usage:null}, {type:'usage',usage:'invalid'}, {type:'message',message:{role:'user'}},
  ];
  let passes=0;
  const stats=computeSessionStats({*[Symbol.iterator](){passes++; yield* entries;}});
  assert.equal(passes,1);
  const b=stats.usageBreakdown;
  assert.equal(b.scope,'session_file_all_entries');
  assert.deepEqual(b.costCoverage,{knownCount:4,missingCount:2});
  assert.equal(b.byModel.length,3);
  assert.equal(b.byModel.find(x=>x.provider==='a/b' && x.modelId==='c').costSource,'mixed');
  assert.equal(b.byModel.find(x=>x.unattributed).missingCostCount,2);
  assert.deepEqual(b.byPurpose.map(x=>x.purpose).sort(),['branch_summary','cache_warm','compaction','conversation','tool','unknown']);
  assert.equal(b.byPurpose.find(x=>x.purpose==='tool').cost,undefined);
  assert.equal(b.byPurpose.find(x=>x.purpose==='conversation').cost,0);
  for(const buckets of [b.byModel,b.byPurpose]) {
    const sum=k=>buckets.reduce((n,x)=>n+(x[k]??0),0);
    for(const k of ['input','output','cacheRead','cacheWrite']) assert.equal(sum(k),stats.tokens[k]);
    assert.equal(sum('totalTokens'),84); assert.equal(sum('cost'),stats.cost);
    assert.equal(sum('usageCount'),6); assert.equal(sum('missingCostCount'),2);
  }
  assert.deepEqual(computeSessionStats([]).usageBreakdown.byModel,[]);
});
