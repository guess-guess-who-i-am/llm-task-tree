import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,readFile,writeFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createGitWorkspaceManager,gitCommand} from './parallel-worktree.js';
import {registerReviewInputs} from './review-input-materials.js';
import {createDirectNodeWorkspace} from './direct-node-workspace.js';

const directory='benchmark-data/mind2web/continuation-20261108';
const artifacts={
  [`${directory}/fresh-continued-4/predictions.json`]:'{"successful":["old-success","new-success"]}\n',
  [`${directory}/auto/predictions.json`]:'{"successful":["auto-success"]}\n',
  [`${directory}/prerequisites.json`]:'{"verified":true}\n',
  [`${directory}/ledger/source-ledger.snapshot`]:'{"completed":2,"failed":1,"reserved":123}\n',
  [`${directory}/ledger/acknowledged-failures.snapshot`]:'{"reviewed":[]}\n',
  [`${directory}/ledger/503.json`]:'{"status":"failed","unknown_usage_reserved":123}\n',
};
async function put(root,files){
  for(const [name,bytes] of Object.entries(files)){
    await mkdir(path.dirname(path.join(root,name)),{recursive:true});
    await writeFile(path.join(root,name),bytes);
  }
}
async function assertBytes(root,files=artifacts){
  for(const [name,bytes] of Object.entries(files))assert.equal(await readFile(path.join(root,name),'utf8'),bytes,name);
}
async function fixture(t){
  const root=await mkdtemp(path.join(os.tmpdir(),'local-product-handoff-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  await put(root,{'.gitignore':'benchmark-data/\nprivate-local/\nnode_modules/\n__pycache__/\n.env\n',
    'task-tree.md':'# LLM Task Graph\n## ROOT - 实验\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n',
    'private-local/unrelated.txt':'not an input or a product'});
  const workspace=createGitWorkspaceManager({projectRoot:root});
  const state=await workspace.prepare('producer');
  const worker=await workspace.createWorker('producer','experiment',state.snapshotCommit);
  return {root,workspace,state,worker};
}

test('unregistered ignored predictions and cumulative receipts reach review and the live project byte for byte',async t=>{
  const {root,workspace,state,worker}=await fixture(t);
  const head=await workspace.head(root),index=await gitCommand(root,['ls-files','-s','-z']);
  await put(worker,artifacts);
  const changed=(await workspace.inspectChanges(worker,state.snapshotCommit)).changedFiles;
  assert.deepEqual(changed,Object.keys(artifacts).sort());
  const commit=await workspace.commit(worker,'real experiment outputs',state.snapshotCommit);
  await workspace.integrate(state.integrationPath,commit,state.snapshotCommit);
  let reviews=0;
  const result=await workspace.accept({integrationPath:state.integrationPath,snapshotCommit:state.snapshotCommit,changedFiles:changed,
    validateCandidate:async candidate=>{reviews++;await assertBytes(candidate);}});
  assert.equal(reviews,1);assert.deepEqual(result.appliedFiles.sort(),Object.keys(artifacts).sort());
  await workspace.cleanup({...state,runId:'producer'});
  await assertBytes(root);
  assert.equal(await workspace.head(root),head,'public branch HEAD stays unchanged');
  assert.equal(await gitCommand(root,['ls-files','-s','-z']),index,'user staging stays unchanged');
  assert.ok((await gitCommand(root,['check-ignore',`${directory}/auto/predictions.json`])).trim());
  // A fresh manager / next task must inherit delivered local products even
  // though Git status still ignores them and the original workers are gone.
  const rebuilt=createGitWorkspaceManager({projectRoot:root}),next=await rebuilt.prepare('next');
  await assertBytes(next.integrationPath);
  await assert.rejects(readFile(path.join(next.integrationPath,'private-local/unrelated.txt')),{code:'ENOENT'});
  await rebuilt.cleanup({...next,runId:'next'});
});

test('a failed producer checkpoint restores ignored originals after workspace loss without resetting failure costs',async t=>{
  const {root,workspace,state,worker}=await fixture(t);await put(worker,artifacts);
  const receipt=await workspace.checkpointWorkspace(worker,{owner:'failed-experiment'});
  await rm(worker,{recursive:true,force:true});
  await gitCommand(root,['worktree','prune']);await gitCommand(root,['gc','--prune=now']);
  const rebuilt=createGitWorkspaceManager({projectRoot:root});
  await rebuilt.restoreWorkspace(worker,{checkpointCommit:receipt.commit});
  await assertBytes(worker);
  await rebuilt.cleanup({...state,runId:'producer'});
});

test('registered readonly inputs and caches stay outside automatic product commits',async t=>{
  const {root,workspace,state,worker}=await fixture(t);
  await put(root,{'benchmark-data/prepared/input.json':'immutable input'});
  await registerReviewInputs(root,{action:'register',paths:['benchmark-data/prepared']});
  const receipt=await workspace.captureReviewInputs(root);
  await workspace.materializeReviewInputs(worker,[receipt],{register:true});
  await put(worker,{...artifacts,'node_modules/pkg/cache.txt':'disposable','benchmark-data/__pycache__/module.pyc':'cache',
    '.env':'TEST_FIXTURE=not-a-real-key\n','benchmark-data/credentials.json':'fixture only'});
  const changed=(await workspace.inspectChanges(worker,state.snapshotCommit)).changedFiles;
  assert.deepEqual(changed,Object.keys(artifacts).sort());
  const commit=await workspace.commit(worker,'products excluding inputs',state.snapshotCommit);
  const files=(await gitCommand(worker,['ls-tree','-r','--name-only',commit])).trim().split('\n');
  assert.ok(!files.includes('benchmark-data/prepared/input.json'));
  assert.ok(!files.some(file=>/node_modules|__pycache__|credentials\.json|^\.env$/.test(file)));
  await workspace.cleanup({...state,runId:'producer'});
});

