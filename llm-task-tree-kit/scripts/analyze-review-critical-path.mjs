// Replay saved synthetic runs only; never starts an Agent or touches a project.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile,writeFile} from 'node:fs/promises';
import path from 'node:path';

const sources=[
  'docs/parallel-adoption-isolated-v4-same_file-2026-10-19T09-50-57-016Z.json',
  'docs/parallel-adoption-isolated-v4-code-2026-10-19T09-50-57-015Z.json',
  'docs/parallel-adoption-isolated-final-document-2026-10-19T09-32-34-508Z.json'
];
const sum=(rows,key)=>rows.reduce((total,item)=>total+(Number(item[key])||0),0);
const pct=(a,b)=>b?100*a/b:0;
const output=[];
for(const source of sources){
  const raw=await readFile(source,'utf8');
  const report=JSON.parse(raw);
  for(const item of report.cases){
    const workers=(item.jobs||[]).map(job=>({
      taskId:job.taskId,status:job.status,workEstimate:job.workEstimate,
      startedAt:job.startedAt,finishedAt:job.finishedAt,
      wallMs:Date.parse(job.finishedAt)-Date.parse(job.startedAt)
    }));
    assert(workers.every(w=>Number.isFinite(w.wallMs)&&w.wallMs>=0));
    const firstStart=Math.min(...workers.map(w=>Date.parse(w.startedAt)));
    const finishes=workers.map(w=>Date.parse(w.finishedAt)).sort((a,b)=>a-b);
    const criticalMs=finishes.at(-1)-firstStart;
    const workerWorkMs=sum(workers,'wallMs');
    const reviewEntry=item.turnTimings.find(turn=>turn.role==='integration-review');
    assert(reviewEntry,'Expected exactly one final review trace');
    assert.equal(item.turnTimings.filter(turn=>turn.role==='integration-review').length,1);
    const timing=reviewEntry.timing;
    const rounds=timing.rounds||[];
    const summaries=timing.summaryRequests||[];
    const purposes=[...new Set(summaries.map(s=>s.purpose))];
    const completed=(timing.compactions||[]).filter(c=>Number.isFinite(c.durationMs));
    const review={
      sessionCount:1,wallMs:timing.totalMs,shareOfRunPct:pct(timing.totalMs,item.wallMs),
      modelRounds:rounds.length,failedModelRounds:rounds.filter(r=>r.errorCode).length,
      modelWallSumMs:sum(rounds,'totalMs'),modelHeadersSumMs:sum(rounds,'requestMs'),
      modelStreamSumMs:sum(rounds,'streamMs'),toolCalls:timing.tools.length,
      toolExecuteSumMs:sum(timing.tools,'executeMs'),toolDurationSumMs:sum(timing.tools,'durationMs'),
      hookSumMs:sum(timing.hooks||[],'durationMs'),
      summaryRequests:summaries.length,summaryWallSumMs:sum(summaries,'totalMs'),
      summaryByPurpose:purposes.map(purpose=>({purpose,
        requests:summaries.filter(s=>s.purpose===purpose).length,
        wallSumMs:sum(summaries.filter(s=>s.purpose===purpose),'totalMs')})),
      completedCompactions:completed.length,compactionWallSumMs:sum(completed,'durationMs'),
      lastRound:rounds.at(-1)&&{round:rounds.at(-1).round,
        totalMs:rounds.at(-1).totalMs,errorCode:rounds.at(-1).errorCode}
    };
    const workerTraces=item.turnTimings.filter(t=>t.role.endsWith('-worker')).map(({role,timing:t})=>({
      role,wallMs:t.totalMs,modelRounds:t.rounds.length,modelWallSumMs:sum(t.rounds,'totalMs'),
      toolCalls:t.tools.length,toolExecuteSumMs:sum(t.tools,'executeMs'),
      hookSumMs:sum(t.hooks||[],'durationMs'),summaryRequests:t.summaryRequests?.length||0,
      summaryWallSumMs:sum(t.summaryRequests||[],'totalMs')
    }));
    output.push({source,sourceSha256:createHash('sha256').update(raw).digest('hex'),
      caseId:item.id,status:item.status,deliveryAssertion:item.quality,
      wallMs:item.wallMs,reportedTokens:item.tokens,firstSplitMs:item.firstSplitMs,
      workers,workerTraces,review,
      scheduling:{firstStart:new Date(firstStart).toISOString(),criticalMs,
        launchSpreadMs:Math.max(...workers.map(w=>Date.parse(w.startedAt)))-firstStart,
        workerWorkMs,effectiveConcurrency:workerWorkMs/criticalMs,
        slotUtilizationPct:pct(workerWorkMs,workers.length*criticalMs),
        aloneTailMs:finishes.at(-1)-finishes.at(-2),
        aloneTailSharePct:pct(finishes.at(-1)-finishes.at(-2),criticalMs)},
      arithmeticBoundsNotBenchmarks:{
        zeroCostAllWorkersMaxRunReductionPct:pct(criticalMs,item.wallMs),
        splitLongestInTwoIgnoringAllCostsMaxSavedMs:Math.max(0,
          Math.max(...workers.map(w=>w.wallMs))-
          Math.max(Math.max(...workers.map(w=>w.wallMs))/2,
            ...workers.map(w=>w.wallMs).sort((a,b)=>b-a).slice(1))),
        instantaneousToolsMaxReviewReductionPct:pct(review.toolExecuteSumMs,review.wallMs)
      }
    });
  }
}
const same=output[0];
assert.equal(same.status,'failed');
assert.equal(same.review.modelRounds,73);
assert.equal(same.review.summaryRequests,37);
assert.equal(same.review.lastRound.errorCode,'MODEL_HEADERS_TIMEOUT');
assert.equal(same.review.toolExecuteSumMs,2569);
assert.equal(same.review.toolDurationSumMs,2904);
assert(same.scheduling.slotUtilizationPct>40&&same.scheduling.slotUtilizationPct<42);
assert(same.review.shareOfRunPct>72&&same.review.shareOfRunPct<74);
const result={createdAt:new Date().toISOString(),scope:'Read-only replay of three existing isolated synthetic runs',
  limitations:[
    'Not new model trials and not a measured speedup of a proposed review architecture.',
    'Worker wall time uses the critical path, not the sum of concurrent sessions.',
    'Nested timing totals can overlap; do not stack model, summary, compaction and Hook sums as disjoint phases.',
    'Reported tokens exclude any unreported failed or overlapping requests.',
    'Ideal arithmetic bounds assume unchanged quality/work and zero decomposition overhead; neither is established.',
    'A failed final review is not accepted delivery, even when its candidate remains on disk.'
  ],cases:output};
