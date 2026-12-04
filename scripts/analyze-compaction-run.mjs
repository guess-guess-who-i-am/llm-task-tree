import {readFile,writeFile} from 'node:fs/promises';

// Analyze existing records, never rerun tools or copy conversations into reports.
const [source,output]=process.argv.slice(2);
if(!source||!output)throw new Error('用法：node analyze-compaction-run.mjs 运行记录 输出JSON');
const run=JSON.parse(await readFile(source,'utf8'));
const start=Date.parse(run.createdAt),end=Date.parse(run.finishedAt||run.updatedAt);
const intervals=[],completedIntervals=[],pending=new Map(),counts={started:0,completed:0,retrying:0};
const eventName=e=>e.method||e.type;
for(const e of run.events||[]){
  const name=eventName(e),at=Date.parse(e.at);
  if(name==='context/compaction-started'){
    counts.started++;if(!pending.has(e.taskId))pending.set(e.taskId,at);
  }
  if(name==='context/compaction-retrying')counts.retrying++;
  if(name==='context/compaction-completed'){
    counts.completed++;
    if(Number.isFinite(e.durationMs))completedIntervals.push([at-e.durationMs,at]);
    intervals.push([pending.get(e.taskId)??at-(e.durationMs||0),at]);pending.delete(e.taskId);
  }
}
for(const at of pending.values())intervals.push([at,end]);
const unionOf=spans=>{
const union=[];
for(const [from,to] of spans.sort((a,b)=>a[0]-b[0])){
  const a=Math.max(start,from),b=Math.min(end,to);if(a>b)continue;
  if(union.length&&a<=union.at(-1)[1])union.at(-1)[1]=Math.max(union.at(-1)[1],b);
  else union.push([a,b]);
}
return union.reduce((n,[a,b])=>n+b-a,0);
};
const grouped=list=>list.reduce((d,k)=>(d[k]=(d[k]||0)+1,d),{});
const jobs=(run.events||[]).filter(e=>e.type==='worker_turn_timing').map(e=>{
  const t=e.timing,s=t.summaryRequests||[],r=t.rounds||[];
  return {taskId:e.taskId,totalMs:t.totalMs,rounds:r.length,summaryRequests:s.length,
    summaryMs:s.reduce((n,x)=>n+(x.totalMs||0),0),summaryRequestMs:s.reduce((n,x)=>n+(x.requestMs||0),0),
    summaryStreamMs:s.reduce((n,x)=>n+(x.streamMs||0),0),purposes:grouped(s.map(x=>x.purpose)),
    retries:grouped((t.compactions||[]).filter(x=>x.phase==='retrying').map(x=>x.reason)),
    accounting:grouped(r.map(x=>x.contextInput?.basis||'unknown')),
    summaryUsage:{inputTokens:s.reduce((n,x)=>n+(x.tokenUsage?.inputTokens||0),0),
      outputTokens:s.reduce((n,x)=>n+(x.tokenUsage?.outputTokens||0),0)},
    failedSummaries:grouped(s.filter(x=>x.status!=='completed').map(x=>x.errorCode||x.status)),
    contextBudget:t.contextBudget};
});
const unionMs=unionOf(completedIntervals),includingUnfinishedMs=unionOf(intervals);
const report={runId:run.id,status:run.status,startedAt:run.createdAt,finishedAt:run.finishedAt,
  wallMs:end-start,compactionWallMs:unionMs,compactionWallFraction:unionMs/(end-start),events:counts,
  compactionIncludingUnfinishedWallMs:includingUnfinishedMs,
  jobs,summaryRequestCount:jobs.reduce((n,j)=>n+j.summaryRequests,0),
  limitations:['压缩墙钟区间取已完成请求报告时长的并集；包含未完成区间的估计单列，不相加并行Worker耗时。',
    '每个Worker的请求、流耗时是各子请求累计值；不能直接当成整轮墙钟耗时。',
    '这是原运行的诊断；不能用离线推算代替修复后的完整业务验收。']};
await writeFile(output,JSON.stringify(report,null,2)+'\n');
console.log(JSON.stringify({output,wallMinutes:report.wallMs/60000,compactionMinutes:unionMs/60000,
  compactionFraction:report.compactionWallFraction,summaryRequestCount:report.summaryRequestCount}));
