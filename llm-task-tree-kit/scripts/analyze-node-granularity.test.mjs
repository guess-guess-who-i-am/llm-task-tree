import test from 'node:test';
import assert from 'node:assert/strict';
import {summarizeTiming, summarizeParallel, compareGranularity, summarizeWorkerTimeline} from './analyze-node-granularity.mjs';

test('timing analysis separates nested delegation, summaries and local tools, keeping exact function records',()=>{
  const timing={totalMs:1000,runtimeMs:5,rounds:[{totalMs:100,requestMs:20,streamMs:80}],
    hooks:[{event:'UserPromptSubmit',durationMs:30},{event:'PreToolUse',durationMs:2}],
    tools:[{toolName:'task_tree_plan_execute',durationMs:600},{toolName:'exec_command',durationMs:4}],
    summaryRequests:[{totalMs:200}],compactions:[{beforeTokens:50000,afterTokens:40000}]};
  const result=summarizeTiming(timing);
  assert.equal(result.delegationMs,600);
  assert.equal(result.localToolsMs,4);
  assert.equal(result.summaryMs,200);
  assert.equal(result.modelMs,100);
  assert.equal(result.headerMs,20);
  assert.equal(result.streamMs,80);
  assert.equal(result.startupHookMs,30);
  assert.equal(result.hookMs,32);
  assert.equal(result.functions.tools,timing.tools);
  assert.equal(result.functions.compactions,timing.compactions);
  assert.equal(summarizeTiming(null),null);
});

test('parallel analysis reads actual event-based Git and workspace records and counts reviews', () => {
  const run = { events: [
    { type: 'git_command_timing', at: 'now', command: 'cherry-pick', args: ['cherry-pick', 'commit'], durationMs: 12, failed: false },
    { type: 'workspace_timing', operation: 'integrate', durationMs: 20 },
    { type: 'worker_turn_timing', taskId: 'a', timing: { totalMs: 40 } },
    { type: 'worker_integration_timing', taskId: 'a', role: 'review', timing: { totalMs: 80 } },
    { type: 'worker_integration_timing', taskId: 'a', role: 'review', timing: { totalMs: 60 } }
  ] };
  const result = summarizeParallel(run);
  assert.equal(result.git.length, 1);
  assert.equal(result.git[0].durationMs, 12);
  assert.equal(result.workspaceFunctions[0].operation, 'integrate');
  assert.deepEqual(result.reviewCounts, [{ taskId: 'a', count: 2 }]);
  assert.equal(result.workers[1].role, 'review');
  assert.deepEqual(summarizeParallel(null).workers, []);
});

test('comparison preserves failures and compares speed only within a completed quality-valid repeat', () => {
  const design = { families: ['small'], widths: [1, 4, 8], repeats: 2 };
  const samples = [
    { id: 'small-w1-r0', family: 'small', repeat: 0, requestedWorkers: 1, status: 'completed', finishedAt: 'done', eligible: true, wallMs: 400 },
    { id: 'small-w4-r0', family: 'small', repeat: 0, requestedWorkers: 4, status: 'completed', finishedAt: 'done', eligible: true, wallMs: 200 },
    { id: 'small-w1-r1', family: 'small', repeat: 1, requestedWorkers: 1, status: 'failed', finishedAt: 'done', eligible: false, wallMs: 600, error: 'DeepSeek 请求超时' },
    { id: 'small-w4-r1', family: 'small', repeat: 1, requestedWorkers: 4, status: 'completed', finishedAt: 'done', eligible: true, wallMs: 100 },
    { id: 'small-w8-r0', family: 'small', repeat: 0, requestedWorkers: 8, status: 'running', eligible: false }
  ];
  const result = compareGranularity(samples, design);
  const one = result.find(r => r.width === 1), four = result.find(r => r.width === 4), eight = result.find(r => r.width === 8);
  assert.equal(one.plannedSamples, 2);
  assert.equal(one.finishedSamples, 2);
  assert.equal(one.qualifiedRate, 0.5);
  assert.deepEqual(one.failures, [{ id: 'small-w1-r1', status: 'failed', reason: 'DeepSeek 请求超时', qualityPassed: null }]);
  assert.equal(four.speedup, 400 / 150);
  assert.equal(four.pairedMedianSpeedup, 2);
  assert.deepEqual(four.pairs, [{ repeat: 0, baselineId: 'small-w1-r0', candidateId: 'small-w4-r0', baselineMs: 400, candidateMs: 200, speedup: 2 }]);
  assert.equal(eight.activeSamples, 1);
  assert.equal(eight.unstartedSamples, 1);
  assert.equal(eight.qualifiedRate, null);
  assert.equal(eight.pairedMedianSpeedup, null);
});

