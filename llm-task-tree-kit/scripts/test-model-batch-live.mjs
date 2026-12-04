import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtemp,readFile,writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {startDeepSeekTurn} from '../server/deepseek-run.js';
import {localNetworkEnvironment} from '../server/network-environment.js';

async function verifyReport(report) {
  assert.equal(report.status,'completed',report.error?.message);
  assert.match(report.output,/36/);
  assert.match(report.output.replace(/\*\*/g,''),/(?:本轮(?:状态[：:]\s*)?已完成|已完成本轮)/);
  assert.equal(report.timing.tools.filter(t=>t.toolName==='read_file').length,8);
  assert.ok(report.timing.rounds.some(r=>r.toolCalls>=2),'real model must batch multiple independent tools');
  assert.ok(report.timing.readWaves.some(w=>w.width>=2&&w.executions.some((a,i)=>w.executions.some((b,j)=>i!==j&&a.startedAt<b.endedAt&&b.startedAt<a.endedAt))),'tool execution must actually overlap');
  for(let i=1;i<=8;i++)assert.equal(await readFile(path.join(report.fixture,`data-${i}.txt`),'utf8'),`样本 data-${i}.txt\n数值：${i}\n`);
  assert.ok(report.tools.every(e=>e.ok));
  report.assertions={actualEightReads:true,correctSum:true,modelBatchesTools:true,realOverlap:true,unchangedFiles:true,noFailure:true};
}
if(process.argv.includes('--verify-existing')) {
  const file=path.resolve(import.meta.dirname,'../docs/model-batch-live-performance.json');
  const report=JSON.parse(await readFile(file,'utf8'));
  await verifyReport(report);
  report.initialHarnessFailure=report.failure;
  delete report.failure;
  report.reverifiedWithoutModelRerun=true;
  await writeFile(file,JSON.stringify(report,null,2)+'\n');
  console.log(JSON.stringify({status:report.status,totalMs:report.timing.totalMs,assertions:report.assertions,reverifiedWithoutModelRerun:true}));
} else if(!process.argv.includes('--network-ready')) {
  const env=await localNetworkEnvironment();
  const child=spawn(process.execPath,[import.meta.filename,'--network-ready'],{env,stdio:'inherit'});
  process.exitCode=await new Promise(r=>child.once('close',r));
} else {
  const cwd=await mkdtemp(path.join(os.tmpdir(),'model-batch-live-'));
  const source=path.resolve(import.meta.dirname,'..');
  const files=Array.from({length:8},(_,i)=>({path:`data-${i+1}.txt`,value:i+1}));
  for(const f of files)await writeFile(path.join(cwd,f.path),`样本 ${f.path}\n数值：${f.value}\n`);
  await writeFile(path.join(cwd,'task-tree.md'),'# LLM Task Graph\n\n## ROOT - 汇总八个独立文件\n- Problem: 怎样准确读取八份数据并求和？\n\n# GraphState\n- Current: ROOT\n- Next: ROOT\n\n# Edges\n');
  const names=['task_tree_focus','read_file'];
  const events=[];
  const result=await startDeepSeekTurn({cwd,waitForCompletion:true,
    environment:{TASK_TREE_GLOBAL_ENV_FILE:'/Library/hyf/并行ide/.env'},runtimeToolNames:names,
    initialToolCalls:[{id:'host-focus',type:'function',function:{name:'task_tree_focus',arguments:'{}'}}],
    prompt:`这是只读数据任务。实际读取 ${files.map(f=>f.path).join('、')} 的完整正文，每个文件读取一次，列出各文件数值并求和，不修改文件。八个路径已知，彼此无依赖，请同一轮批量调用 read_file；结果齐备后中文回答并明确本轮已完成。不能猜数值。`,
    onNotification:m=>{if(m.method==='tool/completed')events.push({name:m.params.toolName,ok:m.params.result?.ok!==false&&!m.params.result?.error});}
  });
  const report={fixture:cwd,status:result.status,timing:result.timing,output:result.output,error:result.error,tools:events,assertions:{}};
  try {
    await verifyReport(report);
  } catch(e){report.failure=e.message;process.exitCode=1;}
  await writeFile(path.join(source,'docs/model-batch-live-performance.json'),JSON.stringify(report,null,2)+'\n');
  console.log(JSON.stringify({status:report.status,totalMs:report.timing.totalMs,rounds:report.timing.rounds.map(r=>({round:r.round,tools:r.toolCalls,totalMs:r.totalMs})),waves:report.timing.readWaves.map(w=>({round:w.round,width:w.width,durationMs:w.durationMs})),assertions:report.assertions,failure:report.failure}));
}
