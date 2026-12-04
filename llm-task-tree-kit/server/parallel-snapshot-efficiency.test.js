import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rm,stat,utimes,symlink,chmod} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createHash} from 'node:crypto';
import {createGitWorkspaceManager,gitCommand} from './parallel-worktree.js';

test('machine-local release caches never become delivered products or next-run snapshot inputs',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'local-release-inventory-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 await writeFile(path.join(root,'.gitignore'),'.local/\nresults/\n');
 const manager=createGitWorkspaceManager({projectRoot:root}),state=await manager.prepare('first');
 const worker=await manager.createWorker('first','writer',state.snapshotCommit);
 const cache='.local/ctms-release/releases/hash/frontend/immutable.js';
 for(const [file,body]of [[cache,'rebuildable bundle'],['results/metrics.json','authored result'],['local/domain.md','business source'],['feature/.local/domain.md','nested business source']]){
  await mkdir(path.dirname(path.join(worker,file)),{recursive:true});await writeFile(path.join(worker,file),body);
 }
 const inspection=await manager.inspectChanges(worker,state.snapshotCommit);
 assert.deepEqual(inspection.changedFiles,['feature/.local/domain.md','local/domain.md','results/metrics.json']);
 const commit=await manager.commit(worker,'business result',state.snapshotCommit);
 await manager.integrate(state.integrationPath,commit,state.snapshotCommit);
 await manager.accept({...state,changedFiles:inspection.changedFiles});
 assert.equal(await readFile(path.join(root,'results/metrics.json'),'utf8'),'authored result');
 assert.equal(await readFile(path.join(worker,cache),'utf8'),'rebuildable bundle','cache stays available to its owner');
 // Reproduce the old inventory poisoning from an older IDE release.
 await mkdir(path.dirname(path.join(root,cache)),{recursive:true});await writeFile(path.join(root,cache),'existing live cache');
 const blob=(await gitCommand(root,['hash-object','-w','--stdin'],{input:JSON.stringify({schema:1,paths:[cache,'results/metrics.json']})})).trim();
 const tree=(await gitCommand(root,['mktree','-z'],{input:`100644 blob ${blob}\tpaths.json\0`})).trim();
 const inventory=(await gitCommand(root,['-c','user.name=Fixture','-c','user.email=fixture@local','commit-tree',tree,'-m','old inventory'])).trim();
 await gitCommand(root,['update-ref','refs/task-tree/local-products/'+createHash('sha256').update(root).digest('hex'),inventory]);
 const next=await manager.prepare('next');
 await assert.rejects(readFile(path.join(next.integrationPath,cache)),{code:'ENOENT'});
 assert.equal(await readFile(path.join(next.integrationPath,'results/metrics.json'),'utf8'),'authored result');
 assert.equal(await readFile(path.join(root,cache),'utf8'),'existing live cache');
 const declared='.local/fixture.json';await writeFile(path.join(root,declared),'explicit read-only input');
 const receipt=await manager.captureReviewInputs(root,{paths:[declared]});
 await manager.materializeReviewInputs(next.integrationPath,[receipt],{register:true});
 assert.equal(await readFile(path.join(next.integrationPath,declared),'utf8'),'explicit read-only input');
 await manager.releaseReviewInputs([receipt]);
});

test('a newly ignored Maven output is not reimported from old deliveries or the cached snapshot index',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'maven-output-inventory-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 const files={
  'app/pom.xml':'<project><modelVersion>4.0.0</modelVersion></project>',
  'app/target/app.jar':'rebuildable archive',
  'app/target/classes/App.class':'rebuildable bytecode',
  'app/target/checked-in.fixture':'intentionally tracked fixture',
  'docs/target/metrics.json':'authored result, no Maven module',
  'results/report.md':'authored ignored delivery',
 };
 for(const [file,body] of Object.entries(files)){
  await mkdir(path.dirname(path.join(root,file)),{recursive:true});
  await writeFile(path.join(root,file),body);
 }
 await gitCommand(root,['init','-q']);
 await gitCommand(root,['add','--','app/pom.xml','app/target/checked-in.fixture']);
 await gitCommand(root,['-c','user.name=Fixture','-c','user.email=fixture@local','commit','-qm','baseline']);
 const manager=createGitWorkspaceManager({projectRoot:root});
 const before=await manager.prepare('before-ignore');
 assert.equal(await readFile(path.join(before.integrationPath,'app/target/app.jar'),'utf8'),files['app/target/app.jar']);
 const paths=['app/target/app.jar','docs/target/metrics.json','results/report.md'];
 const blob=(await gitCommand(root,['hash-object','-w','--stdin'],{input:JSON.stringify({schema:1,paths})})).trim();
 const tree=(await gitCommand(root,['mktree','-z'],{input:`100644 blob ${blob}\tpaths.json\0`})).trim();
 const inventory=(await gitCommand(root,['-c','user.name=Fixture','-c','user.email=fixture@local','commit-tree',tree,'-m','old inventory'])).trim();
 const ref='refs/task-tree/local-products/'+createHash('sha256').update(root).digest('hex');
 await gitCommand(root,['update-ref',ref,inventory]);
 await writeFile(path.join(root,'.gitignore'),'**/target/\nresults/\n');
 const after=await manager.prepare('after-ignore');
 for(const file of ['app/target/app.jar','app/target/classes/App.class']){
  await assert.rejects(readFile(path.join(after.integrationPath,file)),{code:'ENOENT'});
  assert.equal(await readFile(path.join(root,file),'utf8'),files[file]);
 }
 for(const file of ['app/target/checked-in.fixture','docs/target/metrics.json','results/report.md'])
  assert.equal(await readFile(path.join(after.integrationPath,file),'utf8'),files[file]);
 assert.equal((await gitCommand(root,['rev-parse',ref])).trim(),inventory);
});

