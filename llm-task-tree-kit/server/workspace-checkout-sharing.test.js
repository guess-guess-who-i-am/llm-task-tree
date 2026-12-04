import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,lstat,chmod,rm,symlink,utimes} from 'node:fs/promises';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createGitWorkspaceManager,gitCommand} from './parallel-worktree.js';
import {prepareSharedCheckout} from './workspace-checkout-sharing.js';

test('concurrent workers share one inventory and release it after the checkout wave',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'checkout-inventory-wave-'));t.after(()=>rm(root,{recursive:true,force:true}));
 await mkdir(path.join(root,'assets'));
 for(let i=0;i<120;i++)await writeFile(path.join(root,'assets',i+'.txt'),'file '+i);
 const manager=createGitWorkspaceManager({projectRoot:root}),state=await manager.prepare('inventory',{materialize:false});
 const trace=path.join(root,'git-trace.jsonl'),previous=process.env.GIT_TRACE2_EVENT;process.env.GIT_TRACE2_EVENT=trace;
 t.after(()=>{if(previous===undefined)delete process.env.GIT_TRACE2_EVENT;else process.env.GIT_TRACE2_EVENT=previous;});
 const inventoryReads=async()=>String(await readFile(trace,'utf8')).trim().split('\n').map(line=>JSON.parse(line)).filter(row=>row.event==='start'&&row.argv?.includes('-rlz')&&row.argv?.includes(state.snapshotCommit)).length;
 await Promise.all(['a','b','c','d'].map(id=>manager.createWorker('inventory',id,state.snapshotCommit)));
 assert.equal(await inventoryReads(),1,'four simultaneous users must share the in-flight Git inventory read and parsed array');
 await manager.createWorker('inventory','next-wave',state.snapshotCommit);
 assert.equal(await inventoryReads(),2,'an idle manager must not retain full inventories for every historical commit');
});

test('failed checkout admission releases its inventory before a retry',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'checkout-inventory-failure-'));t.after(()=>rm(root,{recursive:true,force:true}));
 await writeFile(path.join(root,'file.txt'),'business data');
 const manager=createGitWorkspaceManager({projectRoot:root}),state=await manager.prepare('inventory-failure',{materialize:false});
 const trace=path.join(root,'git-trace.jsonl'),previous=process.env.GIT_TRACE2_EVENT;process.env.GIT_TRACE2_EVENT=trace;
 t.after(()=>{if(previous===undefined)delete process.env.GIT_TRACE2_EVENT;else process.env.GIT_TRACE2_EVENT=previous;});
 const statfs=fs.statfs;let fail=true;
 t.mock.method(fs,'statfs',async(...args)=>{if(fail)throw Object.assign(new Error('fixture statfs unavailable'),{code:'EIO'});return statfs(...args);});
 await assert.rejects(manager.createWorker('inventory-failure','failed',state.snapshotCommit),{code:'EIO'});
 fail=false;const worker=await manager.createWorker('inventory-failure','retry',state.snapshotCommit);
 const reads=String(await readFile(trace,'utf8')).trim().split('\n').map(line=>JSON.parse(line)).filter(row=>row.event==='start'&&row.argv?.includes('-rlz')&&row.argv?.includes(state.snapshotCommit));
 assert.equal(reads.length,2,'failed owner must not leave the parsed inventory retained');
 assert.equal(await readFile(path.join(worker,'file.txt'),'utf8'),'business data');
});

