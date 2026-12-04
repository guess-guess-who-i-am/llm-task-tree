import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,copyFile,rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {fileURLToPath} from 'node:url';
import {existsSync} from 'node:fs';
import {createAgentRuntime} from './agent-runtime.js';
import {startDeepSeekTurn} from './deepseek-run.js';
import {createDirectNodeWorkspace} from './direct-node-workspace.js';

const kitRoot=fileURLToPath(new URL('../',import.meta.url));
const hookRoot=existsSync(path.join(kitRoot,'.codex/hooks/stop-postflight.mjs')) ? path.join(kitRoot,'.codex/hooks') : path.join(kitRoot,'templates/codex/hooks');
const tree='# LLM Task Graph\n\n## ROOT - 交付目标\n- Problem: 如何交付？\n- CurrentResult: 产物已建立，待验证。\n\n## N1 - 执行节点\n- Problem: 如何完成实现？\n- CurrentResult: 待验证。\n\n# GraphState\n- Current: ROOT\n- Next: ROOT\n\n# Edges\n';

async function fixture(t) {
  const root=await mkdtemp(path.join(os.tmpdir(),'review-real-postflight-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  await mkdir(path.join(root,'.codex/hooks'),{recursive:true});
  await mkdir(path.join(root,'llm-task-tree'),{recursive:true});
  await writeFile(path.join(root,'llm-task-tree/task-tree.config.json'),JSON.stringify({sharedKitDir:kitRoot}));
  for(const script of ['turn-start.mjs','stop-postflight.mjs'])await copyFile(path.join(hookRoot,script),path.join(root,'.codex/hooks',script));
  await writeFile(path.join(root,'task-tree.md'),tree);
  await writeFile(path.join(root,'task-trees.json'),JSON.stringify({activeMethod:'method',trees:[{id:'method',role:'method',path:'task-tree.md',flowEnabled:false}]}));
  await writeFile(path.join(root,'.codex/hooks.json'),JSON.stringify({hooks:Object.fromEntries([['UserPromptSubmit','turn-start.mjs'],['Stop','stop-postflight.mjs']].map(([event,script])=>[event,[{hooks:[{type:'command',command:`"${process.execPath}" .codex/hooks/${script}`}]}]]))}));
  return root;
}

for(const verdict of ['pass','failed','blocked'])test(`real Stop records ${verdict} after review repair with one model request`,async t=>{
  const root=await fixture(t),requests=[];
  const review={verdict,reason:verdict==='pass'?'修复与测试通过':verdict==='blocked'?'外部服务离线，待恢复后核验':'修复后断言失败',evidence:['实际断言结果'],...(verdict==='failed'?{rootCause:'接口值仍错误',issues:[{id:'value',problem:'接口值仍错误'}]}:{})};
  t.mock.method(globalThis,'fetch',async(_url,init)=>{
    requests.push(JSON.parse(init.body));
    // A real on-disk repair, after UserPromptSubmit recorded the baseline.
    await writeFile(path.join(root,'result.js'),'export const value=42;\n');
    await writeFile(path.join(root,'task-tree.md'),tree.replace('产物已建立，待验证。','检查有实际结果。').replace('待验证。',verdict==='pass'?'实际断言通过。':'实际断言失败。'));
    return new Response(JSON.stringify({choices:[{message:{tool_calls:[{id:'submit',type:'function',function:{name:'completion_review_submit',arguments:JSON.stringify(review)}}]},finish_reason:'tool_calls'}]}),{headers:{'content-type':'application/json'}});
  });
  const result=await startDeepSeekTurn({cwd:root,prompt:'最后核对',completionReview:true,stopHookPolicy:'fail',waitForCompletion:true,
    environment:{TASK_TREE_GLOBAL_ENV_FILE:path.join(root,'absent.env'),MODEL_AGENT_MAIN_BASE_URL:'https://fixture.invalid',MODEL_AGENT_MAIN_API_KEY:'fixture',MODEL_AGENT_MAIN_MODEL:'fixture',TASK_TREE_CONTEXT_NODE_ID:'N1'},
    runtimeFactory:args=>createAgentRuntime({...args,homeDir:root,codexHome:path.join(root,'absent-home'),treeBridgeFactory:async()=>({tools:[],instructions:'',close:async()=>{}})})});
  assert.equal(result.status,'completed',result.error?.message);
  assert.equal(JSON.parse(result.structuredOutput).verdict,verdict,'failed verdict must remain failed for the applying consumer');
  assert.equal(requests.length,1,'no acknowledgement, retry or extra checker LLM call');
  const status=JSON.parse(await readFile(path.join(root,'.task-tree-maintenance/latest/status.json'),'utf8'));
  assert.equal(status.ok,true,JSON.stringify(status.issues));
  assert.ok(status.repairs.some(r=>r.code==='STEP_EVIDENCE_CREATED'));
  const step=JSON.parse(await readFile(path.join(root,'scripts/steps/N1/latest/step.json'),'utf8'));
  assert.deepEqual(step.substeps.at(-1).completionReview,review);
  assert.equal(step.substeps.at(-1).outputs[0].path,'result.js');
});

for(const verdict of ['pass','failed','blocked'])test(`real Stop accepts document-only correction with tree consistency and preserves ${verdict} in one request`,async t=>{
  const root=await fixture(t);let requests=0;
  const review={verdict,reason:verdict==='blocked'?'必要外部来源离线，待恢复后续接':'已修正文献获取方式',evidence:['PDF已存在且方案引用一致'],...(verdict==='failed'?{issues:[{id:'reference',problem:'必要来源结论与原文不符'}]}:{}),treeState:{status:'consistent',reason:'N1已记录交付物与缺口，此次勘误不改变任务进度'}};
  t.mock.method(globalThis,'fetch',async()=>{
    requests++;
    await mkdir(path.join(root,'knowledge-base'),{recursive:true});
    await writeFile(path.join(root,'knowledge-base/schema.md'),'Meehl 1954 已获取开放PDF。\n');
    return new Response(JSON.stringify({choices:[{message:{tool_calls:[{id:'submit',type:'function',function:{name:'completion_review_submit',arguments:JSON.stringify(review)}}]},finish_reason:'tool_calls'}]}),{headers:{'content-type':'application/json'}});
  });
  const result=await startDeepSeekTurn({cwd:root,prompt:'最后核对',completionReview:true,stopHookPolicy:'fail',waitForCompletion:true,
    environment:{TASK_TREE_GLOBAL_ENV_FILE:path.join(root,'absent.env'),MODEL_AGENT_MAIN_BASE_URL:'https://fixture.invalid',MODEL_AGENT_MAIN_API_KEY:'fixture',MODEL_AGENT_MAIN_MODEL:'fixture',TASK_TREE_CONTEXT_NODE_ID:'N1'},
    runtimeFactory:args=>createAgentRuntime({...args,homeDir:root,codexHome:path.join(root,'absent-home'),treeBridgeFactory:async()=>({tools:[],instructions:'',close:async()=>{}})})});
  assert.equal(result.status,'completed',result.error?.message);
  assert.equal(JSON.parse(result.structuredOutput).verdict,verdict);
  assert.equal(requests,1,'no extra confirmation or reviewer');
  assert.equal(await readFile(path.join(root,'task-tree.md'),'utf8'),tree);
  const status=JSON.parse(await readFile(path.join(root,'.task-tree-maintenance/latest/status.json'),'utf8'));
  assert.equal(status.ok,true,JSON.stringify(status.issues));
});

test('real reviewer Stop remains blocked on repeated unresolved maintenance instead of silently passing',async t=>{
  const root=await fixture(t);
  const runtime=await createAgentRuntime({cwd:root,homeDir:root,codexHome:path.join(root,'absent-home'),treeBridgeFactory:async()=>({tools:[],instructions:'',close:async()=>{}})});
  try{
    const input={session_id:'repeat',turn_id:'one',execution_node_id:'N1',completion_review:{verdict:'pass',reason:'修复已验证',evidence:['断言']}};
    await runtime.hooks('UserPromptSubmit',input);
    await writeFile(path.join(root,'result.js'),'export const value=42;');
    for(const stop_hook_active of [false,true]){
      const stop=await runtime.hooks('Stop',{...input,stop_hook_active});
      assert.equal(stop.blocked,true,'second attempt must not waive tree maintenance');
      assert.equal(stop.maintenanceOnly,true);
    }
  }finally{await runtime.close();}
});

test('legacy reviewer maintenance failure returns to execution instead of repairing in the checker',async t=>{
  const root=await fixture(t);let requests=0,repairs=0;
  const review={verdict:'pass',reason:'真实验证已通过',evidence:['返回42已断言']};
  t.mock.method(globalThis,'fetch',async(_url,init)=>{
    requests++;
    if(requests===1){
      await writeFile(path.join(root,'result.js'),'export const value=42;\n');
    }else{
      assert.match(JSON.parse(init.body).messages.at(-1).content,/只补齐.*维护/);
    }
    assert.ok(requests<=2,'must not add another checker or repeat artifact work');
    const args=requests===1?review:{...review,treeState:{status:'consistent',reason:'N1已有结论与实际一致，修改只纠正文档事实'}};
    return new Response(JSON.stringify({choices:[{message:{tool_calls:[{id:'submit',type:'function',function:{name:'completion_review_submit',arguments:JSON.stringify(args)}}]},finish_reason:'tool_calls'}]}),{headers:{'content-type':'application/json'}});
  });
  const result=await startDeepSeekTurn({cwd:root,prompt:'最后核对',completionReview:true,stopHookPolicy:'fail',waitForCompletion:true,
    environment:{TASK_TREE_GLOBAL_ENV_FILE:path.join(root,'absent.env'),MODEL_AGENT_MAIN_BASE_URL:'https://fixture.invalid',MODEL_AGENT_MAIN_API_KEY:'fixture',MODEL_AGENT_MAIN_MODEL:'fixture',TASK_TREE_CONTEXT_NODE_ID:'N1'},
    runtimeFactory:args=>createAgentRuntime({...args,homeDir:root,codexHome:path.join(root,'absent-home'),treeBridgeFactory:async()=>({tools:[],instructions:'',close:async()=>{}})})});
  assert.equal(result.status,'failed');assert.equal(requests,1,'no reviewer repair loop');
  assert.match(result.error.message,/回交执行阶段修复/);
  const status=JSON.parse(await readFile(path.join(root,'.task-tree-maintenance/latest/status.json'),'utf8'));
  assert.equal(status.ok,false);
  assert.deepEqual(status.substantiveFiles,['result.js'],'backups must not count as new work');
  assert.equal(await readFile(path.join(root,'task-tree.md'),'utf8'),tree);
});

test('real Stop retains ordinary engineering obligations without a host review verdict',async t=>{
  const root=await fixture(t);
  const runtime=await createAgentRuntime({cwd:root,homeDir:root,codexHome:path.join(root,'absent-home'),treeBridgeFactory:async()=>({tools:[],instructions:'',close:async()=>{}})});
  try {
    const input={session_id:'ordinary',turn_id:'one',execution_node_id:'N1'};
    await runtime.hooks('UserPromptSubmit',input);
    await writeFile(path.join(root,'result.js'),'export const value=42;');
    const stop=await runtime.hooks('Stop',input);
    assert.equal(stop.blocked,true);
    assert.match(stop.context,/STEP_EVIDENCE_MISSING/);
  } finally {await runtime.close();}
});

test('host timing diagnostics alone never trigger business tree maintenance',async t=>{
  const root=await fixture(t);
  const runtime=await createAgentRuntime({cwd:root,homeDir:root,codexHome:path.join(root,'absent-home'),treeBridgeFactory:async()=>({tools:[],instructions:'',close:async()=>{}})});
  try{
    const input={session_id:'diagnostics-only',turn_id:'one',execution_node_id:'N1'};
    await runtime.hooks('UserPromptSubmit',input);
    await mkdir(path.join(root,'.task-tree-diagnostics'));
    await writeFile(path.join(root,'.task-tree-diagnostics/timing.jsonl'),'fixture timing, not product work\n');
    const stop=await runtime.hooks('Stop',input);
    assert.equal(stop.blocked,false,stop.context);
    const status=JSON.parse(await readFile(path.join(root,'.task-tree-maintenance/latest/status.json'),'utf8'));
    assert.deepEqual(status.substantiveFiles,[]);
    assert.equal(existsSync(path.join(root,'scripts/steps')),false);
  }finally{await runtime.close();}
});

for(const legacy of [false,true])test(`branch hook selects an unregistered execution subtree without project migration (legacy=${legacy})`,async t=>{
  const root=await fixture(t);
  if(legacy)for(const name of ['turn-start','stop-postflight'])await copyFile(new URL(`./fixtures/legacy-hooks/${name}.mjs`,import.meta.url),path.join(root,`.codex/hooks/${name}.mjs`));
  const savedHook=await readFile(path.join(root,'.codex/hooks/turn-start.mjs'),'utf8');
  await mkdir(path.join(root,'subtrees'));
  const branch=tree.replaceAll('N1','P_branch');
  await writeFile(path.join(root,'subtrees/P_branch.md'),branch);
  const runtime=await createAgentRuntime({cwd:root,homeDir:root,codexHome:path.join(root,'absent-home'),treeBridgeFactory:async()=>({tools:[],instructions:'',close:async()=>{}})});
  try{
    const input={session_id:'branch',turn_id:'one',execution_node_id:'P_branch',execution_tree_file:'subtrees/P_branch.md'};
    await runtime.hooks('UserPromptSubmit',input);
    const marker=JSON.parse(await readFile(path.join(root,'.task-tree-maintenance/turns/branch-one.json'),'utf8'));
    assert.equal(marker.activeTreePath,'subtrees/P_branch.md');
    assert.notEqual(marker.activeTreeId,'method');
    await writeFile(path.join(root,'result.js'),'export const value=42;');
    await writeFile(path.join(root,'subtrees/P_branch.md'),branch.replace('待验证。','实际返回42。'));
    const stop=await runtime.hooks('Stop',input);
    assert.equal(stop.blocked,false,stop.context);
    const status=JSON.parse(await readFile(path.join(root,'.task-tree-maintenance/latest/status.json'),'utf8'));
    assert.equal(status.tree.path,'subtrees/P_branch.md');
    const step=JSON.parse(await readFile(path.join(root,'scripts/steps/P_branch/latest/step.json'),'utf8'));
    assert.equal(step.nodeId,'P_branch');
    assert.equal(existsSync(path.join(root,'scripts/steps/N1')),false);
    assert.equal(await readFile(path.join(root,'task-tree.md'),'utf8'),tree);
    assert.equal(await readFile(path.join(root,'.codex/hooks/turn-start.mjs'),'utf8'),savedHook,'host dispatch must not rewrite installed project hooks');
  }finally{await runtime.close();}
});

test('merge conflict Stop does not ask the resolver to redo business tree or step maintenance',async t=>{
  const root=await fixture(t);
  const runtime=await createAgentRuntime({cwd:root,homeDir:root,codexHome:path.join(root,'absent-home'),treeBridgeFactory:async()=>({tools:[],instructions:'',close:async()=>{}})});
  try{
    const input={session_id:'merge',turn_id:'one',execution_mode:'merge-conflict'};
    await runtime.hooks('UserPromptSubmit',input);
    await writeFile(path.join(root,'result.js'),'export const merged=42;');
    const stop=await runtime.hooks('Stop',input);
    assert.equal(stop.blocked,false,stop.context);
    const status=JSON.parse(await readFile(path.join(root,'.task-tree-maintenance/latest/status.json'),'utf8'));
    assert.equal(status.bypassed,true);
    assert.equal(await readFile(path.join(root,'task-tree.md'),'utf8'),tree);
    assert.equal(existsSync(path.join(root,'scripts/steps')),false);
  }finally{await runtime.close();}
});

test('reviewing another registered tree uses its node, not the global active tree or focus',async t=>{
  const root=await fixture(t);
  await mkdir(path.join(root,'trees'));
  const other=tree.replaceAll('N1','N9');
  await writeFile(path.join(root,'trees/work.md'),other);
  await writeFile(path.join(root,'task-trees.json'),JSON.stringify({activeMethod:'method',trees:[
    {id:'method',role:'method',path:'task-tree.md',flowEnabled:false},
    {id:'work',role:'method',path:'trees/work.md',flowEnabled:false}]}));
  const runtime=await createAgentRuntime({cwd:root,homeDir:root,codexHome:path.join(root,'absent-home'),treeBridgeFactory:async()=>({tools:[],instructions:'',close:async()=>{}})});
  try {
    const input={session_id:'other',turn_id:'one',execution_node_id:'N9',execution_tree_file:'trees/work.md'};
    await runtime.hooks('UserPromptSubmit',input);
    await writeFile(path.join(root,'result.js'),'export const value=42;');
    await writeFile(path.join(root,'trees/work.md'),other.replace('产物已建立，待验证。','产物已整合。').replace('待验证。','实际返回42。'));
    const stop=await runtime.hooks('Stop',{...input,completion_review:{verdict:'pass',reason:'通过',evidence:['实际断言']}});
    assert.equal(stop.blocked,false,stop.context);
    const status=JSON.parse(await readFile(path.join(root,'.task-tree-maintenance/latest/status.json'),'utf8'));
    assert.equal(status.activeTree.id,'work');
    assert.equal(await readFile(path.join(root,'task-tree.md'),'utf8'),tree);
    const step=JSON.parse(await readFile(path.join(root,'scripts/steps/N9/latest/step.json'),'utf8'));
    assert.equal(step.nodeId,'N9');
  }finally{await runtime.close();}
});

for(const updateTree of [true,false])test(`real rejected candidate is repaired by execution before read-only recheck (worker tree changed=${updateTree})`,async t=>{
  const root=await fixture(t);let requests=0,checks=0,repairs=0;
  t.mock.method(globalThis,'fetch',async()=>{
    requests++;
    return new Response(JSON.stringify({choices:[{message:{tool_calls:[{id:'submit',type:'function',function:{name:'completion_review_submit',arguments:JSON.stringify(checks===1
      ?{verdict:'failed',reason:'候选仍返回0',evidence:['已读result.js'],issues:[{id:'value',problem:'应返回42',files:['result.js'],acceptanceCriteria:'返回42'}],dependencyScope:{complete:false,files:[]}}
      :{verdict:'pass',reason:'修复并验证返回42',evidence:['候选实际返回42'],dependencyScope:{complete:false,files:[]}})}}]},finish_reason:'tool_calls'}]}),{headers:{'content-type':'application/json'}});
  });
  const executor=createDirectNodeWorkspace({projectRoot:root,reviewTurn:async options=>{
    checks++;
    const runtime=await createAgentRuntime({cwd:options.cwd,environment:options.environment,homeDir:root,codexHome:path.join(root,'absent-home'),treeBridgeFactory:async()=>({tools:[],instructions:'',close:async()=>{}})});
    assert.equal(await readFile(path.join(options.cwd,'result.js'),'utf8'),`export const value=${checks===1?0:42};\n`);
    return startDeepSeekTurn({...options,environment:{...options.environment,TASK_TREE_GLOBAL_ENV_FILE:path.join(root,'absent.env'),MODEL_AGENT_MAIN_BASE_URL:'https://fixture.invalid',MODEL_AGENT_MAIN_API_KEY:'fixture',MODEL_AGENT_MAIN_MODEL:'fixture'},runtimeFactory:async()=>runtime});
  }});
  const state=await executor.prepare('postflight-repair');
  await writeFile(path.join(state.workerPath,'result.js'),'export const value=0;\n');
  if(updateTree)await writeFile(path.join(state.workerPath,'task-tree.md'),tree.replace('产物已建立，待验证。','仍返回0，等待验收。'));
  const receipt=await executor.finish(state,{nodeId:'N1',objective:'返回42',status:'completed',output:'待最终验收',repairCandidate:async({candidatePath})=>{
    repairs++;
    const runtime=await createAgentRuntime({cwd:candidatePath,homeDir:root,codexHome:path.join(root,'absent-home'),treeBridgeFactory:async()=>({tools:[],instructions:'',close:async()=>{}})});
    try{
      const input={session_id:'owner-repair',turn_id:'one',execution_node_id:'N1',execution_tree_file:'task-tree.md'};
      await runtime.hooks('UserPromptSubmit',input);
      await writeFile(path.join(candidatePath,'result.js'),'export const value=42;\n');
      await writeFile(path.join(candidatePath,'task-tree.md'),tree.replace('产物已建立，待验证。','已修复并验证返回42。').replace('待验证。','实际返回42。'));
      const stop=await runtime.hooks('Stop',input);
      assert.equal(stop.blocked,false,stop.context);
    }finally{await runtime.close();}
    return {output:'执行阶段修复并验证返回42'};
  }});
  assert.equal(receipt.status,'completed');
  assert.equal(checks,2);assert.equal(requests,2);assert.equal(repairs,1);
  assert.equal(await readFile(path.join(root,'result.js'),'utf8'),'export const value=42;\n');
  const step=JSON.parse(await readFile(path.join(root,'scripts/steps/N1/latest/step.json'),'utf8'));
  assert.equal(step.nodeId,'N1');
  assert.match(await readFile(path.join(root,'task-tree.md'),'utf8'),/已修复并验证返回42/);
});

test('six isolated final reviewers save their own receipts concurrently without cross-node pollution',async t=>{
  const roots=await Promise.all(Array.from({length:6},()=>fixture(t)));
  await Promise.all(roots.map(async(root,index)=>{
    const runtime=await createAgentRuntime({cwd:root,homeDir:root,codexHome:path.join(root,'absent-home'),treeBridgeFactory:async()=>({tools:[],instructions:'',close:async()=>{}})});
    try {
      const input={session_id:`parallel-${index}`,turn_id:'one',execution_node_id:'N1'};
      await runtime.hooks('UserPromptSubmit',input);
      await writeFile(path.join(root,`result-${index}.js`),`export const value=${index};`);
      if(index%2===0)await writeFile(path.join(root,'task-tree.md'),tree.replace('待验证。',`实际结果${index}已验证。`));
      const review={verdict:'pass',reason:`独立节点${index}完成`,evidence:[`实际结果${index}`],...(index%2?{treeState:{status:'consistent',reason:'当前结论与缺口准确'}}:{})};
      const stop=await runtime.hooks('Stop',{...input,completion_review:review});
      assert.equal(stop.blocked,false,stop.context);
      const step=JSON.parse(await readFile(path.join(root,'scripts/steps/N1/latest/step.json'),'utf8'));
      assert.deepEqual(step.substeps.at(-1).completionReview,review);
      assert.deepEqual(step.substeps.at(-1).outputs,[{path:`result-${index}.js`}]);
    }finally{await runtime.close();}
  }));
});
