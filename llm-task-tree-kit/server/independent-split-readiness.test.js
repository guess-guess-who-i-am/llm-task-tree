import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createParallelCodexCoordinator} from './codex-coordinator.js';
import {createGitWorkspaceManager} from './parallel-worktree.js';

const parentInstruction='按已确认输入交付两个独立结果：alpha.json的value为甲方案，beta.json的value为乙方案；各结果遵循共享接口，分别验证并保存最终文件。';
const sharedContract='每个结果都是JSON对象，字段严格为version和value；version固定为1，value保持已确认的中文原值。';
const expected={alpha:{version:1,value:'甲方案'},beta:{version:1,value:'乙方案'}};
const jobs=()=>['alpha','beta'].map(id=>({taskId:id,title:`交付${id}`,instruction:`独立交付${id}.json：value为${expected[id].value}；遵循已确认共享接口，直接保存最终文件并验证内容。`,
  writeSet:[`${id}.json`],deliverables:[{path:`${id}.json`,mode:'update'}],acceptanceCriteria:[`${id}.json的version为1且value为${expected[id].value}`],dependsOn:[]}));

async function fixture(t,{guardControl=false}={}){
  const root=await mkdtemp(path.join(os.tmpdir(),'independent-split-project-'));
  const tempRoot=await mkdtemp(path.join(os.tmpdir(),'independent-split-state-'));
  t.after(async()=>{await rm(tempRoot,{recursive:true,force:true});await rm(root,{recursive:true,force:true});});
  await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 交接已明确的独立成果\n- Problem: 子任务无需重复调查即可直接交付\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
  const calls=[],rejections=[];let splitError,checks=0;
  const coordinator=createParallelCodexCoordinator({projectRoot:root,workspace:createGitWorkspaceManager({projectRoot:root,tempRoot}),
    startTurn:async options=>{
      const taskId=options.prompt.match(/^Task id: (.+)$/m)?.[1];calls.push(taskId);
      await options.onAccepted?.({threadId:`fixture-${taskId}`,turnId:taskId});
      if(taskId==='parent'){
        assert.ok(options.prompt.includes(parentInstruction),'the initial parent turn already receives the exact task inputs');
        assert.ok(options.prompt.includes(sharedContract),'the initial parent turn already receives the confirmed shared interface');
        if(guardControl){
          for(const children of [
            [{...jobs()[0],instruction:parentInstruction},jobs()[1]],
            [jobs()[0],{...jobs()[0],taskId:'duplicate-alpha'}]
          ]){
            await assert.rejects(options.toolHandler('task_tree_split_work',{reason:'拒绝原样转派及重复范围',jobs:children}),error=>{
              rejections.push(error.code);return error.code==='SPLIT_DUPLICATE_SCOPE';
            });
          }
          await Promise.all(Object.entries(expected).map(([id,value])=>writeFile(path.join(options.cwd,`${id}.json`),JSON.stringify(value))));
        }else{
          // This is the parent's first business action: no read/write/exec
          // notification or filesystem operation precedes the split request.
          try {
            const receipt=await options.toolHandler('task_tree_split_work',{reason:'输入和接口已确认，两份最终结果互不消费，可直接并行交付',jobs:jobs()});
            assert.equal(receipt.hostCompletion.status,'completed');
          }catch(error){splitError=error.code;throw error;}
        }
      }else{
        const id=taskId?.replace(/^parent\./,'');assert.ok(expected[id],'only the two concrete final-result children may start');
        assert.ok(options.prompt.includes(sharedContract),'each child inherits the exact confirmed shared interface');
        assert.ok(options.prompt.includes(expected[id].value),'each child receives its own confirmed input');
        await writeFile(path.join(options.cwd,`${id}.json`),JSON.stringify(expected[id]));
      }
      return {status:'completed',threadId:`fixture-${taskId}`,output:'已保存分配的最终结果'};
    },
    reviewTurn:async options=>{
      checks++;
      for(const [id,value] of Object.entries(expected))assert.deepEqual(JSON.parse(await readFile(path.join(options.cwd,`${id}.json`),'utf8')),value);
      return {status:'completed',output:'{"verdict":"pass","reason":"两个真实最终结果均遵循已确认接口与输入"}'};
    }
  });
  const run=await coordinator.start([{taskId:'parent',nodeId:'ROOT',instruction:parentInstruction,writeSet:['alpha.json','beta.json'],
    deliverables:[{path:'alpha.json',mode:'update'},{path:'beta.json',mode:'update'}],dependsOn:[]}],{incremental:true,finalReviewOnly:true,sharedContract});
  const done=await coordinator.wait(run.id);await coordinator.drain();
  return {root,done,calls,rejections,get splitError(){return splitError;},get checks(){return checks;}};
}

test('a worker with confirmed inputs and interface can immediately split independent final deliveries without a business-tool preflight',{timeout:30000},async t=>{
  const state=await fixture(t);
  assert.equal(state.splitError,undefined,'confirmed handoff must not be rejected for SPLIT_NO_PROGRESS merely because this worker has not repeated investigation');
  assert.equal(state.done.status,'accepted',state.done.error);assert.equal(state.checks,1);
  assert.deepEqual([...state.calls].sort(),['parent','parent.alpha','parent.beta']);
  for(const [id,value] of Object.entries(expected))assert.deepEqual(JSON.parse(await readFile(path.join(state.root,`${id}.json`),'utf8')),value);
});

test('immediate subdivision still rejects unchanged parent delegation and duplicate child scopes before creating children',{timeout:30000},async t=>{
  const state=await fixture(t,{guardControl:true});
  assert.deepEqual(state.rejections,['SPLIT_DUPLICATE_SCOPE','SPLIT_DUPLICATE_SCOPE']);
  assert.deepEqual(state.calls,['parent']);assert.equal(state.done.jobs.length,1);
  assert.equal(state.done.status,'accepted',state.done.error);assert.equal(state.checks,1);
});
