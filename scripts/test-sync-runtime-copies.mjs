import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rm,symlink} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {syncRuntimeCopies} from './sync-runtime-copies.mjs';

test('the Kit is the only runtime source even when the checkout has newer-looking divergent files', async t => {
  const root=await mkdtemp(path.join(os.tmpdir(),'runtime-one-authority-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  for(const directory of ['llm-task-tree-kit/server','marketplace/plugins/task-tree/runtime/server','server'])await mkdir(path.join(root,directory),{recursive:true});
  await writeFile(path.join(root,'llm-task-tree-kit/server/fixed.js'),'canonical Kit');
  await writeFile(path.join(root,'server/fixed.js'),'divergent checkout');
  const result=await syncRuntimeCopies({root,write:true,only:['server/fixed.js']});
  if(result.backup)t.after(()=>rm(result.backup,{recursive:true,force:true}));
  assert.equal(await readFile(path.join(root,'server/fixed.js'),'utf8'),'canonical Kit');
  assert.equal(await readFile(path.join(root,'marketplace/plugins/task-tree/runtime/server/fixed.js'),'utf8'),'canonical Kit');
  assert.equal(await readFile(path.join(root,'llm-task-tree-kit/server/fixed.js'),'utf8'),'canonical Kit');
});

test('scoped runtime release updates selected modules and Hook templates without overwriting other divergence',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'runtime-scoped-sync-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const target='marketplace/plugins/task-tree/runtime';
  for(const directory of ['llm-task-tree-kit/server','llm-task-tree-kit/templates/codex/hooks',`${target}/server`])await mkdir(path.join(root,directory),{recursive:true});
  await writeFile(path.join(root,'llm-task-tree-kit/server/fixed.js'),'fixed');
  await writeFile(path.join(root,'llm-task-tree-kit/server/unrelated.js'),'canonical unrelated');
  await writeFile(path.join(root,target,'server/unrelated.js'),'preserve divergent package');
  await writeFile(path.join(root,'llm-task-tree-kit/templates/codex/hooks/turn-start.mjs'),'canonical managed Hook');
  const result=await syncRuntimeCopies({root,write:true,targets:[target],only:['server/fixed.js','templates/codex/hooks/turn-start.mjs']});
  assert.equal(result.differences.length,2);
  assert.equal(await readFile(path.join(root,target,'server/unrelated.js'),'utf8'),'preserve divergent package');
  assert.equal(await readFile(path.join(root,target,'templates/codex/hooks/turn-start.mjs'),'utf8'),'canonical managed Hook');
  await assert.rejects(syncRuntimeCopies({root,targets:['../outside'],only:['server/fixed.js']}),/路径/);
});

test('runtime synchronization includes the MCP tool entrypoint when explicitly selected',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'runtime-mcp-sync-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  await mkdir(path.join(root,'llm-task-tree-kit/scripts'),{recursive:true});
  await mkdir(path.join(root,'marketplace/plugins/task-tree/runtime'),{recursive:true});
  await writeFile(path.join(root,'llm-task-tree-kit/scripts/mcp-server.mjs'),'new MCP contract');
  await syncRuntimeCopies({root,write:true,only:['scripts/mcp-server.mjs']});
  for(const target of ['.','marketplace/plugins/task-tree/runtime'])
    assert.equal(await readFile(path.join(root,target,'scripts/mcp-server.mjs'),'utf8'),'new MCP contract');
  await assert.rejects(syncRuntimeCopies({root,only:['scripts/unrelated.mjs']}),/未授权/);
});

test('runtime synchronization defaults to check, backs up replacements and preserves unrelated files',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'runtime-sync-fixture-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const targets=['.','marketplace/plugins/task-tree/runtime'];
  for(const directory of ['llm-task-tree-kit/server','llm-task-tree-kit/public','llm-task-tree-kit/scripts',...targets.map(target=>`${target}/server`)])await mkdir(path.join(root,directory),{recursive:true});
  await writeFile(path.join(root,'llm-task-tree-kit/server/example.js'),'new canonical');
  await writeFile(path.join(root,'llm-task-tree-kit/server.js'),'canonical entry');
  await writeFile(path.join(root,'llm-task-tree-kit/start-task-tree.sh'),'canonical shell entry');
  await writeFile(path.join(root,'llm-task-tree-kit/scripts/mcp-server.mjs'),'canonical MCP contract');
  await writeFile(path.join(root,'llm-task-tree-kit/scripts/mcp-call.mjs'),'canonical MCP caller');
  await writeFile(path.join(root,'llm-task-tree-kit/scripts/remote-workspace-bootstrap.mjs'),'canonical remote retention');
  for(const file of ['project-service.mjs','project-service-macos.mjs'])await writeFile(path.join(root,'llm-task-tree-kit/scripts',file),'canonical supervisor');
  for(const target of targets)await writeFile(path.join(root,target,'server.js'),'canonical entry');
  for(const target of targets){await writeFile(path.join(root,target,'server/example.js'),'old packaged');await writeFile(path.join(root,target,'server/unrelated.txt'),'keep');}
  const check=await syncRuntimeCopies({root});assert.equal(check.differences.length,14);assert.equal(check.backup,'');
  assert.equal(await readFile(path.join(root,targets[0],'server/example.js'),'utf8'),'old packaged');
  const written=await syncRuntimeCopies({root,write:true});t.after(()=>rm(written.backup,{recursive:true,force:true}));
  for(const target of targets){
    assert.equal(await readFile(path.join(root,target,'server/example.js'),'utf8'),'new canonical');
    assert.equal(await readFile(path.join(root,target,'scripts/mcp-server.mjs'),'utf8'),'canonical MCP contract');
    assert.equal(await readFile(path.join(root,target,'scripts/mcp-call.mjs'),'utf8'),'canonical MCP caller');
    assert.equal(await readFile(path.join(root,target,'scripts/remote-workspace-bootstrap.mjs'),'utf8'),'canonical remote retention');
    assert.equal(await readFile(path.join(written.backup,target,'server/example.js'),'utf8'),'old packaged');
    assert.equal(await readFile(path.join(root,target,'server/unrelated.txt'),'utf8'),'keep');
  }
  assert.equal((await syncRuntimeCopies({root})).differences.length,0);
  await writeFile(path.join(root,'llm-task-tree-kit/server/more.js'),'new file');
  await symlink(path.join(root,'server'),path.join(root,targets[0],'public'));
  await writeFile(path.join(root,'llm-task-tree-kit/public/asset.js'),'asset');
  await assert.rejects(syncRuntimeCopies({root,write:true}),/不跟随符号链接/);
});

test('the build entry publishes the shared Kit instead of overwriting it from distribution copies',async()=>{
 const source=await readFile(new URL('./build-kit.ps1',import.meta.url),'utf8');
 assert.match(source,/sync-runtime-copies\.mjs/);
 assert.doesNotMatch(source,/Copy-Item/);
});
