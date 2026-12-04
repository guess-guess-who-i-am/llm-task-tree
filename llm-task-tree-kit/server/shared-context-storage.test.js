import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readdir,rm,writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {contextStorageSnapshot,writeContextBlobs,hydrateBranchContexts,readStoredRun} from './shared-context-storage.js';
test('history directory reads metadata without loading context blobs, while execution reads still validate them',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'context-metadata-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const original={id:'old-run',status:'accepted',goal:{immediate:'保留历史目标'},jobs:[{taskId:'a',instruction:'历史责任',output:'实际结果',branchContext:'原始详细上下文'}]};
 const {value,blobs}=contextStorageSnapshot(original);await writeContextBlobs(root,blobs);
 const file=path.join(root,'trees/run.json');await writeFile(file,JSON.stringify(value));
 // A directory display has no consumer for branch bodies. It must neither
 // read those bodies nor discard useful metadata when a body is unavailable.
 await rm(path.join(root,value.jobs[0].branchContextFiles[0]));
 const header=await readStoredRun(file,{hydrate:false});
 assert.equal(header.jobs[0].output,'实际结果');assert.equal(header.jobs[0].branchContext,undefined);
 assert.deepEqual(header.goal,original.goal);
 await assert.rejects(readStoredRun(file),{code:'ENOENT'});
});
test('parent retrieval archive is stored once as shared blobs and restored after restart',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'parent-source-storage-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const source=[{role:'user',content:'PARENT_RULE：'+ '独立配置\n'.repeat(1000)},{role:'assistant',content:'原方案'}];
 const original={historySourceMessages:source,jobs:[{taskId:'a'},{taskId:'b'}]};
 const {value,blobs}=contextStorageSnapshot(original);
 assert.ok(!JSON.stringify(value).includes('PARENT_RULE'),'run checkpoints contain references, not repeated source bodies');
 await writeContextBlobs(root,blobs);
 const restored=await hydrateBranchContexts(root,JSON.parse(JSON.stringify(value)));
 assert.deepEqual(restored.historySourceMessages,source);assert.deepEqual(restored.jobs,original.jobs);
 assert.deepEqual(original.historySourceMessages,source);
});
test('repeated large branch history is stored once and restored byte-for-byte',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'shared-context-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const common=('共同资料\n'.repeat(3000));
 const original={jobs:Array.from({length:20},(_,i)=>({branchContext:common+'当前任务：'+i}))};
 const {value,blobs}=contextStorageSnapshot(original);await writeContextBlobs(root,blobs);await writeContextBlobs(root,blobs);
 assert.ok([...blobs.values()].reduce((n,s)=>n+Buffer.byteLength(s),0)<Buffer.byteLength(JSON.stringify(original))/5);
 assert.ok(Buffer.byteLength(JSON.stringify(value))<Buffer.byteLength(JSON.stringify(original))/5);
 assert.equal((await readdir(path.join(root,'trees/.contexts'))).length,blobs.size);
 assert.deepEqual((await hydrateBranchContexts(root,value)).jobs.map(j=>j.branchContext),original.jobs.map(j=>j.branchContext));
 assert.equal(original.jobs[0].branchContext,common+'当前任务：0');
 const file=value.jobs[0].branchContextFiles[0];await rm(path.join(root,file));await writeFile(path.join(root,file),'corrupt');
 await assert.rejects(hydrateBranchContexts(root,value),{code:'CONTEXT_STORAGE_INVALID'});
});
