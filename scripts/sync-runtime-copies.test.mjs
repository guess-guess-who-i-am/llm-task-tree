import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,chmod,stat,rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {pathToFileURL} from 'node:url';
import {syncRuntimeCopies} from './sync-runtime-copies.mjs';

test('full publication keeps historical server backups out of executable consumers',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'runtime-backups-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  await mkdir(path.join(root,'marketplace/plugins/task-tree/runtime'),{recursive:true});
  const source=path.join(root,'llm-task-tree-kit');
  const runtimeFiles=['package.json','package-lock.json','AGENTS.task-tree.md','AGENTS.node-writing.md','skills/example/SKILL.md','templates/AGENTS.merge.md','scripts/install-codex-hooks.mjs','scripts/install-linux-project.mjs','templates/codex/hooks/stop-postflight.mjs','templates/codex/hooks/turn-start.mjs','server.js','server/active.js','public/index.html','start-task-tree.sh',
    'scripts/mcp-server.mjs','scripts/mcp-call.mjs','scripts/remote-workspace-bootstrap.mjs','scripts/project-service.mjs','scripts/project-service-macos.mjs'];
  for(const file of [...runtimeFiles,'server/backups/old/deepseek-run.js']){
    await mkdir(path.dirname(path.join(source,file)),{recursive:true});await writeFile(path.join(source,file),'source fixture');
  }
  const result=await syncRuntimeCopies({root,write:true});
  for(const target of result.targets){
    assert.equal(await readFile(path.join(root,target,'server/active.js'),'utf8'),'source fixture');
    for(const file of ['package.json','package-lock.json'])assert.equal(await readFile(path.join(root,target,file),'utf8'),'source fixture','dependency manifests ship with runtime code');
    assert.equal(await readFile(path.join(root,target,'templates/codex/hooks/stop-postflight.mjs'),'utf8'),'source fixture');
    for(const file of ['AGENTS.task-tree.md','skills/example/SKILL.md','templates/AGENTS.merge.md','scripts/install-codex-hooks.mjs'])assert.equal(await readFile(path.join(root,target,file),'utf8'),'source fixture');
    await assert.rejects(readFile(path.join(root,target,'server/backups/old/deepseek-run.js')),{code:'ENOENT'});
  }
  assert.equal(await readFile(path.join(source,'server/backups/old/deepseek-run.js'),'utf8'),'source fixture','the original recovery source is preserved');
  await assert.rejects(syncRuntimeCopies({root,only:['server/backups/old/deepseek-run.js']}),/未授权/);
});

test('publish the caller-bound MCP helper to both runtime consumers',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'mcp-publish-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  await mkdir(path.join(root,'llm-task-tree-kit/scripts'),{recursive:true});
  await mkdir(path.join(root,'marketplace/plugins/task-tree/runtime'),{recursive:true});
  await writeFile(path.join(root,'llm-task-tree-kit/scripts/mcp-call.mjs'),'caller-bound helper');
  const result=await syncRuntimeCopies({root,write:true,only:['scripts/mcp-call.mjs']});
  assert.equal(result.differences.length,2);
  for(const target of result.targets)assert.equal(await readFile(path.join(root,target,'scripts/mcp-call.mjs'),'utf8'),'caller-bound helper');
  await assert.rejects(syncRuntimeCopies({root,write:true,only:['scripts/arbitrary.mjs']}),/未授权/);
});

test('targeted publication includes literal ESM dependencies and cycles and consumers import the result',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'runtime-dependencies-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  await mkdir(path.join(root,'llm-task-tree-kit/server'),{recursive:true});
  await mkdir(path.join(root,'marketplace/plugins/task-tree/runtime'),{recursive:true});
  await writeFile(path.join(root,'llm-task-tree-kit/server/entry.js'),"import {frontier} from './contract.js'; export const result=frontier();\n");
  await writeFile(path.join(root,'llm-task-tree-kit/server/contract.js'),"export {frontier} from './implementation.js';\n");
  await writeFile(path.join(root,'llm-task-tree-kit/server/implementation.js'),"import './contract.js'; export const frontier=()=>42;\n");
  const result=await syncRuntimeCopies({root,write:true,only:['server/entry.js']});
  assert.equal(result.files,3);assert.equal(result.differences.length,6);
  for(const target of result.targets)for(const file of ['entry.js','contract.js','implementation.js'])assert.equal(await readFile(path.join(root,target,'server',file),'utf8'),await readFile(path.join(root,'llm-task-tree-kit/server',file),'utf8'));
  assert.equal((await syncRuntimeCopies({root,only:['server/entry.js']})).differences.length,0);
  for(const target of result.targets)assert.equal((await import(pathToFileURL(path.join(root,target,'server/entry.js')))).result,42);
});

