import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,rm,writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {buildPluginRuntime} from './build-plugin-runtime.mjs';

test('the packaged runtime takes the Kit source when the checkout root has a divergent copy',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'canonical-kit-source-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  await mkdir(path.join(root,'server'),{recursive:true});
  await mkdir(path.join(root,'llm-task-tree-kit','server'),{recursive:true});
  await mkdir(path.join(root,'plugin','runtime'),{recursive:true});
  await writeFile(path.join(root,'server.js'),'root legacy runtime');
  await writeFile(path.join(root,'llm-task-tree-kit','server.js'),'canonical Kit runtime');
  await writeFile(path.join(root,'plugin','runtime','server.js'),'canonical Kit runtime');

  const result=await buildPluginRuntime({sourceRoot:root,pluginRoot:path.join(root,'plugin'),write:false});
  assert.deepEqual(result.files,['server.js']);
  assert.deepEqual(result.stale,[]);
});

test('packaged plugins retain both service launchers needed by SSH and macOS projects',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'plugin-service-entry-'));t.after(()=>rm(root,{recursive:true,force:true}));
 for(const file of ['server.js','scripts/project-service.mjs','scripts/project-service-macos.mjs']){
  await mkdir(path.dirname(path.join(root,file)),{recursive:true});await writeFile(path.join(root,file),'source '+file);
  await mkdir(path.dirname(path.join(root,'plugin/runtime',file)),{recursive:true});await writeFile(path.join(root,'plugin/runtime',file),'source '+file);
 }
 const result=await buildPluginRuntime({sourceRoot:root,pluginRoot:path.join(root,'plugin'),write:false});
 assert.deepEqual(result.files,['scripts/project-service-macos.mjs','scripts/project-service.mjs','server.js']);assert.deepEqual(result.stale,[]);
});