test('sibling changes to the same ignored ledger produce a Git conflict instead of silently resetting cost',async t=>{
  const {workspace,state,worker}=await fixture(t);
  await put(worker,artifacts);
  const base=await workspace.commit(worker,'original ledger',state.snapshotCommit);
  const a=await workspace.createWorker('producer','a',base),b=await workspace.createWorker('producer','b',base);
  const ledger=`${directory}/ledger/source-ledger.snapshot`;
  await put(a,{[ledger]:'{"completed":3,"failed":1,"reserved":123}\n'});
  await put(b,{[ledger]:'{"completed":2,"failed":2,"reserved":246}\n'});
  const left=await workspace.commit(a,'left cost',base),right=await workspace.commit(b,'right cost',base);
  const integration=await workspace.createWorker('producer','ledger-integration',base);
  await workspace.integrate(integration,left,base);
  await assert.rejects(workspace.integrate(integration,right,base),error=>error.code==='CHERRY_PICK_CONFLICT'&&error.files.includes(ledger));
  await workspace.abortIntegration(integration);
  await workspace.cleanup({...state,runId:'producer'});
});

test('overlapping disjoint deliveries retain both local inventories for the next task',async t=>{
  const {root,workspace,state}=await fixture(t);
  const names=['benchmark-data/branch-a/result.json','benchmark-data/branch-b/result.json'];
  const branches=await Promise.all(names.map(async(file,i)=>{
    const worker=await workspace.createWorker('producer',`branch-${i}`,state.snapshotCommit);
    await put(worker,{[file]:`branch ${i}`});
    const commit=await workspace.commit(worker,`branch ${i}`,state.snapshotCommit);
    const integration=await workspace.createWorker('producer',`merge-${i}`,state.snapshotCommit);
    await workspace.integrate(integration,commit,state.snapshotCommit);
    return {integrationPath:integration,snapshotCommit:state.snapshotCommit,changedFiles:[file]};
  }));
  let arrived=0,release;
  const bothReviewed=new Promise(resolve=>{release=resolve;});
  await Promise.all(branches.map(branch=>workspace.accept({...branch,validateCandidate:async()=>{
    if(++arrived===2)release();await bothReviewed;
  }})));
  await workspace.cleanup({...state,runId:'producer'});
  const next=await createGitWorkspaceManager({projectRoot:root}).prepare('after-siblings');
  await assertBytes(next.integrationPath,Object.fromEntries(names.map((file,i)=>[file,`branch ${i}`])));
  await workspace.cleanup({...next,runId:'after-siblings'});
});

test('new outputs inside an inherited registered directory are products, while its original inputs remain snapshots',async t=>{
  const {root,workspace,state,worker}=await fixture(t);
  await put(root,{'benchmark-data/prepared/source.json':'old input'});
  await registerReviewInputs(root,{action:'register',paths:['benchmark-data']});
  await workspace.materializeReviewInputs(worker,[await workspace.captureReviewInputs(root)],{register:true});
  await put(worker,artifacts);
  const changed=(await workspace.inspectChanges(worker,state.snapshotCommit)).changedFiles;
  assert.deepEqual(changed,Object.keys(artifacts).sort());
  const commit=await workspace.commit(worker,'new children of input directory',state.snapshotCommit);
  const paths=await gitCommand(worker,['ls-tree','-r','--name-only',commit]);
  assert.ok(!paths.includes('benchmark-data/prepared/source.json'));
  await workspace.cleanup({...state,runId:'producer'});
});

test('the direct execute button delivers ignored originals through its actual final reviewer without manual registration',async t=>{
  const {root,workspace,state}=await fixture(t);await workspace.cleanup({...state,runId:'producer'});
  let reviews=0;
  const direct=createDirectNodeWorkspace({projectRoot:root,workspace,reviewTurn:async options=>{
    reviews++;await assertBytes(options.cwd);
    return {status:'completed',output:'{"verdict":"pass","reason":"预测、前提、原账本和失败预约均逐字节核对"}'};
  }});
  const run=await direct.prepare('direct');await put(run.workerPath,artifacts);
  const result=await direct.finish(run,{nodeId:'ROOT',objective:'保留本轮原件及累计成本',status:'completed',output:'原件已保存'});
  assert.equal(result.status,'completed');assert.equal(reviews,1);await assertBytes(root);
  assert.ok(result.appliedFiles.includes(`${directory}/ledger/503.json`));
});

test('final-review-created originals stay reachable in private Git after accepted candidate cleanup and gc',async t=>{
  const {root,workspace,state,worker}=await fixture(t);
  await put(worker,{'report.md':'review the final evidence'});
  const commit=await workspace.commit(worker,'review request',state.snapshotCommit);
  await workspace.integrate(state.integrationPath,commit,state.snapshotCommit);
  await workspace.accept({integrationPath:state.integrationPath,snapshotCommit:state.snapshotCommit,changedFiles:['report.md'],
    validateCandidate:async candidate=>{await put(candidate,artifacts);}});
  await workspace.cleanup({...state,runId:'producer'});
  await gitCommand(root,['gc','--prune=now']);
  const {createHash}=await import('node:crypto');
  const ref=`refs/task-tree/local-products/${createHash('sha256').update(path.resolve(root)).digest('hex')}`;
  const product=String(await gitCommand(root,['rev-parse',`${ref}^1`])).trim();
  for(const [file,bytes]of Object.entries(artifacts))assert.equal(await gitCommand(root,['show',`${product}:${file}`]),bytes);
});
