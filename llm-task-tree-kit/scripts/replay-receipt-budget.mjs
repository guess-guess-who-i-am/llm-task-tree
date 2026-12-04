#!/usr/bin/env node
// Measures the receipt-budget effect on REAL recorded tool traffic.
//
// The traces keep no tool bodies, only their durations and identities, so this
// cannot report a real token saving. What it CAN do honestly is replay the real
// sequence of tool calls and compute how many of them would ever be eligible
// for elision at each round — i.e. whether the rule fires at all on real work,
// and how deep the retained window reaches relative to actual tool volume.
import { readFile } from 'node:fs/promises';
import path from 'node:path';

const dir = path.resolve(process.argv[2] || 'integration/fixtures');
const keepRecent = Number(process.argv[3] || 24);

function roundsOf(document) {
  const rounds = [];
  for (const record of document.records) {
    if (record.event === 'model/round-completed') rounds.push([]);
    else if (record.event === 'tool/completed' && rounds.length) rounds.at(-1).push(record.toolName);
  }
  return rounds;
}

const report = [];
for (const file of ['trace-1.json', 'trace-2.json', 'trace-3.json']) {
  let document;
  try { document = JSON.parse(await readFile(path.join(dir, file), 'utf8')); }
  catch { continue; }
  const rounds = roundsOf(document);
  let produced = 0;
  const perRound = [];
  for (const [index, tools] of rounds.entries()) {
    produced += tools.length;
    const eligible = Math.max(0, produced - keepRecent);
    perRound.push({ round: index, produced, eligible, tools: tools.length });
  }
  const maxEligible = Math.max(0, ...perRound.map(entry => entry.eligible));
  const last = perRound.at(-1) || {};
  report.push({
    file,
    toolCalls: produced,
    rounds: rounds.length,
    keepRecent,
    maxEligibleReceipts: maxEligible,
    eligibleAtLastRound: last.eligible || 0,
    // Share of tool calls that would ever be inside the elidable window.
    elidableShare: produced ? Number((maxEligible / produced).toFixed(3)) : 0,
    firstElisionRound: perRound.find(entry => entry.eligible > 0)?.round ?? null
  });
}

console.log(JSON.stringify({
  schema: 'receipt-budget-replay/v1',
  executed: false,
  note: '真实轨迹不含回执正文，本报告只证明规则在真实调用量上会触发及触发深度，不声称实际token节省。',
  report
}, null, 2));
