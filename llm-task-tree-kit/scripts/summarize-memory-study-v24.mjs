// Read-only snapshots; no historical score mutation and no speed claim from estimates.
import {readFile,writeFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
export function summarizeMemoryStudy(raw){
  const x=JSON.parse(raw);if(!['tree-dialogue-continuation/v20','tree-dialogue-continuation/v22'].includes(x.schema))throw Error('UNKNOWN_STUDY');
  const rows=x.rows.map(r=>{
    const work=r.calls||[],build=r.selectorCalls||[];
    const rounds=[...work,...build].flatMap(c=>c.timing?.rounds||[]);
    const ready=r.status==='completed'&&r.state===3&&r.qualityAxes?.functionalSuccess===true&&r.tokenUsageComplete===true&&!r.resumeAttempts?.length;
    const stages=work.map(c=>({stage:c.stage,status:c.status,modelMs:c.timing?.totalMs,rounds:c.timing?.rounds?.length||0,
      tokens:(c.timing?.rounds||[]).reduce((a,b)=>a+(b.tokenUsage?.totalTokens||0),0),
      firstRoundInputTokens:c.timing?.rounds?.[0]?.tokenUsage?.inputTokens,
      firstRoundRequestBytes:c.timing?.rounds?.[0]?.requestBytes,
      requestMs:(c.timing?.rounds||[]).reduce((a,b)=>a+(b.requestMs||0),0),streamMs:(c.timing?.rounds||[]).reduce((a,b)=>a+(b.streamMs||0),0)}));
    return {task:r.taskId,method:r.method,trial:r.trial,status:r.status,state:r.state,error:r.error,readyFunctionalPair:ready,
      timeMs:r.totalMs??null,tokens:r.reportedTokens??null,usageComplete:r.tokenUsageComplete===true,
      runningObservedMs:r.status==='running'?r.sessionObservedMs:null,workRounds:stages.reduce((n,s)=>n+s.rounds,0),stages,
      build:build.map(c=>({stage:c.stage,status:c.status,modelMs:c.timing?.totalMs,tokens:(c.timing?.rounds||[]).reduce((a,b)=>a+(b.tokenUsage?.totalTokens||0),0)})),
      localFunctions:r.functionTimings||[],projection:(r.checkpoints||[]).map(c=>({stage:c.stage,actualMessages:c.projection.length,actualBytes:Buffer.byteLength(JSON.stringify(c.projection)),archiveBytes:Buffer.byteLength(JSON.stringify(c.archive)),estimatedContextTokens:c.projectionEstimatedTokens,estimatedFullContextTokens:c.fullEstimatedTokens})),
      toolCounts:(r.toolEvents||[]).filter(e=>e.method==='tool/started').reduce((a,e)=>(a[e.params?.toolName]=(a[e.params?.toolName]||0)+1,a),{}),
      noChangeTreeWrites:(r.writes||[]).filter(w=>w.name==='task_tree_write'&&Array.isArray(w.changes)&&w.changes.length===0).length,
      memoryReads:r.memoryReads?.length||0,
      quality:{readability:r.qualityAxes?.readability??null,deduplication:r.qualityAxes?.semanticDeduplication??null,fieldViolations:r.qualityAxes?.fieldRules??null,writingViolations:r.qualityAxes?.writingRules??null,totalLimit:r.qualityAxes?.totalLimit??null},
      models:[...new Set(rounds.map(r=>r.model))]};
  });
  const pairs=rows.filter(r=>r.method==='full').flatMap(a=>rows.filter(b=>b.task===a.task&&b.trial===a.trial&&b.method!=='full').map(b=>{
    const ok=a.readyFunctionalPair&&b.readyFunctionalPair&&a.tokens>0&&a.timeMs>0&&b.tokens>0&&b.timeMs>0;
    return{task:a.task,method:b.method,comparable:ok,tokenReduction:ok?1-b.tokens/a.tokens:null,timeReduction:ok?1-b.timeMs/a.timeMs:null,
      allQualityAccepted:ok&&[a,b].every(r=>r.quality.readability===true&&r.quality.deduplication===true&&r.quality.fieldViolations?.length===0&&r.quality.writingViolations?.length===0&&r.quality.totalLimit?.exceeded===false)};
  }));
  return{schema:'memory-study-snapshot/v24',sourceSchema:x.schema,sourceSha256:createHash('sha256').update(raw).digest('hex'),sourceVersion:x.version,sourceUpdatedAt:x.updatedAt,
    counts:rows.reduce((a,r)=>(a[r.status]=(a[r.status]||0)+1,a),{}),rows,pairs,
    boundary:'Costs include all recorded build and execution calls. Estimates and running time are not completed costs. Qualitative audit stays a separate bound source. Concurrent function durations must not be summed as wall time. Known development families and one repetition do not establish an optimum or universal noninferiority.'};
}
if(process.argv[1]===import.meta.filename){const x=summarizeMemoryStudy(await readFile(process.argv[2],'utf8'));if(process.argv[3])await writeFile(process.argv[3],JSON.stringify(x,null,2)+'\n',{flag:'wx'});console.log(JSON.stringify({counts:x.counts,pairs:x.pairs,rows:x.rows.map(({localFunctions,projection,...r})=>r)}));}
