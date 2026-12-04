import test from 'node:test';
import assert from 'node:assert/strict';
import {pareto, analyzeReport} from './analyze-ide-handoff.mjs';
test('candidate final dynamic behavior cannot be overridden by static contract re-audit',()=>{
 const row={method:'compact',seed:6,status:'completed',taskSuccess:false,runtimeValid:true,dynamicAudit:{dynamicConfig:false},quality:0.9,tokenUsageComplete:true,reportedTokens:20,totalMs:30,memoryReads:[],calls:[]};
 const report={schema:'ide-handoff-candidates/v1',rows:[row],plannedSeeds:[6]},audit={rows:[{seed:6,method:'compact',contractTaskSuccess:true}]};
 assert.equal(analyzeReport(report,{artifactAudit:audit}).groups[0].quality,0);
 assert.equal(analyzeReport({...report,rows:[{...row,dynamicAudit:{dynamicConfig:null}}]},{artifactAudit:audit}).groups[0].quality,null);
 assert.equal(analyzeReport({...report,rows:[{...row,dynamicAudit:{dynamicConfig:true}}]},{artifactAudit:audit}).groups[0].quality,1);
});
test('resumed costs with missing original usage cannot be silently ranked as fresh trial costs',()=>{
 assert.throws(()=>analyzeReport({schema:'ide-memory-stage-resume/v1',rows:[],plannedSeeds:[6,7]}),/resume.*diagnostic|recovery.*diagnostic/i);
});
test('even sample medians average both middle measurements without altering raw timings',()=>{
 const row=(seed,totalMs)=>({method:'full',seed,status:'completed',taskSuccess:true,quality:1,tokenUsageComplete:true,reportedTokens:20,totalMs,summaryMs:0,workMs:totalMs,memoryReads:[],calls:[{timing:{rounds:[{requestMs:totalMs,firstDeltaMs:totalMs+1,streamMs:totalMs+2}]}}]});
 const rows=[row(6,100),row(7,300)],result=analyzeReport({rows,plannedSeeds:[6,7]});
 assert.equal(result.groups[0].medianMs,200);
 assert.equal(result.timing.requestMedianMs,200);
 assert.equal(result.timing.firstDeltaMedianMs,201);
 assert.equal(result.timing.streamMedianMs,202);
 assert.deepEqual(rows.map(r=>r.totalMs),[100,300]);
 assert.equal(analyzeReport({rows:[],plannedSeeds:[]}).timing.requestMedianMs,null);
});
test('Pareto keeps quality/time/token tradeoffs and excludes dominated strategies',()=>{
 const rows=[{method:'full',quality:1,tokens:100,timeMs:100},
  {method:'compact',quality:1,tokens:50,timeMs:110},
  {method:'slow',quality:1,tokens:110,timeMs:120},
  {method:'fast-lossy',quality:0.8,tokens:20,timeMs:30}];
 assert.deepEqual(pareto(rows).map(r=>r.method),['full','compact','fast-lossy']);
});
test('stale or different-version artifact audit cannot override a newer experiment snapshot',()=>{
 const source={version:'v9',rows:[],plannedSeeds:[6,7]};
 assert.throws(()=>analyzeReport(source,{artifactAudit:{sourceVersion:'v8',rows:[]}}),/version/i);
 assert.throws(()=>analyzeReport(source,{sourceSha256:'current',artifactAudit:{sourceVersion:'v9',sourceSha256:'older',rows:[]}}),/snapshot/i);
 assert.doesNotThrow(()=>analyzeReport(source,{sourceSha256:'current',artifactAudit:{sourceVersion:'v9',sourceSha256:'current',rows:[]}}));
});
test('equal measurements cannot silently discard one strategy',()=>{
 const rows=[{quality:1,tokens:50,timeMs:50},{quality:1,tokens:50,timeMs:50}];
 assert.equal(pareto(rows).length,2);
});
test('queued but not started scenarios cannot create a complete Pareto frontier',()=>{
 const row=method=>({method,seed:0,status:'completed',taskSuccess:true,quality:1,tokenUsageComplete:true,reportedTokens:20,totalMs:30,summaryMs:0,workMs:30,memoryReads:[],calls:[]});
 const report={rows:[row('full'),row('compact')],plannedJobs:[{seed:0,method:'full'},{seed:1,method:'full'},{seed:0,method:'compact'},{seed:1,method:'compact'}]};
 const result=analyzeReport(report);
 assert.deepEqual(result.seeds,[0,1]);
 assert.deepEqual(result.paretoCompleteOnly,[]);
 assert.equal(result.planned,4);
 assert.equal(result.notStarted,2);
});
test('unknown experiment plan is not silently inferred from finished rows',()=>{
 const row=method=>({method,seed:0,status:'completed',taskSuccess:true,quality:1,tokenUsageComplete:true,reportedTokens:20,totalMs:30,summaryMs:0,workMs:30,memoryReads:[],calls:[]});
 const report={rows:[row('full'),row('compact')]};
 assert.deepEqual(analyzeReport(report).paretoCompleteOnly,[]);
 assert.deepEqual(analyzeReport(report,{expectedSeeds:[0]}).paretoCompleteOnly,['full','compact']);
});
test('execution failures count against task quality while transport failures remain separate',()=>{
 const good={method:'compact',seed:0,status:'completed',taskSuccess:true,quality:1,tokenUsageComplete:true,reportedTokens:20,totalMs:30,summaryMs:0,workMs:30,memoryReads:[],calls:[]};
 const rows=[good,{...good,seed:1,status:'failed',failureKind:'execution',error:'ENOENT preserved.txt',quality:null,taskSuccess:false},
  {...good,seed:2,status:'failed',failureKind:'transport',error:'HTTP 502',quality:null,taskSuccess:false}];
 const group=analyzeReport({rows},{expectedSeeds:[0,1,2]}).groups[0];
 assert.equal(group.quality,0.5);
 assert.equal(group.transportFailures,1);
 assert.equal(group.executionFailures,1);
});
test('independent artifact contract audit corrects weak formula scoring without overwriting source or crediting transport failure',()=>{
 const failedCheck={method:'rolling',seed:7,status:'completed',taskSuccess:false,quality:0.8,tokenUsageComplete:true,reportedTokens:20,totalMs:30,summaryMs:0,workMs:30,memoryReads:[],calls:[]};
 const transport={...failedCheck,seed:6,status:'failed',failureKind:'transport',error:'HTTP 502'};
 const source={rows:[failedCheck,transport]};
 const audits=[{seed:7,method:'rolling',contractTaskSuccess:true},{seed:6,method:'rolling',contractTaskSuccess:true}];
 const result=analyzeReport(source,{expectedSeeds:[6,7],artifactAudit:{rows:audits}});
 assert.equal(result.groups[0].quality,1);
 assert.equal(result.groups[0].transportFailures,1);
 assert.equal(source.rows[0].taskSuccess,false);
 assert.equal(result.groups[0].evaluated,1);
});
test('a finished execution failure stays in the frontier denominator rather than disappearing as incomplete',()=>{
 const row=(method,seed)=>({method,seed,status:'completed',taskSuccess:true,quality:1,tokenUsageComplete:true,reportedTokens:20,totalMs:30,summaryMs:0,workMs:30,memoryReads:[],calls:[]});
 const rows=[row('full',0),row('full',1),row('compact',0),{...row('compact',1),status:'failed',failureKind:'execution',taskSuccess:false,quality:null,reportedTokens:10,totalMs:20}];
 const result=analyzeReport({rows,plannedSeeds:[0,1]});
 assert.equal(result.groups.find(g=>g.method==='compact').quality,0.5);
 assert.ok(result.paretoCompleteOnly.includes('compact'));
 assert.deepEqual(result.paretoNoObservedQualityLoss,['full']);
});
test('unknown artifact audits cannot silently reuse optimistic original quality for Pareto ranking',()=>{
 const row=method=>({method,seed:0,status:'completed',taskSuccess:true,quality:1,tokenUsageComplete:true,reportedTokens:20,totalMs:30,summaryMs:0,workMs:30,memoryReads:[],calls:[]});
 const source={rows:[row('full'),row('compact')],plannedSeeds:[0]};
 const artifactAudit={rows:[{seed:0,method:'full',contractTaskSuccess:true},{seed:0,method:'compact',auditStatus:'unknown'}]};
 const result=analyzeReport(source,{artifactAudit});
 assert.equal(result.groups.find(g=>g.method==='compact').quality,null);
 assert.deepEqual(result.paretoCompleteOnly,['full']);
});
test('socket transport failures override the old wrapper erroneous execution label without mutating raw evidence',()=>{
 const good={method:'compact',seed:0,status:'completed',taskSuccess:true,quality:1,tokenUsageComplete:true,reportedTokens:20,totalMs:30,summaryMs:0,workMs:30,memoryReads:[],calls:[]};
 const bad={...good,seed:1,status:'failed',failureKind:'execution',error:'terminated（UND_ERR_SOCKET）',taskSuccess:false};
 const result=analyzeReport({rows:[good,bad],plannedSeeds:[0,1]});
 assert.equal(result.groups[0].transportFailures,1);
 assert.equal(result.groups[0].quality,1);
 assert.equal(bad.failureKind,'execution');
});
test('correct files cannot override a failed production integration assertion',()=>{
 const row={method:'compact',seed:0,status:'completed',taskSuccess:false,runtimeValid:false,quality:1,tokenUsageComplete:true,reportedTokens:20,totalMs:30,summaryMs:0,workMs:30,memoryReads:[],calls:[]};
 const audit={rows:[{seed:0,method:'compact',contractTaskSuccess:true}]};
 assert.equal(analyzeReport({rows:[row],plannedSeeds:[0]},{artifactAudit:audit}).groups[0].quality,0);
});
test('v9 experimental mandatory-cache failure is not an observed agent-quality failure',()=>{
 const row={method:'hybrid-compact',seed:7,status:'failed',failureKind:'execution',error:'Production context cache not established',taskSuccess:false,tokenUsageComplete:true,reportedTokens:20,totalMs:30,summaryMs:30,workMs:0,memoryReads:[],calls:[]};
 const group=analyzeReport({schema:'ide-global-contract/v1',rows:[row],plannedSeeds:[6,7]}).groups[0];
 assert.equal(group.methodologyFailures,1);assert.equal(group.evaluated,0);assert.equal(group.quality,null);
 assert.equal(group.executionFailures,0);assert.equal(row.status,'failed');
 const ordinary=analyzeReport({rows:[row],plannedSeeds:[6,7]}).groups[0];
 assert.equal(ordinary.executionFailures,1);
});
