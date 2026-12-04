import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,readFile,rm,stat,writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {compactRunRecord,compactRunRecords} from './run-record-retention.js';

const fixture=async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'run-retention-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 await mkdir(path.join(root,'.task-tree-runs'),{recursive:true});
 return root;
};

test('a finished run keeps its outcome and recent events but drops the long stream',()=>{
 const run={id:'r1',status:'accepted',summary:'done',result:{status:'accepted'},
  events:Array.from({length:1000},(_,index)=>({id:String(index),type:'round'})),
  jobs:[{taskId:'a',status:'completed',changedFiles:['f.txt'],streamActivity:[{big:'x'.repeat(50)}],liveOutput:'...'}]};
 const {changed,run:next}=compactRunRecord(run);
 assert.equal(changed,true);
 assert.equal(next.summary,'done');
 assert.deepEqual(next.result,{status:'accepted'});
 assert.equal(next.events.length,200);
 assert.equal(next.events.at(-1).id,'999');
 assert.deepEqual(next.jobs[0].changedFiles,['f.txt']);
 assert.equal(next.jobs[0].streamActivity,undefined);
 assert.equal(next.jobs[0].liveOutput,undefined);
});

test('a delivered path list stored twice keeps one copy and the job keeps its own',()=>{
 const files=Array.from({length:5000},(_,index)=>`src/file-${index}.txt`);
 const run={id:'r4',status:'accepted',events:[],
  jobs:[{taskId:'a',status:'completed',changedFiles:files,workerDelivery:{owner:'a',changedFiles:files,commit:'c'}}]};
 const {changed,run:next}=compactRunRecord(run);
 assert.equal(changed,true);
 assert.deepEqual(next.jobs[0].changedFiles,files);
 assert.equal(next.jobs[0].workerDelivery.changedFiles,undefined);
 assert.equal(next.jobs[0].workerDelivery.commit,'c');
});

test('a running run is never compacted and a small finished run stays byte-identical',()=>{
 const running={id:'r2',status:'running',events:Array.from({length:5000},(_,index)=>({id:String(index)}))};
 assert.equal(compactRunRecord(running).changed,false);
 const small={id:'r3',status:'stopped',events:[{id:'1'}],jobs:[{taskId:'a',status:'stopped'}]};
 assert.equal(compactRunRecord(small).changed,false);
});

test('compaction rewrites only terminal records older than the quiet window',async t=>{
 const root=await fixture(t);
 const dir=path.join(root,'.task-tree-runs');
 const big=Array.from({length:900},(_,index)=>({id:String(index),payload:'y'.repeat(200)}));
 await writeFile(path.join(dir,'done.json'),JSON.stringify({id:'done',status:'failed',events:big,jobs:[]}));
 await writeFile(path.join(dir,'live.json'),JSON.stringify({id:'live',status:'running',events:big,jobs:[]}));
 await writeFile(path.join(dir,'context-index.json'),JSON.stringify({schema:1}));
 const before=await stat(path.join(dir,'done.json'));
 const result=await compactRunRecords(root,{maxAgeMs:0});
 assert.equal(result.compacted,1);
 assert.equal(result.scanned,2);
 assert.ok(result.savedBytes>0);
 const done=JSON.parse(await readFile(path.join(dir,'done.json'),'utf8'));
 assert.equal(done.status,'failed');
 assert.equal(done.events.length,200);
 const live=JSON.parse(await readFile(path.join(dir,'live.json'),'utf8'));
 assert.equal(live.events.length,900);
 assert.ok(before.size>0);
 // A freshly written record is inside the quiet window and must be left alone.
 const skipped=await compactRunRecords(root,{maxAgeMs:3600000});
 assert.equal(skipped.compacted,0);
});
