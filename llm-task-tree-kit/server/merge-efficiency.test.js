import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createMergeConflictSession} from './merge-conflict-session.js';
const exec=promisify(execFile);
const block=(a,b)=>`<<<<<<< HEAD\n${a}\n=======\n${b}\n>>>>>>> branch\n`;
async function fixture(t,working){
 const cwd=await mkdtemp(path.join(tmpdir(),'merge-efficiency-'));t.after(()=>rm(cwd,{recursive:true,force:true}));
 const git=async(...args)=>(await exec('git',args,{cwd})).stdout;
 await git('init','-q');await git('config','user.name','Test');await git('config','user.email','test@invalid');
 await writeFile(path.join(cwd,'result.md'),'base\n');await git('add','.');await git('commit','-qm','base');
 const base=(await git('rev-parse','HEAD')).trim();
 await writeFile(path.join(cwd,'result.md'),'incoming\n');await git('commit','-am','incoming');const incoming=(await git('rev-parse','HEAD')).trim();
 await git('switch','--detach',base);await writeFile(path.join(cwd,'result.md'),'current\n');await git('commit','-am','current');await assert.rejects(git('cherry-pick',incoming));
 await writeFile(path.join(cwd,'result.md'),working);
 return {cwd,git,session:await createMergeConflictSession({cwd,files:['result.md']})};
}
test('an unchanged repeated observation produces actionable feedback without losing reread capability',async t=>{
 const {session,cwd}=await fixture(t,block('current','incoming'));
 const a=await session.toolHandler('merge_conflict_read',{path:'result.md',hunk:0});
 const b=await session.toolHandler('merge_conflict_read',{path:'result.md',hunk:0,offset:0});
 assert.equal(a.observation.repeated,false);assert.equal(b.observation.repeated,true);
 assert.equal(b.observation.newInformation,false);assert.equal(b.hunk.id,a.hunk.id);
 assert.match(b.guidance,/重复|相同/);assert.match(b.guidance,/解决|取舍/);
 assert.equal(b.current,a.current,'a genuine reread stays available');
 assert.ok(session.requestContext().some(m=>/重复|相同/.test(m.content)));
 await writeFile(path.join(cwd,'result.md'),block('changed','incoming'));
 const fresh=await session.toolHandler('merge_conflict_read',{path:'result.md',hunk:0});
 assert.equal(fresh.observation.repeated,false);assert.deepEqual(session.requestContext(),[]);
});
test('different pages and sides are new information, and repeat hints never accumulate in the prompt',async t=>{
 const {session}=await fixture(t,block('a'.repeat(15000),'b'.repeat(15000)));
 await session.toolHandler('merge_conflict_read',{path:'result.md',hunk:0});
 const page=await session.toolHandler('merge_conflict_read',{path:'result.md',hunk:0,side:'current',offset:3000});
 assert.equal(page.observation.repeated,false);
 for(let i=0;i<4;i++)await session.toolHandler('merge_conflict_read',{path:'result.md',hunk:0,side:'current',offset:3000});
 await assert.rejects(session.toolHandler('merge_conflict_read',{path:'result.md',hunk:0,side:'current',offset:3000}),error=>error.code==='MERGE_CONFLICT_STALLED');
 assert.equal(session.requestContext().length,1);assert.ok(session.requestContext()[0].content.length<2000);
});
test('one bounded read exposes several hunks and one atomic selection preserves all surrounding text',async t=>{
 const working='prefix\n'+block('a','b')+'separator\n'+block('c','d')+'suffix\n';
 const {cwd,git,session}=await fixture(t,working);
 const view=await session.toolHandler('merge_conflict_read_hunks',{path:'result.md',start:0});
 assert.equal(view.hunks.length,2);assert.equal(view.nextHunk,null);
 const result=await session.toolHandler('merge_conflict_resolve_hunks',{path:'result.md',decisions:[
  {hunkId:view.hunks[0].hunk.id,take:'current',reason:'preserve a'},
  {hunkId:view.hunks[1].hunk.id,take:'incoming',reason:'preserve d'}]});
 assert.equal(result.staged,true);assert.equal(await session.completionGuard(),null);
 assert.equal(await readFile(path.join(cwd,'result.md'),'utf8'),'prefix\na\nseparator\nd\nsuffix\n');
 assert.equal(await git('ls-files','-u'),'');
});
test('invalid, duplicated and stale batch decisions fail before changing any part of the file',async t=>{
 const working=block('a','b')+block('c','d');const {session,cwd}=await fixture(t,working);
 const view=await session.toolHandler('merge_conflict_read_hunks',{path:'result.md',start:0});
 const good={hunkId:view.hunks[0].hunk.id,take:'current',reason:'a'};
 for(const bad of [{hunkId:'invented',take:'incoming',reason:'bad'},good,{hunkId:view.hunks[1].hunk.id,take:'oops',reason:'bad'}]){
  await assert.rejects(session.toolHandler('merge_conflict_resolve_hunks',{path:'result.md',decisions:[good,bad]}));
  assert.equal(await readFile(path.join(cwd,'result.md'),'utf8'),working);
 }
 await writeFile(path.join(cwd,'result.md'),'user addition\n'+working);
 await assert.rejects(session.toolHandler('merge_conflict_resolve_hunks',{path:'result.md',decisions:[good]}),/过期|重读/);
 assert.equal(await readFile(path.join(cwd,'result.md'),'utf8'),'user addition\n'+working);
});
test('large hunk bundles remain paged without omitting the unseen remainder',async t=>{
 const {session}=await fixture(t,block('a'.repeat(40000),'b'.repeat(40000))+block('c','d'));
 const view=await session.toolHandler('merge_conflict_read_hunks',{path:'result.md',start:0});
 assert.ok(JSON.stringify(view).length<16000);assert.equal(view.hunks.length,1);
 assert.equal(view.hunks[0].pages.current.hasMore,true);assert.equal(view.nextHunk,1);
 const tail=await session.toolHandler('merge_conflict_read',{path:'result.md',hunk:0,side:'current',offset:view.hunks[0].pages.current.nextOffset});
 assert.ok(tail.current.length>0);assert.equal(tail.pages.current.totalChars,40001);
});

test('unread tail changes produce a fresh full-file observation even if first page is identical',async t=>{
 const {session,cwd}=await fixture(t,block('a'.repeat(15000),'b'.repeat(15000)));
 const first=await session.toolHandler('merge_conflict_read',{path:'result.md',side:'working',offset:0});
 const file=path.join(cwd,'result.md');await writeFile(file,(await readFile(file,'utf8'))+'new tail\n');
 const next=await session.toolHandler('merge_conflict_read',{path:'result.md',side:'working',offset:0});
 assert.equal(next.working,first.working);assert.equal(next.observation.repeated,false);assert.notEqual(next.version,first.version);
});
