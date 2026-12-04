import { readFile,writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
export function analyzeRepairStudy(raw) {
  const x=JSON.parse(raw);
  if(x.schema!=='tree-dialogue-continuation/v18')throw Error('V18_REQUIRED');
  const rows=x.rows.map(r=>({taskId:r.taskId,method:r.method,trial:r.trial,status:r.status,state:r.state,
    error:r.error,failureKind:r.failureKind,success:r.qualityAxes?.functionalSuccess??null,
    readability:r.qualityAxes?.readability??null,fieldRules:r.qualityAxes?.fieldRules??null,
    totalLimit:r.qualityAxes?.totalLimit??null,
    testCountEvidence:r.qualityAxes?.testCountProvenance??null,
    writingRules:r.qualityAxes?.writingRules??null,
    rounds:r.calls.reduce((n,c)=>n+(c.timing?.rounds?.length||0),0),
    milliseconds:r.totalMs??null,tokens:r.reportedTokens??null,completeUsage:r.tokenUsageComplete===true,
    resumed:!!r.resumeAttempts.length,recalls:r.memoryReads.length,
    stages:r.stageAudits.map(a=>({stage:a.stage,contractValid:a.verification.contractValid,dynamicConfig:a.verification.dynamicConfig,
      reportedTestCountSupported:a.evidence.supported??null})),
    functions:r.functionTimings??[]
  }));
  const pairs=rows.filter(r=>r.method==='full').map(full=>{
    const candidate=rows.find(r=>r.taskId===full.taskId&&r.trial===full.trial&&r.method==='user-anchors');
    const comparable=!!candidate&&[full,candidate].every(r=>r.status==='completed'&&r.success===true&&r.completeUsage&&!r.resumed&&r.tokens>0&&r.milliseconds>0);
    const accepted=!!candidate&&[full,candidate].every(r=>r.readability===true&&r.fieldRules?.length===0&&r.writingRules?.length===0&&r.totalLimit?.exceeded===false);
    return{taskId:full.taskId,trial:full.trial,comparable,fullyAcceptedPair:comparable&&accepted,
      tokenRatio:comparable?candidate.tokens/full.tokens:null,timeRatio:comparable?candidate.milliseconds/full.milliseconds:null,
      roundsDifference:comparable?candidate.rounds-full.rounds:null};
  });
  return{schema:'tree-dialogue-repair-analysis/v1',sourceSha256:createHash('sha256').update(raw).digest('hex'),sourceVersion:x.version,
    updatedAt:x.updatedAt,counts:rows.reduce((a,r)=>(a[r.status]=(a[r.status]||0)+1,a),{}),rows,pairs,
    conclusion:'Only fresh, fully observed, executable-contract-correct pairs can compare cost. Readability and semantic deduplication remain separate unverified axes; no universal winner or paper reproduction claim.'};
}
if(process.argv[1]===import.meta.filename){
  const raw=await readFile(process.argv[2],'utf8'),result=analyzeRepairStudy(raw);
  if(process.argv[3]){
    if(path.resolve(process.argv[2])===path.resolve(process.argv[3]))throw Error('NO_SOURCE_OVERWRITE');
    await writeFile(process.argv[3],JSON.stringify(result,null,2)+'\n',{flag:'wx'});
  }
  console.log(JSON.stringify({updatedAt:result.updatedAt,counts:result.counts,pairs:result.pairs}));
}