test('verified shared checkout does not rehash old large assets and still detects later same-size edits',{skip:process.platform!=='darwin'},async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'shared-checkout-refresh-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const donor=path.join(root,'donor'),target=path.join(root,'worker'),trace=path.join(root,'git-trace.jsonl');
 await mkdir(donor);await gitCommand(donor,['init','-q']);
 const name='asset.bin',data=Buffer.alloc(4*1024*1024,3);
 await writeFile(path.join(donor,name),data);await utimes(path.join(donor,name),1577836800,1577836800);
 await gitCommand(donor,['add','.']);
 await gitCommand(donor,['-c','user.name=Test','-c','user.email=test@local','commit','-qm','asset']);
 const commit=String(await gitCommand(donor,['rev-parse','HEAD'])).trim();
 const oid=String(await gitCommand(donor,['rev-parse','HEAD:'+name])).trim();
 const command=(cwd,args,options={})=>gitCommand(cwd,args,{...options,env:{...options.env,GIT_TRACE2_EVENT:trace}});
 const plan=await prepareSharedCheckout({projectRoot:donor,target,commit,entries:[{file:name,mode:'100644',size:data.length,oid}],git:gitCommand});
 t.after(()=>plan.dispose());assert.equal(plan.sharedFiles,1);
 await gitCommand(donor,['worktree','add','--detach','--no-checkout',target,commit]);
 await plan.install(command);await command(target,['reset','--hard',commit]);
 assert.equal(String(await command(target,['status','--porcelain'])).trim(),'');
 assert.equal((await plan.receipt()).sharedFileBytes,data.length);
 const events=(await readFile(trace,'utf8')).trim().split('\n').map(line=>JSON.parse(line));
 const scans=events.filter(row=>row.key==='refresh/sum_scan').reduce((sum,row)=>sum+Number(row.value),0);
 assert.equal(scans,0,'already verified assets must use normal stat cache rather than read their full contents again');
 await writeFile(path.join(target,name),Buffer.alloc(data.length,9));
 assert.match(String(await gitCommand(target,['status','--porcelain'])),/M asset.bin/);
 assert.deepEqual(await readFile(path.join(donor,name)),data);
});

test('verified template clones retain normal index stats without rehashing unchanged assets',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'template-checkout-refresh-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const donor=path.join(root,'donor'),target=path.join(root,'worker'),trace=path.join(root,'trace.jsonl');
 await mkdir(donor);await gitCommand(donor,['init','-q']);
 const name='asset.bin',data=Buffer.alloc(4*1024*1024,3);
 await writeFile(path.join(donor,name),data);await utimes(path.join(donor,name),1577836800,1577836800);
 await gitCommand(donor,['add','.']);
 await gitCommand(donor,['-c','user.name=Test','-c','user.email=test@local','commit','-qm','asset']);
 const commit=String(await gitCommand(donor,['rev-parse','HEAD'])).trim(),oid=String(await gitCommand(donor,['rev-parse','HEAD:'+name])).trim();
 const plan=await prepareSharedCheckout({projectRoot:donor,target,commit,entries:[{file:name,mode:'100644',size:data.length,oid}],git:gitCommand,templateRoot:path.join(root,'templates')});
 t.after(()=>plan.dispose());assert.ok(plan.template);
 await gitCommand(donor,['worktree','add','--detach','--no-checkout',target,commit]);
 await plan.install(gitCommand);
 const command=args=>gitCommand(target,args,{env:{GIT_TRACE2_EVENT:trace}});
 assert.equal(String(await command(['diff','--no-renames','--name-only',commit,'--'])).trim(),'');
 assert.equal(String(await command(['status','--porcelain'])).trim(),'');
 const events=(await readFile(trace,'utf8')).trim().split('\n').map(line=>JSON.parse(line));
 const scans=events.filter(row=>row.key==='refresh/sum_scan').reduce((sum,row)=>sum+Number(row.value),0);
 assert.equal(scans,0,'a verified template must populate the clone stat cache before publication');
 await writeFile(path.join(target,name),Buffer.alloc(data.length,9));
 assert.match(String(await command(['diff','--name-only',commit,'--'])),/asset.bin/);
 assert.deepEqual(await readFile(path.join(donor,name)),data);
});

test('shared checkout keeps racy timestamp detection and works with inherited v4 split-index settings',{skip:process.platform!=='darwin'},async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'shared-checkout-racy-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const donor=path.join(root,'donor'),target=path.join(root,'worker'),name='racy.bin';
 await mkdir(donor);await gitCommand(donor,['init','-q']);
 await gitCommand(donor,['config','index.version','4']);await gitCommand(donor,['config','core.splitIndex','true']);
 await gitCommand(donor,['config','core.trustctime','false']);
 const stamp=Math.floor(Date.now()/1000)+60;
 await writeFile(path.join(donor,name),Buffer.alloc(8192,1));await utimes(path.join(donor,name),stamp,stamp);
 await gitCommand(donor,['add','.']);
 await gitCommand(donor,['-c','user.name=Test','-c','user.email=test@local','commit','-qm','racy']);
 const commit=String(await gitCommand(donor,['rev-parse','HEAD'])).trim(),oid=String(await gitCommand(donor,['rev-parse','HEAD:'+name])).trim();
 const plan=await prepareSharedCheckout({projectRoot:donor,target,commit,entries:[{file:name,mode:'100644',size:8192,oid}],git:gitCommand});
 t.after(()=>plan.dispose());assert.equal(plan.sharedFiles,1);
 await gitCommand(donor,['worktree','add','--detach','--no-checkout',target,commit]);await plan.install(gitCommand);
 const index=path.resolve(target,String(await gitCommand(target,['rev-parse','--git-path','index'])).trim());
 await utimes(index,stamp,stamp);
 await writeFile(path.join(target,name),Buffer.alloc(8192,9));await utimes(path.join(target,name),stamp,stamp);
 assert.match(String(await gitCommand(target,['status','--porcelain'])),/M racy.bin/,'equal stat timestamps must still trigger content checking');
 assert.equal(String(await gitCommand(target,['config','index.version'])).trim(),'4','only the private new index format changes');
 assert.equal(String(await gitCommand(target,['config','core.splitIndex'])).trim(),'true');
});

