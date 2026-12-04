import test from 'node:test';
import assert from 'node:assert/strict';
import {phaseAccounting,breakEven,lookupHistory,replayRepeat,qualifies,empiricalProfiles,empiricalMappings,predictionAudit} from './quantify-agent-allocation.mjs';
const row=(id,workers,repeat,seconds,tokens=seconds)=>({id,workers,requestedWorkers:workers,repeat,seconds,reportedTokens:tokens,tokensComplete:true,
  stratumId:'frozen',taskGroup:'a',status:'completed',qualityPassed:true,originalEligible:true,modelMatched:true,runtimeVerified:true});

test('business wall span uses overlap, never cumulative branch work or double counted review',()=>{
  const timing=(start,duration)=>({startedAt:new Date(start).toISOString(),totalMs:duration});
  const c={wallMs:20000,run:{},parallelRun:{jobs:[{taskId:'a'},{taskId:'b'},{taskId:'s',deliveryRole:'source-tree-summary'}],events:[
    {type:'worker_turn_timing',taskId:'a',timing:timing(0,10000)},
    {type:'worker_turn_timing',taskId:'b',timing:timing(0,12000)},
    {type:'worker_turn_timing',taskId:'s',timing:timing(12000,3000)},
    {type:'worker_integration_timing',role:'review',timing:timing(9000,7000)}]}};
  const p=phaseAccounting(c);assert.equal(p.businessSpanSeconds,12);assert.equal(p.offBusinessEnvelopeSeconds,8);assert.equal(p.cumulativeBusinessSeconds,22);
});
test('break even distinguishes useful business savings from added delivery cost',()=>{
  const a={...row('one',1,0,100),phases:{envelopeValid:true,businessSpanSeconds:80,offBusinessEnvelopeSeconds:20}};
  const b={...row('two',2,0,110),phases:{envelopeValid:true,businessSpanSeconds:40,offBusinessEnvelopeSeconds:70}};
  const p=breakEven(a,b);assert.equal(p.businessSavedSeconds,40);assert.equal(p.additionalOffEnvelopeSeconds,50);assert.equal(p.netSavedSeconds,-10);assert.equal(p.identityResidualSeconds,0);
  assert.equal(breakEven(a,{...b,stratumId:'other-model'}),null);
});
test('lookup requires same configuration and task plus a complete single baseline',()=>{
  const rows=[row('one',1,0,100,100),row('two',2,0,70,200)];
  assert.equal(lookupHistory(rows,{stratumId:'frozen',taskGroup:'a',objective:'seconds'}).selectedWorkers,2);
  assert.equal(lookupHistory(rows,{stratumId:'frozen',taskGroup:'a',objective:'tokens'}).selectedWorkers,1);
  assert.equal(lookupHistory(rows,{stratumId:'frozen',taskGroup:'unseen',objective:'seconds'}).selectedWorkers,null);
  assert.equal(lookupHistory(rows.slice(1),{stratumId:'frozen',taskGroup:'a',objective:'seconds'}).selectedWorkers,null);
  const missing=[rows[0],{...rows[1],tokensComplete:false}];assert.equal(lookupHistory(missing,{stratumId:'frozen',taskGroup:'a',objective:'tokens'}).selectedWorkers,null);
});
test('repeat prediction never reads its own evaluation outcome to pick a winner',()=>{
  const rows=[row('one0',1,0,10),row('two0',2,0,20),row('one1',1,1,100),row('two1',2,1,5)];
  const p=replayRepeat(rows).policies[0].selections[0];assert.equal(p.workers,1);assert.equal(p.regret,95);assert.equal(p.exactMatch,false);
  rows[2].status='failed';const failed=replayRepeat(rows).policies[0];assert.equal(failed.qualified,0);assert.equal(failed.selections[0].regret,null);
});
test('unverified runtime, mixed model or worker count cannot become a capacity label',()=>{
  for(const patch of [{runtimeVerified:false},{modelMatched:false},{workers:4},{qualityPassed:false},{originalEligible:false}])assert.equal(qualifies({...row('x',2,0,1),...patch}),false);
});
test('alternative partitions are separate actions, never pooled as repeated headcount observations',()=>{
  assert.equal(empiricalProfiles([{...row('a',2,0,20),planVariant:'old'},{...row('b',2,0,10),planVariant:'new'}]).length,2);
});
test('historical mapping keeps model strata and partition variants isolated',()=>{
  const rows=[
    {...row('old-1',1,0,100),planVariant:'old'}, {...row('old-2',2,0,80),planVariant:'old'},
    {...row('new-1',1,0,100),planVariant:'new'}, {...row('new-4',4,0,50),planVariant:'new'},
    {...row('other-model',8,0,20),stratumId:'other-model',planVariant:'old'}
  ];
  const mappings=empiricalMappings(rows);
  const old=mappings.find(m=>m.stratumId==='frozen'&&m.planVariant==='old'&&m.objective==='seconds');
  const fresh=mappings.find(m=>m.stratumId==='frozen'&&m.planVariant==='new'&&m.objective==='seconds');
  const other=mappings.find(m=>m.stratumId==='other-model'&&m.planVariant==='old'&&m.objective==='seconds');
  assert.equal(old.selectedWorkers,2);
  assert.equal(fresh.selectedWorkers,4);
  assert.equal(other.status,'insufficient-evidence');
});
test('prediction quality counts failures and refuses missing-usage token error',()=>{
  const rows=[row('a',1,0,10),{...row('b',1,1,20),tokensComplete:false},row('c',2,0,30),{...row('d',2,1,1),status:'failed'}];
  const x=predictionAudit(rows);assert.equal(x.attempts,2);assert.equal(x.qualified,1);assert.equal(x.successfulSecondsRelativeError.mean,0.5);assert.equal(x.successfulTokenRelativeError.n,0);
});
