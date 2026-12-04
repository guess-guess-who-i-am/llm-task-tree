import test from 'node:test';
import assert from 'node:assert/strict';
import {compactSourceTreeDeliveries} from './source-tree-delivery-plan.js';

const target={path:'trees/current.md',nodeId:'ROOT'};
const source={path:target.path,mode:'update',nodeIds:['ROOT']};
const job=(taskId,dependsOn=[],extra={})=>({taskId,dependsOn,status:'queued',...extra});
const summary=(id,deps,extra={})=>job(id,deps,{deliveryRole:'source-tree-summary',deliverables:[source],writeSet:[target.path],...extra});
const fixture=()=>[job('parent',[],{status:'completed',splitChildren:['left','right']}),job('left'),job('right'),
 job('finalize',['left','right'],{deliverables:[source,{path:'report.md',mode:'update'}]}),
 summary('s1',['parent','finalize']),summary('s2',['s1']),summary('s3',['s2']),summary('s4',['s3'])];

test('four unstarted duplicate summaries collapse into the existing final source owner without losing work',()=>{
 const input=fixture(),before=JSON.stringify(input),r=compactSourceTreeDeliveries(input,target);
 assert.equal(r.ownerTaskId,'finalize');assert.deepEqual(r.removedTaskIds,['s1','s2','s3','s4']);
 assert.deepEqual(r.jobs.map(j=>j.taskId),['parent','left','right','finalize']);
 assert.ok(r.jobs.find(j=>j.taskId==='finalize').dependsOn.includes('parent'));
 assert.equal(JSON.stringify(input),before);
 assert.deepEqual(compactSourceTreeDeliveries(r.jobs,target).removedTaskIds,[]);
});
test('independent terminal branches retain one real summary that waits for every result',()=>{
 const r=compactSourceTreeDeliveries([job('a'),job('b'),summary('s1',['a']),summary('s2',['s1','b'])],target);
 assert.equal(r.jobs.filter(j=>j.deliveryRole==='source-tree-summary').length,1);
 assert.deepEqual(new Set(r.jobs.find(j=>j.taskId===r.ownerTaskId).dependsOn),new Set(['a','b']));
});
for(const boundary of ['paused','pause-requested','started','thread','turn','completed','running','failed','extra-file','extra-node','different-tree','different-node'])test(`compaction preserves ${boundary} receipt and its prerequisites`,()=>{
 const input=fixture(),last=input.at(-1);
 if(['paused','completed','running','failed'].includes(boundary))last.status=boundary;
 if(boundary==='pause-requested')last.pauseRequested=true;
 if(boundary==='started')last.startedAt='2026-11-15T00:00:00Z';
 if(boundary==='thread')last.threadId='retained';
 if(boundary==='turn')last.turnId='retained';
 if(boundary==='extra-file')last.deliverables=[source,{path:'extra.md',mode:'update'}];
 if(boundary==='extra-node')last.deliverables=[{...source,nodeIds:['ROOT','OTHER']}];
 if(boundary==='different-tree')last.deliverables=[{...source,path:'trees/other.md'}];
 if(boundary==='different-node')last.deliverables=[{...source,nodeIds:['OTHER']}];
 const r=compactSourceTreeDeliveries(input,target);
 assert.deepEqual(r.removedTaskIds,[]);assert.deepEqual(r.jobs,input);
});
test('a business consumer of an intermediate receipt prevents erasing that stage',()=>{
 const input=[job('a'),summary('s1',['a']),job('consumer',['s1'],{deliverables:[{path:'business.md'}]}),summary('s2',['consumer'])];
 const r=compactSourceTreeDeliveries(input,target);assert.deepEqual(r.removedTaskIds,[]);
});
test('a started final business owner cannot absorb a new receipt',()=>{
 const input=fixture();input.find(j=>j.taskId==='finalize').startedAt='2026-11-15T00:00:00Z';
 const r=compactSourceTreeDeliveries(input,target);
 assert.equal(r.jobs.filter(j=>j.deliveryRole==='source-tree-summary').length,1);
 assert.notEqual(r.ownerTaskId,'finalize');assert.equal(r.removedTaskIds.length,3);
});
test('explicit human guidance and extra source inputs preserve that stage',()=>{
 for(const boundary of ['guidance','inputs']){
  const input=fixture();if(boundary==='inputs')input.at(-1).inputPaths=['manual-input.md'];
  assert.deepEqual(compactSourceTreeDeliveries(input,target,{protectedTaskIds:boundary==='guidance'?['s4']:[]}).removedTaskIds,[]);
 }
});
