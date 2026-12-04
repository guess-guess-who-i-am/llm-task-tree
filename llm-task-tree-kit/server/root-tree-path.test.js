import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {spawnSync} from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import {isTreeMarkdownPath} from './tree-quality.js';
test('tree paths accept project-relative Markdown independently of folder naming',()=>{
  for(const file of ['hospital-systems-requirements-tree.md','trees/a.md','subtrees/a.md','需求/医院.md'])assert.equal(isTreeMarkdownPath(file),true,file);
  for(const file of ['../outside.md','trees/../../outside.md','/tmp/a.md','C:/a.md','a.txt',''])assert.equal(isTreeMarkdownPath(file),false,file);
});
test('Node checker checks the requested root tree, and never silently switches to default for invalid paths',async t=>{
  const cwd=await mkdtemp(path.join(os.tmpdir(),'root-tree-check-'));t.after(()=>rm(cwd,{recursive:true,force:true}));
  await writeFile(path.join(cwd,'task-tree.md'),'# LLM Task Graph\n## ROOT - 默认树\n');
  await writeFile(path.join(cwd,'hospital-tree.md'),'# LLM Task Graph\n## HS_ROOT - 医院树\n- Problem: 需求分类\n');
  const run=file=>spawnSync(process.execPath,[path.resolve('scripts/check-tree-compact.mjs'),'--project-root',cwd,file],{encoding:'utf8'});
  const valid=run('hospital-tree.md');assert.equal(valid.status,0,valid.stderr);assert.deepEqual(JSON.parse(valid.stdout).checked.map(x=>x.file),['hospital-tree.md']);
  const invalid=run('../outside.md');assert.equal(invalid.status,2);assert.match(invalid.stderr,/不能改查默认树/);
});
