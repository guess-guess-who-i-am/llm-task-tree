import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,stat,writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {apiConnectionsFile,apiTreeContext,apiTreeEnvironment,treeApiConnectionsFile,treeApiMode,createApiConnectionsStore} from './api-connections.js';
import {loadDeepSeekConfig} from './deepseek-run.js';

test('tree APIs persist independently, inherit live shared updates, retain dormant overrides and never leak shared keys into dedicated trees',async()=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'tree-api-'));
  const sharedFile=path.join(dir,'api-connections.json'),project=path.join(dir,'project');
  const shared=createApiConnectionsStore({file:sharedFile});
  await shared.save({execution:{baseUrl:'https://shared.example/v1',apiKey:'shared-test-key',model:'shared-model'}});
  const env={TASK_TREE_GLOBAL_ENV_FILE:path.join(dir,'.env'),TASK_TREE_API_CONNECTIONS_FILE:sharedFile};
  const ownFile=treeApiConnectionsFile(sharedFile,project,'alpha');
  const own=createApiConnectionsStore({file:ownFile});
  const config=treeId=>loadDeepSeekConfig('/tmp/isolated-worker',{environment:{...env,...apiTreeEnvironment(project,treeId)}});
  assert.equal(config('alpha').model,'shared-model');
  await own.setMode('tree');
  assert.throws(()=>config('alpha'),/缺少/,'incomplete dedicated settings cannot borrow the shared key');
  await own.save({execution:{baseUrl:'https://alpha.example/v1',apiKey:'alpha-test-key',model:'alpha-model',reasoningEffort:'high',plannerReasoningEffort:'low'}});
  assert.equal(config('alpha').apiKey,'alpha-test-key');
  assert.equal(config('beta').apiKey,'shared-test-key');
  assert.equal(loadDeepSeekConfig(project,{role:'planner',environment:{...env,...apiTreeEnvironment(project,'alpha')}}).reasoningEffort,'low');
  await shared.save({execution:{model:'updated-shared'}});
  assert.equal(config('alpha').model,'alpha-model');assert.equal(config('beta').model,'updated-shared');
  await own.setMode('inherit');assert.equal(config('alpha').model,'updated-shared');
  const reload=createApiConnectionsStore({file:ownFile});await reload.setMode('tree');
  assert.equal(config('alpha').model,'alpha-model');
  await reload.save({execution:{clearKey:true}});
  assert.throws(()=>config('alpha'),/缺少/);
  assert.equal((await reload.resolve('collaboration')).apiKey,'');
  assert.doesNotMatch(JSON.stringify(await reload.get()),/alpha-test-key|shared-test-key/);
  assert.equal((await stat(ownFile)).mode&0o777,0o600);
  assert.equal(treeApiMode(ownFile),'tree');
  assert.notEqual(treeApiConnectionsFile(sharedFile,project,'alpha'),treeApiConnectionsFile(sharedFile,project+'2','alpha'));
  for(const id of ['../alpha','a/b','','a?b'])assert.throws(()=>treeApiConnectionsFile(sharedFile,project,id));
  await assert.rejects(reload.setMode('invalid'));
  await writeFile(ownFile,'{bad');assert.throws(()=>config('alpha'));
  assert.equal(await readFile(ownFile,'utf8'),'{bad');
});

test('overlapping request contexts select their own trees without process-wide mutation',async()=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'tree-api-context-')),file=path.join(dir,'api-connections.json');
  await createApiConnectionsStore({file}).save({execution:{model:'global'}});
  for(const id of ['alpha','beta']){const store=createApiConnectionsStore({file:treeApiConnectionsFile(file,dir,id)});await store.setMode('tree');await store.save({execution:{model:id}});}
  let count=0,release;const barrier=new Promise(r=>release=r);
  const results=await Promise.all(['alpha','beta'].map(treeId=>apiTreeContext.run({projectRoot:dir,treeId},async()=>{
    if(++count===2)release();await barrier;
    return apiConnectionsFile(path.join(dir,'.env'),{TASK_TREE_API_CONNECTIONS_FILE:file});
  })));
  assert.deepEqual(results,['alpha','beta'].map(id=>treeApiConnectionsFile(file,dir,id)));
  assert.equal(apiConnectionsFile(path.join(dir,'.env'),{TASK_TREE_API_CONNECTIONS_FILE:file}),file);
});

test('parallel workers and fresh final reviewer carry the original tree API outside request context',async t=>{
  const {createParallelCodexCoordinator}=await import('./codex-coordinator.js');
  const {createGitWorkspaceManager}=await import('./parallel-worktree.js');
  const {rm}=await import('node:fs/promises');
  const root=await mkdtemp(path.join(os.tmpdir(),'tree-api-workers-'));
  const settings=await mkdtemp(path.join(os.tmpdir(),'tree-api-worker-config-'));
  t.after(async()=>{await rm(root,{recursive:true,force:true});await rm(settings,{recursive:true,force:true});});
  await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - API 路由\n- Problem: 两个独立文件\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
  const file=path.join(settings,'api-connections.json');
  await createApiConnectionsStore({file}).save({execution:{baseUrl:'https://global.example/v1',apiKey:'global-fixture',model:'shared'}});
  const own=createApiConnectionsStore({file:treeApiConnectionsFile(file,root,'method')});await own.setMode('tree');
  await own.save({execution:{baseUrl:'https://tree.example/v1',apiKey:'tree-fixture',model:'dedicated'}});
  let started=0,reviews=0,release;const overlap=new Promise(resolve=>release=resolve);
  const check=options=>{
    assert.equal(options.environment.TASK_TREE_API_PROJECT_ROOT,root);
    assert.equal(options.environment.TASK_TREE_API_TREE_ID,'method');
    const config=loadDeepSeekConfig(options.cwd,{environment:{...options.environment,TASK_TREE_API_CONNECTIONS_FILE:file}});
    assert.equal(config.model,'dedicated');assert.equal(config.apiKey,'tree-fixture');
  };
  const coordinator=createParallelCodexCoordinator({projectRoot:root,workspace:createGitWorkspaceManager({projectRoot:root}),
    startTurn:async options=>{check(options);const index=++started;if(started===2)release();await overlap;await writeFile(path.join(options.cwd,index===1?'a.txt':'b.txt'),'done');return {status:'completed',output:'已保存'};},
    reviewTurn:async options=>{check(options);reviews++;return {status:'completed',output:JSON.stringify({verdict:'pass',reason:'已核对'})};}});
  const run=await coordinator.start(['a','b'].map(id=>({taskId:id,nodeId:'ROOT',instruction:'保存独立文件',writeSet:[id+'.txt'],deliverables:[{path:id+'.txt',mode:'update'}],dependsOn:[]})),{incremental:true,finalReviewOnly:true});
  const done=await coordinator.wait(run.id);await coordinator.drain();
  assert.equal(done.status,'accepted',done.error);assert.equal(started,2);assert.equal(reviews,1);
});
