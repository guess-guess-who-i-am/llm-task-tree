import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm,realpath} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {resolveRuntime} from './projects.js';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';

test('relative shared Kit paths resolve from the project stub and override embedded copies',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'one-ide-entry-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const project=path.join(root,'project'),kit=path.join(project,'canonical-kit'),stub=path.join(project,'llm-task-tree');
  await mkdir(stub,{recursive:true});await mkdir(kit);
  await writeFile(path.join(project,'server.js'),'obsolete embedded copy');
  await writeFile(path.join(kit,'server.js'),'canonical release');
  await mkdir(path.join(kit,'scripts'));await writeFile(path.join(kit,'scripts/mcp-server.mjs'),'');
  await writeFile(path.join(project,'task-tree.md'),'# LLM Task Graph');
  await writeFile(path.join(stub,'task-tree.config.json'),JSON.stringify({sharedKitDir:'../canonical-kit'}));
  assert.deepEqual(resolveRuntime(project),{kitDir:kit,stubDir:stub});
  const installed=await promisify(execFile)(process.execPath,[path.resolve(import.meta.dirname,'../scripts/install-codex-mcp.mjs'),'--dry-run','--codex-home',path.join(root,'home')],{cwd:project,env:{...process.env,TASK_TREE_PROJECT_ROOT:project}});
  assert.equal(await realpath(JSON.parse(installed.stdout).entryScript),await realpath(path.join(kit,'scripts/mcp-server.mjs')));
  await rm(path.join(stub,'task-tree.config.json'));
  assert.equal(resolveRuntime(project,kit).kitDir,kit,'unconfigured projects share the caller installation before obsolete embedded copies');
});