test('excluded conditions are not counted as planned and invalid completed outputs remain failures', () => {
  const result = compareGranularity([
    { id: 'medium-w2-r0', family: 'medium', repeat: 0, requestedWorkers: 2, status: 'completed', finishedAt: 'done', eligible: false, wallMs: 20, quality: { passed: 7 }, modeMatched: true }
  ], { families: ['medium'], widths: [1, 2], repeats: 2, excludedCases: ['medium-w2-r1'] });
  const two = result.find(r => r.width === 2);
  assert.equal(two.plannedSamples, 1);
  assert.equal(two.qualifiedRate, 0);
  assert.equal(two.medianMs, null);
  assert.equal(two.failures[0].qualityPassed, 7);
  assert.equal(two.failures[0].reason, '质量检查未通过');
});

test('shutdown records remain observations but are not active, completed failures, or speed samples',()=>{
  const result=compareGranularity([
    {id:'small-w1-r0',family:'small',repeat:0,requestedWorkers:1,eligible:true,finishedAt:'done',wallMs:100},
    {id:'small-w2-r0',family:'small',repeat:0,requestedWorkers:2,eligible:false,interruption:{reason:'user_shutdown'}},
    {id:'small-w2-r1',family:'small',repeat:1,requestedWorkers:2,eligible:false}
  ],{families:['small'],widths:[1,2],repeats:2});
  const two=result.find(c=>c.width===2);
  assert.equal(two.interruptedSamples,1);
  assert.equal(two.activeSamples,1);
  assert.equal(two.finishedSamples,0);
  assert.equal(two.unstartedSamples,0);
  assert.equal(two.pairedMedianSpeedup,null);
  assert.deepEqual(two.failures,[]);
});

test('parallel time is the longest overlapping branch, never the sum of agents', () => {
  const at = ms => new Date(ms).toISOString();
  const workers = ['a', 'b'].flatMap(taskId => [
    { type: 'worker_turn_timing', taskId, timing: { startedAt: at(0), totalMs: 1000 } },
    { type: 'worker_integration_timing', taskId, role: 'review', timing: { startedAt: at(1000), totalMs: 200 } }
  ]);
  const result = summarizeWorkerTimeline(workers);
  assert.equal(result.longestObservedBranchMs, 1200);
  assert.equal(result.observedWallSpanMs, 1200);
  assert.equal(result.observedActiveUnionMs, 1200);
  assert.equal(result.cumulativeAgentMs, 2400);
  assert.equal(result.peakActiveTurns, 2);
});

test('timeline detects review beginning before the slowest worker has finished', () => {
  const at = ms => new Date(ms).toISOString();
  const result = summarizeWorkerTimeline([
    { type: 'worker_turn_timing', taskId: 'fast', timing: { startedAt: at(0), totalMs: 1000 } },
    { type: 'worker_turn_timing', taskId: 'slow', timing: { startedAt: at(0), totalMs: 2000 } },
    { type: 'worker_integration_timing', taskId: 'fast', role: 'review', timing: { startedAt: at(1000), totalMs: 200 } },
    { type: 'worker_integration_timing', taskId: 'slow', role: 'review', timing: { startedAt: at(2000), totalMs: 200 } }
  ]);
  assert.equal(result.reviewStartedBeforeLastWorkerEnded, true);
  assert.equal(result.longestObservedBranchMs, 2200);
  assert.equal(result.observedWallSpanMs, 2200);
  assert.equal(summarizeWorkerTimeline([]).observedWallSpanMs, null);
});