test('new parallel branches share large committed bytes at creation while edits remain private',{skip:process.platform!=='darwin'},async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'shared-checkout-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const name='assets/大文件\nversion.bin';await mkdir(path.join(root,'assets'));
 await writeFile(path.join(root,name),Buffer.alloc(4*1024*1024,3));
 await writeFile(path.join(root,'tool.bin'),Buffer.alloc(8192,4));await chmod(path.join(root,'tool.bin'),0o755);
 const manager=createGitWorkspaceManager({projectRoot:root}),state=await manager.prepare('shared');
 const events=[];manager.setTimingObserver(e=>events.push(e));
 const workers=await Promise.all(['one','two'].map(id=>manager.createWorker('shared',id,state.snapshotCommit)));
 const shared=events.filter(e=>e.kind==='workspace-storage'&&workers.includes(e.workspacePath));
 assert.equal(shared.length,2,'each checkout must report verified native sharing');
 for(const row of shared){assert.equal(row.sharedFiles,2);assert.equal(row.sharedFileBytes,4*1024*1024+8192);}
 for(const worker of workers){
  assert.equal(String(await gitCommand(worker,['status','--porcelain'])).trim(),'');
  assert.equal((await lstat(path.join(worker,'tool.bin'))).mode&0o777,0o755);
  assert.notEqual((await lstat(path.join(worker,name))).ino,(await lstat(path.join(root,name))).ino);
 }
 await writeFile(path.join(workers[0],name),'private');
 assert.equal((await readFile(path.join(workers[1],name))).length,4*1024*1024);
 assert.equal((await readFile(path.join(root,name))).length,4*1024*1024);
});

test('donor changes, symlinks and checkout conversions cannot substitute different committed content',{skip:process.platform!=='darwin'},async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'shared-checkout-policy-'));t.after(()=>rm(root,{recursive:true,force:true}));
 await writeFile(path.join(root,'same.bin'),Buffer.alloc(131072,1));
 await writeFile(path.join(root,'changed.bin'),Buffer.alloc(131072,2));
 await writeFile(path.join(root,'converted.txt'),'line\n'.repeat(20000));
 await writeFile(path.join(root,'.gitattributes'),'converted.txt text eol=crlf\n');
 await symlink('same.bin',path.join(root,'linked'));
 const manager=createGitWorkspaceManager({projectRoot:root}),state=await manager.prepare('policy');
 await writeFile(path.join(root,'changed.bin'),Buffer.alloc(131072,9));
 const events=[];manager.setTimingObserver(e=>events.push(e));
 const worker=await manager.createWorker('policy','one',state.snapshotCommit);
 const shared=events.find(e=>e.kind==='workspace-storage'&&e.workspacePath===worker);
 assert.ok(shared,'sharing receipt must be emitted');assert.equal(shared.sharedFiles,2,'the unchanged integration donor can supply the original changed.bin');
 assert.equal((await readFile(path.join(worker,'changed.bin')))[0],2);
 assert.match(await readFile(path.join(worker,'converted.txt'),'utf8'),/^line\r\n/);
 assert.ok((await lstat(path.join(worker,'linked'))).isSymbolicLink());
 assert.equal(String(await gitCommand(worker,['status','--porcelain'])).trim(),'');
});


