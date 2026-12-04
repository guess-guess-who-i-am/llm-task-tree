import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,readFile,writeFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {createAdaptiveNodeExecution} from './adaptive-node-execution.js';
import {createParallelCodexCoordinator} from './codex-coordinator.js';
import {patchNodeFields} from './tree-node-patch.js';

const graph=(body)=>`# LLM Task Graph\n${body}\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n`;
async function fixture(t,beforeCleanup=async()=>{}){
 const root=await mkdtemp(path.join(os.tmpdir(),'delegation-source-scope-'));
 t.after(async()=>{await beforeCleanup();await rm(root,{recursive:true,force:true});});
 await mkdir(path.join(root,'subtrees'));
 await writeFile(path.join(root,'task-tree.md'),graph('## ROOT - 当前任务\n- SubtreeFile: subtrees/root.md\n## DESIGN_MODEL_SKILL - 模型技能\n- Problem: 独立接口与MCP\n- SubtreeFile: subtrees/design.md'));
 await writeFile(path.join(root,'subtrees/root.md'),graph('## ROOT - 当前任务\n- Problem: 完成本轮目标\n- CurrentResult: 待实现'));
 await writeFile(path.join(root,'subtrees/design.md'),graph('## DESIGN_MODEL_SKILL - 模型技能\n- Problem: 独立接口与MCP'));
 return root;
}
// Consume the actual HTTP factory argument, including its folded-node locator.
async function entryScope(){
 const source=await readFile(new URL('../server.js',import.meta.url),'utf8');
 const factory=source.slice(source.indexOf('const adaptiveExecution = createAdaptiveNodeExecution('));
 const expression=factory.match(/treeScope: (.+?), objective: executionObjective/)[1];
 return vm.runInNewContext(`(${expression})`,{deepSeekTreeScope:{tree:{id:'method',path:'task-tree.md'}},selectedSource:{path:'subtrees/root.md'}});
}
test('folded HTTP node delegates existing sibling topics and really runs both branches',{timeout:30000},async t=>{
 let coordinator,release;const root=await fixture(t,()=>{release?.();return coordinator?.drain();});const starts=[];let arrived=0;
 const overlap=new Promise(resolve=>{release=resolve;});t.after(()=>release());
 coordinator=createParallelCodexCoordinator({projectRoot:root,startTurn:async options=>{
  const id=options.prompt.match(/^Task id: (.+)$/m)[1];starts.push(id);
  if(id==='source-tree-delivery'){
   for(const name of ['api','mcp'])assert.equal(await readFile(path.join(options.cwd,name+'.txt'),'utf8'),name);
   const file=path.join(options.cwd,'subtrees/root.md');
   await writeFile(file,patchNodeFields(await readFile(file,'utf8'),'ROOT',{CurrentResult:'接口与MCP已实现'}).markdown);
  }else{
   assert.equal(options.environment.TASK_TREE_CONTEXT_NODE_ID,'DESIGN_MODEL_SKILL');
   assert.match(options.prompt,/模型技能/);
   if(++arrived===2)release();await overlap;
   await writeFile(path.join(options.cwd,id+'.txt'),id);
  }
  return {status:'completed',output:'已交付 '+id};
 },reviewTurn:async()=>({status:'completed',output:JSON.stringify({verdict:'pass',reason:'两个真实分支成果及来源节点均已写入'})})});
 const handler=createAdaptiveNodeExecution({coordinator,nodeId:'ROOT',treeScope:await entryScope(),objective:'交付接口与MCP',state:{workerPath:root},workspace:{async hasChanges(){return false;}}});
 const result=await handler('task_tree_plan_execute',{reason:'接口与传输独立',jobs:['api','mcp'].map(taskId=>({taskId,nodeId:'DESIGN_MODEL_SKILL',title:taskId,instruction:'交付独立模块 '+taskId,deliverables:[{path:taskId+'.txt',mode:'update'}]}))});
 assert.equal(result.ok,true,result.error);assert.equal(arrived,2);
 assert.deepEqual(starts.slice(0,2).sort(),['api','mcp']);
 for(const name of ['api','mcp'])assert.equal(await readFile(path.join(root,name+'.txt'),'utf8'),name);
 assert.match(await readFile(path.join(root,'subtrees/root.md'),'utf8'),/接口与MCP已实现/);
 assert.equal(result.jobs.find(j=>j.taskId==='api').nodeId,'DESIGN_MODEL_SKILL');
});
for(const invalid of ['TYPO','ALIEN'])test(`invalid ${invalid} is returned before checkpoint and never silently rebound`,async t=>{
 const root=await fixture(t);let preparations=0,modelCalls=0;
 await mkdir(path.join(root,'trees'));
 await writeFile(path.join(root,'trees/other.md'),graph('## ALIEN - 别的独立树'));
 await writeFile(path.join(root,'task-trees.json'),JSON.stringify({activeMethod:'method',trees:[{id:'method',path:'task-tree.md',role:'method'},{id:'other',path:'trees/other.md',role:'reference'}]}));
 const coordinator=createParallelCodexCoordinator({projectRoot:root,startTurn:async()=>{modelCalls++;assert.fail('invalid source cannot start a model');}});
 const handler=createAdaptiveNodeExecution({coordinator,nodeId:'ROOT',treeScope:{tree:{id:'method',path:'task-tree.md'}},objective:'实现两模块',state:{workerPath:root},workspace:{async hasChanges(){preparations++;return true;},async checkpoint(){preparations++;return {appliedFiles:[],treeChanges:[]};}}});
 await assert.rejects(handler('task_tree_plan_execute',{reason:'两模块',jobs:[{taskId:'a',nodeId:invalid,instruction:'实现甲'},{taskId:'b',instruction:'实现乙'}]}),{code:'PARALLEL_PLAN_INVALID'});
 assert.equal(preparations,0,'node identity must be checked before expensive checkpoint');assert.equal(modelCalls,0);
});
