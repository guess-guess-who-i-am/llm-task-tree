import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,readFile,writeFile,rm,symlink} from 'node:fs/promises';
import {execFile} from 'node:child_process';
import {createServer} from 'node:http';
import {promisify} from 'node:util';
import path from 'node:path';
import os from 'node:os';
import {normalizeDeliveryContract,createWorkerDeliveryGuard,
  repairDeliveryContract,DELIVERY_REPAIR_TOOL,needsDeliveryContractRepair} from './execution-coordination.js';
import {startDeepSeekTurn} from './deepseek-run.js';
import {recordAgentActivity} from './agent-activity.js';
import {createParallelCodexCoordinator} from './codex-coordinator.js';
import {createGitWorkspaceManager} from './parallel-worktree.js';
import {readRequestText} from './test-request-body.js';

const execute=promisify(execFile);
const tree=value=>`# LLM Task Graph\n## N1 - 示例\n- CurrentResult: ${value}\n# GraphState\n- Current: N1\n- Next: N1\n# Edges\n`;
async function fixture(t){
  const root=await mkdtemp(path.join(os.tmpdir(),'delivery-contract-repair-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  await mkdir(path.join(root,'src'));await mkdir(path.join(root,'trees'));
  await writeFile(path.join(root,'src/example.py'),'def example():\n    return 1\n');
  await writeFile(path.join(root,'trees/work.md'),tree('原始状态'));
  const git=async(...args)=>(await execute('git',args,{cwd:root})).stdout.trim();
  await git('init','-q');await git('add','.');
  await git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-qm','baseline');
  const job={workerPath:root,sourceCommit:await git('rev-parse','HEAD'),deliverables:[{path:'src/example.py',mode:'update',nodeIds:['N1']}],acceptanceCriteria:['实现和业务节点均更新']};
  job.deliveryBaseline=[{path:job.deliverables[0].path,exists:true,fingerprint:'saved-original-baseline'}];
  await writeFile(path.join(root,'src/example.py'),'def example():\n    return 2\n');
  return {root,job};
}

test('mixed code/node contracts are rejected at normalization, with a corrective error rather than starting workers',()=>{
  for(const file of ['src/example.py','src/example.js','data.json','report.pdf']){
    assert.throws(()=>normalizeDeliveryContract({deliverables:[{path:file,mode:'update',nodeIds:['N1']}]}),
      e=>e.code==='DELIVERY_CONTRACT_INVALID'&&e.message.includes(file)&&/分开/.test(e.message));
  }
  assert.deepEqual(normalizeDeliveryContract({deliverables:[{path:'src/example.py',mode:'update',nodeIds:[]}]}).deliverables,
    [{path:'src/example.py',mode:'update'}]);
  assert.deepEqual(normalizeDeliveryContract({deliverables:[{path:'trees/work.MD',mode:'update',nodeIds:['N1']}]}).deliverables[0].nodeIds,['N1']);
});

test('repair relocates a misplaced node requirement without dropping file changes, node changes or acceptance criteria',async t=>{
  const {root,job}=await fixture(t);
  await writeFile(path.join(root,'trees/work.md'),tree('已验证的新状态'));
  const result=await repairDeliveryContract(job,{sourcePath:'src/example.py',treePath:'trees/work.md'},{projectRoot:root});
  assert.equal(result.ok,true);
  assert.deepEqual(job.deliverables,[{path:'src/example.py',mode:'update'},{path:'trees/work.md',mode:'update',nodeIds:['N1']}]);
  assert.deepEqual(job.acceptanceCriteria,['实现和业务节点均更新']);
  assert.equal(await createWorkerDeliveryGuard(job,{projectRoot:root})(),undefined);
  assert.equal(job.deliveryRepairHistory.length,1);
  const repeated=await repairDeliveryContract(job,{sourcePath:'src/example.py',treePath:'trees/work.md'},{projectRoot:root});
  assert.equal(repeated.alreadyRepaired,true);
  assert.equal(job.deliverables.length,2);
  assert.match(await readFile(path.join(root,'src/example.py'),'utf8'),/return 2/);
});

test('repair assigns the tree obligation to the designated downstream summary, not its report producer',async t=>{
  const {root,job}=await fixture(t);
  job.taskId='report';
  const summary={taskId:'summary',deliveryRole:'source-tree-summary',status:'queued',dependsOn:['report'],
    deliverables:[{path:'trees/work.md',mode:'update',nodeIds:['ROOT']}],acceptanceCriteria:['真实更新来源树']};
  const result=await repairDeliveryContract(job,{sourcePath:'src/example.py',treePath:'trees/work.md'},{projectRoot:root,jobs:[job,summary]});
  assert.equal(result.ok,true);
  assert.deepEqual(job.deliverables,[{path:'src/example.py',mode:'update'}]);
  assert.deepEqual(summary.deliverables,[{path:'trees/work.md',mode:'update',nodeIds:['ROOT','N1']}]);
  assert.equal(await createWorkerDeliveryGuard(job,{projectRoot:root})(),undefined);
  assert.equal(result.delegatedTo,'summary');
  assert.deepEqual(job.acceptanceCriteria,['实现和业务节点均更新']);
  const repeat=await repairDeliveryContract(job,{sourcePath:'src/example.py',treePath:'trees/work.md'},{projectRoot:root,jobs:[job,summary]});
  assert.equal(repeat.alreadyRepaired,true);
  assert.deepEqual(summary.deliverables[0].nodeIds,['ROOT','N1']);
});

test('a previously repaired but deadlocked contract can be reassigned without losing its original baseline',async t=>{
  const {root,job}=await fixture(t);job.taskId='report';
  await repairDeliveryContract(job,{sourcePath:'src/example.py',treePath:'trees/work.md'},{projectRoot:root});
  const baseline=job.deliveryBaseline[1];
  const summary={taskId:'summary',deliveryRole:'source-tree-summary',status:'blocked',dependsOn:['report'],
    deliverables:[{path:'trees/work.md',mode:'update',nodeIds:['N1']}],acceptanceCriteria:['节点真实更新']};
  const result=await repairDeliveryContract(job,{sourcePath:'src/example.py',treePath:'trees/work.md'},{projectRoot:root,jobs:[job,summary]});
  assert.equal(result.delegatedTo,'summary');
  assert.equal(job.deliverables.length,1);
  assert.equal(summary.deliveryBaselineOverrides[0].nodes.N1,baseline.nodes.N1);
  assert.equal(await createWorkerDeliveryGuard({...summary,workerPath:root},{projectRoot:root})(),undefined);
  await writeFile(path.join(root,'trees/work.md'),tree('节点已经真正更新'));
  assert.equal(await createWorkerDeliveryGuard({...summary,workerPath:root,deliveryBaseline:summary.deliveryBaselineOverrides},{projectRoot:root})(),undefined);
});

test('repair does not delegate to unrelated, ambiguous or already started summary workers',async t=>{
  for(const boundary of ['unrelated','running','ambiguous']){
    const {root,job}=await fixture(t);job.taskId='report';
    const summary={taskId:'summary',deliveryRole:'source-tree-summary',status:boundary==='running'?'running':'queued',
      dependsOn:boundary==='unrelated'?[]:['report'],deliverables:[{path:'trees/work.md',mode:'update',nodeIds:['N1']}]};
    const jobs=[job,summary,...(boundary==='ambiguous'?[{...summary,taskId:'other'}]:[])];
    const result=await repairDeliveryContract(job,{sourcePath:'src/example.py',treePath:'trees/work.md'},{projectRoot:root,jobs});
    assert.equal(result.delegatedTo,undefined);
    assert.equal(job.deliverables.length,2);
    assert.deepEqual(summary.deliverables[0].nodeIds,['N1']);
  }
});

test('several legacy misplaced targets can be repaired incrementally without waiving the unresolved ones',async t=>{
  const {root,job}=await fixture(t);
  job.deliverables.push({path:'src/other.js',mode:'update',nodeIds:['N1']});
  job.deliveryBaseline.push({path:'src/other.js',exists:false});
  await writeFile(path.join(root,'src/other.js'),'export const value=2;');
  await writeFile(path.join(root,'trees/work.md'),tree('已完成节点更新'));
  await repairDeliveryContract(job,{sourcePath:'src/example.py',treePath:'trees/work.md'},{projectRoot:root});
  const pending=await createWorkerDeliveryGuard(job,{projectRoot:root})();
  assert.equal(pending,undefined);
  await repairDeliveryContract(job,{sourcePath:'src/other.js',treePath:'trees/work.md'},{projectRoot:root});
  assert.equal(await createWorkerDeliveryGuard(job,{projectRoot:root})(),undefined);
  assert.equal(job.deliveryRepairHistory.length,2);
  assert.equal(job.deliverables.filter(item=>item.path==='src/other.js').length,1);
});

test('repair rejects absent nodes, non-tree targets and escaping paths atomically',async t=>{
  const {root,job}=await fixture(t);const original=JSON.stringify(job);
  await writeFile(path.join(root,'trees/wrong.md'),'# 普通说明\n没有节点');
  for(const target of ['trees/wrong.md','src/example.py','../outside.md']){
    await assert.rejects(()=>repairDeliveryContract(job,{sourcePath:'src/example.py',treePath:target},{projectRoot:root}));
    assert.equal(JSON.stringify(job),original);
  }
});

test('ordinary Markdown reports are not mistaken for task trees and misplaced node obligations remain repairable',async t=>{
  const {root,job}=await fixture(t);
  await mkdir(path.join(root,'docs'));
  await writeFile(path.join(root,'docs/report.md'),'# Marketing report\n\n## Audience\nPractical notes.\n');
  job.deliverables=[{path:'docs/report.md',mode:'update',nodeIds:['N1']}];
  job.deliveryBaseline=[{path:job.deliverables[0].path,exists:true,fingerprint:'saved-original-baseline'}];
  assert.equal(needsDeliveryContractRepair(job),true);
  const blocked=await createWorkerDeliveryGuard(job,{projectRoot:root})();
  assert.equal(blocked,undefined);
  await writeFile(path.join(root,'docs/report.md'),'# Marketing report\n\n## Audience\nUpdated practical notes.\n');
  const repaired=await repairDeliveryContract(job,{sourcePath:'docs/report.md',treePath:'trees/work.md'},{projectRoot:root});
  assert.equal(repaired.ok,true);
  assert.deepEqual(job.deliverables,[{path:'docs/report.md',mode:'update'},{path:'trees/work.md',mode:'update',nodeIds:['N1']}]);
  await writeFile(path.join(root,'trees/work.md'),tree('已真实更新节点'));
  assert.equal(await createWorkerDeliveryGuard(job,{projectRoot:root})(),undefined);
});

test('repair resolves a Chinese path with spaces against its original Git baseline and rejects symlink escapes',async t=>{
  const {root,job}=await fixture(t),outside=await mkdtemp(path.join(os.tmpdir(),'delivery-outside-'));
  t.after(()=>rm(outside,{recursive:true,force:true}));
  const file='trees/工作 树.md';
  await execute('git',['mv','trees/work.md',file],{cwd:root});
  await execute('git',['-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-qm','named tree'],{cwd:root});
  job.sourceCommit=(await execute('git',['rev-parse','HEAD'],{cwd:root})).stdout.trim();
  await writeFile(path.join(outside,'outside.md'),tree('外部节点'));
  await symlink(path.join(outside,'outside.md'),path.join(root,'trees/escape.md'));
  const original=JSON.stringify(job);
  await assert.rejects(()=>repairDeliveryContract(job,{sourcePath:'src/example.py',treePath:'trees/escape.md'},{projectRoot:root}),/隔离工作区/);
  assert.equal(JSON.stringify(job),original);
  await repairDeliveryContract(job,{sourcePath:'src/example.py',treePath:file},{projectRoot:root});
  assert.equal(await createWorkerDeliveryGuard(job,{projectRoot:root})(),undefined);
  await writeFile(path.join(root,file),tree('真实更新'));
  assert.equal(await createWorkerDeliveryGuard(job,{projectRoot:root})(),undefined);
});

