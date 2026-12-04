import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {analyzeRecovery} from './analyze-resumed-handoff.mjs';
const hash=x=>createHash('sha256').update(x).digest('hex');
const call=(stage,tokens,status='completed')=>({stage,status,timing:{totalMs:10,rounds:tokens===null?[{}]:[{tokenUsage:{totalTokens:tokens}}]}});
function fixture(){
 const original={seed:6,method:'rolling',status:'failed',totalMs:30,tokenUsageComplete:false,calls:[call('handoff-1',10),call('work-1',null,'failed')]};
 const row={...original,status:'completed',taskSuccess:true,newCalls:[call('work-1',20),call('handoff-2',7)],resumeMs:40,totalComputeMs:70,tokenUsageComplete:false,memoryReads:[],reusedStages:[{stage:'handoff-1'}],sourceRef:{file:'source.json',row:0,recordSha256:hash(JSON.stringify(original))}};
 const source={version:'v8',model:'glm-5.3',rows:[original]},report={schema:'ide-memory-stage-resume/v1',version:'v8',model:'glm-5.3',rows:[row],plannedJobs:[{seed:6,method:'rolling'}]};
 return {original,row,source,report,options:{loadSource:async()=>source}};
}
test('retains successful original summary and missing failed-request usage as a lower bound',async()=>{
 const f=fixture(),result=await analyzeRecovery(f.report,f.options),r=result.observations[0];
 assert.equal(r.reportedTokenLowerBound,37);assert.equal(r.exactTokens,null);assert.equal(r.totalComputeMs,70);
 assert.equal(r.summaryCalls,2);assert.equal(r.summaryCallMs,20);assert.equal(result.groups[0].successFraction,1);assert.equal(result.paretoEligible,false);
 assert.equal(f.original.status,'failed');
});
test('mismatched original row, model and independent audit cannot borrow quality or costs',async()=>{
 const f=fixture();await assert.rejects(analyzeRecovery(f.report,{...f.options,artifactAudit:{sourceVersion:'v7',rows:[]}}),/version/);
 await assert.rejects(analyzeRecovery(f.report,{...f.options,sourceSha256:'current',artifactAudit:{sourceSha256:'old',rows:[]}}),/snapshot/);
 f.source.rows[0]={...f.original,totalMs:31};await assert.rejects(analyzeRecovery(f.report,f.options),/row changed/);
});
test('transport failure is separate, execution failure remains zero, active and unknown audit do not count as success',async()=>{
 const f=fixture();f.report.rows=[{...f.row,status:'failed',failureKind:'transport',error:'HTTP 502'}, {...f.row,method:'x',status:'running'}];
 let result=await analyzeRecovery(f.report,f.options);assert.equal(result.groups[0].evaluated,0);assert.equal(result.groups[0].transportFailures,1);
 f.report.rows=[{...f.row,status:'failed',failureKind:'execution',error:'contract'}];result=await analyzeRecovery(f.report,f.options);assert.equal(result.groups[0].successFraction,0);
 f.report.rows=[f.row];result=await analyzeRecovery(f.report,{...f.options,artifactAudit:{rows:[]}});assert.equal(result.groups[0].successFraction,null);assert.equal(result.groups[0].unknownQuality,1);
});
