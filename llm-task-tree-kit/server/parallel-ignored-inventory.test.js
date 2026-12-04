import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir, mkdtemp, readFile, rm, writeFile, symlink} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {createGitWorkspaceManager,gitCommand} from './parallel-worktree.js';

test('ignored delivery discovery does not visit excluded cache descendants',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'ignored-directory-pruning-'));
 const trace=path.join(os.tmpdir(),`ignored-directory-trace-${path.basename(root)}.json`);
 const previous=process.env.GIT_TRACE2_EVENT;
 t.after(async()=>{if(previous===undefined)delete process.env.GIT_TRACE2_EVENT;else process.env.GIT_TRACE2_EVENT=previous;await rm(root,{recursive:true,force:true});await rm(trace,{force:true});});
 await writeFile(path.join(root,'.gitignore'),'.cache/\nresults/\n');
 const manager=createGitWorkspaceManager({projectRoot:root}),state=await manager.prepare('pruning');
 const worker=await manager.createWorker('pruning','writer',state.snapshotCommit);
 for(let i=0;i<120;i++){
  const dir=path.join(worker,'.cache',String(i));await mkdir(dir,{recursive:true});await writeFile(path.join(dir,'cache.bin'),'rebuildable');
 }
 await mkdir(path.join(worker,'results/nested/.cache'),{recursive:true});
 await writeFile(path.join(worker,'results/nested/.cache/scratch.bin'),'not a delivery');
 await writeFile(path.join(worker,'results/nested/report.txt'),'real ignored product');
 await symlink('report.txt',path.join(worker,'results/nested/report-link'));
 process.env.GIT_TRACE2_EVENT=trace;
 const changes=await manager.inspectChanges(worker,state.snapshotCommit);
 if(previous===undefined)delete process.env.GIT_TRACE2_EVENT;else process.env.GIT_TRACE2_EVENT=previous;
 assert.deepEqual(changes.changedFiles,['results/nested/report-link','results/nested/report.txt']);
 const events=(await readFile(trace,'utf8')).trim().split('\n').map(line=>JSON.parse(line));
 const scans=new Set(events.filter(e=>e.event==='start'&&e.argv?.includes('--ignored')).map(e=>e.sid));
 const visited=events.filter(e=>scans.has(e.sid)&&e.event==='data'&&e.category==='read_directory'&&e.key==='directories-visited').map(e=>Number(e.value));
 assert.ok(visited.length,'real Git must report ignored inventory traversal');
 assert.ok(Math.max(...visited)<10,`ignored inventory descended into excluded caches: ${visited}`);
 await manager.cleanup({...state,runId:'pruning'});
});

