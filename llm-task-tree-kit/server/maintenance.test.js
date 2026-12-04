import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,access,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {auditTurnMaintenance} from './maintenance.js';
const tree='# LLM Task Graph\n\n## ROOT - 验证目标\n- Problem: 如何展开子树？\n- CurrentResult: 子树已建立，实际行动尚待推进。\n\n# GraphState\n- Current: ROOT\n- Next: ROOT\n\n# Edges\n';

for(const flow of ['{malformed flow',JSON.stringify({schema:'flow-script/v1',mode:'project',blocks:[{id:'other',type:'task',nodeId:'NOT_IN_TREE',status:'done'}]})])test('postflight ignores independent flow and never creates or overwrites step records: '+flow.slice(0,15),async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'decoupled-maintenance-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 await writeFile(path.join(root,'task-tree.md'),tree);
 await mkdir(path.join(root,'scripts/steps/OTHER/latest'),{recursive:true});
 await writeFile(path.join(root,'scripts/project.json'),flow);
 const existing=path.join(root,'scripts/steps/OTHER/latest/step.json');
 await writeFile(existing,'preserved user result');
 for(const completionReview of [undefined,{verdict:'failed',reason:'真实断言失败',evidence:['接口值错误']}]){
  const status=await auditTurnMaintenance({projectRoot:root,changedFiles:['task-tree.md','src/result.js'],executionNodeId:'ROOT',completionReview});
  assert.equal(status.ok,true,JSON.stringify(status.issues));
  assert.ok(![...status.issues,...status.warnings].some(i=>/FLOW|STEP_EVIDENCE/.test(i.code)));
  assert.equal(status.flow,undefined);
 }
 assert.equal(await readFile(path.join(root,'scripts/project.json'),'utf8'),flow);
 assert.equal(await readFile(existing,'utf8'),'preserved user result');
 await assert.rejects(access(path.join(root,'scripts/steps/ROOT')),{code:'ENOENT'});
 await assert.rejects(access(path.join(root,'scripts/versions')),{code:'ENOENT'});
});

test('explicit current-state review needs no duplicate step pack or no-op tree rewrite',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'review-no-step-pack-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 await writeFile(path.join(root,'task-tree.md'),tree);
 const completionReview={verdict:'failed',reason:'功能仍有缺口',treeState:{status:'consistent',reason:'节点已经准确说明当前能力和缺口'}};
 const status=await auditTurnMaintenance({projectRoot:root,executionNodeId:'ROOT',changedFiles:['result.md'],completionReview});
 assert.equal(status.ok,true,JSON.stringify(status.issues));
 assert.equal(completionReview.verdict,'failed');
 assert.equal(await readFile(path.join(root,'task-tree.md'),'utf8'),tree);
 await assert.rejects(access(path.join(root,'scripts')),{code:'ENOENT'});
 const invalid=await auditTurnMaintenance({projectRoot:root,executionNodeId:'MISSING',changedFiles:['result.md'],completionReview});
 assert.deepEqual(invalid.issues,[]);
});
test('review evidence backups are not implementation files on the next postflight attempt',async()=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'review-evidence-backups-'));
  await writeFile(path.join(root,'task-tree.md'),tree);
  const result=await auditTurnMaintenance({projectRoot:root,changedFiles:['scripts/steps/ROOT/runs/backup/step.json','scripts/steps/ROOT/runs/backup/report.zh.md']});
  assert.equal(result.ok,true,JSON.stringify(result.issues));
  assert.deepEqual(result.substantiveFiles,[]);
});

test('tree-only expansion and runtime bookkeeping do not demand unrelated engineering step evidence',async()=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'tree-only-maintenance-'));
  await mkdir(path.join(root,'subtrees'));
  await writeFile(path.join(root,'task-tree.md'),tree);
  await writeFile(path.join(root,'subtrees/N9-subtree.md'),tree);
  const changedFiles=['task-tree.md','subtrees/N9-subtree.md','.task-tree-direct-state.json','.task-tree-server.json'];
  const result=await auditTurnMaintenance({projectRoot:root,changedFiles});
  assert.equal(result.ok,true,JSON.stringify(result.issues));
  assert.deepEqual(result.substantiveFiles,[]);
  assert.equal(result.flow,undefined);
  const metadata=await auditTurnMaintenance({projectRoot:root,changedFiles:['.task-tree-direct-state.json','.task-tree-threads.json']});
  assert.equal(metadata.ok,true);
  const code=await auditTurnMaintenance({projectRoot:root,changedFiles:['src/actual-code.js']});
  assert.equal(code.ok,true);
  assert.deepEqual(code.issues,[]);
  assert.ok(!code.issues.some(i=>i.code==='STEP_EVIDENCE_MISSING'));
});

test('IDE advisory mode records oversized tree warnings without blocking completed work', async () => {
  const root=await mkdtemp(path.join(os.tmpdir(),'tree-advisory-maintenance-'));
  const big=tree.replace('# GraphState',Array.from({length:45},(_,i)=>`## N${i} - 子问题\n- Problem: 如何推进？\n- Notes: ${'上下文'.repeat(85)}\n\n`).join('')+'# GraphState');
  await writeFile(path.join(root,'task-tree.md'),big);
  const strict=await auditTurnMaintenance({projectRoot:root,changedFiles:['task-tree.md']});
  assert.equal(strict.ok,false);
  const advisory=await auditTurnMaintenance({projectRoot:root,changedFiles:['task-tree.md'],qualityMode:'advisory'});
  assert.equal(advisory.ok,true,JSON.stringify(advisory.issues));
  assert.ok(advisory.warnings.some(w=>w.code==='TREE_FIELDS_OVER_BUDGET'));
  const code=await auditTurnMaintenance({projectRoot:root,changedFiles:['src/actual-code.js'],qualityMode:'advisory'});
  assert.equal(code.ok,true,'source changes alone do not require tree mutation');
});
