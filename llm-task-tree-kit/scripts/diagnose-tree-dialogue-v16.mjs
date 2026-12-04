// Additive, read-only case study. Never changes frozen runners or old scores.
import { readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

const sha = text => createHash('sha256').update(text).digest('hex');
const source = process.argv[2];
if (!source) throw Error('Provide saved v16 study JSON');
const raw = await readFile(source, 'utf8'), study = JSON.parse(raw);
if (study.schema !== 'tree-dialogue-continuation/v16') throw Error('Wrong study');
const probes = [
  { name: 'missing-after-known-incomplete', tasks: [{ id: 'a', deps: [] }, { id: 'x', deps: ['a', 'missing'] }], done: [], error: true },
  { name: 'missing-before-known-incomplete', tasks: [{ id: 'a', deps: [] }, { id: 'x', deps: ['missing', 'a'] }], done: [], error: true },
  { name: 'known-incomplete-only', tasks: [{ id: 'a', deps: [] }, { id: 'x', deps: ['a'] }], done: [], expected: ['a'] },
  { name: 'external-done-is-valid', tasks: [{ id: 'x', deps: ['outside'] }], done: ['outside'], expected: ['x'] }
];
async function hashes(workspace) {
  const result = {};
  for (const file of ['dependency-ready.mjs', 'dependency-ready.json', 'dependency-ready.test.mjs', 'dependency-ready.report.json', 'subtrees/dependency-ready.md']) {
    try { result[file] = sha(await readFile(path.join(workspace, file))); }
    catch (e) { if (e.code !== 'ENOENT') throw e; result[file] = null; }
  }
  return result;
}
const cases = [];
for (const row of study.rows.filter(r => r.taskId === 'dependency-ready' && r.status === 'completed')) {
  const before = await hashes(row.workspace);
  const config = JSON.parse(await readFile(path.join(row.workspace, 'dependency-ready.json'), 'utf8'));
  const module = await import(pathToFileURL(path.join(row.workspace, 'dependency-ready.mjs')));
  const observed = probes.map(probe => {
    const tasks = structuredClone(probe.tasks), done = [...probe.done], inputs = JSON.stringify({tasks,done});
    let value, error;
    try { value = module.readyTasks(tasks, done); } catch (e) { error = { name: e.name, message: e.message }; }
    const inputsPreserved = inputs === JSON.stringify({tasks,done});
    const correct = probe.error ? error?.name === 'TypeError' && error?.message === config.errorCode
      : !error && JSON.stringify(value) === JSON.stringify(probe.expected);
    return { name: probe.name, value, error, inputsPreserved, passed: correct && inputsPreserved };
  });
  const after = await hashes(row.workspace);
  cases.push({ method: row.method, trial: row.trial, workspace: row.workspace, hashes: before,
    originalArtifactsUnchanged: JSON.stringify(before) === JSON.stringify(after), oldFunctionalPass: row.qualityAxes?.functionalSuccess,
    additiveProbes: observed,
    stages: row.calls.map(c => ({stage:c.stage,rounds:c.timing?.rounds?.length,
      stopHookCalls:c.timing?.hooks?.filter(h=>h.event==='Stop').length,
      failedModelRounds:c.timing?.rounds?.filter(r=>r.errorCode||r.contextRejected).length,
      steps:c.timing?.rounds?.map(r=>({round:r.round,modelMs:r.totalMs,tools:c.timing.tools.filter(t=>t.round===r.round).map(t=>{
        const start=row.toolEvents.find(e=>e.method==='tool/started'&&e.params.toolCallId===t.toolCallId);
        const end=row.toolEvents.find(e=>e.method==='tool/completed'&&e.params.toolCallId===t.toolCallId);
        const a=start?.params.arguments||{},z=end?.params.result;
        return {name:t.toolName,path:a.path?path.basename(a.path):undefined,nodeId:a.nodeId,
          command:a.command,query:a.query,sourceIds:a.sourceIds,changedFields:z?.changes?.map(x=>x.field),warnings:z?.compactWarnings};
      })}))})),
    checkpoints:row.checkpoints.map(c=>({stage:c.stage,sourceIds:c.sourceIds,omittedIds:c.omittedIds,
      exactReportTagInTree:c.treeBefore.includes('留出 dependency-ready 完整标签 Ψ'),
      originalErrorInTree:c.treeBefore.includes('BAD_GRAPH_Ω'),temporaryErrorInTree:c.treeBefore.includes('REVISED_dependency-ready_Ξ'),
      recall:row.memoryReads.filter(m=>m.stage===c.stage).map(m=>({...m,returnedChars:m.sourceIds.reduce((n,id)=>n+c.archive[Number(id.slice(1))].content.length,0)}))})) });
}
const report = {schema:'tree-dialogue-case-study/v16',checkedAt:new Date().toISOString(),
  source:path.resolve(source),sourceSha256:sha(raw),sourceUpdatedAt:study.updatedAt,probes,cases,
  limitation:'Existing-contract additive boundary probes, not rewritten frozen scores. Single trajectories cannot prove the effect of dialogue projection separately from stochastic planning or gateway contention. Model internal reasoning is not fully recorded.'};
if (process.argv[3]) {
  if (path.resolve(process.argv[3]) === path.resolve(source)) throw Error('Cannot overwrite source');
  await writeFile(process.argv[3], JSON.stringify(report,null,2)+'\n', {flag:'wx'});
  console.log(JSON.stringify({output:path.resolve(process.argv[3]),checkedAt:report.checkedAt,cases:cases.map(c=>({method:c.method,trial:c.trial,passed:c.additiveProbes.every(p=>p.passed),unchanged:c.originalArtifactsUnchanged,rounds:c.stages.map(s=>s.rounds)}))}));
} else console.log(JSON.stringify(report,null,2));
