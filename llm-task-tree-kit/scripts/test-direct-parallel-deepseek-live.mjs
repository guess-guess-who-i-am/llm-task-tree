import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtemp,readFile,writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {localNetworkEnvironment} from '../server/network-environment.js';
import {parseTreeNodeFields} from '../server/tree-quality.js';

// Isolated real-provider smoke test. It never writes the user's business tree.
const source=path.resolve(import.meta.dirname,'..');
const project=await mkdtemp(path.join(os.tmpdir(),'direct-deepseek-live-'));
const codexHome=await mkdtemp(path.join(os.tmpdir(),'direct-deepseek-home-'));
const tree='# LLM Task Graph\n\n## ROOT - 两个独立代码任务\n- Problem: 同时完成两项代码交付。\n\n## A - 加法函数\n- Problem: 实现两个数字相加。\n- NextIdea: 新建 sum.mjs 并验证结果。\n- CurrentResult:\n\n## B - 字符串反转\n- Problem: 实现字符串反转。\n- NextIdea: 新建 reverse.mjs 并验证结果。\n- CurrentResult:\n\n# GraphState\n- Current: ROOT\n- Next: ROOT\n\n# Edges\n## E1 - 加法\n- Endpoints: ROOT, A\n## E2 - 反转\n- Endpoints: ROOT, B\n';
await writeFile(path.join(project,'task-tree.md'),tree);
const environment={...process.env,...await localNetworkEnvironment(),CODEX_HOME:codexHome,PORT:'0',TASK_TREE_PROJECT_ROOT:project,TASK_TREE_NO_OPEN:'1',TASK_TREE_QUALITY_MODE:'advisory',TASK_TREE_GLOBAL_ENV_FILE:path.resolve(source,'../.env')};
const child=spawn(process.execPath,[path.join(source,'server.js')],{cwd:source,env:environment,stdio:['ignore','pipe','pipe']});
let stderr='';child.stderr.on('data',chunk=>{stderr+=chunk;});
const started=Date.now();
try {
  const base=await new Promise((resolve,reject)=>{
    let output='';const timer=setTimeout(()=>reject(new Error('IDE startup timeout: '+stderr.slice(-500))),15000);
    child.stdout.on('data',chunk=>{output+=chunk;const match=output.match(/running at (http:\/\/127\.0\.0\.1:\d+)/);if(match){clearTimeout(timer);resolve(match[1]);}});
    child.once('error',reject);
  });
  const tasks=[
    {nodeId:'A',file:'sum.mjs',prompt:'请直接执行 A 节点：创建 sum.mjs，导出函数 sum(a,b) 返回两个有限数字之和；实现后只更新任务树 A 节点的 CurrentResult。不要修改 B 节点或 reverse.mjs。'},
    {nodeId:'B',file:'reverse.mjs',prompt:'请直接执行 B 节点：创建 reverse.mjs，导出函数 reverse(s) 返回输入字符串按 Unicode 字符反转后的结果；实现后只更新任务树 B 节点的 CurrentResult。不要修改 A 节点或 sum.mjs。'}
  ];
  const startedRuns=await Promise.all(tasks.map(async task=>{
    const response=await fetch(base+'/api/codex/run',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({progress:true,treeId:'method',nodeId:task.nodeId,prompt:task.prompt})});
    const payload=await response.json();assert.equal(response.status,202,JSON.stringify(payload));
    return {task,id:payload.id};
  }));
  const deadline=Date.now()+600000;
  let observedOverlap=false,latest=[];
  while(Date.now()<deadline){
    latest=await Promise.all(startedRuns.map(async run=>(await (await fetch(base+'/api/codex/run/'+run.id)).json()).run));
    observedOverlap ||= latest.every(run=>['starting','running'].includes(run.status));
    if(latest.every(run=>!['starting','running','stopping'].includes(run.status)))break;
    await new Promise(resolve=>setTimeout(resolve,1000));
  }
  assert.ok(latest.every(run=>run.status==='completed'),JSON.stringify(latest.map(run=>({nodeId:run.nodeId,status:run.status,error:run.error}))));
  const [sum,reverse]=await Promise.all(tasks.map(async task=>import(pathToFileURL(path.join(project,task.file)).href)));
  assert.equal(sum.sum(2,3),5);
  assert.equal(reverse.reverse('你好A'),'A好你');
  const finalTree=await readFile(path.join(project,'task-tree.md'),'utf8');
  const treeNodes=parseTreeNodeFields(finalTree);
  for(const task of tasks){
    const node=treeNodes.find(item=>item.id===task.nodeId);
    assert.ok(node,'missing '+task.nodeId+' node');
    assert.ok(node.fields.CurrentResult?.trim(),'model did not write '+task.nodeId+' result');
  }
  console.log(JSON.stringify({ok:true,project,elapsedMs:Date.now()-started,observedOverlap,runs:latest.map(run=>({nodeId:run.nodeId,status:run.status}))}));
} finally { child.kill(); }