test('unauthorized dependencies reject before any consumer is modified and executable modes survive',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'runtime-publication-boundary-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  await mkdir(path.join(root,'llm-task-tree-kit/server'),{recursive:true});
  await mkdir(path.join(root,'marketplace/plugins/task-tree/runtime'),{recursive:true});
  await writeFile(path.join(root,'llm-task-tree-kit/server/entry.js'),"import '../../private.js';");
  await assert.rejects(syncRuntimeCopies({root,write:true,only:['server/entry.js']}),/项目内相对路径/);
  await assert.rejects(readFile(path.join(root,'server/entry.js')),{code:'ENOENT'});
  await writeFile(path.join(root,'llm-task-tree-kit/start-task-tree.sh'),'#!/bin/sh\nexit 0\n');
  await chmod(path.join(root,'llm-task-tree-kit/start-task-tree.sh'),0o755);
  const result=await syncRuntimeCopies({root,write:true,only:['start-task-tree.sh']});
  for(const target of result.targets)assert.equal((await stat(path.join(root,target,'start-task-tree.sh'))).mode&0o777,0o755);
});

test('full publication normalizes Windows paths and checks linked target parents component by component',async()=>{
  // Run the actual publisher against a virtual Windows filesystem. Nothing is
  // written to a real checkout, and this regression runs on macOS/Linux too.
  const win=path.win32,root='C:\\fixture',sourceRoot=win.join(root,'llm-task-tree-kit');
  const files=['package.json','package-lock.json','AGENTS.task-tree.md','AGENTS.node-writing.md','skills/example/SKILL.md','scripts/install-codex-hooks.mjs','scripts/install-linux-project.mjs','templates/codex/hooks/stop-postflight.mjs','templates/codex/hooks/turn-start.mjs','server.js','server/active.js','server/fixtures/image.jpg','server/backups/old.js',
    'server/backups-other/live.js','public/backups/asset.txt','public/index.html','start-task-tree.sh',
    'scripts/mcp-server.mjs','scripts/mcp-call.mjs','scripts/remote-workspace-bootstrap.mjs','scripts/project-service.mjs','scripts/project-service-macos.mjs'];
  const contents=new Map(files.map(file=>[win.join(sourceRoot,file),Buffer.from('fixture')]));
  const directories=new Set([root,sourceRoot]),links=new Set(),visited=[];
  for(const file of contents.keys())for(let dir=win.dirname(file);dir!==win.dirname(dir);dir=win.dirname(dir))directories.add(dir);
  const absent=()=>Object.assign(Error('fixture ENOENT'),{code:'ENOENT'});
  const unexpected=async()=>{throw Error('Read-only fixture must never mutate files');};
  const key=Symbol.for('sync-runtime-copies-win32-fixture');
  globalThis[key]={
    readdir:async dir=>{
      if(!directories.has(dir))throw absent();
      return [...new Set([...contents.keys()].filter(file=>file.startsWith(dir+win.sep)).map(file=>file.slice(dir.length+1).split(win.sep)[0]))];
    },
    lstat:async file=>{
      visited.push(file);if(!contents.has(file)&&!directories.has(file))throw absent();
      return {mode:0o644,isSymbolicLink:()=>links.has(file),isFile:()=>contents.has(file),isDirectory:()=>directories.has(file)};
    },
    readFile:async file=>{if(!contents.has(file))throw absent();return contents.get(file);},
    writeFile:unexpected,chmod:unexpected,mkdir:unexpected,copyFile:unexpected,rm:unexpected
  };
  try{
    let source=await readFile(new URL('./sync-runtime-copies.mjs',import.meta.url),'utf8');
    const fsImport="import {readdir,lstat,readFile,writeFile,chmod,mkdir,copyFile,rm} from 'node:fs/promises';";
    assert.equal(source.split(fsImport).length,2,'keep the fixture bound to the actual publisher imports');
    source=source.slice(0,source.indexOf("if(path.resolve(process.argv[1]||'')"))
      .replace(fsImport,"const {readdir,lstat,readFile,writeFile,chmod,mkdir,copyFile,rm}=globalThis[Symbol.for('sync-runtime-copies-win32-fixture')];")
      .replace("import path from 'node:path';","import {win32 as path} from 'node:path';");
    const publisher=await import('data:text/javascript;base64,'+Buffer.from(source).toString('base64'));
    const result=await publisher.syncRuntimeCopies({root,targets:['.']});
    const published=result.differences.map(change=>change.path);
    for(const file of ['server/active.js','server/backups-other/live.js','public/backups/asset.txt'])assert.ok(published.includes(file),file);
    assert.ok(!published.some(file=>/^server\/(?:fixtures|backups)\//.test(file)));
    assert.ok(!visited.some(file=>file.startsWith(win.join(sourceRoot,'server','backups')+win.sep)));
    const linkedParent=win.join(root,'server');directories.add(linkedParent);links.add(linkedParent);
    contents.set(win.join(linkedParent,'active.js'),Buffer.from('external target'));
    await assert.rejects(publisher.syncRuntimeCopies({root,targets:['.']}),/符号链接/);
  }finally{delete globalThis[key];}
});

test('topic ownership skill publishes from the Kit to runtime and project instruction consumers',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'content-skill-publish-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 const relative='skills/task-tree-subtree-run/SKILL.md',content='---\nname: task-tree-subtree-run\ndescription: Scoped subtree work\n---\n主题原位更新，运行历史独立。\n';
 await mkdir(path.dirname(path.join(root,'llm-task-tree-kit',relative)),{recursive:true});
 await writeFile(path.join(root,'llm-task-tree-kit',relative),content);
 const targets=['.','marketplace/plugins/task-tree/runtime','llm-task-tree'];
 for(const target of targets)await mkdir(path.join(root,target),{recursive:true});
 const receipt=await syncRuntimeCopies({root,write:true,targets,only:[relative]});
 assert.equal(receipt.differences.length,3);
 for(const target of targets)assert.equal(await readFile(path.join(root,target,relative),'utf8'),content);
 assert.equal((await syncRuntimeCopies({root,targets,only:[relative]})).differences.length,0);
});

test('login keepalive helpers publish their script dependencies without upgrading the active broker',async()=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'prewarm-copy-'));
 try{
  const source=path.join(root,'llm-task-tree-kit');await mkdir(path.join(source,'scripts'),{recursive:true});await mkdir(path.join(source,'server'),{recursive:true});
  await mkdir(path.join(root,'server'),{recursive:true});await mkdir(path.join(root,'marketplace/plugins/task-tree/runtime'),{recursive:true});
  await writeFile(path.join(source,'scripts/prewarm-agent-worker.mjs'),"import '../server/shared-agent-worker.js';import './worker-prewarm-lifetime.mjs';import './graph-pool-prewarm.mjs';");
  for(const file of ['worker-prewarm-lifetime','graph-pool-prewarm'])await writeFile(path.join(source,`scripts/${file}.mjs`),'export const ready=true;');
  await writeFile(path.join(source,'server/shared-agent-worker.js'),'unrelated pending runtime edit');
  await writeFile(path.join(root,'server/shared-agent-worker.js'),'running installed broker');
  const result=await syncRuntimeCopies({root,write:true,only:['scripts/prewarm-agent-worker.mjs']});
  assert.equal(result.files,3);assert.ok(result.differences.every(item=>item.path.startsWith('scripts/')));
  assert.equal(await readFile(path.join(root,'server/shared-agent-worker.js'),'utf8'),'running installed broker');
  assert.equal((await syncRuntimeCopies({root,only:['scripts/prewarm-agent-worker.mjs']})).differences.length,0);
 }finally{await rm(root,{recursive:true,force:true});}
});
