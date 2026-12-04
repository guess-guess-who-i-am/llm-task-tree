import { readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { startDeepSeekTurn } from '../server/deepseek-run.js';
import { localNetworkEnvironment } from '../server/network-environment.js';

// Public-data pilot, NOT reproduction of A-Mem or the full LoCoMo benchmark.
// Oracle sessions are selected using evidence IDs, never answer-bearing turns.
// No answer, category or evidence annotations are exposed to the model.
if (!process.argv.includes('--network-ready')) {
  const child = spawn(process.execPath, [import.meta.filename, ...process.argv.slice(2), '--network-ready'], {
    env: await localNetworkEnvironment(), stdio: 'inherit'
  });
  process.exitCode = await new Promise(resolve => child.once('close', resolve));
} else {
  const input = process.argv.find(a => a.startsWith('--data='))?.slice(7) || '/tmp/ide-context-locomo10.json';
  const output = new URL('../docs/agent-context-research/locomo-handoff-pilot.json', import.meta.url);
  const raw = await readFile(input, 'utf8'), data = JSON.parse(raw);
  const datasetHash = createHash('sha256').update(raw).digest('hex');
  let report;
  try { report = JSON.parse(await readFile(output, 'utf8')); } catch { /* fresh experiment */ }
  if (report && report.datasetHash !== datasetHash) throw new Error('Dataset changed; refusing to reuse unrelated results');
  report ||= { schema: 'handoff-pilot/v1', datasetHash, source: 'https://github.com/WujiangXu/A-mem/blob/main/data/locomo10.json',
    scope: '12 deterministic oracle-session questions; three engineering memory strategies; not original paper reproduction', rows: [] };
  let queue = Promise.resolve();
  const persist = () => { const snapshot = JSON.stringify(report, null, 2) + '\n'; queue = queue.then(() => writeFile(output, snapshot)); return queue; };
  const cases = [];
  for (let sample = 0; sample < 4; sample++) {
    for (const category of [1, 2, 4]) {
      const qa = data[sample].qa.find(q => q.category === category && q.evidence?.length);
      if (!qa) continue;
      const sessions = [...new Set(qa.evidence.map(id => Number(id.match(/^D(\d+):/)?.[1])))].sort((a, b) => a - b);
      const dialogue = sessions.flatMap(n => [{ role: 'user', content: `Session date: ${data[sample].conversation[`session_${n}_date_time`]}` },
        ...data[sample].conversation[`session_${n}`].map(t => ({ role: 'user', content: `${t.speaker}: ${t.text}` }))]);
      cases.push({ id: `${data[sample].sample_id}:${category}`, qa, dialogue });
    }
  }
  const modelCall = async messages => {
    const result = await startDeepSeekTurn({ cwd: process.cwd(), waitForCompletion: true, messages,
      environment: { MODEL_AGENT_MAIN_FALLBACK_MODELS: '' },
      runtimeFactory: async () => ({ systemPrompt: 'Follow the requested task. No tools.', tools: [], skillCount: 0,
        hookSources: [], hooks: async () => ({ blocked: false, context: '' }) }) });
    if (result.status !== 'completed') throw new Error(result.error?.message || result.status);
    return { text: result.output, timing: result.timing };
  };
  const normalized = s => String(s).toLowerCase().replace(/\b(a|an|the)\b/g, ' ').replace(/[^\p{L}\p{N}\s]/gu, '').replace(/\s+/g, ' ').trim();
  const score = (prediction, answer) => {
    const p = normalized(prediction).split(' ').filter(Boolean), a = normalized(answer).split(' ').filter(Boolean);
    const counts = new Map(); for (const t of a) counts.set(t, (counts.get(t) || 0) + 1);
    let overlap = 0; for (const t of p) if (counts.get(t)) { overlap++; counts.set(t, counts.get(t) - 1); }
    return { exact: normalized(prediction) === normalized(answer), tokenF1: p.length + a.length ? 2 * overlap / (p.length + a.length) : 1 };
  };
  const summaryPrompt = 'Update a compact memory for conversation continuation. Retain specific facts, dates, names, user corrections, constraints and unresolved items. Inherit still-valid old memory, replace superseded facts using the later statements. Do not guess. Return only the updated memory.';
  await Promise.all(cases.flatMap(item => ['full-history', 'resummarize-prefix', 'incremental-handoff'].map(async strategy => {
    if (report.rows.some(r => r.id === item.id && r.strategy === strategy && r.status === 'completed')) return;
    const row = { id: item.id, strategy, question: item.qa.question, expected: item.qa.answer, status: 'running', calls: [], startedAt: new Date().toISOString() };
    const old = report.rows.findIndex(r => r.id === row.id && r.strategy === strategy);
    if (old >= 0) report.rows[old] = row; else report.rows.push(row);
    await persist();
    const started = Date.now();
    try {
      let memory = '', inputMessages = item.dialogue;
      const cut1 = Math.max(1, Math.floor(item.dialogue.length / 3)), cut2 = Math.max(cut1 + 1, Math.floor(item.dialogue.length * 2 / 3));
      if (strategy !== 'full-history') {
        let previousCut = 0;
        for (const cut of [cut1, cut2]) {
          const delta = strategy === 'incremental-handoff' ? item.dialogue.slice(previousCut, cut) : item.dialogue.slice(0, cut);
          const call = await modelCall([{ role: 'system', content: summaryPrompt },
            { role: 'user', content: `${strategy === 'incremental-handoff' && memory ? `Previous memory:\n${memory}\n\n` : ''}New dialogue:\n${JSON.stringify(delta)}` }]);
          memory = call.text; row.calls.push({ stage: 'summary', timing: call.timing }); previousCut = cut;
        }
        inputMessages = [{ role: 'assistant', content: `Derived conversation memory:\n${memory}` }, ...item.dialogue.slice(cut2)];
      }
      const answer = await modelCall([{ role: 'system', content: 'Answer the question using the conversation only. Return a short answer, no explanation. If not known say unknown.' },
        ...inputMessages, { role: 'user', content: item.qa.question }]);
      row.prediction = answer.text; row.calls.push({ stage: 'answer', timing: answer.timing });
      Object.assign(row, score(answer.text, item.qa.answer), { status: 'completed' });
    } catch (error) { row.status = 'failed'; row.error = error.message; }
    row.totalMs = Date.now() - started; await persist();
    console.log(JSON.stringify({ id: row.id, strategy, status: row.status, totalMs: row.totalMs, tokenF1: row.tokenF1, error: row.error }));
  })));
  report.completedAt = new Date().toISOString(); await persist();
  console.log(JSON.stringify({ completed: report.rows.filter(r => r.status === 'completed').length, failed: report.rows.filter(r => r.status === 'failed').length }));
}