test('low disk capacity fits copy-on-write checkouts, and a changed conversion setting rebuilds the template',{skip:process.platform!=='darwin'},async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'shared-checkout-capacity-'));t.after(()=>rm(root,{recursive:true,force:true}));
 await writeFile(path.join(root,'large.bin'),Buffer.alloc(8*1024*1024,7));
 await writeFile(path.join(root,'converted.txt'),'line\n'.repeat(20000));
 const manager=createGitWorkspaceManager({projectRoot:root}),state=await manager.prepare('capacity');
 t.mock.method(fs,'statfs',async()=>({bavail:1536,bsize:4096,ffree:10000}));
 const worker=await manager.createWorker('capacity','shared',state.snapshotCommit);
 assert.equal((await lstat(path.join(worker,'large.bin'))).size,8*1024*1024);
 assert.equal(await readFile(path.join(worker,'converted.txt'),'utf8'),'line\n'.repeat(20000));
 // Converting checkout bytes are not the committed blobs, so the template key
 // must change with the setting; reusing the LF template would be wrong here.
 await gitCommand(root,['config','core.autocrlf','yes']);
 const converted=await manager.createWorker('capacity','converted',state.snapshotCommit);
 assert.match(await readFile(path.join(converted,'converted.txt'),'utf8'),/^line\r\n/);
 const templates=await fs.readdir(path.join(root,'备用/IDE分支/工作区/.task-tree-checkout-templates'));
 assert.equal(templates.filter(name=>name.endsWith('.ready')).length,2,templates.join(','));
 const directories=await fs.readdir(path.dirname(worker));
 assert.ok(!directories.some(name=>name.startsWith('.task-tree-checkout-')),'staging must be reclaimed after success');
 assert.ok(!directories.some(name=>name.startsWith('.build-')),'template staging must be reclaimed');
});

test('creation verifies native clones against SHA-256 repository blob identities',{skip:process.platform!=='darwin'},async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'shared-checkout-sha256-'));t.after(()=>rm(root,{recursive:true,force:true}));
 await gitCommand(root,['init','-q','--object-format=sha256']);
 await writeFile(path.join(root,'large.bin'),Buffer.alloc(131072,8));
 const manager=createGitWorkspaceManager({projectRoot:root}),state=await manager.prepare('sha256');
 const events=[];manager.setTimingObserver(e=>events.push(e));
 const worker=await manager.createWorker('sha256','worker',state.snapshotCommit);
 assert.equal(events.find(e=>e.kind==='workspace-storage'&&e.workspacePath===worker).sharedFiles,1);
 assert.equal(String(await gitCommand(worker,['status','--porcelain'])).trim(),'');
});

test('branch-only assets are reused from another checkout without copying them into the main project',{skip:process.platform!=='darwin'},async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'shared-checkout-peer-'));t.after(()=>rm(root,{recursive:true,force:true}));
 await writeFile(path.join(root,'base.txt'),Buffer.alloc(8192,1));
 const manager=createGitWorkspaceManager({projectRoot:root}),state=await manager.prepare('peers',{materialize:false});
 const first=await manager.createWorker('peers','first',state.snapshotCommit);
 const name='assets/branch-only\nasset.bin',data=Buffer.alloc(1024*1024,6);
 await mkdir(path.join(first,'assets'));await writeFile(path.join(first,name),data);
 await gitCommand(first,['add','--',name]);
 await gitCommand(first,['-c','user.name=Test','-c','user.email=test@local','commit','-qm','branch asset']);
 const commit=String(await gitCommand(first,['rev-parse','HEAD'])).trim(),events=[];
 manager.setTimingObserver(e=>events.push(e));
 const second=await manager.createWorker('peers','second',commit);
 assert.equal(events.find(e=>e.kind==='workspace-storage'&&e.workspacePath===second).sharedFileBytes,data.length+8192);
 await assert.rejects(lstat(path.join(root,name)),{code:'ENOENT'});
 assert.notEqual((await lstat(path.join(first,name))).ino,(await lstat(path.join(second,name))).ino);
 // A same-size stale donor must be rejected, and the other exact donor used.
 await writeFile(path.join(first,name),Buffer.alloc(data.length,9));events.length=0;
 const third=await manager.createWorker('peers','third',commit);
 assert.equal(events.find(e=>e.kind==='workspace-storage'&&e.workspacePath===third).sharedFileBytes,data.length+8192);
 assert.deepEqual(await readFile(path.join(third,name)),data);
 await writeFile(path.join(second,name),'private edit');
 assert.deepEqual(await readFile(path.join(third,name)),data);
 assert.equal(String(await gitCommand(third,['status','--porcelain'])).trim(),'');
});
