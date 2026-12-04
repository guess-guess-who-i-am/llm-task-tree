import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,readFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {deliveryProgressSources,summarizeAppliedFiles,stageDependencyHandoff,stageDependencyInventories,integratedDependencyEvidence} from './worker-delivery-context.js';
import {createAgentRuntime} from './agent-runtime.js';

test('passive delivery needs a live child or an outstanding question to an active peer',()=>{
 const owner={taskId:'owner',splitChildren:['child']};
 const run={jobs:[owner,{taskId:'child',status:'running'},{taskId:'peer',status:'running'},{taskId:'ended',status:'completed'}],
  peerMessages:[{id:'pending',fromTaskId:'owner',toTaskId:'peer',status:'delivered'},
   {id:'done',fromTaskId:'owner',toTaskId:'ended',status:'delivered'},
   {id:'answered',fromTaskId:'owner',toTaskId:'peer',status:'answered'}]};
 assert.deepEqual(deliveryProgressSources(owner,run),[{kind:'child',id:'child'},{kind:'peer-message',id:'pending'}]);
 run.jobs[1].status='completed';run.jobs[2].status='failed';
 assert.deepEqual(deliveryProgressSources(owner,run),[]);
 assert.deepEqual(deliveryProgressSources({taskId:'silent'},run),[],'an idle but available mailbox cannot produce progress itself');
});

test('queued and delivered notices never become reply producers while real consultations remain observable',()=>{
 const owner={taskId:'owner'};
 const run={jobs:[owner,{taskId:'peer',status:'running'}],peerMessages:[
  {id:'queued-notice',kind:'notice',fromTaskId:'owner',toTaskId:'peer',status:'queued'},
  {id:'delivered-notice',kind:'notice',fromTaskId:'owner',toTaskId:'peer',status:'delivered'},
  {id:'question',fromTaskId:'owner',toTaskId:'peer',status:'delivered'}]};
 assert.deepEqual(deliveryProgressSources(owner,run),[{kind:'peer-message',id:'question'}]);
 run.peerMessages[2].status='answered';
 assert.deepEqual(deliveryProgressSources(owner,run),[],'notifications cannot hold an executor waiting for a reply');
});

test('delivery producers follow delegated descendants without unrelated jobs or cyclic traversal',()=>{
 const owner={taskId:'owner',splitChildren:['child']};
 const grandchild={taskId:'grandchild',status:'running'};
 const run={jobs:[owner,{taskId:'child',status:'completed',splitChildren:['grandchild']},grandchild,
  {taskId:'unrelated',status:'running'}]};
 assert.deepEqual(deliveryProgressSources(owner,run),[{kind:'child',id:'grandchild'}]);
 grandchild.status='completed';assert.deepEqual(deliveryProgressSources(owner,run),[]);
 grandchild.splitChildren=['owner','child'];
 assert.deepEqual(deliveryProgressSources(owner,run),[],'an invalid cycle cannot invent a producer or recurse forever');
});

test('partial descendants remain progress sources after an intermediate owner finishes',()=>{
 const owner={taskId:'owner',delegatedChildren:['child']};
 const child={taskId:'child',status:'completed',delegatedChildren:['grandchild']};
 const grandchild={taskId:'grandchild',status:'running'};
 assert.deepEqual(deliveryProgressSources(owner,{jobs:[owner,child,grandchild]}),[{kind:'child',id:'grandchild'}]);
 child.status='running';
 assert.deepEqual(deliveryProgressSources(owner,{jobs:[owner,child,grandchild]}),[{kind:'child',id:'child'},{kind:'child',id:'grandchild'}]);
});

test('overlapping contracts keep exact entrypoints and count every actual change once',()=>{
 const files=['src/index.js','src/other.js','docs/a.md','docs/b.md','deleted.txt','extra.txt'];
 const summary=summarizeAppliedFiles([...files,files[0]],[{path:'src'},{path:'src/index.js'},{path:'not-delivered.md'}]);
 assert.equal(summary.count,files.length);
 assert.equal(summary.locations.reduce((sum,item)=>sum+item.changedFiles,0),files.length);
 assert.ok(summary.locations.some(item=>item.path==='src/index.js'));
 assert.ok(!summary.locations.some(item=>item.path==='not-delivered.md'));
 const flat=summarizeAppliedFiles(Array.from({length:5000},(_,i)=>`result-${i}.json`));
 assert.deepEqual(flat.locations,[{path:'./',changedFiles:5000}]);
});

