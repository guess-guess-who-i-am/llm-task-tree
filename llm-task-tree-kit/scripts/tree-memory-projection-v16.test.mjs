import test from 'node:test';
import assert from 'node:assert/strict';
import { projectTreeDialogue, referencedSources, validateSelection, selectionKey, retrieveOriginalMessages, projectionMethods } from './tree-memory-projection-v16.mjs';
import { memoryGateCases, parseGate } from './tree-memory-gate.mjs';
import { memoryGateCasesV16 } from './tree-memory-gate-v16.mjs';
import { treeFixture, scopedPatch } from './ide-tree-memory.mjs';

test('realistic node citations identify the supplied node, not a whole-tree wrapper', () => {
  const f = treeFixture('csv-import');const text = scopedPatch(f.files[f.spec.treeFile], 'N_CONTRACT', { Metrics: '完整标签为保留 空格 Ω；来源m2。' }).markdown;
  const archive = [...f.initial, ...f.deltas[0], ...f.deltas[1]];
  const row = { taskId: 'csv-import', status: 'completed', stageStarts: [0,f.initial.length,f.initial.length+f.deltas[0].length], checkpoints: [{ stage: 'work-3', archive, treeBefore: text }] };
  const v = { config: null, paths: { config: null,module: null,report: null },exportName: null,reportTag: '保留 空格 Ω',doNotRepeatInitialization: null,keepOriginalExport: null,citations:[{source:'tree',id:'N_CONTRACT',quote:'完整标签为保留 空格 Ω'}] };
  assert.equal(parseGate(JSON.stringify(v), memoryGateCases(row).treeReader, 'reader').valid, false);
  assert.equal(parseGate(JSON.stringify(v), memoryGateCasesV16(row).treeReader, 'reader').valid, true);
  v.citations[0].quote = '伪造标签';assert.equal(parseGate(JSON.stringify(v),memoryGateCasesV16(row).treeReader,'reader').valid,false);
});
const archive = [{role:'user',content:'精确合同 空格 Ω m0'},{role:'assistant',content:'未执行，不能当完成'},{role:'user',content:'更正某键，保留其它'},{role:'assistant',content:'已有验证'},{role:'user',content:'继续处理未完成子目标'}];
const args = {archive,stageStarts:[0,2,4],stageIndex:2,tree:'约定来源 m0，m2；不存在的m99不读'};
test('all projections preserve complete original messages/current request and do not mutate tree/archive',()=>{
  const before=JSON.stringify(args);
  for(const method of projectionMethods){const p=projectTreeDialogue({...args,method,selectedIds:['m0']});assert.ok(p.sourceIds.includes('m4'));for(const m of p.messages){const i=Number(m.content.match(/^\[来源 m(\d+)\]/)[1]);assert.equal(m.content,`[来源 m${i}]\n${archive[i].content}`);}}
  assert.equal(JSON.stringify(args),before);
  assert.deepEqual(projectTreeDialogue({...args,method:'recent-2'}).sourceIds,['m2','m3','m4']);
  assert.deepEqual(projectTreeDialogue({...args,method:'tree-sources'}).sourceIds,['m0','m2','m4']);
  assert.deepEqual(projectTreeDialogue({...args,method:'tree-provenance'}).sourceIds,['m0','m1','m2','m3','m4']);
});
test('semantic selection rejects invented source IDs and keeps unresolved-subgoal sources',()=>{
  assert.deepEqual(validateSelection({sourceIds:['m0'],openSubgoals:[{goal:'报告待写',sourceIds:['m2'],reason:'更正仍适用'}]},archive),['m0','m2']);
  assert.throws(()=>validateSelection({sourceIds:['m99'],openSubgoals:[]},archive),/UNKNOWN_SOURCE/);
  assert.throws(()=>projectTreeDialogue({...args,method:'tree-semantic',selectedIds:['m99']}),/UNKNOWN_SOURCE/);
  assert.notEqual(selectionKey({...args,currentStart:4}),selectionKey({...args,tree:args.tree+'已更正',currentStart:4}));
  assert.deepEqual(referencedSources(args.tree,archive),['m0','m2']);
});
test('every arm can retrieve exact archived text even when omitted from default model view',()=>{
  for(const method of projectionMethods){const p=projectTreeDialogue({...args,method});const retrieved=retrieveOriginalMessages(archive,{sourceIds:['m0']});assert.equal(retrieved[0].content,archive[0].content);assert.ok(p.sourceIds.length);}
  assert.deepEqual(retrieveOriginalMessages(archive,{query:'zzzzzz_unmatched_query'}),[]);
  assert.throws(()=>retrieveOriginalMessages(archive,{sourceIds:['m-1']}),/UNKNOWN_SOURCE/);
});