test('refreshing a clean workspace to an identical tree reuses the checkout and checkpoint instead of materializing it again',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'identical-workspace-refresh-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 await writeFile(path.join(root,'immutable-input.bin'),Buffer.alloc(1024*1024,7));
 const manager=createGitWorkspaceManager({projectRoot:root}),state=await manager.prepare('refresh');
 const before=await stat(path.join(state.integrationPath,'immutable-input.bin'));
 const tree=(await gitCommand(root,['rev-parse',state.snapshotCommit+'^{tree}'])).trim();
 const sameTreeCommit=(await gitCommand(root,['-c','user.name=Fixture','-c','user.email=fixture@local','commit-tree',tree,'-p',state.snapshotCommit,'-m','same files, new lineage'])).trim();
 const timings=[];manager.setTimingObserver(event=>timings.push(event));
 await manager.syncIntegration(state.integrationPath,sameTreeCommit);
 assert.equal(await manager.head(state.integrationPath),sameTreeCommit,'the requested lineage must still become HEAD');
 assert.equal((await stat(path.join(state.integrationPath,'immutable-input.bin'))).ino,before.ino,'immutable content is not copied');
 assert.equal(timings.filter(event=>event.command==='worktree'&&event.args[1]==='add').length,0,'equivalent tree needs no replacement checkout');
 const persisted=await manager.checkpointVersion(state.integrationPath);
 assert.equal(persisted,sameTreeCommit,'recovery must use the requested checkpoint');
});

test('snapshot-only prepare captures the current project without materializing another checkout and supports cleanup',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'snapshot-only-prepare-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 await writeFile(path.join(root,'source.js'),'before');
 const manager=createGitWorkspaceManager({projectRoot:root}),initial=await manager.prepare('initial');
 const commands=[];manager.setTimingObserver(event=>commands.push(event));
 const only=await manager.prepare('snapshot-only',{materialize:false});
 assert.equal(await manager.sameVersion(root,only.snapshotCommit,initial.snapshotCommit),true);
 assert.equal(commands.filter(event=>event.command==='worktree'&&event.args[1]==='add').length,0);
 await assert.rejects(stat(only.integrationPath),{code:'ENOENT'});
 assert.equal(await manager.checkpointVersion(only.integrationPath),only.snapshotCommit);
 await manager.cleanup({...only,runId:'snapshot-only'});
 await assert.rejects(stat(only.runDir),{code:'ENOENT'});
 // Main-project changes after an earlier run cannot be replaced by a stale
 // cached snapshot; the cheap mode still inventories live bytes every time.
 await writeFile(path.join(root,'source.js'),'concurrent main edit');
 const fresh=await manager.prepare('fresh-only',{materialize:false});
 assert.notEqual(fresh.snapshotCommit,only.snapshotCommit);
 assert.equal(await gitCommand(root,['show',fresh.snapshotCommit+':source.js']),'concurrent main edit');
 const full=await manager.prepare('full-comparison');
 assert.equal(await manager.sameVersion(root,fresh.snapshotCommit,full.snapshotCommit),true);
 assert.equal(await readFile(path.join(full.integrationPath,'source.js'),'utf8'),'concurrent main edit');
});


