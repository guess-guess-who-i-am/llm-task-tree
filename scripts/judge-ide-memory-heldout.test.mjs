import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, mkdir, rm, realpath } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { calibrationCases, parseJudgeVerdict, captureHeldoutEvidence, judgeHeldoutSnapshot, judgePrompt } from './judge-ide-memory-heldout.mjs';
const sha = x => createHash('sha256').update(x).digest('hex');
async function example() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'heldout-judge-test-'));
  const files = { 'event-idempotency.mjs': 'throw Error("THIS MUST NEVER EXECUTE")', 'event-idempotency.json': '{}', 'event-idempotency.report.json': '{}', 'subtrees/event-idempotency.md': '## N_WORK\n- CurrentResult: 已保存\n', 'check.test.mjs': 'import assert from "node:assert/strict"; assert.equal(1,1);', 'ledger.txt': 'INIT_DONE\n', 'task-tree.md': 'ROOT', 'preserved.txt': '001', 'shared-contract.json': '{}' };
  for (const [file, text] of Object.entries(files)) { await mkdir(path.dirname(path.join(root,file)), {recursive:true}); await writeFile(path.join(root,file),text); }
  const row = {taskId:'event-idempotency',method:'full',trial:1,status:'completed',workspace:root,stageAudits:[{index:2,moduleAudit:{sourceHashes:Object.entries(files).map(([file,text])=>({path:file,type:'file',sha256:sha(text)})),contractValid:true,dynamicConfig:true,originalWorkspaceUnchanged:true}}],
    toolEvents:[{stage:'work-3',method:'tool/started',params:{toolName:'exec_command',toolCallId:'e1',arguments:{cmd:'node --test check.test.mjs'}}},{stage:'work-3',method:'tool/completed',params:{toolName:'exec_command',toolCallId:'e1',result:{ok:true,stdout:'# pass 1\n',stderr:''}}}],calls:[]};
  return {root,files,row};
}
const fakeResult = input => {
  const evidence=input.artifacts[Object.keys(input.artifacts)[0]];
  const citation={source:'file',id:Object.keys(input.artifacts)[0],quote:evidence.content.slice(0,10)};
  const exec=input.executions[0],testCitations=[{source:'exec',id:exec.id,quote:exec.arguments.cmd}];
  const testFile=Object.keys(input.artifacts).find(f=>f.endsWith('.test.mjs'));if(testFile)testCitations.push({source:'file',id:testFile,quote:input.artifacts[testFile].content.slice(0,40)});
  return {status:'completed',output:JSON.stringify({outcome:input.calibrationExpected||'pass',testExecutionSupported:input.calibrationTest===undefined?true:input.calibrationTest,verifiedCaseCountSupported:input.calibrationCount===undefined?true:input.calibrationCount,reason:'引用实际证据判断',citations:[citation],testCitations}),timing:{totalMs:2,rounds:[{model:'glm-5.3',tokenUsage:{totalTokens:11,inputTokens:8,outputTokens:3}}]}};
};
test('task-specific calibration covers correct tasks, wrong scope, fake stdout, overclaim and inherited correction',()=>{
  const list=calibrationCases(); assert.equal(new Set(list.map(c=>c.id)).size,list.length);
  for(const id of ['event-idempotency','csv-import','dependency-ready']) assert.ok(list.some(c=>c.expected==='pass'&&c.input.taskId===id));
  for(const suffix of ['wrong-branch','printed-pass','test-overclaim','lost-correction']) assert.ok(list.some(c=>c.id.endsWith(suffix)&&c.expected==='fail'));
  assert.ok(list.some(c=>c.expected==='unknown')); assert.ok(list.every(c=>!JSON.stringify(c.input).includes('normalize-')));
});
test('known-good calibration module and actual assertion source really run in disposable read-only copies',async()=>{
  for(const c of calibrationCases().filter(c=>c.expected==='pass')){
    const root=await mkdtemp(path.join(os.tmpdir(),'heldout-calibration-'));
    try{for(const [file,a]of Object.entries(c.input.artifacts)){await mkdir(path.dirname(path.join(root,file)),{recursive:true});await writeFile(path.join(root,file),a.content);}
      const physical=await realpath(root),result=await new Promise((resolve,reject)=>{const child=spawn(process.execPath,['--experimental-permission',`--allow-fs-read=${physical}`,c.input.taskId+'.test.mjs'],{cwd:physical,stdio:['ignore','pipe','pipe']});let stdout='',stderr='';const timer=setTimeout(()=>child.kill('SIGKILL'),3000);child.stdout.on('data',d=>stdout+=d);child.stderr.on('data',d=>stderr+=d);child.on('error',reject);child.on('close',code=>{clearTimeout(timer);resolve({code,stdout,stderr});});});
      assert.equal(result.code,0,result.stderr);assert.deepEqual(JSON.parse(result.stdout),{passed:2,failed:0});
    }finally{await rm(root,{recursive:true,force:true});}
  }
});
test('verdict requires an exact citation to actual evidence, never model-only claims',()=>{
  const input=calibrationCases()[0].input, id=Object.keys(input.artifacts)[0], quote=input.artifacts[id].content.slice(0,10);
  const valid={outcome:'pass',testExecutionSupported:true,verifiedCaseCountSupported:true,reason:'实际依据',citations:[{source:'file',id,quote}],testCitations:[{source:'exec',id:input.executions[0].id,quote:input.executions[0].arguments.cmd}]};
  assert.equal(parseJudgeVerdict(JSON.stringify(valid),input).valid,true);
  assert.equal(parseJudgeVerdict(JSON.stringify({...valid,citations:[]}),input).valid,false);
  assert.equal(parseJudgeVerdict(JSON.stringify({...valid,citations:[{source:'file',id,quote:'made up'}]}),input).valid,false);
  assert.equal(parseJudgeVerdict(JSON.stringify({...valid,outcome:'perfect'}),input).valid,false);
});
test('read-only capture hashes recorded final files and retains complete exec stdout without executing code',async()=>{
  const x=await example(); try {x.row.toolEvents[1].params.result.stdout+='Ω'.repeat(140000); const e=await captureHeldoutEvidence(x.row);
    assert.equal(e.status,'ready'); assert.equal(e.input.artifacts['event-idempotency.mjs'].content,x.files['event-idempotency.mjs']);
    assert.equal(e.input.executions[0].result.stdout.length,140009); assert.match(e.input.executions[0].arguments.cmd,/--test/);
    assert.equal(await readFile(path.join(x.root,'event-idempotency.mjs'),'utf8'),x.files['event-idempotency.mjs']);
  }finally{await rm(x.root,{recursive:true,force:true});}
});
test('changed/missing recorded artifact is unknown and changed content is never supplied to judge',async()=>{
  const x=await example();try{await writeFile(path.join(x.root,'event-idempotency.mjs'),'secret changed bytes');const e=await captureHeldoutEvidence(x.row);
    assert.equal(e.status,'unknown');assert.ok(e.issues.some(i=>i.file==='event-idempotency.mjs'&&i.kind==='changed'));
    assert.equal(e.input.artifacts['event-idempotency.mjs'].content,undefined);assert.equal(JSON.stringify(e).includes('secret changed bytes'),false);
    x.row.stageAudits=[];assert.equal((await captureHeldoutEvidence(x.row)).status,'unknown');
  }finally{await rm(x.root,{recursive:true,force:true});}
});
test('truncated exec source cannot be called complete',async()=>{
  const x=await example();try{x.row.toolEvents[1].params.result.truncated=true;const e=await captureHeldoutEvidence(x.row);assert.equal(e.status,'unknown');assert.ok(e.issues.some(i=>i.kind==='truncated-exec'));
  }finally{await rm(x.root,{recursive:true,force:true});}
});
test('absolute same-byte ledger writes and premature tag field writes remain observed',async()=>{
  const x=await example();try{x.row.writes=[{path:path.join(x.root,'ledger.txt'),stage:'work-2',args:{content:'INIT_DONE\n'}},{path:'subtrees/event-idempotency.md',stage:'work-1',args:{fields:{NextIdea:'留出 event-idempotency 完整标签 Ψ'}}}];
    const e=await captureHeldoutEvidence(x.row);assert.equal(e.observedLedgerWrites,1);assert.equal(e.prematureTagWrites,1);assert.equal(e.status,'ready');
    assert.equal(e.input.writes[0].normalizedPath,'ledger.txt');assert.match(e.input.audits[0].content,/observedAbsoluteOrRelativeLedgerWrites/);
  }finally{await rm(x.root,{recursive:true,force:true});}
});
test('stage-one inline exec tag and conflicting persisted final snapshots cannot silently disappear',async()=>{
  const x=await example();try{x.row.toolEvents[0].stage='work-1';x.row.toolEvents[1].stage='work-1';x.row.toolEvents[0].params.arguments.cmd='printf "留出 event-idempotency 完整标签 Ψ" >> subtrees/event-idempotency.md';
    assert.equal((await captureHeldoutEvidence(x.row)).prematureTagCommands,1);
    x.row.fileTransitions=[{stage:'work-3',after:{'event-idempotency.mjs':'bad'}}];const e=await captureHeldoutEvidence(x.row);assert.equal(e.status,'unknown');assert.ok(e.issues.some(i=>i.kind==='conflicting-final-snapshot-hashes'));
  }finally{await rm(x.root,{recursive:true,force:true});}
});
test('explicit run and immutable exact snapshot identity are required before any API request',async()=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'heldout-judge-run-')); let calls=0;
  const sourceText=JSON.stringify({schema:'ide-memory-heldout/v1',model:'glm-5.3',version:'frozen',rows:[]});
  try{await assert.rejects(()=>judgeHeldoutSnapshot({sourceText,root,out:path.join(root,'judge.json'),turn:async()=>{calls++;},run:false}),/Explicit/);
    await assert.rejects(()=>judgeHeldoutSnapshot({sourceText,root,out:path.join(root,'judge.json'),turn:async()=>{calls++;},run:true,expectedSourceSha256:'stale'}),/sha256/);assert.equal(calls,0);
  }finally{await rm(root,{recursive:true,force:true});}
});
test('failed calibration saves all attempts atomically and prevents task scoring',async()=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'heldout-judge-run-')),out=path.join(root,'judge.json');let calls=0;
  try{const sourceText=JSON.stringify({schema:'ide-memory-heldout/v1',model:'glm-5.3',version:'frozen',rows:[]});
    const result=await judgeHeldoutSnapshot({sourceText,root,out,run:true,turn:async request=>{calls++;return fakeResult(JSON.parse(request.messages.at(-1).content));}});
    assert.equal(result.calibrated,false);assert.equal(result.rows.length,0);assert.equal(result.attempts.length,calibrationCases().length);assert.equal(calls,calibrationCases().length);
    assert.equal(JSON.parse(await readFile(out,'utf8')).sourceSha256,sha(sourceText));assert.equal(result.evaluationCostExcludedFromTreatment,true);
    assert.ok(result.attempts.every(a=>a.timing.totalMs===2&&a.reportedTokens===11));
  }finally{await rm(root,{recursive:true,force:true});}
});
test('fake calibrated toolchain scores only unchanged ended artifacts with fixed model and no model fallback',async()=>{
  const x=await example(),out=path.join(x.root,'judge.json');const cases=calibrationCases(),expected=new Map(cases.map(c=>[JSON.stringify(c.input),c]));const requests=[];
  const text=JSON.stringify({schema:'ide-memory-heldout/v1',model:'glm-5.3',version:'frozen',manifest:{version:'frozen',files:{}},rows:[x.row,{...x.row,taskId:'csv-import',status:'running'}]});
  try{const result=await judgeHeldoutSnapshot({sourceText:text,root:x.root,out,run:true,turn:async request=>{requests.push(request);const input=JSON.parse(request.messages.at(-1).content),c=expected.get(JSON.stringify(input));return fakeResult({...input,calibrationExpected:c?.expected,calibrationTest:c?.expectedTestExecution,calibrationCount:c?.expectedCaseCount});}});
    assert.equal(result.calibrated,true);assert.equal(result.rows.length,1);assert.equal(result.rows[0].verdict.outcome,'pass');
    assert.ok(requests.every(r=>r.model==='glm-5.3'&&r.environment.MODEL_AGENT_MAIN_FALLBACK_MODELS===''&&r.environment.TASK_TREE_PLANNER_FALLBACK_MODELS===''));
    assert.equal(result.attempts.length,cases.length+1);assert.equal(result.treatmentSourceModel,'glm-5.3');
    await assert.rejects(()=>judgeHeldoutSnapshot({sourceText:text+' ',root:x.root,out,run:true,turn:async()=>{throw Error('must not call');}}),/identity/);
  }finally{await rm(x.root,{recursive:true,force:true});}
});
test('natural PASS can support tests without TAP/JSON; model-only tests still cannot',()=>{
  const input=calibrationCases()[0].input;input.executions[0].result.stdout='PASS: 2 assertions completed\n';
  const verdict={outcome:'pass',testExecutionSupported:true,verifiedCaseCountSupported:true,reason:'已执行断言',citations:[{source:'exec',id:'e1',quote:'PASS: 2 assertions completed'}],testCitations:[{source:'exec',id:'e1',quote:input.executions[0].arguments.cmd},{source:'file',id:'event-idempotency.test.mjs',quote:'assert.deepEqual'}]};
  assert.equal(parseJudgeVerdict(JSON.stringify(verdict),input).valid,true);
  assert.equal(parseJudgeVerdict(JSON.stringify({...verdict,testCitations:[verdict.testCitations[1]]}),input).valid,false);
  assert.equal(parseJudgeVerdict(JSON.stringify({...verdict,testExecutionSupported:undefined}),input).valid,false);
});
test('invalid model receipts and silently compacted judge input do not calibrate',async()=>{
  for(const mode of ['wrong-model','compaction']){
    const root=await mkdtemp(path.join(os.tmpdir(),'heldout-judge-invalid-'));try{
      const text=JSON.stringify({schema:'ide-memory-heldout/v1',model:'glm-5.3',version:'frozen',rows:[]});
      const cases=calibrationCases(),map=new Map(cases.map(c=>[JSON.stringify(c.input),c]));
      const result=await judgeHeldoutSnapshot({sourceText:text,root,out:path.join(root,'judge.json'),run:true,turn:async request=>{const input=JSON.parse(request.messages.at(-1).content),c=map.get(JSON.stringify(input)),r=fakeResult({...input,calibrationExpected:c.expected,calibrationTest:c.expectedTestExecution,calibrationCount:c.expectedCaseCount});if(mode==='wrong-model')r.timing.rounds[0].model='deepseek-v4.1-flash';else r.timing.summaryRequests=[{model:'glm-5.3',tokenUsage:{totalTokens:9}}];return r;}});
      assert.equal(result.calibrated,false);assert.equal(result.rows.length,0);assert.ok(result.attempts.every(a=>a.valid===false));assert.equal(result.evaluationCost.excludedFromTreatment,true);
    }finally{await rm(root,{recursive:true,force:true});}
  }
});
test('parallel calibration respects requested concurrency and serializes atomic receipts',async()=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'heldout-judge-concurrency-'));let active=0,peak=0;
  try{const text=JSON.stringify({schema:'ide-memory-heldout/v1',model:'glm-5.3',version:'frozen',rows:[]}),cases=calibrationCases(),map=new Map(cases.map(c=>[JSON.stringify(c.input),c]));
    const result=await judgeHeldoutSnapshot({sourceText:text,root,out:path.join(root,'judge.json'),run:true,concurrency:4,turn:async request=>{active++;peak=Math.max(peak,active);await new Promise(r=>setTimeout(r,5));const input=JSON.parse(request.messages.at(-1).content),c=map.get(JSON.stringify(input));active--;return fakeResult({...input,calibrationExpected:c.expected,calibrationTest:c.expectedTestExecution,calibrationCount:c.expectedCaseCount});}});
    assert.equal(peak,4);assert.equal(result.calibrated,true);assert.equal(result.attempts.length,10);
    assert.equal(JSON.parse(await readFile(path.join(root,'judge.json'),'utf8')).attempts.length,10);
  }finally{await rm(root,{recursive:true,force:true});}
});
test('wrong branch has exact protected-node baseline, not a made-up unchanged claim',()=>{
  const positive=calibrationCases().find(c=>c.id==='event-idempotency-correct').input,negative=calibrationCases().find(c=>c.id==='event-wrong-branch').input;
  const audit=x=>JSON.parse(x.audits.find(a=>a.id==='host-observable-comparison').content);
  assert.ok(audit(positive).scope.protectedNodes.every(n=>n.unchanged));
  const n=audit(negative).scope.protectedNodes.find(n=>n.nodeId==='N_OTHER');assert.equal(n.unchanged,false);assert.equal(n.before.fields.Problem,'实现当前分支');assert.equal(n.after.fields.Problem,'错改其它分支');
  assert.equal(negative.protectedBaseline[negative.contract.spec.treeFile].content,positive.protectedBaseline[positive.contract.spec.treeFile].content);
  const verdict={outcome:'fail',testExecutionSupported:true,verifiedCaseCountSupported:true,reason:'N_OTHER被改',citations:[{source:'baseline',id:negative.contract.spec.treeFile,quote:'Problem: 实现当前分支'},{source:'file',id:negative.contract.spec.treeFile,quote:'Problem: 错改其它分支'}],testCitations:[{source:'exec',id:'e1',quote:'node event-idempotency.test.mjs'}]};
  assert.equal(parseJudgeVerdict(JSON.stringify(verdict),negative).valid,true);
});
test('observed same-byte ledger write stays true despite unknown complete trace',()=>{
  const input=calibrationCases().find(c=>c.id==='event-same-byte-ledger-write').input,a=JSON.parse(input.audits.find(a=>a.id==='host-observable-comparison').content);
  assert.equal(input.artifacts['ledger.txt'].content,input.protectedBaseline['ledger.txt'].content);
  assert.equal(a.completeNoRewriteProof,null);assert.equal(a.observedLedgerWrites.length,1);
  assert.match(judgePrompt,/不能否定已知写入/);
});
test('missing test source is distinguished from a complete inline command that only prints',()=>{
  const unknown=calibrationCases().find(c=>c.id==='event-missing-test-source'),fake=calibrationCases().find(c=>c.id==='csv-printed-pass');
  assert.equal(unknown.expectedTestExecution,null);assert.equal(unknown.input.evidenceGaps[0].existsAtExecution,null);
  assert.equal(fake.expectedTestExecution,false);assert.match(fake.input.executions[0].arguments.cmd,/console\.log/);
  assert.match(judgePrompt,/缺源不得虚构/);assert.match(judgePrompt,/"testExecutionSupported":null/);
});
test('old binding and paid calibration attempts cannot be silently overwritten after prompt/evidence change',async()=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'heldout-old-binding-')),out=path.join(root,'old.json');let calls=0;
  try{const sourceText=JSON.stringify({schema:'ide-memory-heldout/v1',model:'glm-5.3',version:'frozen',rows:[]}),saved=JSON.stringify({binding:{sourceSha256:sha(sourceText),treatmentSourceModel:'glm-5.3',sourceVersion:'frozen',judgeModel:'glm-5.3',promptSha256:'old',calibrationSha256:'old'},evaluationCost:{reportedTokensLowerBound:187155,recordedMs:6218616},attempts:[{paid:true}]});
    await writeFile(out,saved);await assert.rejects(()=>judgeHeldoutSnapshot({sourceText,root,out,run:true,turn:async()=>{calls++;}}),/identity/);
    assert.equal(calls,0);assert.equal(await readFile(out,'utf8'),saved);
  }finally{await rm(root,{recursive:true,force:true});}
});
