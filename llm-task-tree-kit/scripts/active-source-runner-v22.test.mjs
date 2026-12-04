// Mock checks wiring and accounting; not a model-quality result.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {runContinuationStudy,continuationPlan,continuationStages} from './experiment-tree-dialogue-v22.mjs';
import {treeFixture} from './ide-tree-memory.mjs';
import {studyFixture} from './study-fixture.mjs';
const root=path.resolve(import.meta.dirname,'..');
test('all three methods run three identical handoffs with concurrency 100',()=>{
  assert.equal(continuationPlan({concurrency:100}).length,9);
  const s=continuationStages('dependency-ready');assert.equal(s[1].config.errorCode,s[2].config.errorCode);
});
test('local extraction has no summary calls, preserves tests and full current request, charges each execution',async()=>{
  const tmp=await mkdtemp(path.join(os.tmpdir(),'active-source-runner-v22-')),dialogues=new Map(),counts=new Map();
  const dependencies={
    loadConfig:()=>({baseUrl:'http://127.0.0.1:1',apiKey:'test-only',baseUrls:['http://127.0.0.1:1']}),
    runtimeFactory:async()=>({hookSources:[],instructionSources:[],saveDialogue:async(id,m)=>dialogues.set(id,structuredClone(m)),loadDialogue:async id=>dialogues.get(id),close:async()=>{}}),
    turn:async args=>{
      assert.equal(args.responseFormat,undefined);
      const i=counts.get(args.threadId)||0;counts.set(args.threadId,i+1);
      const f=treeFixture('dependency-ready'),s=f.spec,stage=continuationStages(s.id)[i];
      assert.ok(args.messages.some(m=>m.content?.includes(stage.messages[0].content)));
      assert.ok(args.contextMessages[0].content.includes('dependency-ready.test.mjs'));
      assert.ok(!JSON.stringify(args.messages).includes('REVISED_dependency-ready_Ξ')||i>0);
      await args.toolHandler('write_file',{path:s.config,content:JSON.stringify(stage.config)});
      await args.toolHandler('write_file',{path:s.report,content:JSON.stringify({taskId:s.id,targetNode:s.target,treeFile:s.treeFile,tag:s.reportTag,config:stage.config,verifiedCases:1})});
      args.onNotification({method:'tool/completed',params:{toolName:'read_file',result:{content:'RESULT pass=1 fail=0 total=1'}}});
      dialogues.get(args.threadId).push({role:'assistant',content:'mock transport only'});
      return {status:'completed',output:'mock',timing:{workerPid:1,hooks:[{event:'UserPromptSubmit'}],rounds:[{model:'glm-5.3',tokenUsage:{totalTokens:11}}]}};
    }
  };
  try{
    const r=await runContinuationStudy({root,sourceFile:studyFixture(root,'tree-dialogue-v18-paired.json'),out:path.join(tmp,'out.json'),methods:['tree-index','active-sources'],taskIds:['dependency-ready'],concurrency:100,dependencies});
    for(const row of r.rows){assert.equal(row.status,'completed',row.error);assert.equal(row.state,3);assert.equal(row.selectorCalls.length,0);assert.equal(row.reportedTokens,33);assert.ok(row.functionTimings.some(t=>t.name==='archive.buildActiveIndex'));assert.ok(row.stageAudits.every(a=>a.verification.contractValid&&a.verification.dynamicConfig));}
  }finally{await rm(tmp,{recursive:true,force:true})}
});
