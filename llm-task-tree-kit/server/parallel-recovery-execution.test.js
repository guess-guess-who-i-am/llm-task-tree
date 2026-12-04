import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,readFile,writeFile,rm} from 'node:fs/promises';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import path from 'node:path';
import os from 'node:os';
import {createParallelCodexCoordinator} from './codex-coordinator.js';
const execute=promisify(execFile);
const runApp=cwd=>execute(process.execPath,['app.cjs','input.json'],{cwd});
const tree='# LLM Task Graph\n## ROOT - 修复输入契约\n- Problem: 使用原输入得到42\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n';

test('five distinct blocker hypotheses really overlap and their explicit successor fixes the original entry',{timeout:30000},async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'parallel-recovery-'));let coordinator,run;
 t.after(async()=>{if(run)await coordinator.stop(run.id);await coordinator?.drain();await rm(root,{recursive:true,force:true});});
 await writeFile(path.join(root,'task-tree.md'),tree);
 const input='{"result":42}\n';await writeFile(path.join(root,'input.json'),input);
 await writeFile(path.join(root,'app.cjs'),"const fs=require('node:fs');const input=JSON.parse(fs.readFileSync(process.argv[2]));console.log(input.primary.value);\n");
 await assert.rejects(runApp(root),/TypeError/);
 const ids=['source','environment','contract','alternative','counterexample'],intervals=[];
 let arrived=0,active=0,peak=0,checks=0,integrated=false;
 const gate=Promise.withResolvers();
 const jobs=[...ids.map(taskId=>({taskId,title:`探索${taskId}`,instruction:`核验独立假设${taskId}并保存真实证据，不改正式入口`,
  inputPaths:['input.json','app.cjs'],deliverables:[{path:`evidence/${taskId}.json`,mode:'update'}]})),
 {taskId:'adopt',title:'采用证据修复原入口',instruction:'消费五路证据，保持原输入，修复app.cjs并验证输出42',
  inputPaths:ids.map(id=>`evidence/${id}.json`),dependsOn:ids,deliverables:[{path:'app.cjs',mode:'update'}]}];
 coordinator=createParallelCodexCoordinator({projectRoot:root,startTurn:async options=>{
  const id=options.prompt.match(/^Task id: (.+)$/m)[1];
  if(id==='owner'){
   assert.ok(options.tools.some(x=>x.function.name==='task_tree_split_work'));
   const receipt=await options.toolHandler('task_tree_split_work',{reason:'五项竞争假设可独立核验，修复任务消费实际证据',sharedContract:'原目标input.json输出42；原错误为TypeError；不伪造输入，各路独立保存证据，由adopt唯一修改app.cjs',jobs});
   return {status:'completed',output:receipt.hostCompletion.output};
  }
  const part=id.split('.').at(-1);
  if(ids.includes(part)){
   const timing={id,startMs:performance.now()};intervals.push(timing);active++;peak=Math.max(peak,active);
   if(++arrived===5)gate.resolve();await gate.promise;
   let evidence;
   const parsed=JSON.parse(await readFile(path.join(options.cwd,'input.json'),'utf8'));
   if(part==='source')evidence={hypothesis:'输入来源损坏',supported:false,value:parsed.result};
   if(part==='environment'){const {stdout}=await execute(process.execPath,['--version']);evidence={hypothesis:'运行环境缺Node',supported:false,nodeVersion:stdout.trim()};}
   if(part==='contract')evidence={hypothesis:'读取字段不符合实际输入',supported:true,fields:Object.keys(parsed),entry:await readFile(path.join(options.cwd,'app.cjs'),'utf8')};
   if(part==='alternative'){
    await mkdir(path.join(options.cwd,'evidence'),{recursive:true});
    await writeFile(path.join(options.cwd,'evidence','alternative.cjs'),"const fs=require('node:fs');console.log(JSON.parse(fs.readFileSync('input.json')).result)");
    const {stdout}=await execute(process.execPath,['evidence/alternative.cjs'],{cwd:options.cwd});
    evidence={hypothesis:'直接消费result可完成原目标',supported:stdout.trim()==='42',stdout:stdout.trim()};
   }
   if(part==='counterexample'){
    let failure;try{await runApp(options.cwd);}catch(error){failure={exitCode:error.code,typeError:error.stderr.includes('TypeError')};}
    assert.ok(failure?.typeError);evidence={hypothesis:'缺少primary字段时原方法必失效',supported:true,...failure};
   }
   await mkdir(path.join(options.cwd,'evidence'),{recursive:true});
   await writeFile(path.join(options.cwd,`evidence/${part}.json`),JSON.stringify(evidence));
   timing.endMs=performance.now();active--;
  }else if(part==='adopt'){
   assert.equal(arrived,5);assert.equal(active,0);
   const evidence=await Promise.all(ids.map(id=>readFile(path.join(options.cwd,`evidence/${id}.json`),'utf8').then(JSON.parse)));
   assert.equal(evidence[2].supported,true);assert.equal(evidence[3].stdout,'42');
   assert.equal(await readFile(path.join(options.cwd,'input.json'),'utf8'),input);
   await writeFile(path.join(options.cwd,'app.cjs'),"const fs=require('node:fs');const input=JSON.parse(fs.readFileSync(process.argv[2]));console.log(input.result);\n");
   assert.equal((await runApp(options.cwd)).stdout.trim(),'42');integrated=true;
  }else assert.fail('unexpected task '+id);
  return {status:'completed',output:`${id}已完成实际验证`};
 },reviewTurn:async options=>{checks++;assert.equal((await runApp(options.cwd)).stdout.trim(),'42');return {status:'completed',output:'{"verdict":"pass","reason":"原输入和原入口实际返回42"}'};}});
 run=await coordinator.start([{taskId:'owner',nodeId:'ROOT',instruction:'修复app.cjs使用原输入输出42',deliverables:[{path:'app.cjs',mode:'update'}]}],{nodeId:'ROOT',incremental:true,signal:t.signal,objective:'使用原输入完成原入口，不能只交调查报告'});
 const result=await coordinator.wait(run.id);await coordinator.drain();
 assert.equal(result.status,'accepted',result.error);assert.ok(integrated);assert.equal(checks,1);assert.equal(peak,5);
 assert.ok(Math.max(...intervals.map(x=>x.startMs))<Math.min(...intervals.map(x=>x.endMs)),'real overlapping intervals must exist');
 assert.equal((await runApp(root)).stdout.trim(),'42');assert.equal(await readFile(path.join(root,'input.json'),'utf8'),input);
 assert.equal(result.jobs.find(x=>x.taskId==='owner').status,'delegated');
 assert.equal(result.executionTree.nodes.filter(x=>x.parentId==='owner').length,6,'five explorations and the actual delivery successor stay visible');
 t.diagnostic(JSON.stringify({kind:'actual scheduler and Git workspaces; deterministic injected Agent responses, not live model benchmark',peak,checks,intervals,originalEntryOutput:'42',inputUnchanged:true}));
});
