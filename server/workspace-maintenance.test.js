import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,mkdir,writeFile,lstat,readFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createWorkspaceMaintenance} from './workspace-maintenance.js';
test('a candidate service cannot sweep its owning project even when its local execution is idle',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'maintenance-owner-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const candidate=path.join(root,'备用/IDE分支/工作区/final-test/worker-review');await mkdir(candidate,{recursive:true});
 let enumerated=0;
 const maintenance=createWorkspaceMaintenance({projectRoot:candidate,isIdle:()=>true,manager:{managedWorkspaces:async()=>{enumerated++;return [candidate];},compactWorkspace:async()=>{throw Error('must not compact active review');}}});
 assert.equal((await maintenance.sweep()).skipped,'non-owner');assert.equal(enumerated,0);
});
test('maintenance serializes storage changes, refuses busy projects and reports skipped/error candidates',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'maintenance-storage-'));t.after(()=>rm(root,{recursive:true,force:true}));
 let idle=false,active=0,peak=0;
 const manager={managedWorkspaces:async()=>['a','b','c'],compactWorkspace:async file=>{
  active++;peak=Math.max(peak,active);await new Promise(r=>setTimeout(r,5));active--;
  if(file==='b')throw Object.assign(new Error('keep secret'),{code:'WORKSPACE_SECRET_PRESENT'});
  return {removed:file==='a',reason:'active-context'};
 }};
 const maintenance=createWorkspaceMaintenance({projectRoot:root,isIdle:()=>idle,manager});
 assert.equal((await maintenance.sweep()).skipped,'active');
 idle=true;const work=maintenance.sweep();await maintenance.wait();
 const result=await work;assert.equal(peak,1);assert.equal(result.removed,1);assert.equal(result.errors[0].code,'WORKSPACE_SECRET_PRESENT');
 assert.equal(result.skipped[0].reason,'active-context');
});
test('idle maintenance keeps manifests even without a run JSON reference',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'maintenance-review-inputs-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const review=path.join(root,'.task-tree-runs','review-inputs'),keep=path.join(review,'11111111-1111-4111-8111-111111111111');
 await mkdir(path.join(keep,'blobs'),{recursive:true});
 await writeFile(path.join(keep,'manifest.json'),'{'+'"schema":1,"files":[]}');
 let idle=true;const maintenance=createWorkspaceMaintenance({projectRoot:root,isIdle:()=>idle,manager:{managedWorkspaces:async()=>[],compactWorkspace:async()=>({removed:false})}});
 const result=await maintenance.sweep();assert.equal(result.deduplicatedBlobs,0);await assert.doesNotReject(lstat(keep));
 idle=false;assert.equal((await maintenance.sweep()).skipped,'active');
});

test('idle diagnostics keep bounded complete JSON lines rather than unlimited traces',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'maintenance-diagnostics-'));t.after(()=>rm(root,{recursive:true,force:true}));
 await mkdir(path.join(root,'.task-tree-diagnostics'));const file=path.join(root,'.task-tree-diagnostics','old.jsonl');
 await writeFile(file,(JSON.stringify({event:'tool/completed',text:'x'.repeat(1000)})+'\n').repeat(500));
 const maintenance=createWorkspaceMaintenance({projectRoot:root,isIdle:()=>true,manager:{managedWorkspaces:async()=>[]}});
 const result=await maintenance.sweep(),content=await readFile(file,'utf8');
 assert.ok(result.savedDiagnosticBytes>0);assert.ok(Buffer.byteLength(content)<=256*1024);
 for(const line of content.trim().split('\n'))assert.equal(JSON.parse(line).event,'tool/completed');
});