test('concurrent consumers share a lossless inventory and a changed upstream gets a new immutable receipt',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'worker-inventories-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const files=['deleted.txt','results/中文\n名.json','results/[a] $(example).txt'];
 const run={id:'run',jobs:[{taskId:'producer',status:'completed',appliedFiles:files},{taskId:'unrelated',status:'completed',appliedFiles:['never.txt']}]};
 const consumer={dependsOn:['producer']};
 const [left,right]=await Promise.all([stageDependencyInventories(root,run,consumer),stageDependencyInventories(root,run,consumer)]);
 assert.deepEqual(left,right);assert.deepEqual(Object.keys(left),['producer']);
 assert.deepEqual(JSON.parse(await readFile(left.producer.path,'utf8')).appliedFiles,files);
 run.jobs[0].appliedFiles=[...files,'new-output.txt'];
 const next=await stageDependencyInventories(root,run,consumer);
 assert.notEqual(next.producer.path,left.producer.path);
 assert.deepEqual(JSON.parse(await readFile(left.producer.path,'utf8')).appliedFiles,files);
 assert.deepEqual(JSON.parse(await readFile(next.producer.path,'utf8')).appliedFiles,[...files,'new-output.txt']);
});

test('a wide handoff preserves the exact reports, tree updates and readable file receipts, scoped to completed dependencies',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'worker-wide-handoff-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const jobs=Array.from({length:25},(_,i)=>({taskId:`p${i}`,status:'completed',output:`原始报告${i}：${'验证详情。'.repeat(60)}限制：外部数据仍待确认。`,
  appliedFiles:[`src/${i}.js`],treeChanges:[{treePath:'tree.md',changes:[{nodeId:'N',field:'CurrentResult',after:`真结果${i}`}]}]}));
 const consumer={nodeId:'N',sourceTreePath:'tree.md',dependsOn:jobs.map(p=>p.taskId)};
 const run={id:'run',jobs:[...jobs,{taskId:'unrelated',status:'completed',output:'无关报告'}]};
 assert.equal(await stageDependencyHandoff(root,run,{...consumer,dependsOn:['p0']}),undefined);
 consumer.dependencyInventories=await stageDependencyInventories(root,run,consumer);
 const handoff=await stageDependencyHandoff(root,run,consumer);
 const {dependencies}=JSON.parse(await readFile(handoff.path,'utf8'));
 assert.equal(handoff.branches,25);assert.deepEqual(dependencies.map(p=>p.output),jobs.map(p=>p.output));
 assert.equal(handoff.entries.length,25);
 const last=handoff.entries.at(-1),reportLines=(await readFile(handoff.path,'utf8')).split('\n');
 assert.equal(last.taskId,'p24');
 const selected=reportLines.slice(last.offset-1,last.offset-1+last.limit).join('\n');
 assert.match(selected,/原始报告24/);assert.doesNotMatch(selected,/原始报告23/);
 assert.equal(JSON.parse(selected.replace(/,\s*$/,'')).taskId,'p24','advertised window must contain the whole dependency object');
 assert.deepEqual(dependencies.at(-1).treeChanges,jobs.at(-1).treeChanges);
 const inventory=JSON.parse(await readFile(dependencies.at(-1).fileInventory.path,'utf8'));
 assert.deepEqual(inventory.appliedFiles,['src/24.js']);
 assert.deepEqual(await stageDependencyHandoff(root,run,consumer),handoff);
 const worker=path.join(root,'worker'),codexHome=path.join(root,'codex');
 await Promise.all([mkdir(worker),mkdir(codexHome)]);
 const runtime=await createAgentRuntime({cwd:worker,codexHome});
 try{
  const lines=(await readFile(handoff.path,'utf8')).split('\n');
  const offset=lines.findIndex(line=>line.includes('"taskId": "p24"'))+1;
  assert.ok(offset>0);
  const result=await runtime.call('read_file',{path:handoff.path,offset,limit:5});
  assert.match(result.content,/原始报告24/);
  assert.doesNotMatch(result.content,/原始报告23/);
 }finally{await runtime.close();}
});

test('dependency context exposes actual successful, failed and unfinished checks without output replay or invented success',()=>{
 const receipts=[
  {id:'unit',command:'node --test unit.test.js',workspaceKind:'execution',ok:true,exitCode:0,stdoutPath:'/evidence/unit.out',stderrPath:'/evidence/unit.err',stdout:'DO_NOT_REPLAY'.repeat(5000)},
  {command:'node integration.test.js',workspaceKind:'test-copy',ok:false,exitCode:1,errorCode:'CHECK_FAILED',stderrPath:'/evidence/integration.err'},
  {command:'node pending.test.js',ok:false,running:true}
 ];
 const run={jobs:[{taskId:'ready',status:'completed',verificationReceipt:receipts},
  {taskId:'no-check',status:'completed'},{taskId:'not-ready',status:'running',verificationReceipt:receipts}]};
 const evidence=integratedDependencyEvidence({dependsOn:['ready','no-check','not-ready']},run);
 assert.equal(evidence.length,2);
 assert.deepEqual(evidence[0].verification,receipts.map(({stdout,...receipt})=>receipt));
 assert.equal('verification' in evidence[1],false,'absence is unknown, never a synthesized passing check');
 assert.ok(Buffer.byteLength(JSON.stringify(evidence))<2000,'large stdout remains in its existing evidence file');
 assert.equal(receipts[0].stdout.startsWith('DO_NOT_REPLAY'),true,'source receipts remain intact');
});
