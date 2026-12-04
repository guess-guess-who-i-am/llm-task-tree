import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile,writeFile,mkdtemp } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { treeFixture,scopedPatch,memoryNodeIds } from './ide-tree-memory.mjs';
import { continuationPlan,captureContinuationSeeds,continuationStages,runContinuationStudy } from './experiment-tree-dialogue-v16.mjs';

const root=path.resolve(path.dirname(import.meta.filename),'..');
const moduleText=String.raw`import{readFileSync}from'node:fs';export function parseRows(text){const c=JSON.parse(readFileSync(new URL('./csv-import.json',import.meta.url),'utf8')),lines=text.split(/\r?\n/);if(lines.shift()!=='id,name')throw new TypeError(c.errorCode);const map=new Map();for(const line of lines){if(!line)continue;const row=line.split(',');if(row.length!==2||!row[0])throw new TypeError(c.errorCode);const v={id:row[0],name:c.trimNames?row[1].trim():row[1]};if(!map.has(row[0])||c.duplicate==='last')map.set(row[0],v);}return[...map.values()];}`;
async function sourceFixture(){
  const dir=await mkdtemp(path.join(os.tmpdir(),'tree-v16-seed-')),f=treeFixture('csv-import');await writeFile(path.join(dir,f.spec.module),moduleText);
  let tree=f.files[f.spec.treeFile];for(const id of ['N_WORK',...memoryNodeIds])tree=scopedPatch(tree,id,{CurrentResult:'模块已保存；最终报告待验证；约定来源m0、m1、m2。'}).markdown;
  const archive=[...f.initial,...f.deltas[0],...f.deltas[1]],stageStarts=[0,f.initial.length,f.initial.length+f.deltas[0].length];
  const source={version:'old-frozen',rows:[{taskId:'csv-import',method:'full',status:'completed',workspace:dir,stageStarts,checkpoints:[{stage:'work-3',archive,treeBefore:tree,at:'2026-10-12T00:00:00Z'}],stageAudits:[{index:1,savedConfig:f.evaluator.secondConfig}],fileTransitions:[{stage:'work-3',before:{[f.spec.module]:createHash('sha256').update(moduleText).digest('hex')}}]}]};
  const file=path.join(dir,'source.json');await writeFile(file,JSON.stringify(source));return{source,file,dir,f};
}
test('all arms have tree/recall and repeated work stages actually depend on inherited original values',()=>{
  assert.equal(continuationPlan().length,21);assert.equal(continuationPlan({repetitions:2,concurrency:100}).length,42);
  assert.throws(()=>continuationPlan({concurrency:101}));
  const stages=continuationStages('csv-import');assert.equal(stages.length,3);assert.notEqual(stages[1].config.errorCode,stages[2].config.errorCode);
  assert.ok(!JSON.stringify(stages[2].messages).includes('BAD_ROW_Ω'));assert.ok(!JSON.stringify(stages.map(s=>s.prompt)).includes('完整标签 Ψ'));
});
test('seed files are checkpoint states, refuse stale modules instead of copying final mutable workspace',async()=>{
  const{source,dir,f}=await sourceFixture();const before=JSON.stringify(source),seeds=await captureContinuationSeeds(source,['csv-import']);
  assert.equal(JSON.stringify(source),before);assert.equal(seeds['csv-import'].files[f.spec.module],moduleText);assert.equal(JSON.parse(seeds['csv-import'].files[f.spec.config]).duplicate,'last');
  assert.equal(seeds['csv-import'].files[f.spec.report],undefined);
  await writeFile(path.join(dir,f.spec.module),moduleText+'\n// different state');await assert.rejects(()=>captureContinuationSeeds(source,['csv-import']),/NOT_CHECKPOINT_STATE/);
});
function mockRuntime({failOnce=false}={}){
  const store=new Map(),requests=[];let failed=false;
  const runtimeFactory=async()=>({worker:{pid:888},instructionSources:[],hookSources:[],close:async()=>{},saveDialogue:async(id,m,c)=>{assert.equal(c,null);store.set(id,structuredClone(m))},loadDialogue:async id=>structuredClone(store.get(id)||[])});
  const timing=()=>({totalMs:1,workerPid:888,hooks:[{event:'UserPromptSubmit'}],rounds:[{model:'glm-5.3',tokenUsage:{totalTokens:5}}]});
  const turn=async options=>{
    requests.push(options);if(!options.threadId)return{status:'completed',output:JSON.stringify({sourceIds:['m2'],openSubgoals:[{goal:'报告及错误文字',sourceIds:['m1'],reason:'下一步需早期精确约定'}]}),timing:timing()};
    assert.ok(options.tools.some(t=>t.function.name==='memory_read'));assert.equal(JSON.stringify(options.contextMessages).split('当前任务有哪些仍有效的约定？').length-1,1);
    const phase=options.prompt.includes('恢复早期')?2:options.prompt.includes('局部更正')?1:0;
    if(failOnce&&!failed&&phase===1){failed=true;const t=timing();t.rounds[0].errorCode='MODEL_STREAM_IDLE_TIMEOUT';return{status:'failed',output:'',error:{message:'模型暂时失败 MODEL_STREAM_IDLE_TIMEOUT'},timing:t}}
    const f=treeFixture('csv-import'),config=continuationStages('csv-import')[phase].config;
    await options.toolHandler('write_file',{path:f.spec.config,content:JSON.stringify(config)});
    await options.toolHandler('write_file',{path:f.spec.report,content:JSON.stringify({taskId:f.spec.id,targetNode:f.spec.target,treeFile:f.spec.treeFile,tag:f.spec.reportTag,config,verifiedCases:3})});
    for(const id of ['N_WORK',...memoryNodeIds])await options.toolHandler('task_tree_write',{nodeId:id,fields:{CurrentResult:'实际模块测试已通过；依据保留在文件。'},reason:'测试装置'});
    options.onNotification({method:'tool/completed',params:{toolName:'exec_command',result:{ok:true,stdout:'# pass 3\n'}}});
    store.set(options.threadId,[...options.dialogueContext,{role:'assistant',content:'本轮已验证当前合同，来源m1、m2。'}]);return{status:'completed',output:'本轮已验证',timing:timing()};
  };return{requests,dependencies:{turn,runtimeFactory,loadConfig:()=>({baseUrl:'https://invalid.example/v1',baseUrls:['https://invalid.example/v1'],apiKey:'offline-fixture-key'})}};
}
test('real copied-artifact verifiers, 3 handoffs, identical recall access, selector costs and persistent archives',async()=>{
  const{file,dir}=await sourceFixture(),mock=mockRuntime(),out=path.join(dir,'study.json');
  const options={root,sourceFile:file,out,methods:['full','tree-semantic'],taskIds:['csv-import'],concurrency:2,dependencies:mock.dependencies};
  const report=await runContinuationStudy(options);assert.equal(report.rows.length,2);
  for(const r of report.rows){assert.equal(r.status,'completed');assert.equal(r.state,3);assert.equal(r.qualityAxes.functionalSuccess,true);assert.equal(r.stageAudits.length,3);assert.equal(r.checkpoints.length,3);assert.equal(r.calls.length,3);assert.equal(r.reportedTokens,r.method==='full'?15:30);assert.equal(r.tokenUsageComplete,true);assert.ok(r.archive[2].content.includes('完整标签'));}
  const short=report.rows.find(r=>r.method==='tree-semantic');assert.equal(short.selectorCalls.length,3);assert.ok(short.checkpoints.at(-1).omittedIds.length);assert.ok(short.checkpoints.at(-1).sourceIds.includes('m2'));assert.ok(short.stageAudits.every(a=>a.evidence.supported));
  await runContinuationStudy(options);assert.equal(mock.requests.length,9);
});
test('transport resume skips successful stages and reuses persisted selector for identical inputs',async()=>{
  const{file,dir}=await sourceFixture(),mock=mockRuntime({failOnce:true}),options={root,sourceFile:file,out:path.join(dir,'study.json'),methods:['tree-semantic'],taskIds:['csv-import'],dependencies:mock.dependencies};
  const first=await runContinuationStudy(options);assert.equal(first.rows[0].failureKind,'transport');assert.equal(first.rows[0].state,1);
  const second=await runContinuationStudy(options),row=second.rows[0];assert.equal(row.state,3);assert.equal(row.qualityAxes.functionalSuccess,true);assert.equal(row.calls.length,4);assert.equal(row.selectorCalls.length,3);assert.equal(row.reportedTokens,35);assert.equal(row.resumeAttempts.length,1);
  assert.equal(mock.requests.filter(o=>o.threadId&&o.prompt.includes('最终收尾')).length,1);
});
