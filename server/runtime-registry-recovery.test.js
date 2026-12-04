import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { defaultTreeRegistry, loadTreeRegistry, findTree } from './tree-registry.js';

for (const registered of [false, true]) {
  test(`parallel plans retain runtime identity after registry discovery (registered=${registered})`, async t => {
    const projectRoot = await mkdtemp(path.join(os.tmpdir(), 'runtime-registry-recovery-'));
    t.after(() => rm(projectRoot, {recursive:true, force:true}));
    await mkdir(path.join(projectRoot, 'trees'));
    const id = 'parallel-fixture', file = 'trees/parallel-fixture.md', planPath = 'trees/parallel-fixture.plan.json';
    const markdown = '# LLM Task Graph\n## P_ROOT - 历史并行分工\n# GraphState\n- Current: P_ROOT\n- Next: P_ROOT\n# Edges\n';
    await writeFile(path.join(projectRoot, file), markdown);
    await writeFile(path.join(projectRoot, planPath), JSON.stringify({schema:'parallel-branch-plan/v1',runId:'fixture',sourceTree:{path:'task-tree.md'},jobs:[]}));
    const registryFile = path.join(projectRoot, 'task-trees.json'), original = defaultTreeRegistry();
    if (registered) original.trees.push({id,path:file,title:'历史并行分工',role:'reference',description:'已有独立任务树',editable:true,flowEnabled:false});
    await writeFile(registryFile, JSON.stringify(original));
    for (let i=0; i<2; i++) {
      const registry = await loadTreeRegistry({projectRoot,registryFile});
      const tree = findTree(registry, id);
      assert.equal(tree?.runtimeKind, 'parallel-run');
      assert.equal(tree.planPath, planPath);
      assert.equal(tree.flowEnabled, false);
      assert.equal(registry.trees.filter(t => t.id === id).length, 1);
      assert.equal(await readFile(path.join(projectRoot,file), 'utf8'), markdown);
    }
  });
}