test('configured Codex temporary clones stay out of root snapshots and worker delivery without excluding project files',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'codex-temporary-inventory-'));
 const previous=process.env.CODEX_HOME;
 process.env.CODEX_HOME=path.join(root,'agent [state]');
 t.after(async()=>{if(previous===undefined)delete process.env.CODEX_HOME;else process.env.CODEX_HOME=previous;await rm(root,{recursive:true,force:true});});
 const temporary='agent [state]/.tmp/plugins-clone-fixture';
 const commandTemporary='agent [state]/tmp/arg0-macos/command-fixture';
 await mkdir(path.join(root,commandTemporary),{recursive:true});
 await writeFile(path.join(root,commandTemporary,'.lock'),'runtime lock');
 await mkdir(path.join(root,temporary),{recursive:true});
 await gitCommand(path.join(root,temporary),['init','-q']);
 await writeFile(path.join(root,temporary,'incomplete.txt'),'host clone, not a delivery');
 await mkdir(path.join(root,'study/.tmp'),{recursive:true});
 await writeFile(path.join(root,'study/.tmp/result.txt'),'real project result');
 const manager=createGitWorkspaceManager({projectRoot:root}),state=await manager.prepare('runtime-clone');
 try{
  assert.equal(await readFile(path.join(state.integrationPath,'study/.tmp/result.txt'),'utf8'),'real project result');
  await assert.rejects(readFile(path.join(state.integrationPath,temporary,'incomplete.txt')),{code:'ENOENT'});
  await assert.rejects(readFile(path.join(state.integrationPath,commandTemporary,'.lock')),{code:'ENOENT'});
  const worker=await manager.createWorker('runtime-clone','writer',state.snapshotCommit);
  await mkdir(path.join(worker,temporary),{recursive:true});await gitCommand(path.join(worker,temporary),['init','-q']);
  await writeFile(path.join(worker,temporary,'incomplete.txt'),'another transient clone');
  await mkdir(path.join(worker,commandTemporary),{recursive:true});
  await writeFile(path.join(worker,commandTemporary,'.lock'),'worker runtime lock');
  await writeFile(path.join(worker,'delivered.txt'),'actual result');
  const inspected=await manager.inspectChanges(worker,state.snapshotCommit);
  assert.deepEqual(inspected.changedFiles,['delivered.txt']);
  const commit=await manager.commit(worker,'actual delivery',state.snapshotCommit);
  assert.doesNotMatch(await gitCommand(worker,['ls-tree','-r','--name-only',commit]),/plugins-clone/);
  assert.equal(await readFile(path.join(root,temporary,'incomplete.txt'),'utf8'),'host clone, not a delivery');
 }finally{await manager.cleanup({...state,runId:'runtime-clone'});}
});

async function environment(root,name){
 await mkdir(path.join(root,name,'bin'),{recursive:true});
 await mkdir(path.join(root,name,'lib/python3.9/site-packages/pkg'),{recursive:true});
 await writeFile(path.join(root,name,'pyvenv.cfg'),'home = /usr/local/bin\n');
 await writeFile(path.join(root,name,'bin/python'),'interpreter fixture');
 await writeFile(path.join(root,name,'lib/python3.9/site-packages/pkg/library.py'),'dependency fixture');
}

test('custom Python environments stay out of snapshots and commits while ordinary similar names and ignored research outputs survive',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'custom-env-inventory-'));t.after(()=>rm(root,{recursive:true,force:true}));
 await writeFile(path.join(root,'.gitignore'),'results/\nruntime/\n');
 await environment(root,'.venv-affect');
 await mkdir(path.join(root,'.venv-study'));await writeFile(path.join(root,'.venv-study','analysis.py'),'actual project source');
 await mkdir(path.join(root,'examples/bin'),{recursive:true});await mkdir(path.join(root,'examples/lib'),{recursive:true});
 await writeFile(path.join(root,'examples/pyvenv.cfg'),'home = /usr/local/bin\n');
 await writeFile(path.join(root,'examples/bin/explanation.txt'),'a documentation fixture, no interpreter');
 const manager=createGitWorkspaceManager({projectRoot:root});const state=await manager.prepare('snapshot');
 try{
  await assert.rejects(readFile(path.join(state.integrationPath,'.venv-affect/pyvenv.cfg')),{code:'ENOENT'});
  assert.equal(await readFile(path.join(state.integrationPath,'.venv-study/analysis.py'),'utf8'),'actual project source');
  assert.equal(await readFile(path.join(state.integrationPath,'examples/bin/explanation.txt'),'utf8'),'a documentation fixture, no interpreter');
  const worker=await manager.createWorker('snapshot','producer',state.snapshotCommit);
  await environment(worker,'runtime/python');await mkdir(path.join(worker,'results'));
  await writeFile(path.join(worker,'results','data.json'),'real research result');
  const changed=await manager.inspectChanges(worker,state.snapshotCommit);
  assert.deepEqual(changed.changedFiles,['results/data.json']);
  const commit=await manager.commit(worker,'research output',state.snapshotCommit);
  assert.doesNotMatch(await gitCommand(worker,['ls-tree','-r','--name-only',commit]),/runtime\/python/);
  assert.equal(await readFile(path.join(worker,'runtime/python/pyvenv.cfg'),'utf8'),'home = /usr/local/bin\n');
  assert.equal(await readFile(path.join(root,'.venv-affect/pyvenv.cfg'),'utf8'),'home = /usr/local/bin\n');
 }finally{await manager.cleanup({...state,runId:'snapshot'});}
});

