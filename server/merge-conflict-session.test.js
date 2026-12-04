import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,rm,symlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createMergeConflictSession} from './merge-conflict-session.js';
const exec=promisify(execFile);

async function fixture(t){
  const cwd=await mkdtemp(path.join(tmpdir(),'merge-scope-'));
  t.after(()=>rm(cwd,{recursive:true,force:true}));
  const git=async(...args)=>(await exec('git',args,{cwd})).stdout;
  await git('init');await git('config','user.name','Fixture');await git('config','user.email','fixture@invalid');
  await writeFile(path.join(cwd,'result.txt'),'base\n');await writeFile(path.join(cwd,'other.txt'),'untouched');
  await git('add','.');await git('commit','-m','base');const base=await git('rev-parse','HEAD');
  await writeFile(path.join(cwd,'result.txt'),'worker\n');await git('commit','-am','worker');const worker=await git('rev-parse','HEAD');
  await git('switch','--detach',base.trim());await writeFile(path.join(cwd,'result.txt'),'user\n');await git('commit','-am','live');
  await assert.rejects(git('cherry-pick',worker.trim()));
  return {cwd,git};
}

test('conflict session reads real Git sides, confines writes and checks actual staging',async t=>{
  const {cwd,git}=await fixture(t);
  const session=await createMergeConflictSession({cwd,files:['result.txt'],objective:'保留两边意图'});
  assert.deepEqual(session.runtimeToolNames,[]);assert.equal(session.executionMode,'merge-conflict');
  assert.equal(session.persistDialogue,false);assert.equal(session.forceNewThread,true);
  assert.equal(session.messages,undefined);assert.equal(session.forkThreadId,undefined);
  const sides=await session.toolHandler('merge_conflict_read',{path:'result.txt'});
  assert.equal(sides.base,'base\n');assert.equal(sides.current,'user\n');assert.equal(sides.incoming,'worker\n');
  await assert.rejects(session.toolHandler('merge_conflict_resolve',{path:'other.txt',content:'lost'}),/冲突范围/);
  await assert.rejects(session.toolHandler('exec_command',{cmd:'anything'}),/不支持/);
  assert.ok(await session.completionGuard(),'a model completion claim cannot clear conflicts');
  await session.toolHandler('merge_conflict_resolve',{path:'result.txt',content:'user + worker\n'});
  assert.equal(await session.completionGuard(),null);
  assert.equal(await git('diff','--name-only','--diff-filter=U'),'');
  assert.equal(await readFile(path.join(cwd,'other.txt'),'utf8'),'untouched');
  assert.ok((await git('status','--porcelain')).includes('result.txt'));
  assert.equal(await git('rev-parse','--verify','CHERRY_PICK_HEAD').then(()=>true),true,'only host may continue cherry-pick');
});

test('conflict session refuses symlink traversal and false scope before exposing tools',async t=>{
  const {cwd}=await fixture(t);
  await assert.rejects(createMergeConflictSession({cwd,files:['other.txt']}),/实际冲突/);
  await assert.rejects(createMergeConflictSession({cwd,files:['../outside']}),/范围|路径/);
  const session=await createMergeConflictSession({cwd,files:['result.txt']});
  await rm(path.join(cwd,'result.txt'));await symlink('other.txt',path.join(cwd,'result.txt'));
  await assert.rejects(session.toolHandler('merge_conflict_resolve',{path:'result.txt',content:'lost'}),/符号链接/);
  assert.equal(await readFile(path.join(cwd,'other.txt'),'utf8'),'untouched');
});

