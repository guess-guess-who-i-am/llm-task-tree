import test from 'node:test';
import assert from 'node:assert/strict';
import {readdir,mkdtemp,rm,mkdir,writeFile,lstat,readFile,utimes,symlink} from 'node:fs/promises';
import {spawnSync} from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import {createWorkspaceMaintenance as createMaintenance} from './workspace-maintenance.js';
// Unit fixtures never enumerate or modify the user's registered projects.
const createWorkspaceMaintenance=options=>createMaintenance({maintainAssets:async()=>({skipped:'fixture'}),...options});

test('orphaned apply scratch is reclaimed after reboot without touching candidates or other evidence',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'maintenance-apply-scratch-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const reserve=path.join(root,'备用/IDE分支/工作区');await mkdir(reserve,{recursive:true});
 const id=n=>`apply-00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
 const old=path.join(reserve,id(1)),candidate=path.join(reserve,id(2)),evidence=path.join(reserve,id(3)),linked=path.join(reserve,id(4));
 for(const dir of [old,candidate,evidence]){await mkdir(dir);await writeFile(path.join(dir,'apply.patch'),'old patch');}
 await writeFile(path.join(old,'delivery.index'),'temporary');await mkdir(path.join(candidate,'integration'));
 await writeFile(path.join(evidence,'unique-result.md'),'keep');await symlink(old,linked);
 const scope=path.join(reserve,'scope-012345abcdef',id(5));await mkdir(scope,{recursive:true});await writeFile(path.join(scope,'snapshot.index'),'index');
 const {removeOrphanedApplyFiles}=await import('./workspace-maintenance.js');
 assert.equal(typeof removeOrphanedApplyFiles,'function');
 assert.equal((await removeOrphanedApplyFiles(root,{bootTimeMs:Date.now()-60000})).removedApplyScratchFiles,0);
 const result=await removeOrphanedApplyFiles(root,{bootTimeMs:Date.now()+60000});
 assert.equal(result.removedApplyScratchFiles,3);assert.equal(result.savedApplyScratchBytes,23);
 await assert.rejects(lstat(old),{code:'ENOENT'});await assert.rejects(lstat(scope),{code:'ENOENT'});
 assert.equal(await readFile(path.join(candidate,'apply.patch'),'utf8'),'old patch');
 assert.equal(await readFile(path.join(evidence,'unique-result.md'),'utf8'),'keep');assert.ok((await lstat(linked)).isSymbolicLink());
 assert.equal((await removeOrphanedApplyFiles(root,{bootTimeMs:Date.now()+60000})).removedApplyScratchFiles,0);
});

test('busy maintenance reclaims dead-process snapshot caches, preserving live indexes and candidate products',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'maintenance-orphan-index-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const directory=path.join(root,'备用/IDE分支/工作区'),scope=path.join(directory,'scope-012345abcdef');
 await mkdir(scope,{recursive:true});
 const child=spawnSync(process.execPath,['-e','']);assert.equal(child.status,0);
 const uuid='11111111-1111-4111-8111-111111111111';
 const orphan=path.join(directory,`.snapshot-${child.pid}-${uuid}.index`),scoped=path.join(scope,`.snapshot-${child.pid}-${uuid}.index`);
 const live=path.join(directory,`.snapshot-${process.pid}-${uuid}.index`),product=path.join(directory,`product-${uuid}.index`);
 for(const file of [orphan,scoped,live,product])await writeFile(file,'retained');
 const linked=path.join(directory,`.snapshot-${child.pid}-22222222-2222-4222-8222-222222222222.index`);await symlink(product,linked);
 const candidate=path.join(directory,'run/worker-node');await mkdir(candidate,{recursive:true});
 const nested=path.join(candidate,`.snapshot-${child.pid}-${uuid}.index`);await writeFile(nested,'product');
 const maintenance=createWorkspaceMaintenance({projectRoot:root,isIdle:()=>false,manager:{managedWorkspaces:async()=>[],deduplicateWorkspace:async()=>assert.fail('no checkouts to share')}});
 const result=await maintenance.sweep();
 await assert.rejects(lstat(orphan),{code:'ENOENT'});await assert.rejects(lstat(scoped),{code:'ENOENT'});
 assert.equal(result.removedSnapshotIndexes,2);assert.equal(result.savedSnapshotIndexBytes,16);
 for(const file of [live,product,nested])assert.ok((await lstat(file)).isFile());
 assert.ok((await lstat(linked)).isSymbolicLink());
 assert.equal((await maintenance.sweep()).removedSnapshotIndexes,0);
});

test('snapshot cache retention never follows a redirected reserve directory',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'maintenance-index-link-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const external=await mkdtemp(path.join(os.tmpdir(),'maintenance-index-external-'));t.after(()=>rm(external,{recursive:true,force:true}));
 await mkdir(path.join(external,'IDE分支/工作区'),{recursive:true});await symlink(external,path.join(root,'备用'));
 const child=spawnSync(process.execPath,['-e','']);assert.equal(child.status,0);
 const file=path.join(external,`IDE分支/工作区/.snapshot-${child.pid}-11111111-1111-4111-8111-111111111111.index`);await writeFile(file,'keep');
 const maintenance=createWorkspaceMaintenance({projectRoot:root,isIdle:()=>false,manager:{managedWorkspaces:async()=>[],deduplicateWorkspace:async()=>({})}});
 await maintenance.sweep();assert.equal(await readFile(file,'utf8'),'keep');
});
test('busy projects can share cold files without compacting or deleting any workspace',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'maintenance-busy-sharing-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const calls=[];
 const maintenance=createWorkspaceMaintenance({projectRoot:root,isIdle:()=>false,manager:{
  managedWorkspaces:async()=>['active','cold'],
  compactWorkspace:async()=>assert.fail('busy maintenance must not remove checkouts'),
  deduplicateWorkspace:async file=>{calls.push(file);return file==='active'?{removed:false,reason:'locked-workspace'}:{removed:false,deduplicatedFiles:1,sharedFileBytes:131072};}
 }});
 const result=await maintenance.sweep();
 assert.deepEqual(calls,['active','cold']);assert.equal(result.removed,0);
 assert.equal(result.deduplicatedFiles,1);assert.equal(result.sharedFileBytes,131072);
 assert.deepEqual(result.errors,[]);
});
test('a foreground request preempts background storage before workspace removal',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'maintenance-preempt-'));t.after(()=>rm(root,{recursive:true,force:true}));
 let idle=true,entered;const started=new Promise(resolve=>entered=resolve);let deleted=false;
 const maintenance=createWorkspaceMaintenance({projectRoot:root,isIdle:()=>idle,manager:{
  managedWorkspaces:async()=>['candidate'],compactWorkspace:async(file,{signal}={})=>{
   entered();await new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>{deleted=true;resolve();},100);
    signal?.addEventListener('abort',()=>{clearTimeout(timer);reject(signal.reason);},{once:true});
   });return {removed:true};
  }
 }});
 const background=maintenance.sweep();await started;idle=false;await maintenance.wait();
 const result=await background;assert.equal(deleted,false);assert.equal(result.removed,0);assert.deepEqual(result.errors,[]);
});
test('shutdown explicitly preempts storage even when the project is idle',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'maintenance-shutdown-'));t.after(()=>rm(root,{recursive:true,force:true}));
 let entered,deleted=false;const started=new Promise(resolve=>entered=resolve);
 const maintenance=createWorkspaceMaintenance({projectRoot:root,isIdle:()=>true,manager:{
  managedWorkspaces:async()=>['candidate'],compactWorkspace:async(file,{signal})=>{
   entered();await new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>{deleted=true;resolve();},100);
    signal.addEventListener('abort',()=>{clearTimeout(timer);reject(signal.reason);},{once:true});
   });return {removed:true};
  }
 }});
 const background=maintenance.sweep();await started;await maintenance.wait({abort:true});
 const result=await background;assert.equal(deleted,false);assert.equal(result.removed,0);assert.deepEqual(result.errors,[]);
});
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
test('noncompactable candidates share identical blocks without removing original workspaces',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'maintenance-share-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const calls=[];
 const maintenance=createWorkspaceMaintenance({projectRoot:root,isIdle:()=>true,manager:{
  managedWorkspaces:async()=>['nested','credentials'],
  compactWorkspace:async file=>{throw Object.assign(new Error('retain candidate'),{code:file==='nested'?'WORKSPACE_NESTED_REPOSITORY':'WORKSPACE_SECRET_PRESENT'});},
  deduplicateWorkspace:async file=>{calls.push(file);return {removed:false,deduplicatedFiles:2,sharedFileBytes:131072};}
 }});
 const result=await maintenance.sweep();
 assert.deepEqual(calls,['nested','credentials']);assert.equal(result.removed,0);
 assert.equal(result.deduplicatedFiles,4);assert.equal(result.sharedFileBytes,262144);assert.deepEqual(result.errors,[]);
});

test('idle diagnostics retain every event of a recent run, including its first round',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'maintenance-diagnostics-'));t.after(()=>rm(root,{recursive:true,force:true}));
 await mkdir(path.join(root,'.task-tree-diagnostics'));const file=path.join(root,'.task-tree-diagnostics','old.jsonl');
 const original=Array.from({length:500},(_,round)=>JSON.stringify({event:'model/round-completed',round,text:'x'.repeat(1000)})+'\n').join('');
 await writeFile(file,original);
 const maintenance=createWorkspaceMaintenance({projectRoot:root,isIdle:()=>true,manager:{managedWorkspaces:async()=>[]}});
 const result=await maintenance.sweep(),content=await readFile(file,'utf8');
 assert.equal(result.savedDiagnosticBytes,0);assert.equal(content,original);
 assert.deepEqual(content.trim().split('\n').map(line=>JSON.parse(line).round),Array.from({length:500},(_,i)=>i));
 await maintenance.sweep();assert.equal(await readFile(file,'utf8'),original);
});

test('diagnostic retention removes whole older runs and always preserves the newest full run',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'maintenance-retention-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const dir=path.join(root,'.task-tree-diagnostics');await mkdir(dir);
 const old=path.join(dir,'old.jsonl'),newest=path.join(dir,'new.jsonl');
 await writeFile(old,JSON.stringify({old:true,text:'x'.repeat(1024)})+'\n');
 const content=JSON.stringify({event:'model/round-completed',round:1,text:'y'.repeat(9*1024*1024)})+'\n';
 await writeFile(newest,content);await utimes(old,new Date(0),new Date(0));
 const maintenance=createWorkspaceMaintenance({projectRoot:root,isIdle:()=>true,manager:{managedWorkspaces:async()=>[]}});
 const result=await maintenance.sweep();
 assert.equal(result.removedDiagnosticLogs,1);await assert.rejects(lstat(old),{code:'ENOENT'});
 assert.equal(await readFile(newest,'utf8'),content,'a single large newest run must not be truncated or deleted');
 assert.equal((await maintenance.sweep()).removedDiagnosticLogs,0);
});

test('idle cleanup preserves all tree history while still trimming disposable step backups',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'maintenance-tree-history-'));t.after(()=>rm(root,{recursive:true,force:true}));
 for(const dir of ['versions','versions/subtrees/a','versions/trees/other','scripts/steps/ROOT/runs']){
  await mkdir(path.join(root,dir),{recursive:true});
  for(const name of ['20261116-100000_one','20261116-110000_two','20261116-120000_three'])await writeFile(path.join(root,dir,name+(dir.startsWith('versions')?'.md':'.json')),name);
 }
 const maintenance=createWorkspaceMaintenance({projectRoot:root,isIdle:()=>true,manager:{managedWorkspaces:async()=>[]}});await maintenance.sweep();
 for(const dir of ['versions','versions/subtrees/a','versions/trees/other'])for(const name of ['20261116-100000_one','20261116-110000_two','20261116-120000_three'])await assert.doesNotReject(lstat(path.join(root,dir,name+'.md')));
 await assert.rejects(lstat(path.join(root,'scripts/steps/ROOT/runs/20261116-100000_one.json')),{code:'ENOENT'});
});


test('maintenance reclaims only validated checkout staging from before this boot',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'maintenance-checkout-staging-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const reserve=path.join(root,'备用/IDE分支/工作区'),run=path.join(reserve,'run');await mkdir(run,{recursive:true});
 const old=path.join(run,'.task-tree-checkout-Ab1234'),unexpected=path.join(run,'.task-tree-checkout-Ab1235'),redirect=path.join(run,'.task-tree-checkout-Ab1236');
 for(const dir of [old,unexpected]){await mkdir(dir);await writeFile(path.join(dir,'index'),'DIRCcache');}
 await writeFile(path.join(old,'12'),'clone');await writeFile(path.join(unexpected,'deliverable.md'),'unique');await symlink(old,redirect);
 const external=path.join(root,'outside');await mkdir(external);await symlink(external,path.join(reserve,'redirect'));
 const {removeOrphanedSharedCheckouts}=await import('./workspace-checkout-sharing.js');
 assert.equal(typeof removeOrphanedSharedCheckouts,'function','checkout staging must have an orphan recovery owner');
 const before=await removeOrphanedSharedCheckouts(root,{bootTimeMs:Date.now()-60000});
 assert.equal(before.removedCheckoutStaging,0,'same-boot staging can still have a live owner without an open handle');
 const result=await removeOrphanedSharedCheckouts(root,{bootTimeMs:Date.now()+60000});
 assert.equal(result.removedCheckoutStaging,1);assert.equal(result.savedCheckoutStagingBytes,14);
 await assert.rejects(lstat(old),{code:'ENOENT'});assert.equal(await readFile(path.join(unexpected,'deliverable.md'),'utf8'),'unique');
 assert.ok((await lstat(redirect)).isSymbolicLink());
 const busy=createWorkspaceMaintenance({projectRoot:root,isIdle:()=>false,manager:{managedWorkspaces:async()=>[],deduplicateWorkspace:async()=>({})}});
 const receipt=await busy.sweep();assert.equal(receipt.removedCheckoutStaging,0,'busy sweeps also own safe orphan cleanup');
});

test('idle retention keeps only the newest derived maintenance report',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'maintenance-report-retention-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const directory=path.join(root,'.task-tree-maintenance/turns');await mkdir(directory,{recursive:true});
 await writeFile(path.join(directory,'old.json'),'old');await writeFile(path.join(directory,'new.json'),'new');
 const maintenance=createWorkspaceMaintenance({projectRoot:root,isIdle:()=>true,manager:{managedWorkspaces:async()=>[]}});
 const result=await maintenance.sweep();assert.equal(result.removedBackups,1);
 assert.equal((await readdir(directory)).length,1);
});


test('idle maintenance reaches shared-asset service without scanning the host again for every project',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'maintenance-assets-'));t.after(()=>rm(root,{recursive:true,force:true}));
 let calls=0;
 const maintenance=createWorkspaceMaintenance({projectRoot:root,isIdle:()=>true,manager:{managedWorkspaces:async()=>[]},
  maintainAssets:async(roots,{signal})=>{calls++;assert.ok(roots.includes(path.join(os.homedir(),'.cache/huggingface/hub')));assert.ok(roots.includes(path.join(os.homedir(),'.cache/uv')));assert.ok(roots.includes(path.join(os.homedir(),'.npm/_cacache/content-v2')));assert.ok(signal);return {deduplicatedFiles:3,sharedFileBytes:30,checkedFiles:4,hashedBytes:40,scannedDirectories:2,discoveryMs:3,hashMs:4,nativeMs:5,deferredDiscovery:true,deferredPairs:1};}});
 const result=await maintenance.sweep();
 assert.equal(calls,1);assert.equal(result.deduplicatedAssetFiles,3);assert.equal(result.sharedAssetBytes,30);assert.equal(result.scannedAssetDirectories,2);assert.equal(result.assetNativeMs,5);assert.equal(result.assetDiscoveryPending,true);assert.equal(result.deferredAssetPairs,1);
 assert.ok(!result.errors.some(row=>row.code==='ASSET_SHARING_FAILED'),JSON.stringify(result.errors));
});


test('reboot orphan template builds are reclaimed even while the project is busy; ready templates and same-boot builds survive',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'maintenance-template-builds-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const directory=path.join(root,'备用/IDE分支/工作区/.task-tree-checkout-templates');await mkdir(directory,{recursive:true});
 const abandoned=path.join(directory,'.build-Ab1234'),ready=path.join(directory,'a'.repeat(40)),redirect=path.join(directory,'.build-Ab1235');
 await mkdir(abandoned);await writeFile(path.join(abandoned,'input.pdf'),'rebuildable');
 await mkdir(ready);await writeFile(path.join(ready,'input.pdf'),'keep');await writeFile(ready+'.ready','{}');await symlink(ready,redirect);
 await writeFile(abandoned+'.index','private index');
 const {removeOrphanedTemplateBuilds}=await import('./workspace-checkout-sharing.js');assert.equal(typeof removeOrphanedTemplateBuilds,'function');
 assert.equal((await removeOrphanedTemplateBuilds(root,{bootTimeMs:Date.now()-60000})).removedTemplateBuilds,0);
 const result=await removeOrphanedTemplateBuilds(root,{bootTimeMs:Date.now()+60000});
 assert.equal(result.removedTemplateBuilds,1);assert.equal(result.removedTemplateIndexes,1);
 await assert.rejects(lstat(abandoned),{code:'ENOENT'});await assert.rejects(lstat(abandoned+'.index'),{code:'ENOENT'});
 assert.equal(await readFile(path.join(ready,'input.pdf'),'utf8'),'keep');assert.ok((await lstat(redirect)).isSymbolicLink());
 const controller=new AbortController();controller.abort();await assert.rejects(removeOrphanedTemplateBuilds(root,{signal:controller.signal}),{name:'AbortError'});
});
