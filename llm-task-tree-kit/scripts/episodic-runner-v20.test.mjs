// Mock transport verifies wiring and cost accounting, NOT agent quality.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {runContinuationStudy,continuationPlan,continuationStages} from './experiment-tree-dialogue-v20.mjs';
import {treeFixture} from './ide-tree-memory.mjs';
import {studyFixture} from './study-fixture.mjs';
const root=path.resolve(import.meta.dirname,'..');
test('new plan includes both retrieval variants, can use 100 concurrency, and never requests deleted value restoration',()=>{
  assert.equal(continuationPlan({repetitions:2,concurrency:100}).length,24);
  const stages=continuationStages('dependency-ready');
  assert.equal(stages[2].config.errorCode,stages[1].config.errorCode);
  assert.ok(stages[2].messages[0].content.includes('不恢复已更正旧值'));
});
test('real artifact runner keeps tests/log snapshots and applies three handoffs; compiler charged cumulatively',async()=>{
  const tmp=await mkdtemp(path.join(os.tmpdir(),'episodic-runner-v20-')),dialogues=new Map(),counts=new Map();
  const dependencies={
    loadConfig:()=>({baseUrl:'http://127.0.0.1:1',apiKey:'test-only',baseUrls:['http://127.0.0.1:1']}),
    runtimeFactory:async()=>({hookSources:[],instructionSources:[],saveDialogue:async(id,m)=>dialogues.set(id,structuredClone(m)),loadDialogue:async id=>dialogues.get(id),close:async()=>{}}),
    turn:async args=>{
      if(args.responseFormat){
        const input=JSON.parse(args.messages.at(-1).content);
        assert.ok(input.delta.length>0);
        return {status:'completed',output:JSON.stringify({upserts:[],removeKeys:[]}),timing:{rounds:[{model:'glm-5.3',tokenUsage:{totalTokens:7}}]}};
      }
      const i=counts.get(args.threadId)||0;counts.set(args.threadId,i+1);
      const f=treeFixture('dependency-ready'),s=f.spec,stage=continuationStages(s.id)[i];
      assert.ok(args.messages.at(-1).content.includes(stage.messages[0].content));
      assert.ok(args.contextMessages[0].content.includes('dependency-ready.test.mjs'));
      await args.toolHandler('write_file',{path:s.config,content:JSON.stringify(stage.config)});
      await args.toolHandler('write_file',{path:s.report,content:JSON.stringify({taskId:s.id,targetNode:s.target,treeFile:s.treeFile,tag:s.reportTag,config:stage.config,verifiedCases:1})});
      args.onNotification({method:'tool/completed',params:{toolName:'read_file',result:{content:'RESULT pass=1 fail=0 total=1'}}});
      dialogues.get(args.threadId).push({role:'assistant',content:'mock transport only'});
      return {status:'completed',output:'mock',timing:{workerPid:1,hooks:[{event:'UserPromptSubmit'}],rounds:[{model:'glm-5.3',tokenUsage:{totalTokens:11}}]}};
    }
  };
  try{
    const report=await runContinuationStudy({root,sourceFile:studyFixture(root,'tree-dialogue-v18-paired.json'),out:path.join(tmp,'out.json'),methods:['index-evidence'],taskIds:['dependency-ready'],concurrency:100,dependencies});
    const row=report.rows[0];assert.equal(row.status,'completed',row.error);assert.equal(row.state,3);
    assert.equal(row.selectorCalls.length,3);assert.equal(row.reportedTokens,3*7+3*11);
    assert.ok(row.functionTimings.some(t=>t.name==='archive.compileModel'));
    assert.ok(row.stageAudits.every(a=>a.verification.contractValid&&a.verification.dynamicConfig));
  }finally{await rm(tmp,{recursive:true,force:true})}
});
