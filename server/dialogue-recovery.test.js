import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,readdir,rm,writeFile,mkdir} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {saveDialogueRecoveryReceipt,compactDialogueRecoveryDirectory} from './dialogue-recovery.js';

test('recovery receipts keep workspace ownership without repeated chat or tool output',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'small-recovery-'));t.after(()=>rm(root,{recursive:true,force:true}));
  const run={id:'run-1',treeId:'tree',nodeId:'ROOT',status:'failed',workspacePath:'/candidate',checkpoint:{workerPath:'/worker'},retainedWorkspaces:[{workspacePath:'/repair',role:'repair-worker'}],messages:[{role:'user',content:'large history'.repeat(100000)}],output:'large report'.repeat(100000)};
  for(let i=0;i<6;i++)await saveDialogueRecoveryReceipt(root,{runs:[run]},'before-next-turn');
  const dir=path.join(root,'.task-tree-dialogue-backups'),files=await readdir(dir);
  assert.equal(files.length,1,'one recovery record per run');
  const raw=await readFile(path.join(dir,files[0]),'utf8'),receipt=JSON.parse(raw);
  assert.ok(Buffer.byteLength(raw)<1024);assert.doesNotMatch(raw,/large history|large report/);
  assert.equal(receipt.runs[0].checkpoint.workerPath,'/worker');
  assert.equal(receipt.runs[0].retainedWorkspaces[0].workspacePath,'/repair');
});

test('compaction preserves latest accepted state and deletion boundaries without touching chat state',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'recovery-boundary-'));t.after(()=>rm(root,{recursive:true,force:true}));
  const dir=path.join(root,'.task-tree-dialogue-backups');await mkdir(dir);
  const id='aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',run={id:'run',treeId:'t',nodeId:'N',status:'failed'};
  await writeFile(path.join(dir,`1000-${id}-before-next-turn.json`),JSON.stringify({runs:[run],conversations:[{messages:['old full text']}]}));
  await writeFile(path.join(dir,`1001-${id}-before-next-turn.json`),JSON.stringify({runs:[{...run,status:'completed'}]}));
  await writeFile(path.join(dir,`1002-${id}-deleted.json`),JSON.stringify({runs:[],conversations:[{treeId:'t',nodeId:'N'}]}));
  const state=path.join(root,'.task-tree-direct-state.json');await writeFile(state,'full conversation remains');
  await compactDialogueRecoveryDirectory(dir);
  assert.equal((await readdir(dir)).length,2);
  assert.equal(JSON.parse(await readFile(path.join(dir,`1001-${id}-before-next-turn.json`),'utf8')).runs[0].status,'completed');
  assert.equal(await readFile(state,'utf8'),'full conversation remains');
});

test('same-millisecond concurrent receipts retain the last requested status',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'same-ms-recovery-'));t.after(()=>rm(root,{recursive:true,force:true}));
  t.mock.method(Date,'now',()=>1900000000000);
  await Promise.all(Array.from({length:20},(_,i)=>saveDialogueRecoveryReceipt(root,{runs:[{id:'run',status:i===19?'completed':'failed'}]},'before-next-turn')));
  const dir=path.join(root,'.task-tree-dialogue-backups'),files=await readdir(dir);
  assert.equal(files.length,1);
  assert.equal(JSON.parse(await readFile(path.join(dir,files[0]),'utf8')).runs[0].status,'completed');
});