test('integrating an old or manually committed environment does not reintroduce dependency files',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'legacy-env-inventory-'));t.after(()=>rm(root,{recursive:true,force:true}));
 await writeFile(path.join(root,'README.md'),'original');
 const manager=createGitWorkspaceManager({projectRoot:root});const state=await manager.prepare('legacy');
 try{
  const worker=await manager.createWorker('legacy','producer',state.snapshotCommit);
  await environment(worker,'.venv-affect');await writeFile(path.join(worker,'result.md'),'real delivery');
  await gitCommand(worker,['add','-f','.venv-affect','result.md']);
  await gitCommand(worker,['-c','user.name=Fixture','-c','user.email=fixture@local','commit','-m','old producer']);
  await manager.integrate(state.integrationPath,await manager.head(worker),state.snapshotCommit);
  assert.equal(await readFile(path.join(state.integrationPath,'result.md'),'utf8'),'real delivery');
  await assert.rejects(readFile(path.join(state.integrationPath,'.venv-affect/pyvenv.cfg')),{code:'ENOENT'});
 }finally{await manager.cleanup({...state,runId:'legacy'});}
});

test('an old published ignored environment is filtered on the next task without deleting the live environment',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'published-env-inventory-'));t.after(()=>rm(root,{recursive:true,force:true}));
 await writeFile(path.join(root,'.gitignore'),'.venv-affect/\n');
 const manager=createGitWorkspaceManager({projectRoot:root});const initial=await manager.prepare('initial');
 await environment(root,'.venv-affect');
 const paths=['.venv-affect/pyvenv.cfg','.venv-affect/bin/python','.venv-affect/lib/python3.9/site-packages/pkg/library.py'];
 const blob=(await gitCommand(root,['hash-object','-w','--stdin'],{input:JSON.stringify({schema:1,paths})})).trim();
 const tree=(await gitCommand(root,['mktree','-z'],{input:`100644 blob ${blob}\tpaths.json\0`})).trim();
 const commit=(await gitCommand(root,['-c','user.name=Fixture','-c','user.email=fixture@local','commit-tree',tree,'-m','old product inventory'])).trim();
 await gitCommand(root,['update-ref','refs/task-tree/local-products/'+createHash('sha256').update(root).digest('hex'),commit]);
 const state=await manager.prepare('next');
 try{
  await assert.rejects(readFile(path.join(state.integrationPath,'.venv-affect/pyvenv.cfg')),{code:'ENOENT'});
  assert.equal(await readFile(path.join(root,'.venv-affect/pyvenv.cfg'),'utf8'),'home = /usr/local/bin\n');
 }finally{await manager.cleanup({...state,runId:'next'});await manager.cleanup({...initial,runId:'initial'});}
});

