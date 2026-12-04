import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { projectContinuation } from './tree-memory-projection-v17.mjs';
import { verifyMemoryContract } from './verify-memory-contract-v17.mjs';
import { treeFixture } from './ide-tree-memory.mjs';
import { mkdtemp,writeFile,rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { loadContinuationEvidence, captureCompleteSeeds } from './continuation-evidence-v17.mjs';
import {studyFixture, materializeRowWorkspace} from './study-fixture.mjs';
import { strongerStageProbes } from './verify-memory-contract-v17.mjs';
import { parseContinuationTestEvidence } from './test-evidence-v17.mjs';
const archive = [
  {role:'user',content:'接口 readyTasks(tasks,done)；精确错误 BAD_GRAPH_Ω'},
  {role:'assistant',content:'建议换接口，未接受；很长的过程旁白'},
  {role:'user',content:'不接受换接口；保留原约定'},
  {role:'assistant',content:'实际证据见 test.mjs'},
  {role:'user',content:'临时错误 REVISED_Ξ'},
  {role:'assistant',content:'临时更正完成'},
  {role:'user',content:'恢复最早错误文字，其它新约定不撤销'}
];
const args = {archive,stageStarts:[0,4,6],stageIndex:2,tree:'当前错误 REVISED_Ξ',method:'user-anchors'};
test('retains early user contract and rejections even when tree has replaced old values',()=>{
  const before=JSON.stringify(args),p=projectContinuation(args);
  assert.ok(p.sourceIds.includes('m0'));
  assert.ok(p.sourceIds.includes('m2'));
  assert.ok(p.sourceIds.includes('m4'));
  assert.ok(p.sourceIds.includes('m6'));
  assert.equal(JSON.stringify(args),before);
  assert.ok(!p.sourceIds.includes('m1'));
});
test('actual recall/citations retain exact assistant evidence, not all narration',()=>{
  const p=projectContinuation({...args,recalledIds:['m3']});
  assert.ok(p.sourceIds.includes('m3'));
  assert.ok(!p.sourceIds.includes('m1'));
  assert.ok(projectContinuation({...args,tree:'证据来源 m3'}).sourceIds.includes('m3'));
});
test('new acceptance rejects previously green artifact with missing dependency after known blocker',async()=>{
  const study=JSON.parse(await readFile(studyFixture(path.resolve(import.meta.dirname,'..'),'tree-dialogue-v16-paired.json'),'utf8'));
  const row=study.rows.find(r=>r.taskId==='dependency-ready'&&r.method==='recent-2'&&r.trial===2&&r.status==='completed');
  assert.ok(row,'preserved real regression artifact required');
  // The baseline workspace is throwaway and may already be cleaned up; the row
  // records every write, so rebuild it instead of skipping the regression.
  const workspace=await materializeRowWorkspace(study,row);
  assert.ok(workspace,'记录的写入必须能重建基线工作区');
  const config=JSON.parse(await readFile(workspace+'/dependency-ready.json'));
  const result=await verifyMemoryContract(workspace,treeFixture('dependency-ready'),config);
  assert.equal(result.originalWorkspaceUnchanged,true);
  assert.equal(result.contractValid,false);
});
test('full evidence delivered once; equal-length external edits invalidate receipt and return full new text',async()=>{
  const cwd=await mkdtemp(path.join(os.tmpdir(),'continuation-evidence-test-'));
  try{
    await writeFile(path.join(cwd,'test.mjs'),'ABC');
    const bundle=await loadContinuationEvidence({root:cwd,cwd,files:['test.mjs'],protocolPaths:[]});
    assert.equal(bundle.entries[0].content,'ABC');
    assert.equal((await bundle.read('test.mjs')).alreadyInContext,true);
    await writeFile(path.join(cwd,'test.mjs'),'XYZ');
    const changed=await bundle.read('test.mjs');
    assert.equal(changed.content,'XYZ');
    assert.notEqual(changed.sha256,bundle.entries[0].sha256);
    assert.equal((await bundle.read('test.mjs')).content,'XYZ');
  }finally{await rm(cwd,{recursive:true,force:true})}
});
test('dependency boundary probes cover all six orders and inherited block/error policies',()=>{
  for(const policy of ['block','error']){
    const probes=strongerStageProbes('dependency-ready',{order:'lexical',missingDependency:policy,errorCode:'exact Ω'});
    const mixed=probes.filter(p=>p.name?.startsWith('mixed-deps-'));
    assert.equal(mixed.length,6);
    for(const p of mixed)if(policy==='error')assert.equal(p.error,'exact Ω');else assert.deepEqual(p.expected,['a','b']);
  }
});
test('projection validates source IDs; only identical bodies are deduplicated, never precise variants',()=>{
  assert.throws(()=>projectContinuation({...args,recalledIds:['m99']}),/UNKNOWN_SOURCE/);
  assert.throws(()=>projectContinuation({...args,method:'invented'}),/UNKNOWN_PROJECTION/);
  const history=[...archive,{role:'user',content:archive[0].content},{role:'user',content:archive[0].content+' 空格'}];
  const p=projectContinuation({...args,archive:history});
  assert.ok(p.sourceIds.includes('m7')&&p.sourceIds.includes('m8'));
  assert.deepEqual(p.duplicates,[{sourceId:'m0',equivalentSourceId:'m7'}]);
});
test('seed preparation refuses a missing real test instead of silently advertising stale pass evidence',async()=>{
  const cwd=await mkdtemp(path.join(os.tmpdir(),'missing-seed-test-'));
  try{await assert.rejects(captureCompleteSeeds({rows:[{taskId:'dependency-ready',method:'full',status:'completed',workspace:cwd}]},['dependency-ready']),/ENOENT/)}
  finally{await rm(cwd,{recursive:true,force:true})}
});
test('recognizes saved real suite summary formats without accepting failure counts or exit-zero-only',()=>{
  const event=stdout=>[{method:'tool/completed',params:{toolName:'exec_command',result:{ok:true,stdout}}}];
  for(const stdout of ['RESULT pass=31 fail=0 total=31\n','total=35 passed=35 failed=0\n']){
    const count=stdout.startsWith('RESULT')?31:35;
    assert.equal(parseContinuationTestEvidence(event(stdout),count).supported,true);
  }
  assert.notEqual(parseContinuationTestEvidence(event('RESULT pass=30 fail=1 total=31\n'),31).supported,true);
  assert.notEqual(parseContinuationTestEvidence(event('EXIT=0\n'),31).supported,true);
});
