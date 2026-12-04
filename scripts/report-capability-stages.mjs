import {readFile,writeFile} from 'node:fs/promises';
import {accountParallelTokens} from './parallel-token-accounting.mjs';
const file=process.argv[2];
const data=JSON.parse(await readFile(file,'utf8'));
const sum=xs=>xs.reduce((n,x)=>n+(Number(x)||0),0);
function turn(t={}) {
  return {totalMs:t.totalMs??null,runtimeMs:t.runtimeMs??null,
    modelMs:sum((t.rounds||[]).map(x=>x.totalMs)),headerMs:sum((t.rounds||[]).map(x=>x.requestMs)),
    streamMs:sum((t.rounds||[]).map(x=>x.streamMs)),hookCumulativeMs:sum((t.hooks||[]).map(x=>x.durationMs)),
    toolCumulativeMs:sum((t.tools||[]).map(x=>x.durationMs)),rounds:(t.rounds||[]).length,
    reasoningChars:sum((t.rounds||[]).map(x=>x.reasoningChars)),formatRecoveries:t.formatRecoveries?.length||0,
    compactions:t.compactions||[],modelRounds:(t.rounds||[]).map(x=>({round:x.round,model:x.model,
      totalMs:x.totalMs,requestMs:x.requestMs,streamMs:x.streamMs,toolCalls:x.toolCalls,finishReason:x.finishReason,
      inputTokens:x.tokenUsage?.inputTokens,outputTokens:x.tokenUsage?.outputTokens,reasoningChars:x.reasoningChars})),
    tools:(t.tools||[]).map(x=>({name:x.toolName,executeMs:x.executeMs,preHookMs:x.preHookMs,postHookMs:x.postHookMs}))};
}
const result={schema:'capability-stages/v1',createdAt:new Date().toISOString(),sourceUnchanged:data.sourceUnchanged??null,
  limitation:'Node wall time is authoritative. Per-role cumulative time is diagnostic only; concurrent hooks, tools, workers and reviews must not be summed into node time.',
  cases:data.cases.map(c=>{
    const events=c.parallelRun?.events||[];
    const finalTimings=events.filter(e=>e.type==='final_review_timing').map(e=>e.detail||e);
    const integrationTimings=[...(c.run?.integrationTimings||[]),...finalTimings];
    return {id:c.id,status:c.status,wallMs:c.wallMs??null,actualWorkers:c.actualWorkers??null,
      delivered:c.status==='completed'&&c.quality?.ok===true,modelMatched:c.modelMatched??null,
      tokens:accountParallelTokens(c.run,c.parallelRun),parent:turn(c.run?.timing),timeline:c.timeline??null,
      workers:events.filter(e=>e.type==='worker_turn_timing').map(e=>({taskId:e.taskId,...turn(e.timing)})),
      branchChecks:events.filter(e=>e.type==='worker_integration_timing'&&e.role==='review').map(e=>({taskId:e.taskId,attempt:e.attempt,status:e.status,...turn(e.timing)})),
      parentChecks:integrationTimings.filter(e=>e.role==='review').map(e=>({attempt:e.attempt,status:e.status,...turn(e.timing)})),
      branchFailures:(c.parallelRun?.jobs||[]).filter(j=>j.status==='failed').map(j=>({taskId:j.taskId,error:j.error})),
      parentCheckScope:integrationTimings.filter(e=>e.role==='review-scope'),
      integrationFunctions:integrationTimings.filter(e=>e.role==='review-stage').map(e=>({operation:e.operation,durationMs:e.durationMs})),
      error:c.run?.error||c.error||''};
  })};
await writeFile(file.replace(/\.json$/,'.stages.json'),JSON.stringify(result,null,2)+'\n');
console.log(JSON.stringify({cases:result.cases.length,ended:result.cases.filter(c=>c.status!=='running').length,
  formatRecoveries:sum(result.cases.flatMap(c=>[c.parent,...c.workers,...c.branchChecks,...c.parentChecks]).map(t=>t.formatRecoveries))}));