test('snapshot and worker inventory prune unrelated ignored runtime trees before Git enumeration', async t => {
  const projectRoot = await mkdtemp(path.join(os.tmpdir(), 'ignored-inventory-'));
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'ignored-inventory-workers-'));
  t.after(() => Promise.all([projectRoot, tempRoot].map(root => rm(root, {recursive:true, force:true}))));
  await writeFile(path.join(projectRoot, '.gitignore'), '.cache/\nnode_modules/\nsubtrees/\n.task-tree-*\n');
  const retained = ['subtrees/nested/branch.md', 'subtrees/nested/branch.task.json',
    '.task-tree-runs/run.json', '.task-tree-scopes/scope.json',
    '.task-tree-context/memory.json', '.task-tree-thread'];
  const omitted = ['.cache/runtime/mysql/large-data', 'node_modules/vendor/output',
    '.task-tree-runs/delivery-inventories/host-owned.json',
    '.task-tree-dialogue-backups/prior.md', '.task-tree-runs/review-inputs/receipt/data', 'subtrees/nested/scratch.tmp'];
  for (const file of [...retained, ...omitted]) {
    await mkdir(path.dirname(path.join(projectRoot, file)), {recursive:true});
    await writeFile(path.join(projectRoot, file), 'original\n');
  }
  const manager = createGitWorkspaceManager({projectRoot, tempRoot});
  const commands = [];
  manager.setTimingObserver(event => commands.push(event));
  const state = await manager.prepare('scoped-inventory');
  try {
    for (const file of retained) assert.equal(await readFile(path.join(state.integrationPath, file), 'utf8'), 'original\n');
    for (const file of omitted) await assert.rejects(readFile(path.join(state.integrationPath, file)), {code:'ENOENT'});
    await writeFile(path.join(state.integrationPath, '.gitignore'), '.cache/\nnode_modules/\nsubtrees/\n.task-tree-*\n');
    for (const file of retained) await writeFile(path.join(state.integrationPath, file), 'updated\n');
    await mkdir(path.join(state.integrationPath, '.cache/runtime'), {recursive:true});
    await writeFile(path.join(state.integrationPath, '.cache/runtime/large-data'), 'must not scan\n');
    const changes = await manager.inspectChanges(state.integrationPath, state.snapshotCommit);
    assert.deepEqual(changes.changedFiles, [...retained].sort());
    const ignoredCalls = commands.filter(event => event.command === 'ls-files' && event.args.includes('--ignored'));
    assert.equal(ignoredCalls.length, 3, 'prepare uses fixed scope; inspect additionally collects new local products');
    for (const call of ignoredCalls) {
      const scopes=call.args.slice(call.args.indexOf('--')+1);
      if(!scopes.includes('.'))continue;
      assert.ok(scopes.includes(':(exclude,glob)**/.cache/**'));
      assert.ok(scopes.includes(':(exclude,glob)**/node_modules/**'));
      assert.ok(scopes.includes(':(top,exclude,literal).task-tree-runs/review-inputs'));
      assert.ok(scopes.includes(':(top,exclude,literal)备用/IDE分支'));
    }
  } finally { await manager.cleanup({...state, runId:'scoped-inventory'}); }
});


test('skill packaging scratch is omitted even from old tracked snapshots while exports remain',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'skill-runtime-inventory-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const scratch='.agents/skills/design/.runtime/tmp-package/bundle/source.txt';
 const output='.agents/skills/design/exports/package/source.txt';
 for(const file of [scratch,output]){await mkdir(path.dirname(path.join(root,file)),{recursive:true});await writeFile(path.join(root,file),'kept original');}
 await gitCommand(root,['init','-q']);await gitCommand(root,['add','.']);
 await gitCommand(root,['-c','user.name=Fixture','-c','user.email=fixture@local','commit','-qm','old accidental runtime']);
 const workspace=createGitWorkspaceManager({projectRoot:root}),state=await workspace.prepare('scratch');
 await assert.rejects(readFile(path.join(state.integrationPath,scratch)),{code:'ENOENT'});
 assert.equal(await readFile(path.join(state.integrationPath,output),'utf8'),'kept original');
 assert.equal(await readFile(path.join(root,scratch),'utf8'),'kept original');
 const worker=await workspace.createWorker('scratch','producer',state.snapshotCommit);
 await mkdir(path.dirname(path.join(worker,scratch)),{recursive:true});await writeFile(path.join(worker,scratch),'new scratch');
 await writeFile(path.join(worker,'result.md'),'delivered');
 assert.deepEqual((await workspace.inspectChanges(worker,state.snapshotCommit)).changedFiles,['result.md']);
});