await writeFile('docs/review-critical-path-20261019/metrics.json',JSON.stringify(result,null,2)+'\n');
// Select only ordinary tool receipts from the synthetic fixture. In particular,
// never serialize item/updated, model narration, hidden reasoning or full logs.
const original=JSON.parse(await readFile(sources[0],'utf8'));
const ledgerPath=path.join(original.root,'.task-tree-runs/356e42e5-4dc1-4fa4-ab4a-cd19a3c180c7.json');
const ledgerRaw=await readFile(ledgerPath,'utf8');
const ledger=JSON.parse(ledgerRaw);
const events=ledger.events.filter(e=>e.type==='final_review_progress').map(e=>e.notification);
const starts=new Map(events.filter(e=>e?.method==='tool/started')
  .map(e=>[e.params.toolCallId,e.params]));
const toolAudit=events.filter(e=>e?.method==='tool/completed').map(({params:p})=>{
  const args=starts.get(p.toolCallId)?.arguments;
  const command=typeof args?.cmd==='string'?args.cmd:typeof args?.command==='string'?args.command:'';
  const stdout=typeof p.result?.stdout==='string'?p.result.stdout:'';
  return {round:p.timing?.round,toolName:p.toolName,toolCallId:p.toolCallId,
    durationMs:p.durationMs,resultBytes:Buffer.byteLength(JSON.stringify(p.result)),
    ...(command?{commandBytes:Buffer.byteLength(command),commandSha256:createHash('sha256').update(command).digest('hex')}:{}),
    ...(p.result?.path?{path:p.result.path,contentBytes:Buffer.byteLength(p.result.content||'')}:{}),
    selectedExactOutputLines:stdout.split('\n').filter(line=>
      /^(?:bytes\s+\d|han(?:zi)?\s+\d|H[1-4](?:\s|:)|TODO\s+\d|assemble equal:|.*exact-prefix-match:)/.test(line))
  };
});
assert.equal(toolAudit.filter(t=>t.round>=29).length,44);
assert(toolAudit.some(t=>t.round===29&&t.selectedExactOutputLines.includes('assemble equal: True')));
await writeFile('docs/review-critical-path-20261019/tool-audit.json',JSON.stringify({
  source:ledgerPath,sourceSha256:createHash('sha256').update(ledgerRaw).digest('hex'),
  scope:'Selected tool metadata and exact structural output lines from the isolated synthetic run only; no item/updated or hidden reasoning.',
  limitation:'Command digests identify the original trace; inferring business writes still requires its actual commands, not tool names alone.',
  afterRound28ToolCount:44,tools:toolAudit
},null,2)+'\n');
console.log(JSON.stringify(output.map(c=>({source:c.source,status:c.status,
  wallMs:c.wallMs,workerMs:c.workers.map(w=>w.wallMs),scheduling:c.scheduling,review:c.review})),null,2));
