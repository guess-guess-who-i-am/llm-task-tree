import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {buildRepairTaskBaseline} from './repair-task-context.js';
import {createDeepSeekContext} from './deepseek-context.js';
import {startDeepSeekTurn} from './deepseek-run.js';
import {readRequestText} from './test-request-body.js';

const owner={taskId:'api',instruction:'保留 f([s,n])；不得删除患者数据。\n完整用户要求：'+ '有效约束。'.repeat(300)+'末尾约束 ZX-17',
  acceptanceCriteria:['原接口仍接受一个数组；空输入返回空数组。'],
  deliverables:[{path:'api.py',mode:'update'}],sharedContract:'返回对象字段为 score；不得改名。'};
const marker='【返修任务基线（约束参考）】';

test('repair baseline preserves full requirements and both interface contracts without summaries or truncation',()=>{
  const before=structuredClone(owner),run={sharedContract:'跨分支调用 f([s,n])'};
  const baseline=buildRepairTaskBaseline(run,owner);
  const contract=JSON.parse(baseline.split('\n').at(-1));
  assert.equal(contract.originalRequirements,owner.instruction);
  assert.deepEqual(contract.acceptanceCriteria,owner.acceptanceCriteria);
  assert.deepEqual(contract.deliverables,owner.deliverables);
  assert.deepEqual(contract.sharedContracts,[run.sharedContract,owner.sharedContract]);
  assert.deepEqual(owner,before);
  assert.match(baseline,/不是要求重做原项目/);
  assert.match(baseline,/最新用户要求优先/);
  assert.deepEqual(JSON.parse(buildRepairTaskBaseline({sharedContract:owner.sharedContract},owner).split('\n').at(-1)).sharedContracts,[owner.sharedContract]);
});

test('repair baseline needs neither a previous session nor an optional task file',()=>{
  const contract=JSON.parse(buildRepairTaskBaseline({},owner).split('\n').at(-1));
  assert.equal(contract.originalRequirements,owner.instruction);
  assert.equal(contract.taskFile,undefined);
});

test('repair child keeps its own task while ancestor contracts remain references without replaying ancestor state',()=>{
  const child={taskId:'repair-a',instruction:'只修复a.txt的错误内容',acceptanceCriteria:['a.txt内容正确'],deliverables:[{path:'a.txt',mode:'update'}]};
  const ancestor={taskId:'parent',instruction:'保存两个文件；不得改动未受影响的b.txt',acceptanceCriteria:['a.txt和b.txt均保留'],
    sharedContract:'文件保持UTF-8',taskFile:'tasks/parent.md',output:'ANCESTOR_OUTPUT_DO_NOT_REPLAY',
    nextIdea:'ANCESTOR_NEXT_DO_NOT_REPLAY',jobs:[{instruction:'SIBLING_TASK_DO_NOT_REPLAY'}]};
  const before=structuredClone(ancestor);
  const baseline=buildRepairTaskBaseline({},child,{ancestors:[ancestor,ancestor,child]});
  const contract=JSON.parse(baseline.split('\n').at(-1));
  assert.equal(contract.originalRequirements,child.instruction);
  assert.deepEqual(contract.acceptanceCriteria,child.acceptanceCriteria);
  assert.deepEqual(contract.deliverables,child.deliverables);
  assert.deepEqual(contract.ancestorContractReferences,[{taskId:ancestor.taskId,originalRequirements:ancestor.instruction,
    acceptanceCriteria:ancestor.acceptanceCriteria,sharedContract:ancestor.sharedContract,taskFile:ancestor.taskFile}]);
  assert.match(baseline,/祖先.*仅.*当前子范围.*约束参考/);
  assert.doesNotMatch(baseline,/ANCESTOR_OUTPUT_DO_NOT_REPLAY|ANCESTOR_NEXT_DO_NOT_REPLAY|SIBLING_TASK_DO_NOT_REPLAY/);
  assert.deepEqual(ancestor,before);
});

test('compaction preserves the exact repair baseline even if the history summary forgets every interface',async()=>{
  const baseline={role:'system',content:buildRepairTaskBaseline({},owner)};
  const current={role:'user',content:'只修复空输入返回值，不重新实现已有功能。'};
  let calls=0;
  const source=[baseline,...Array.from({length:10},(_,i)=>({role:i%2?'user':'assistant',content:'历史调查记录。'.repeat(4000)})),current];
  const context=createDeepSeekContext({protectedMessages:[current],summarize:async batch=>{
    calls++;assert.ok(!batch.includes(marker),'fixed requirements must not depend on a lossy summary');
    return '此前已交付代码，继续修复空输入。';
  }});
  const result=await context.prepare(source,{handoff:true});
  assert.ok(calls>0);
  assert.equal(result.filter(m=>m.content===baseline.content).length,1);
  assert.ok(result.includes(current));
  assert.deepEqual(JSON.parse(result.find(m=>m.content===baseline.content).content.split('\n').at(-1)).acceptanceCriteria,owner.acceptanceCriteria);
});

test('real model transport includes one baseline per resumed turn without accumulating it in dialogue',{timeout:15000},async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'repair-baseline-transport-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const requests=[],saved=new Map(),baseline=buildRepairTaskBaseline({},owner);
  const provider=http.createServer(async(req,res)=>{
    const raw=await readRequestText(req);requests.push(JSON.parse(raw));
    res.writeHead(200,{'content-type':'application/json'});
    res.end(JSON.stringify({choices:[{message:{content:'已保留原接口，修复空输入。'},finish_reason:'stop'}]}));
  });
  await new Promise(resolve=>provider.listen(0,'127.0.0.1',resolve));t.after(()=>new Promise(resolve=>provider.close(resolve)));
  const options={cwd:root,waitForCompletion:true,systemPrompt:baseline,
    environment:{CODEX_HOME:root,TASK_TREE_GLOBAL_ENV_FILE:path.join(root,'none.env'),TASK_TREE_API_CONNECTIONS_FILE:path.join(root,'none.json'),
      MODEL_AGENT_MAIN_BASE_URL:`http://127.0.0.1:${provider.address().port}`,MODEL_AGENT_MAIN_API_KEY:'fixture',MODEL_AGENT_MAIN_MODEL:'fixture',MODEL_AGENT_MAIN_FALLBACK_BASE_URLS:'',MODEL_AGENT_MAIN_FALLBACK_MODELS:''},
    runtimeFactory:async()=>({systemPrompt:'按当前用户要求实现。',tools:[],hookSources:[],hooks:async()=>({}),
      loadDialogue:async id=>saved.get(id),saveDialogue:async(id,messages)=>saved.set(id,structuredClone(messages)),close:async()=>{}})};
  const first=await startDeepSeekTurn({...options,prompt:'只修复空输入。'});
  assert.equal(first.status,'completed',first.error?.message);
  const second=await startDeepSeekTurn({...options,threadId:first.threadId,prompt:'继续修复边界输入。'});
  assert.equal(second.status,'completed',second.error?.message);
  assert.equal(requests.length,2);
  for(const request of requests){
    assert.equal(request.messages.filter(m=>m.role==='system'&&m.content===baseline).length,1);
    assert.ok(!request.messages.some(m=>m.role==='user'&&m.content.includes(marker)));
  }
  assert.ok(requests[1].messages.some(m=>m.role==='user'&&m.content==='只修复空输入。'),'resuming preserves prior user requirements');
  assert.ok([...saved.values()].every(messages=>!messages.some(m=>m.role==='system'&&m.content.includes(marker))));
});
