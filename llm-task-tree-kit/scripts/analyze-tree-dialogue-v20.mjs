import {readFile,writeFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
export function analyzeEpisodicStudy(raw){
  const x=JSON.parse(raw);if(x.schema!=='tree-dialogue-continuation/v20')throw Error('V20_REQUIRED');
  const rows=x.rows.map(r=>({taskId:r.taskId,method:r.method,trial:r.trial,status:r.status,state:r.state,error:r.error,
    success:r.qualityAxes?.functionalSuccess??null,tokens:r.reportedTokens??null,timeMs:r.totalMs??null,
    completeUsage:r.tokenUsageComplete===true,resumed:!!r.resumeAttempts?.length,
    rounds:r.calls.reduce((n,c)=>n+(c.timing?.rounds?.length||0),0),
    buildCalls:r.selectorCalls.length,buildMs:r.selectorCalls.reduce((n,c)=>n+(c.timing?.totalMs||0),0),
    buildTokens:r.selectorCalls.reduce((n,c)=>n+(c.timing?.rounds||[]).reduce((n,t)=>n+(t.tokenUsage?.totalTokens||0),0),0),
    bankCheckpoints:r.bankCheckpoints,recalls:r.memoryReads.length,functions:r.functionTimings,
    quality:{readability:r.qualityAxes?.readability??null,fieldRules:r.qualityAxes?.fieldRules??null,writingRules:r.qualityAxes?.writingRules??null,totalLimit:r.qualityAxes?.totalLimit??null}}));
  const pairs=rows.filter(r=>r.method==='full').flatMap(full=>rows.filter(c=>c.taskId===full.taskId&&c.trial===full.trial&&c.method!==full.method).map(candidate=>{
    const comparable=[full,candidate].every(r=>r.status==='completed'&&r.success===true&&r.completeUsage&&!r.resumed&&r.tokens>0&&r.timeMs>0);
    const accepted=comparable&&[full,candidate].every(r=>r.quality.readability===true&&r.quality.fieldRules?.length===0&&r.quality.writingRules?.length===0&&!r.quality.totalLimit?.exceeded);
    return {taskId:full.taskId,trial:full.trial,method:candidate.method,comparable,fullyAccepted:accepted,
      tokenRatio:comparable?candidate.tokens/full.tokens:null,timeRatio:comparable?candidate.timeMs/full.timeMs:null,
      roundsDifference:comparable?candidate.rounds-full.rounds:null};
  }));
  return {schema:'episodic-study-analysis/v20',sourceSha256:createHash('sha256').update(raw).digest('hex'),version:x.version,updatedAt:x.updatedAt,
    counts:rows.reduce((a,r)=>(a[r.status]=(a[r.status]||0)+1,a),{}),rows,pairs,
    limitation:'Build plus retrieval plus execution cumulative costs, not warm-request-only savings. Functional success is not all-quality acceptance. One repetition per known task family cannot establish a universal optimum. Frozen old restore-original experiment not mixed with deletion-policy experiment.'};
}
if(process.argv[1]===import.meta.filename){
  const raw=await readFile(process.argv[2],'utf8'),x=analyzeEpisodicStudy(raw);
  if(process.argv[3])await writeFile(process.argv[3],JSON.stringify(x,null,2)+'\n',{flag:'wx'});
  console.log(JSON.stringify({updatedAt:x.updatedAt,counts:x.counts,rows:x.rows.map(({functions,bankCheckpoints,...r})=>r),pairs:x.pairs}));
}
