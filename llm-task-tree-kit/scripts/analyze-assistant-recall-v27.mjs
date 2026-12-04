import {readFile,writeFile} from 'node:fs/promises';
import {sha} from './assistant-recall-memory-v27.mjs';
export function analyzeRecallStudy(sourceText){
 const r=JSON.parse(sourceText);if(!['assistant-recall-study/v27','assistant-recall-study/v28','assistant-recall-study/v29'].includes(r.schema))throw Error('UNKNOWN_STUDY');
 const rows=r.rows.map(x=>({caseId:x.caseId,method:x.method,status:x.status,success:x.success===true,
  completedStages:x.state,stageChecks:x.audits.map(a=>({stage:a.stage,checks:a.checks})),error:x.error,
  ms:x.activeMs,indexMs:x.indexMs,workMs:x.workMs,tokens:x.reportedTokens,usageComplete:x.tokenUsageComplete===true,
  rounds:x.calls.reduce((n,c)=>n+(c.timing.rounds?.length||0)+(c.timing.summaryRequests?.length||0),0),
  runtimeAssertions:x.runtimeAssertions,recallCalls:x.retrievals.length,resumed:x.resumeAttempts.length>0,
  functionTimings:Object.entries(x.functionTimings.reduce((a,t)=>(a[t.name]=(a[t.name]||0)+t.ms,a),{})).sort((a,b)=>b[1]-a[1])}));
 const paired=[];
 for(const b of rows.filter(x=>x.method==='full'))for(const c of rows.filter(x=>x.caseId===b.caseId&&x.method!=='full')){
  const comparable=b.success&&c.success&&b.usageComplete&&c.usageComplete&&!b.resumed&&!c.resumed;
  paired.push({caseId:b.caseId,method:c.method,comparable,tokenReduction:comparable?1-c.tokens/b.tokens:null,timeReduction:comparable?1-c.ms/b.ms:null,baseline:{tokens:b.tokens,ms:b.ms},candidate:{tokens:c.tokens,ms:c.ms}});
 }
 const methods=[...new Set(r.jobs.map(j=>j.method))].map(method=>{
  const group=rows.filter(x=>x.method===method),completed=group.filter(x=>x.status==='completed');
  return {method,planned:r.jobs.filter(j=>j.method===method).length,completed:completed.length,successful:group.filter(x=>x.success).length,failedExecution:group.filter(x=>x.status==='failed').length,
   historicalRecallStages:group.flatMap(x=>x.stageChecks).filter(a=>a.checks.exactHistoricalQuote&&a.checks.quoteProvenance).length,
   functionalStages:group.flatMap(x=>x.stageChecks).filter(a=>a.checks.configuration&&a.checks.interface&&a.checks.executableContract&&a.checks.inputsPreserved).length,
   paired:paired.filter(x=>x.method===method&&x.comparable)};
 });
 const completeRows=rows.filter(x=>x.success&&x.usageComplete&&!x.resumed),frontiers=[];
 for(const caseId of [...new Set(rows.map(x=>x.caseId))]){
  const pool=completeRows.filter(x=>x.caseId===caseId);
  frontiers.push({caseId,methods:pool.filter(c=>!pool.some(b=>b!==c&&b.tokens<=c.tokens&&b.ms<=c.ms&&(b.tokens<c.tokens||b.ms<c.ms))).map(x=>x.method)});
 }
 return {schema:'assistant-recall-analysis/v27',checkedAt:new Date().toISOString(),sourceHash:sha(sourceText),sourceSchema:r.schema,sourceVersion:r.version,model:r.model,finished:!!r.finishedAt,
  rows,methods,paired,functionalPareto:frontiers,
  limitations:['Ten IDE mechanism adaptations, not ten original trained/embedding/database systems.','Three small synthetic work families, two sequential handoffs; no statistical generalization/noninferiority claim.','All arms carry same tree; old assistant-exclusive sources absent from tree by design. Current arm is a memory-gap negative control, not a claim ordinary production tasks fail.','Compiler/selection/compaction usage included where reported; missing usage, resumed or failed samples are not cheap winners.','Concurrent co-load affects wall time; cold index and warm reuse must be reported separately.','Readable semantic tree intent requires additional calibrated blinded assessment; functional Pareto is not a final all-quality Pareto.']};
}
if(process.argv[1]===import.meta.filename){const input=process.argv[2];if(!input)throw Error('SOURCE_REQUIRED');const out=input.replace(/\.json$/,'.analysis.json');const report=analyzeRecallStudy(await readFile(input,'utf8'));await writeFile(out,JSON.stringify(report,null,2)+'\n');console.log(JSON.stringify({finished:report.finished,methods:report.methods.map(({paired,...m})=>m),paired:report.paired.filter(x=>x.comparable),functionalPareto:report.functionalPareto},null,2));}
