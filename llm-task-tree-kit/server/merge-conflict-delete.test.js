import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm,mkdir,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createMergeConflictSession} from './merge-conflict-session.js';
import {validateToolArguments} from './tool-arguments.js';
const exec=promisify(execFile);

async function deletedConflict(t){
  const cwd=await mkdtemp(path.join(tmpdir(),'merge-delete-contract-'));
  t.after(()=>rm(cwd,{recursive:true,force:true}));
  const git=async(...args)=>(await exec('git',args,{cwd})).stdout;
  const file='versions/trees/test/历史.md';
  await git('init','-q');await git('config','user.name','Fixture');await git('config','user.email','fixture@invalid');
  await mkdir(path.dirname(path.join(cwd,file)),{recursive:true});
  await writeFile(path.join(cwd,file),'retained base\n');await writeFile(path.join(cwd,'business.txt'),'unchanged');
  await git('add','.');await git('commit','-qm','base');
  const blob=(await git('rev-parse',`HEAD:${file}`)).trim();
  await rm(path.join(cwd,file));await git('update-index','--force-remove','--',file);
  const updating=exec('git',['update-index','--index-info'],{cwd});
  updating.child.stdin.end(`100644 ${blob} 1\t${file}\n`);await updating;
  return {cwd,file,git};
}

test('stage1-only deleted conflict has a path-only delete tool and clears real Git index',async t=>{
  const {cwd,file,git}=await deletedConflict(t);
  const session=await createMergeConflictSession({cwd,files:[file]});
  const deletion=session.tools.find(t=>t.function.name==='merge_conflict_delete');
  assert.ok(deletion,'deletion must not depend on an optional boolean argument');
  validateToolArguments(deletion.function.parameters,{path:file});
  const sides=await session.toolHandler('merge_conflict_read',{path:file});
  assert.equal(sides.base,'retained base\n');assert.equal(sides.current,null);assert.equal(sides.incoming,null);
  assert.ok(await session.completionGuard());
  const receipt=await session.toolHandler('merge_conflict_delete',{path:file});
  assert.equal(receipt.staged,true);assert.deepEqual(receipt.remaining,[]);
  assert.equal(await session.completionGuard(),null);assert.equal(await git('ls-files','-u'),'');
  assert.equal(await readFile(path.join(cwd,'business.txt'),'utf8'),'unchanged');
  await assert.rejects(session.toolHandler('merge_conflict_delete',{path:'business.txt'}),/冲突范围/);
});

test('text resolution schema requires content instead of accepting a path-only no-op',async t=>{
  const {cwd,file}=await deletedConflict(t);
  const session=await createMergeConflictSession({cwd,files:[file]});
  const resolution=session.tools.find(t=>t.function.name==='merge_conflict_resolve');
  assert.throws(()=>validateToolArguments(resolution.function.parameters,{path:file}),/content/);
});

test('hunk reads of a deleted working file expose real index sides instead of repeating ENOENT',async t=>{
  const {cwd,file,git}=await deletedConflict(t);
  const session=await createMergeConflictSession({cwd,files:[file]});
  for(const [name,args] of [['merge_conflict_read',{path:file,hunk:0}],['merge_conflict_read_hunks',{path:file,start:0}]]){
    const receipt=await session.toolHandler(name,args);
    assert.equal(receipt.base,'retained base\n');assert.equal(receipt.current,null);assert.equal(receipt.incoming,null);
    assert.equal(receipt.working,null);assert.equal(receipt.hunkUnavailable,true);
    assert.match(receipt.guidance,/merge_conflict_delete/);
  }
  assert.notEqual(await git('ls-files','-u'),'','observation must never decide deletion');
  assert.equal((await session.toolHandler('merge_conflict_delete',{path:file})).staged,true);
});
