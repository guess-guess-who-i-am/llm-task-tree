import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,rm,writeFile,readFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createTaskTreeAgentTools} from './task-tree-agent-tools.js';
import {starterTreeMarkdown,loadTreeRegistry} from './tree-registry.js';

test('an agent can restore a hidden result tree through the shared registry tool without editing metadata files',async t=>{
  const temporary=await mkdtemp(path.join(os.tmpdir(),'result-tree-visibility-'));
  // This test owns a temporary execution workspace, not a warm user project.
  const root=path.join(temporary,'llm-task-tree-worktrees','fixture');
  await mkdir(root,{recursive:true});
  await writeFile(path.join(root,'task-tree.md'),starterTreeMarkdown({title:'实验',role:'method'}));
  const bridge=await createTaskTreeAgentTools({cwd:root,environment:{TASK_TREE_QUALITY_MODE:'advisory'}});
  let pid;
  t.after(async()=>{await bridge.close();if(pid)try{process.kill(pid,'SIGTERM');}catch{}await rm(temporary,{recursive:true,force:true});});
  await bridge.call('task_tree_registry',{action:'create',id:'results',title:'实验结果',runtimeKind:'temporary'});
  const port=Number(await readFile(path.join(root,'.task-tree-port'),'utf8'));
  pid=(await(await fetch(`http://127.0.0.1:${port}/api/project`)).json()).pid;
  const original=await readFile(path.join(root,'trees/results.md'),'utf8');
  const visible=await bridge.call('task_tree_registry',{action:'register',id:'results',title:'实验结果',path:'trees/results.md',runtimeKind:'user'});
  assert.equal(visible.tree.runtimeKind,undefined);
  assert.equal(visible.url,'/?tree=results');
  const registry=await loadTreeRegistry({projectRoot:root,registryFile:path.join(root,'task-trees.json')});
  assert.equal(registry.trees.find(tree=>tree.id==='results').runtimeKind,undefined);
  assert.equal(registry.activeMethod,'method','visibility repair cannot change the user focus');
  assert.equal(await readFile(path.join(root,'trees/results.md'),'utf8'),original,'visibility changes cannot rewrite tree content');
  await bridge.close();
  const deadline=Date.now()+4000;let running=true;
  while(Date.now()<deadline){
    running=await fetch(`http://127.0.0.1:${port}/api/project`,{signal:AbortSignal.timeout(300)}).then(r=>r.ok,()=>false);
    if(!running)break;
    await new Promise(resolve=>setTimeout(resolve,100));
  }
  assert.equal(running,false,'a temporary test tree must not leave its detached HTTP service alive');
});
