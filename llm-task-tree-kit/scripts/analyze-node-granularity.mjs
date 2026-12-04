import {readFile,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
const sum=(values)=>values.reduce((a,b)=>a+(Number(b)||0),0);
const median=values=>{const s=[...values].sort((a,b)=>a-b);return s.length?(s[Math.floor((s.length-1)/2)]+s[Math.ceil((s.length-1)/2)])/2:null;};
export function compareGranularity(samples, design) {
  const comparisons = [];
  for (const family of design.families) {
    const baseline = samples.filter(s => s.family === family && s.requestedWorkers === 1 && s.eligible);
    const baselineMs = median(baseline.map(s => s.wallMs));
    for (const width of design.widths) {
      const plannedIds = Array.from({ length: design.repeats }, (_, repeat) => `${family}-w${width}-r${repeat}`)
        .filter(id => !(design.excludedCases || []).includes(id));
      const group = samples.filter(s => plannedIds.includes(s.id));
      const finished = group.filter(s => s.finishedAt);
      const interrupted = group.filter(s => !s.finishedAt && s.interruption);
      const valid = finished.filter(s => s.eligible);
      const time = median(valid.map(s => s.wallMs));
      const pairs = valid.flatMap(candidate => {
        const reference = baseline.find(s => s.repeat === candidate.repeat);
        return reference ? [{ repeat: candidate.repeat, baselineId: reference.id, candidateId: candidate.id,
          baselineMs: reference.wallMs, candidateMs: candidate.wallMs, speedup: reference.wallMs / candidate.wallMs }] : [];
      });
      comparisons.push({ family, width, plannedSamples: plannedIds.length, observedSamples: group.length,
        finishedSamples: finished.length, interruptedSamples: interrupted.length,
        activeSamples: group.length - finished.length - interrupted.length,
        unstartedSamples: plannedIds.length - group.length, validSamples: valid.length,
        qualifiedRate: finished.length ? valid.length / finished.length : null,
        medianMs: time, speedup: baselineMs && time ? baselineMs / time : null,
        pairedMedianSpeedup: median(pairs.map(p => p.speedup)), pairs,
        failures: finished.filter(s => !s.eligible).map(s => ({ id: s.id, status: s.status,
          reason: s.error || (s.modeMatched === false ? '实际Worker数量不符' : '质量检查未通过'),
          qualityPassed: s.quality?.passed ?? null })) });
    }
  }
  return comparisons;
}
export const summarizeTiming=t=>t?{
  startedAt:t.startedAt,
  totalMs:t.totalMs,runtimeMs:t.runtimeMs,
  hookMs:sum((t.hooks||[]).map(h=>h.durationMs)),
  startupHookMs:sum((t.hooks||[]).filter(h=>['SessionStart','UserPromptSubmit'].includes(h.event)).map(h=>h.durationMs)),
  modelMs:sum((t.rounds||[]).map(r=>r.totalMs)),
  headerMs:sum((t.rounds||[]).map(r=>r.requestMs)),
  streamMs:sum((t.rounds||[]).map(r=>r.streamMs)),
  summaryMs:sum((t.summaryRequests||[]).map(r=>r.totalMs)),
  localToolsMs:sum((t.tools||[]).filter(r=>r.toolName!=='task_tree_plan_execute').map(r=>r.durationMs)),
  delegationMs:sum((t.tools||[]).filter(r=>r.toolName==='task_tree_plan_execute').map(r=>r.durationMs)),
  rounds:t.rounds?.length||0,
  functions:{rounds:t.rounds||[],tools:t.tools||[],hooks:t.hooks||[],summaryRequests:t.summaryRequests||[],compactions:t.compactions||[]}
}:null;
export function summarizeWorkerTimeline(workers) {
  const intervals = workers.flatMap(w => {
    const start = Date.parse(w.timing?.startedAt), duration = w.timing?.totalMs;
    return Number.isFinite(start) && Number.isFinite(duration) && duration >= 0
      ? [{ taskId: w.taskId, type: w.type, role: w.role, start, end: start + duration }] : [];
  });
  if (!intervals.length) return { observedWallSpanMs: null, longestObservedBranchMs: null,
    observedActiveUnionMs: null, cumulativeAgentMs: null, peakActiveTurns: null,
    reviewStartedBeforeLastWorkerEnded: null, branches: [] };
  const first = Math.min(...intervals.map(i => i.start)), last = Math.max(...intervals.map(i => i.end));
  const branches = [...new Set(intervals.map(i => i.taskId))].map(taskId => {
    const group = intervals.filter(i => i.taskId === taskId);
    const start = Math.min(...group.map(i => i.start)), end = Math.max(...group.map(i => i.end));
    return { taskId, observedStartOffsetMs: start - first, observedEndOffsetMs: end - first, observedSpanMs: end - start };
  });
  const endpoints = intervals.filter(i => i.end > i.start).flatMap(i => [{ at: i.start, delta: 1 }, { at: i.end, delta: -1 }])
    .sort((a, b) => a.at - b.at || a.delta - b.delta);
  let active = 0, peak = 0, union = 0, previous = first;
  for (const p of endpoints) {
    if (active) union += p.at - previous;
    active += p.delta; peak = Math.max(peak, active); previous = p.at;
  }
  const implementations = intervals.filter(i => i.type === 'worker_turn_timing');
  const reviews = intervals.filter(i => i.role === 'review');
  return { observedWallSpanMs: last - first, longestObservedBranchMs: Math.max(...branches.map(b => b.observedSpanMs)),
    observedActiveUnionMs: union, cumulativeAgentMs: sum(intervals.map(i => i.end - i.start)), peakActiveTurns: peak,
    reviewStartedBeforeLastWorkerEnded: implementations.length && reviews.length
      ? Math.min(...reviews.map(i => i.start)) < Math.max(...implementations.map(i => i.end)) : null,
    branches };
}
export const summarizeParallel = run => {
  const events = run?.events || [];
  const git = run?.gitCommandTimings || events.filter(e => e.type === 'git_command_timing').map(({ at, command, args, durationMs, failed }) => ({ at, command, args, durationMs, failed }));
  const workspaceFunctions = events.filter(e => e.type === 'workspace_timing');
  const workers = events.filter(e => e.type === 'worker_turn_timing' || e.type === 'worker_integration_timing').map(e => ({ type: e.type, taskId: e.detail?.taskId || e.taskId, role: e.detail?.role || e.role, attempt: e.detail?.attempt ?? e.attempt, timing: summarizeTiming(e.detail?.timing || e.timing) }));
  return { git, workspaceFunctions, workers, timeline: summarizeWorkerTimeline(workers),
    reviewCounts: [...new Set(workers.map(w => w.taskId))].map(taskId => ({ taskId, count: workers.filter(w => w.taskId === taskId && w.role === 'review').length })) };
};
if(import.meta.url===pathToFileURL(path.resolve(process.argv[1]||'')).href){
const file=process.argv[2]||path.resolve(import.meta.dirname,'../docs/node-granularity-live.json');
const evidence=JSON.parse(await readFile(file,'utf8'));
const samples=evidence.cases.map(c=>({id:c.id,family:c.family,repeat:c.repeat,requestedWorkers:c.width,actualWorkers:c.actualWorkers||c.run?.parallel?.jobs?.length||1,status:c.run?.status||c.lastStatus||'unknown',finishedAt:c.finishedAt||null,interruption:c.interruption||null,error:c.error||c.run?.error||'',modeMatched:c.modeMatched,eligible:Boolean(c.eligible),wallMs:c.wallMs||null,quality:c.quality||null,parent:summarizeTiming(c.run?.timing),parentReviews:(c.run?.integrationTimings||[]).map(s=>({role:s.role,...summarizeTiming(s.timing)})),...summarizeParallel(c.parallelRun)}));
const comparisons=compareGranularity(samples,evidence.design);
const result={source:file,design:evidence.design,validSamples:samples.filter(s=>s.eligible).length,plannedSamples:evidence.design.families.length*evidence.design.widths.length*evidence.design.repeats-(evidence.design.excludedCases?.length||0),comparisons,samples,conclusion:samples.some(s=>s.eligible)?'仅对满足质量且有同题基线的条件计算加速；需检查重复与共载混杂':'无有效完成样本，无法判断粒度收益；不能把网关失败计为串行慢',blocked:evidence.blocked||null};
const output=process.argv[3]||path.resolve(path.dirname(file),path.basename(file,'.json')+'-analysis.json');await writeFile(output,JSON.stringify(result,null,2)+'\n');
console.log(JSON.stringify({output,validSamples:result.validSamples,comparisons,conclusion:result.conclusion}));
}
