import {readFile,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {sha} from './assistant-recall-memory-v27.mjs';
const mean=(rows,fn)=>rows.length?rows.reduce((n,r)=>n+fn(r),0)/rows.length:null;
const rounds=row=>row.calls.flatMap(c=>[...(c.timing?.rounds||[]),...(c.timing?.summaryRequests||[])]);
const qualityPass=q=>!!q?.valid&&['readability','deduplication','currentState'].every(k=>q.value?.axes?.[k]?.outcome==='pass');
export async function analyze(input,qualityFile){
 const raw=await readFile(input,'utf8'),r=JSON.parse(raw);let quality;
 if(qualityFile)quality=JSON.parse(await readFile(qualityFile,'utf8'));
 const enriched=await Promise.all(r.rows.map(async row=>{
  const treeHash=sha(await readFile(path.join(row.workspace,'task-tree.md'),'utf8'));
  const q=quality?.rows?.find(x=>x.caseId===row.caseId&&x.method===row.method&&x.treeHash===treeHash&&(x.trial===undefined||x.trial===row.trial));
  const rs=rounds(row),modelSelection=row.calls.filter(c=>c.stage.startsWith('retrieval'));
  return {...row,quality:q?{valid:q.valid,pass:qualityPass(q),error:q.error}:null,qualitySuccess:row.success&&quality?.calibrated&&qualityPass(q),indexMs:row.functionTimings.filter(t=>t.name==='memory.buildLocalIndex').reduce((n,t)=>n+t.ms,0),retrievalModelTokens:modelSelection.flatMap(c=>c.timing.rounds).reduce((n,x)=>n+(x.tokenUsage?.totalTokens||0),0),retrievalModelMs:modelSelection.reduce((n,c)=>n+c.timing.totalMs,0),requestMs:rs.reduce((n,x)=>n+(x.requestMs||0),0),streamMs:rs.reduce((n,x)=>n+(x.streamMs||0),0),rounds:rs.length,hookMs:row.calls.flatMap(c=>c.timing?.hooks||[]).reduce((n,h)=>n+h.durationMs,0),firstInput:row.calls.find(c=>c.stage==='work-0')?.timing.rounds[0]?.tokenUsage?.inputTokens,finishReasons:rs.map(x=>x.finishReason)};
 }));
 const summaries=[...new Set(enriched.map(x=>x.method))].map(method=>{
  const all=enriched.filter(r=>r.method===method),success=all.filter(x=>x.success);
  return {method,planned:all.length,finished:all.filter(x=>x.status!=='running').length,success:success.length,qualitySuccess:all.filter(x=>x.qualitySuccess).length,qualityUnknown:success.filter(x=>!x.quality||!x.quality.valid).length,meanFirstInput:mean(all,x=>x.firstInput||0),successfulMeanSeconds:mean(success,x=>x.activeMs/1000),successfulMeanTokens:mean(success,x=>x.reportedTokens),allAttemptMeanSeconds:mean(all,x=>x.activeMs/1000),allAttemptMeanTokens:mean(all,x=>x.reportedTokens),observedTokensPerSuccess:success.length?all.reduce((n,x)=>n+x.reportedTokens,0)/success.length:null,successfulMeanRounds:mean(success,x=>x.rounds),indexMeanMs:mean(all,x=>x.indexMs),retrievalModelMeanTokens:mean(all,x=>x.retrievalModelTokens),retrievalModelMeanMs:mean(all,x=>x.retrievalModelMs),successfulHookMeanMs:mean(success,x=>x.hookMs),successfulRequestMeanMs:mean(success,x=>x.requestMs),successfulStreamMeanMs:mean(success,x=>x.streamMs),usageComplete:all.every(x=>x.tokenUsageComplete),runtimeAssertions:all.every(x=>Object.values(x.runtimeAssertions||{}).every(Boolean))};
 });
 const paired=[];
 for(const row of enriched.filter(x=>x.method!=='full')){
  const baseline=enriched.find(x=>x.method==='full'&&x.caseId===row.caseId&&x.trial===row.trial);
  if(!baseline)continue;
  paired.push({caseId:row.caseId,trial:row.trial,method:row.method,baselineSuccess:baseline.success,success:row.success,qualityPair:!!baseline.qualitySuccess&&!!row.qualitySuccess,functionalPair:baseline.success&&row.success,...(baseline.success&&row.success?{baselineSeconds:baseline.activeMs/1000,seconds:row.activeMs/1000,baselineTokens:baseline.reportedTokens,tokens:row.reportedTokens,timeChange:row.activeMs/baseline.activeMs-1,tokenChange:row.reportedTokens/baseline.reportedTokens-1}:{}),failure:row.error,baselineFailure:baseline.error});
 }
 const failures=enriched.filter(x=>!x.success).map(x=>({caseId:x.caseId,trial:x.trial,method:x.method,status:x.status,error:x.error,state:x.state,requiredSourceRecall:x.projections?.map(p=>p.requiredSourceRecall),reasoningChars:rounds(x).reduce((n,v)=>n+(v.reasoningChars||0),0),maximumOutputTokens:Math.max(0,...rounds(x).map(v=>v.tokenUsage?.outputTokens||0)),finishReasons:x.finishReasons}));
 return {schema:'assistant-recall-analysis/v31',sourceHash:sha(raw),model:r.model,contextWindowTokens:r.contextWindowTokens,finishedAt:r.finishedAt,scope:r.scope,limitations:'Only matched case/trial successful pairs support cost comparisons. Failures remain in denominators/costs, quality unknown is not pass. Few synthetic repeats and high common load do not establish statistical non-inferiority, causal speedup or universal optimum. No mixing across v31/v34 batches.',qualityCalibrated:quality?.calibrated||false,summaries,paired,failures};
}
if(process.argv[1]===import.meta.filename){const input=process.argv[2]||'docs/agent-context-research/assistant-recall-v31-matrix.json';const report=await analyze(input,process.argv[3]);await writeFile(input.replace(/\.json$/,'.analysis-v31.json'),JSON.stringify(report,null,2)+'\n');console.log(JSON.stringify(report.summaries,null,2));}
