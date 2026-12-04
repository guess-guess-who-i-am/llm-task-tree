// Transport-free harness checks, NOT model quality/performance evidence.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp,rm,readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runContinuationStudy,continuationPlan,continuationStages } from './experiment-tree-dialogue-v17.mjs';
import { treeFixture } from './ide-tree-memory.mjs';
import {studyFixture} from './study-fixture.mjs';
const root=path.resolve(import.meta.dirname,'..');
const sourceFile=studyFixture(root,'tree-dialogue-v18-paired.json');
test('plan starts every independent paired job and accepts concurrency 100',()=>{
  const jobs=continuationPlan({repetitions:2,concurrency:100});
  assert.equal(jobs.length,12);
  assert.equal(new Set(jobs.map(j=>[j.taskId,j.method,j.trial].join(':'))).size,12);
});
test('real artifact harness preserves tests, current request and supplied protocols across all handoffs; does not accept missing fresh test evidence',async()=>{
  const tmp=await mkdtemp(path.join(os.tmpdir(),'v17-runner-test-'));
  const dialogues=new Map(),counters=new Map();
  const dependencies={
    loadConfig:()=>({baseUrl:'http://127.0.0.1:1',apiKey:'test-only-not-a-real-key',baseUrls:['http://127.0.0.1:1']}),
    runtimeFactory:async()=>({hookSources:[],instructionSources:[],saveDialogue:async(id,m)=>dialogues.set(id,structuredClone(m)),loadDialogue:async id=>dialogues.get(id),close:async()=>{}}),
    turn:async args=>{
      const index=counters.get(args.threadId)||0;counters.set(args.threadId,index+1);
      const f=treeFixture('dependency-ready'),s=f.spec,stage=continuationStages(s.id)[index];
      assert.ok(args.messages.at(-1).role==='user');
      assert.ok(args.messages.at(-1).content.includes(stage.messages[0].content));
      const snapshot=args.contextMessages[0].content;
      assert.ok(snapshot.includes('AGENTS.node-writing.md')&&snapshot.includes('schema-template.md'));
      assert.ok(snapshot.includes('dependency-ready.test.mjs'));
      const receipt=await args.toolHandler('read_file',{path:s.module});
      assert.equal(receipt.alreadyInContext,true);
      await args.toolHandler('write_file',{path:s.config,content:JSON.stringify(stage.config)});
      await args.toolHandler('write_file',{path:s.report,content:JSON.stringify({taskId:s.id,targetNode:s.target,treeFile:s.treeFile,tag:s.reportTag,config:stage.config,verifiedCases:1})});
      args.onNotification({method:'tool/completed',params:{toolName:'exec_command',result:{ok:true,stdout:index===0?'# pass 1\n':'exit zero without tests'}}});
      dialogues.get(args.threadId).push({role:'assistant',content:'模拟传输完成，不是实际模型结果'});
      return{status:'completed',output:'mock',timing:{workerPid:1,hooks:[{event:'UserPromptSubmit'}],rounds:[{model:'glm-5.3'}]}};
    }
  };
  try{
    const report=await runContinuationStudy({root,sourceFile,out:path.join(tmp,'report.json'),methods:['user-anchors'],taskIds:['dependency-ready'],concurrency:100,dependencies});
    assert.equal(report.rows[0].state,1);
    assert.equal(report.rows[0].status,'failed');
    assert.match(report.rows[0].error,/CONTINUATION_CONTRACT_FAILED:continue-2/);
    assert.equal(report.rows[0].stageAudits[1].verification.contractValid,true);
    assert.notEqual(report.rows[0].stageAudits[1].evidence.supported,true);
    assert.ok(report.seeds['dependency-ready'].artifactManifest['dependency-ready.test.mjs']);
    assert.ok((await readFile(path.join(report.rows[0].workspace,'dependency-ready.test.mjs'),'utf8')).length);
  }finally{await rm(tmp,{recursive:true,force:true})}
});
