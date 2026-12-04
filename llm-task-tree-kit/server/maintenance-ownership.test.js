import assert from 'node:assert/strict';
import {mkdtemp, mkdir, writeFile, rm, readFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import test from 'node:test';

const {auditTurnMaintenance} = await import(process.env.MAINTENANCE_UNDER_TEST
  ? pathToFileURL(path.resolve(process.env.MAINTENANCE_UNDER_TEST)).href
  : new URL('./maintenance.js', import.meta.url).href);
const tree = '# LLM Task Graph\n\n## ROOT - 验证\n- Problem: 如何验证？\n- CurrentResult: 等待验证。\n\n# GraphState\n- Current: ROOT\n- Next: ROOT\n\n# Edges\n';

async function fixture(run) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'tree-ownership-'));
  try {
    await writeFile(path.join(root, 'task-tree.md'), tree);
    await mkdir(path.join(root, '.reports'), {recursive: true});
    await writeFile(path.join(root, '.reports/original.role.md'), '# Original role\n' + 'original evidence '.repeat(30));
    return await run(root);
  } finally {await rm(root, {recursive: true, force: true});}
}

test('unchanged role evidence is never checked as a task tree or rewritten', () => fixture(async root => {
  const file = path.join(root, '.reports/original.role.md'), before = await readFile(file);
  const status = await auditTurnMaintenance({projectRoot: root, changedFiles: ['task-tree.md', '.reports/original.role.md', 'scripts/steps/ROOT/latest/report.zh.md']});
  assert.equal(status.ok, true, JSON.stringify(status.issues));
  assert.deepEqual(status.treeQuality.changed.map(r => r.file), ['task-tree.md']);
  assert.ok(status.substantiveFiles.includes('.reports/original.role.md'), 'evidence changes remain observable');
  assert.ok(before.equals(await readFile(file)));
}));

test('ordinary Markdown changes need no synthetic tree mutation', () => fixture(async root => {
  const status = await auditTurnMaintenance({projectRoot: root, changedFiles: ['docs/result.md']});
  assert.deepEqual(status.issues,[]);
  assert.ok(!status.issues.some(r => r.code === 'STEP_EVIDENCE_MISSING'));
}));

test('implementation reporting creates no deferred tree-writing debt', () => fixture(async root => {
  const status = await auditTurnMaintenance({projectRoot: root, changedFiles: ['src/product.js'], executionNodeId: 'ROOT', maintenanceOwner: 'host'});
  assert.equal(status.ok, true, JSON.stringify(status.issues));
  assert.equal(status.deferredMaintenance,undefined);
  assert.equal(status.maintenanceOwner,undefined);
  assert.deepEqual(status.substantiveFiles, ['src/product.js']);
}));

test('coordinator-owned reporting still checks the actual business tree', () => fixture(async root => {
  await writeFile(path.join(root, 'task-tree.md'), tree + '\n' + '证据'.repeat(130));
  const status = await auditTurnMaintenance({projectRoot: root, changedFiles: ['task-tree.md'], maintenanceOwner: 'host'});
  assert.equal(status.ok, false);
  assert.ok(status.issues.some(issue => issue.code === 'TREE_LONG_LINES_AFTER_WRITE'));
}));

test('review does not turn file activity into a tree-writing obligation', () => fixture(async root => {
  const status = await auditTurnMaintenance({projectRoot: root, changedFiles: ['src/product.js'], maintenanceOwner: 'host',
    completionReview: {verdict: 'pass', reason: '检查完成', evidence: ['真实产物']}});
  assert.deepEqual(status.issues,[]);
  assert.ok(!status.issues.some(issue => issue.code === 'STEP_EVIDENCE_MISSING'));
}));

test('registered custom paths retain strict tree quality checks', () => fixture(async root => {
  await mkdir(path.join(root, 'docs'));
  await writeFile(path.join(root, 'docs/custom.md'), tree + '\n' + '证据'.repeat(130));
  await writeFile(path.join(root, 'task-trees.json'), JSON.stringify({activeMethod: 'method', trees: [
    {id: 'method', role: 'method', path: 'task-tree.md'}, {id: 'custom', role: 'reference', path: 'docs/custom.md'}
  ]}));
  const status = await auditTurnMaintenance({projectRoot: root, changedFiles: ['docs/custom.md']});
  assert.ok(status.issues.some(r => r.code === 'TREE_LONG_LINES_AFTER_WRITE'));
}));

test('referenced nested subtrees outside the conventional folder retain strict checks', () => fixture(async root => {
  await mkdir(path.join(root, 'chapters'));
  await writeFile(path.join(root, 'task-tree.md'), tree.replace('- Problem:', '- SubtreeFile: chapters/branch.md\n- Problem:'));
  await writeFile(path.join(root, 'chapters/branch.md'), tree + '\n' + '证据'.repeat(130));
  const status = await auditTurnMaintenance({projectRoot: root, changedFiles: ['chapters/branch.md']});
  assert.ok(status.issues.some(r => r.code === 'TREE_LONG_LINES_AFTER_WRITE'));
}));

test('conventional unregistered subtrees retain strict checks', () => fixture(async root => {
  await mkdir(path.join(root, 'subtrees'));
  await writeFile(path.join(root, 'subtrees/branch.md'), tree + '\n' + '证据'.repeat(130));
  const status = await auditTurnMaintenance({projectRoot: root, changedFiles: ['subtrees/branch.md']});
  assert.ok(status.issues.some(r => r.code === 'TREE_LONG_LINES_AFTER_WRITE'));
}));


test('host-owned branch reporting does not require a synthetic tree or step rewrite', () => fixture(async root => {
  const status = await auditTurnMaintenance({projectRoot:root,changedFiles:['docs/result.md'],maintenanceOwner:'host',executionNodeId:'ROOT',executionTreeFile:'task-tree.md'});
  assert.equal(status.ok,true,JSON.stringify(status.issues));
  assert.deepEqual(status.substantiveFiles,['docs/result.md']);
}));

test('host reporting never exempts actual tree changes from quality validation', () => fixture(async root => {
  await writeFile(path.join(root,'task-tree.md'),tree+'\n'+'证据'.repeat(130));
  const status=await auditTurnMaintenance({projectRoot:root,changedFiles:['task-tree.md'],maintenanceOwner:'host'});
  assert.ok(status.issues.some(issue=>issue.code==='TREE_LONG_LINES_AFTER_WRITE'));
}));