test('unchanged untracked products reuse native stat data across managers without rereading their content',async t=>{
 const container=await mkdtemp(path.join(os.tmpdir(),'snapshot-stat-cache-'));
 t.after(()=>rm(container,{recursive:true,force:true}));
 const root=path.join(container,'project');await mkdir(root);
 const log=path.join(container,'filter.log'),filter=path.join(container,'filter.cjs');
 await writeFile(log,'');
 await writeFile(filter,"const fs=require('node:fs');fs.appendFileSync(process.argv[2],'read\\n');process.stdout.write(fs.readFileSync(0));");
 const manager=createGitWorkspaceManager({projectRoot:root});
 await manager.prepare('initialize',{materialize:false});
 const quote=value=>"'"+value.replaceAll("'","'\\''")+"'";
 await gitCommand(root,['config','filter.snapshotprobe.clean',[process.execPath,filter,log].map(quote).join(' ')]);
 await writeFile(path.join(root,'.gitattributes'),'*.probe filter=snapshotprobe\n');
 for(let i=0;i<12;i++){
  const file=path.join(root,`product-${i}.probe`);await writeFile(file,Buffer.alloc(64*1024,i));
  await utimes(file,1577836800,1577836800);
 }
 const first=await manager.prepare('cold',{materialize:false});
 const before=(await readFile(log,'utf8')).split('read').length-1;
 assert.ok(before>=12,'the cold snapshot actually reads/filter-cleans every product');
 const next=createGitWorkspaceManager({projectRoot:root});
 const [second,third]=await Promise.all([
  next.prepare('warm-a',{materialize:false}),manager.prepare('warm-b',{materialize:false})
 ]);
 assert.equal(await manager.sameVersion(root,first.snapshotCommit,second.snapshotCommit),true);
 assert.equal(await manager.sameVersion(root,first.snapshotCommit,third.snapshotCommit),true);
 assert.equal((await readFile(log,'utf8')).split('read').length-1,before,
  'unchanged product bytes must not be reread just because another branch needs a snapshot');
});

test('warm snapshots capture edits, removals, literals, modes, ignored products and a new HEAD without changing the user index',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'snapshot-cache-delta-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 await writeFile(path.join(root,'tracked.txt'),'tracked');
 const manager=createGitWorkspaceManager({projectRoot:root});await manager.prepare('init',{materialize:false});
 await gitCommand(root,['add','tracked.txt']);
 await gitCommand(root,['-c','user.name=Test','-c','user.email=t@local','commit','-qm','user base']);
 await writeFile(path.join(root,'tracked.txt'),'staged user edit');await gitCommand(root,['add','tracked.txt']);
 const before=await readFile(path.join(root,'.git','index'));
 await writeFile(path.join(root,'gone.txt'),'deleted later');
 await writeFile(path.join(root,'changed.txt'),'before');
 await writeFile(path.join(root,'executable.sh'),'run');
 await mkdir(path.join(root,'docs','evidence'),{recursive:true});
 await writeFile(path.join(root,'.gitignore'),'docs/evidence/\n');
 await writeFile(path.join(root,'docs/evidence/result.txt'),'ignored result');
 await symlink('changed.txt',path.join(root,'link'));
 await manager.prepare('cold',{materialize:false});
 await rm(path.join(root,'gone.txt'));await writeFile(path.join(root,'changed.txt'),'after!');
 await chmod(path.join(root,'executable.sh'),0o755);
 await writeFile(path.join(root,':(literal)*'),'new product');
 const warm=await manager.prepare('warm',{materialize:false});
 assert.equal(await gitCommand(root,['show',warm.snapshotCommit+':changed.txt']),'after!');
 assert.equal(await gitCommand(root,['show',warm.snapshotCommit+':docs/evidence/result.txt']),'ignored result');
 assert.equal(await gitCommand(root,['show',warm.snapshotCommit+':link']),'changed.txt');
 assert.equal(await gitCommand(root,['show',warm.snapshotCommit+':tracked.txt']),'staged user edit');
 await assert.rejects(gitCommand(root,['show',warm.snapshotCommit+':gone.txt']));
 assert.match(await gitCommand(root,['ls-tree',warm.snapshotCommit,'executable.sh']),/^100755 /);
 assert.deepEqual(await readFile(path.join(root,'.git','index')),before);
 await gitCommand(root,['-c','user.name=Test','-c','user.email=t@local','commit','-qm','new user base']);
 const newer=await manager.prepare('new-head',{materialize:false});
 assert.equal(newer.baseCommit,(await gitCommand(root,['rev-parse','HEAD'])).trim());
 assert.equal(await gitCommand(root,['show',newer.snapshotCommit+':changed.txt']),'after!');
});
