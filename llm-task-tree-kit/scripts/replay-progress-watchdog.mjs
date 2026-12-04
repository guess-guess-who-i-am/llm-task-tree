#!/usr/bin/env node
// Offline replay of the progress watchdog against REAL recorded IDE traces.
// Nothing is executed and no model is called: the recorded tool events are fed
// through the same classifier the executor uses, so the question answered here
// is only "would this rule have fired on real work, and when".
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { createProgressWatchdog, classifyCall } from '/Library/hyf/并行ide/llm-task-tree-macos/llm-task-tree-kit/server/worker-progress-watchdog.js';

const ARTIFACT_TOOLS = new Set(['apply_patch', 'write_file', 'edit_file', 'task_tree_write', 'task_tree_subtree', 'task_tree_session', 'task_tree_node_patch']);
// The minimal projection keeps tool name, call id, duration and failure only.
// A recorded read has no content, so two reads of the same file with the same
// duration are the only repeat signal the trace can support; it is reported but
// never treated as proof.
function eventsOf(document) {
  const pending = new Map(), rounds = [], tools = [];
  for (const record of document.records) {
    if (record.event === 'tool/started') { pending.set(record.toolCallId, record); continue; }
    if (record.event === 'tool/completed') {
      const start = pending.get(record.toolCallId); pending.delete(record.toolCallId);
      tools.push({ name: record.toolName, durationMs: record.durationMs, failed: record.failed === true,
        // The projector keeps an opaque identity for the observed content. Two
        // calls with the same identity saw the same thing; a new identity is
        // real new information. That is the strongest signal this trace keeps.
        observationIdentity: record.observationIdentity || '', round: rounds.length, started: start?.relativeMs });
      continue;
    }
    if (record.event === 'model/round-completed') rounds.push({ at: rounds.length, tokens: record.tokenUsage || null, tools: [] });
  }
  for (const tool of tools) if (rounds[tool.round]) rounds[tool.round].tools.push(tool);
  return rounds;
}

function replay(rounds, options) {
  const watchdog = createProgressWatchdog(options);
  const seenIdentity = new Set();
  const log = [];
  for (const round of rounds) {
    const entries = round.tools.map(tool => {
      const call = { function: { name: tool.name, arguments: '{}' } };
      const identity = tool.observationIdentity;
      const repeated = Boolean(identity) ? seenIdentity.has(identity) : false;
      if (identity) seenIdentity.add(identity);
      const verdict = classifyCall(call, { ok: !tool.failed }, { observationRepeated: repeated });
      return { call, result: { ok: !tool.failed }, observationRepeated: repeated, verdict };
    });
    watchdog.noteRound(entries);
    const advice = watchdog.advice();
    const verdict = watchdog.verdict();
    log.push({ round: round.at, tools: round.tools.map(tool => tool.name), snapshot: watchdog.snapshot(), advised: Boolean(advice), stalled: verdict.stalled });
  }
  return { log, verdict: watchdog.verdict() };
}

const dir = path.resolve(process.argv[2] || 'integration/fixtures');
const budget = { advisoryAfter: Number(process.argv[3] || 8), stopAfter: Number(process.argv[4] || 20) };
const files = ['trace-1.json', 'trace-2.json', 'trace-3.json'];
const report = [];
for (const file of files) {
  let document;
  try { document = JSON.parse(await readFile(path.join(dir, file), 'utf8')); }
  catch (error) { console.error(`跳过 ${file}: ${error.message}`); continue; }
  const rounds = eventsOf(document);
  const result = replay(rounds, budget);
  report.push({
    file, rounds: rounds.length,
    tools: rounds.reduce((sum, round) => sum + round.tools.length, 0),
    toolNames: [...new Set(rounds.flatMap(round => round.tools.map(tool => tool.name)))].sort(),
    adviceAtRounds: result.log.filter(entry => entry.advised).map(entry => entry.round),
    stalled: result.verdict.stalled,
    maxQuietRounds: Math.max(...result.log.map(entry => entry.snapshot.quietRounds), 0),
    maxUninformativeRounds: Math.max(...result.log.map(entry => entry.snapshot.uninformativeRounds), 0),
    maxRepeatsInQuiet: Math.max(...result.log.map(entry => entry.snapshot.repeatsInQuiet), 0),
    artifactRounds: result.verdict.artifactRounds,
    verificationRounds: result.verdict.verificationRounds,
    informationRounds: result.verdict.informationRounds,
    repeatedReads: result.verdict.repeatedReads
  });
}
console.log(JSON.stringify({ schema: 'progress-watchdog-replay/v1', budget, model: null, executed: false, report }, null, 2));
