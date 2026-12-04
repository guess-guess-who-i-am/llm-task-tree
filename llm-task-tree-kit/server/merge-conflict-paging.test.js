import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,rm,symlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createMergeConflictSession} from './merge-conflict-session.js';
import {validateToolArguments} from './tool-arguments.js';
const exec=promisify(execFile);

test('modify-delete hunk fallback preserves side and tail offset without inventing a missing side',async t=>{
  const cwd=await mkdtemp(path.join(tmpdir(),'merge-delete-pages-'));
  t.after(()=>rm(cwd,{recursive:true,force:true}));
  const git=async(...args)=>(await exec('git',args,{cwd})).stdout;
  const file='result.md',full=path.join(cwd,file);
  const base='base '.repeat(882)+'尾页基线\n',current='current '.repeat(567)+'尾页当前\n';
  await git('init','-q');await git('config','user.name','Fixture');await git('config','user.email','fixture@invalid');
  await writeFile(full,base);await git('add','.');await git('commit','-qm','base');
  const ancestor=(await git('rev-parse','HEAD')).trim();
  await git('rm','--',file);await git('commit','-qm','incoming deletion');
  const incoming=(await git('rev-parse','HEAD')).trim();
  await git('switch','--detach',ancestor);await writeFile(full,current);await git('commit','-qam','current modification');
  await assert.rejects(git('cherry-pick',incoming));
  const session=await createMergeConflictSession({cwd,files:[file]});
  const schema=session.tools.find(t=>t.function.name==='merge_conflict_read').function.parameters;
  validateToolArguments(schema,{path:file,side:'base',offset:4000});
  const first=await session.toolHandler('merge_conflict_read_hunks',{path:file});
  assert.equal(first.hunkUnavailable,true);
  for(const [side,text] of [['base',base],['current',current]]){
    const args={path:file,hunk:0,side,offset:4000};
    validateToolArguments(schema,args);
    const tail=await session.toolHandler('merge_conflict_read',args);
    assert.equal(tail.pages[side].offset,4000,'a nonexistent hunk must not discard the requested whole-file offset');
    assert.equal(tail[side],text.slice(4000));assert.equal(tail.pages[side].hasMore,false);
    assert.equal(tail.hunkUnavailable,true);assert.equal(tail.observation.newInformation,true);
    assert.deepEqual(Object.keys(tail.pages),[side],'fallback must preserve the requested side');
  }
  const missing=await session.toolHandler('merge_conflict_read',{path:file,hunk:0,side:'incoming',offset:4000});
  assert.equal(missing.incoming,null);assert.equal(missing.pages.incoming.totalChars,0);
  await rm(full);
  const deletedWorking=await session.toolHandler('merge_conflict_read',{path:file,hunk:0,side:'base',offset:4000});
  assert.equal(deletedWorking.base,base.slice(4000));assert.equal(deletedWorking.pages.base.offset,4000);
  assert.notEqual(await git('ls-files','-u'),'','reads must never decide deletion or stage a side');
});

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


test('large conflict reads are lossless pages and exact replacements preserve unrelated text',async t=>{
  const {cwd,git}=await fixture(t);
  const prefix='unchanged '.repeat(30000)+'\n';
  const suffix='\nlast line';
  const full=prefix+'<<<<<<< HEAD\nuser\n=======\nworker\n>>>>>>> incoming'+suffix;
  await writeFile(path.join(cwd,'result.txt'),full);
  const session=await createMergeConflictSession({cwd,files:['result.txt']});
  const first=await session.toolHandler('merge_conflict_read',{path:'result.txt'});
  assert.ok(JSON.stringify(first).length<70000,'never inject the entire large working file');
  assert.equal(first.pages.working.hasMore,true);
  let text=first.working,offset=first.pages.working.nextOffset;
  while(offset!==null){
    const page=await session.toolHandler('merge_conflict_read',{path:'result.txt',side:'working',offset});
    assert.equal(page.current,undefined,'focused reads do not repeat other versions');
    text+=page.working;offset=page.pages.working.nextOffset;
  }
  assert.equal(text,full,'every character remains addressable, including long lines');
  await assert.rejects(session.toolHandler('merge_conflict_resolve',{path:'result.txt',content:first.working}),/精确替换/);
  await assert.rejects(session.toolHandler('merge_conflict_replace',{path:'result.txt',oldText:'not present',newText:'x'}),/唯一/);
  await assert.rejects(session.toolHandler('merge_conflict_replace',{path:'result.txt',oldText:'unchanged',newText:'x'}),/唯一/);
  assert.equal(await readFile(path.join(cwd,'result.txt'),'utf8'),full);
  const result=await session.toolHandler('merge_conflict_replace',{path:'result.txt',oldText:'<<<<<<< HEAD\nuser\n=======\nworker\n>>>>>>> incoming',newText:'user + worker'});
  assert.equal(result.staged,true);
  assert.equal(await readFile(path.join(cwd,'result.txt'),'utf8'),prefix+'user + worker'+suffix);
  assert.equal(await session.completionGuard(),null);
});

test('partial conflict replacement leaves Git unresolved until every hunk is handled',async t=>{
  const {cwd}=await fixture(t);
  const hunk='<<<<<<< HEAD\na\n=======\nb\n>>>>>>> branch';
  await writeFile(path.join(cwd,'result.txt'),hunk+'\nseparator\n'+hunk.replace('a\n','c\n'));
  const session=await createMergeConflictSession({cwd,files:['result.txt']});
  const result=await session.toolHandler('merge_conflict_replace',{path:'result.txt',oldText:hunk,newText:'a+b'});
  assert.equal(result.staged,false);assert.ok(await session.completionGuard());
});


test('concurrent exact replacements preserve both independent edits',async t=>{
  const {cwd}=await fixture(t);
  const first='<<<<<<< HEAD\na\n=======\nb\n>>>>>>> one';
  const second='<<<<<<< HEAD\nc\n=======\nd\n>>>>>>> two';
  await writeFile(path.join(cwd,'result.txt'),first+'\n'+second);
  const session=await createMergeConflictSession({cwd,files:['result.txt']});
  await Promise.all([
    session.toolHandler('merge_conflict_replace',{path:'result.txt',oldText:first,newText:'a+b'}),
    session.toolHandler('merge_conflict_replace',{path:'result.txt',oldText:second,newText:'c+d'})
  ]);
  assert.equal(await readFile(path.join(cwd,'result.txt'),'utf8'),'a+b\nc+d');
  assert.equal(await session.completionGuard(),null);
});
