import { readFile } from 'node:fs/promises';
export function analyzeContinuation(report) {
  if (report.schema !== 'tree-dialogue-continuation/v16') throw Error('UNSUPPORTED_STUDY');
  const rows = report.rows.map(r => {
    const calls = [...r.calls,...r.selectorCalls], rounds=calls.flatMap(c=>c.timing?.rounds||[]);
    return {taskId:r.taskId,method:r.method,trial:r.trial,status:r.status,state:r.state,
      functionalSuccess:r.qualityAxes?.functionalSuccess??null,strictSuccess:r.taskSuccess??null,
      stagePasses:r.stageAudits.map(a=>({stage:a.stage,passed:a.configValid&&a.reportValid&&a.protectedFiles&&a.verification.contractValid&&a.verification.dynamicConfig,
        testCountEvidence:a.evidence.supported??null})),
      timeMs:r.totalMs??null,tokens:r.reportedTokens??null,usageComplete:r.tokenUsageComplete===true,resumed:r.resumeAttempts.length>0,
      selectorMs:r.selectorCalls.reduce((n,c)=>n+(c.timing?.totalMs||0),0),selectorTokens:r.selectorCalls.flatMap(c=>c.timing?.rounds||[]).reduce((n,x)=>n+(x.tokenUsage?.totalTokens||0),0),
      rounds:rounds.length,requestMs:rounds.reduce((n,x)=>n+(x.requestMs||0),0),streamMs:rounds.reduce((n,x)=>n+(x.streamMs||0),0),
      toolMs:r.calls.flatMap(c=>c.timing?.tools||[]).reduce((n,x)=>n+(x.durationMs||0),0),hookMs:r.calls.flatMap(c=>c.timing?.hooks||[]).reduce((n,x)=>n+(x.durationMs||0),0),
      checkpoints:r.checkpoints.map(c=>({stage:c.stage,historyMessages:c.archive.length,sentMessages:c.projection.length,
        fullEstimate:c.fullEstimatedTokens,projectionEstimate:c.projectionEstimatedTokens,
        // Estimates describe initial context footprint, NOT billed cumulative tokens.
        estimatedContextRatio:c.fullEstimatedTokens?c.projectionEstimatedTokens/c.fullEstimatedTokens:null})),error:r.error??null};
  });
  const pairs=[];
  for(const baseline of rows.filter(r=>r.method==='full'))for(const candidate of rows.filter(r=>r.taskId===baseline.taskId&&r.trial===baseline.trial&&r.method!=='full')){
    const observed=baseline.status==='completed'&&candidate.status==='completed';
    const fresh=observed&&[baseline,candidate].every(r=>r.functionalSuccess===true&&r.usageComplete&&!r.resumed&&r.timeMs>0&&r.tokens>0);
    pairs.push({taskId:baseline.taskId,trial:baseline.trial,method:candidate.method,observedPair:observed,freshFunctionalPair:fresh,
      timeRatio:fresh?candidate.timeMs/baseline.timeMs:null,tokenRatio:fresh?candidate.tokens/baseline.tokens:null,
      matchedSuccess:observed?candidate.functionalSuccess===baseline.functionalSuccess:null});
  }
  const methods=[...new Set(report.jobs.map(j=>j.method))],aggregates=methods.map(method=>{
    const planned=report.jobs.filter(j=>j.method===method).length,actual=rows.filter(r=>r.method===method),completed=actual.filter(r=>r.status==='completed'),valid=pairs.filter(p=>p.method===method&&p.freshFunctionalPair);
    return{method,planned,started:actual.length,completed:completed.length,failed:actual.filter(r=>r.status==='failed').length,
      functionalPasses:completed.filter(r=>r.functionalSuccess===true).length,pairedFreshCount:valid.length,
      meanTimeRatio:valid.length?valid.reduce((n,p)=>n+p.timeRatio,0)/valid.length:null,meanTokenRatio:valid.length?valid.reduce((n,p)=>n+p.tokenRatio,0)/valid.length:null,
      allPlannedFunctionalPassed:actual.length===planned&&actual.every(r=>r.status==='completed'&&r.functionalSuccess===true),
      qualitativeMemoryQualityVerified:false};
  });
  return{schema:'tree-dialogue-analysis/v16',checkedAt:new Date().toISOString(),sourceVersion:report.version,planned:report.jobs.length,rows,pairs,aggregates,
    winner:null,limitation:'Tree present in all arms. Initial context estimates are not billed usage. Only completed fresh same-task/trial functional pairs compare exact costs; selector costs included. Known short development scenarios, incomplete qualitative evidence and two repetitions do not establish statistical noninferiority, long-horizon optimality or a production Pareto winner.'};
}
if(process.argv[1]===import.meta.filename){const report=JSON.parse(await readFile(process.argv[2],'utf8'));const a=analyzeContinuation(report);console.log(JSON.stringify(process.argv.includes('--compact')?{checkedAt:a.checkedAt,planned:a.planned,aggregates:a.aggregates,winner:a.winner}:a,null,2));}
