import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createMergeConflictSession} from './merge-conflict-session.js';
import {runMergeConflictWithRecovery} from './merge-conflict-recovery.js';
const exec=promisify(execFile);
async function fixture(t,working){
 const cwd=await mkdtemp(path.join(tmpdir(),'merge-hunk-'));t.after(()=>rm(cwd,{recursive:true,force:true}));
 const git=async(...args)=>(await exec('git',args,{cwd})).stdout;
 await git('init','-q');await git('config','user.name','Fixture');await git('config','user.email','fixture@invalid');
 await writeFile(path.join(cwd,'report.md'),'base\n');await git('add','.');await git('commit','-qm','base');const base=(await git('rev-parse','HEAD')).trim();
 await writeFile(path.join(cwd,'report.md'),'incoming\n');await git('commit','-am','incoming');const incoming=(await git('rev-parse','HEAD')).trim();
 await git('switch','--detach',base);await writeFile(path.join(cwd,'report.md'),'current\n');await git('commit','-am','current');await assert.rejects(git('cherry-pick',incoming));
 await writeFile(path.join(cwd,'report.md'),working);
 return {cwd,git,session:await createMergeConflictSession({cwd,files:['report.md']})};
}
const hunk=(a,b)=>`<<<<<<< HEAD\n${a}=======\n${b}>>>>>>> incoming\n`;
test('five unchanged duplicate conflict observations return ownership rather than buying endless model rounds',async t=>{
 const {session}=await fixture(t,hunk('a\n','b\n'));
 await session.toolHandler('merge_conflict_read',{path:'report.md',hunk:0});
 for(let i=0;i<4;i++)await session.toolHandler('merge_conflict_read',{path:'report.md',hunk:0});
 await assert.rejects(session.toolHandler('merge_conflict_read',{path:'report.md',hunk:0}),error=>error.code==='MERGE_CONFLICT_STALLED'&&!!error.workspacePath);
 assert.ok(await session.completionGuard(),'handoff must retain unresolved Git state');
});

test('new pages or a real mutation reset conflict observation recovery',async t=>{
 const {session}=await fixture(t,hunk('a\n','b\n')+hunk('c\n','d\n'));
 let view=await session.toolHandler('merge_conflict_read',{path:'report.md',hunk:0});
 for(let i=0;i<4;i++)await session.toolHandler('merge_conflict_read',{path:'report.md',hunk:0});
 await session.toolHandler('merge_conflict_read',{path:'report.md',hunk:1});
 for(let i=0;i<4;i++)await session.toolHandler('merge_conflict_read',{path:'report.md',hunk:0});
 await session.toolHandler('merge_conflict_resolve_hunk',{path:'report.md',hunkId:view.hunk.id,take:'current',reason:'保留第一项已确认意图'});
 view=await session.toolHandler('merge_conflict_read',{path:'report.md',hunk:0});
 await session.toolHandler('merge_conflict_resolve_hunk',{path:'report.md',hunkId:view.hunk.id,take:'incoming',reason:'保留第二项已确认意图'});
 assert.equal(await session.completionGuard(),null);
});
test('a large report exposes bounded hunk pages and applies selected side without echoing the whole file',async t=>{
 const prefix='unchanged\n'.repeat(30000),current='current evidence\n'.repeat(15000),incoming='incoming evidence\n'.repeat(15000),suffix='retained final evidence\n';
 const {cwd,session,git}=await fixture(t,prefix+hunk(current,incoming)+suffix);
 const read=await session.toolHandler('merge_conflict_read',{path:'report.md',hunk:0});
 assert.equal(read.hunk.count,1);assert.equal(read.hunk.currentChars,current.length);assert.equal(read.pages.current.hasMore,true);
 assert.ok(JSON.stringify(read).length<16000);assert.ok(read.hunk.id);
 const receipt=await session.toolHandler('merge_conflict_resolve_hunk',{path:'report.md',hunkId:read.hunk.id,take:'incoming',reason:'保留已核对的新增证据'});
 assert.equal(receipt.staged,true);assert.deepEqual(receipt.remaining,[]);
 assert.equal(await readFile(path.join(cwd,'report.md'),'utf8'),prefix+incoming+suffix);assert.equal(await git('ls-files','-u'),'');
});
test('hunk replacements retain independent surrounding text and stale ids cannot overwrite a later version',async t=>{
 const {cwd,session}=await fixture(t,hunk('a\n','b\n')+'unchanged\n'+hunk('c\n','d\n'));
 const first=await session.toolHandler('merge_conflict_read',{path:'report.md',hunk:0});
 const second=await session.toolHandler('merge_conflict_read',{path:'report.md',hunk:1});
 const receipt=await session.toolHandler('merge_conflict_write_hunk',{path:'report.md',hunkId:first.hunk.id,content:'a+b\n',reason:'合并独立记录'});
 assert.equal(receipt.staged,false);
 await assert.rejects(session.toolHandler('merge_conflict_resolve_hunk',{path:'report.md',hunkId:second.hunk.id,take:'incoming',reason:'旧版本'}),/过期|重读/);
 const next=await session.toolHandler('merge_conflict_read',{path:'report.md',hunk:0});
 await session.toolHandler('merge_conflict_resolve_hunk',{path:'report.md',hunkId:next.hunk.id,take:'incoming',reason:'明确取舍'});
 assert.equal(await readFile(path.join(cwd,'report.md'),'utf8'),'a+b\nunchanged\nd\n');assert.equal(await session.completionGuard(),null);
});
test('diff3 hunks expose their base and custom marker sizes do not become accepted content',async t=>{
 const text='<<<<<<<< HEAD\ncurrent\n|||||||| base\nbase\n========\nincoming\n>>>>>>>> incoming\n';
 const {cwd,session}=await fixture(t,text);
 const view=await session.toolHandler('merge_conflict_read',{path:'report.md',hunk:0});
 assert.equal(view.base,'base\n');assert.equal(view.current,'current\n');assert.equal(view.incoming,'incoming\n');
 await assert.rejects(session.toolHandler('merge_conflict_resolve',{path:'report.md',content:text}),/冲突标记/);
 await session.toolHandler('merge_conflict_resolve_hunk',{path:'report.md',hunkId:view.hunk.id,take:'current',reason:'采用已确认事实'});
 assert.equal(await readFile(path.join(cwd,'report.md'),'utf8'),'current\n');
});
test('ordinary Markdown underline headings do not keep a resolved file unmerged',async t=>{
 const {session}=await fixture(t,'Heading\n=======\n'+hunk('a\n','b\n'));
 const read=await session.toolHandler('merge_conflict_read',{path:'report.md',hunk:0});
 const receipt=await session.toolHandler('merge_conflict_resolve_hunk',{path:'report.md',hunkId:read.hunk.id,take:'current',reason:'保留当前事实和普通标题'});
 assert.equal(receipt.staged,true);assert.equal(await session.completionGuard(),null);
});
test('a hunk cannot be selected without inspection or with two simultaneous actions',async t=>{
 const {session}=await fixture(t,hunk('a\n','b\n'));
 await assert.rejects(session.toolHandler('merge_conflict_resolve_hunk',{path:'report.md',hunkId:'invented',take:'current',reason:'guess'}),/重读|读取/);
 const read=await session.toolHandler('merge_conflict_read',{path:'report.md',hunk:0});
 await assert.rejects(session.toolHandler('merge_conflict_resolve_hunk',{path:'report.md',hunkId:read.hunk.id,take:'current',content:'lost',reason:'ambiguous'}),/同时|一种/);
 assert.ok(await session.completionGuard());
});

test('merge progress follows actual file content, not only the unchanged unresolved filename',async t=>{
 const {session}=await fixture(t,hunk('a\n','b\n')+hunk('c\n','d\n'));
 const before=await session.completionGuard();
 const same=await session.completionGuard();assert.equal(before.signature,same.signature,'mere checks do not invent progress');
 const view=await session.toolHandler('merge_conflict_read',{path:'report.md',hunk:0});
 await session.toolHandler('merge_conflict_resolve_hunk',{path:'report.md',hunkId:view.hunk.id,take:'current',reason:'完成第一块'});
 const after=await session.completionGuard();
 assert.ok(before.signature,'host receives an artifact-based progress signature');
 assert.notEqual(before.signature,after.signature,'actual hunk repair progresses even while the path remains unmerged');
 assert.match(after.message,/report.md/);
});

test('side selection and authored text use separate unambiguous tool schemas',async t=>{
 const {session}=await fixture(t,hunk('a\n','b\n'));
 const select=session.tools.find(t=>t.function.name==='merge_conflict_resolve_hunk').function.parameters;
 assert.equal(select.properties.content,undefined,'a gateway must not auto-fill an unused content field');
 assert.ok(select.required.includes('take'));
 const write=session.tools.find(t=>t.function.name==='merge_conflict_write_hunk')?.function.parameters;
 assert.ok(write,'authored merge text has its own capability');assert.equal(write.properties.take,undefined);assert.ok(write.required.includes('content'));
 const read=await session.toolHandler('merge_conflict_read',{path:'report.md',hunk:0});
 const result=await session.toolHandler('merge_conflict_write_hunk',{path:'report.md',hunkId:read.hunk.id,content:'a+b\n',reason:'合并两项有效事实'});
 assert.equal(result.staged,true);
});

test('a normal conflict never claims its missing inline base means the Git ancestor was absent',async t=>{
 const {session}=await fixture(t,hunk('a\n','b\n'));
 const h=await session.toolHandler('merge_conflict_read',{path:'report.md',hunk:0});
 assert.equal(h.hunk.baseSource,'not-inline');
 assert.match(h.guidance,/base/);
 const full=await session.toolHandler('merge_conflict_read',{path:'report.md',side:'base'});
 assert.equal(full.base,'base\n');
});

test('staging unresolved marker text cannot satisfy the merge finish gate',async t=>{
 const {session,git}=await fixture(t,hunk('a\n','b\n'));
 await git('add','--','report.md');
 const pending=await session.completionGuard();
 assert.ok(pending,'a general executor may stage a file before resolving its markers');
 assert.match(pending.message,/冲突|标记/);
});


test('recovery retains a real partial resolution and does not abort or replay the candidate',async t=>{
 const {session,cwd,git}=await fixture(t,hunk('kept first\n','other first\n')+hunk('current second\n','incoming second\n'));
 let calls=0;
 const result=await runMergeConflictWithRecovery({session,options:{cwd},objective:'保留两块有效结果',startTurn:async options=>{
  if(++calls===1){
   const first=await options.toolHandler('merge_conflict_read',{path:'report.md',hunk:0});
   await options.toolHandler('merge_conflict_resolve_hunk',{path:'report.md',hunkId:first.hunk.id,take:'current',reason:'第一块已确认'});
   try{for(let n=0;n<6;n++)await options.toolHandler('merge_conflict_read',{path:'report.md',hunk:0});}
   catch(error){return {status:'failed',error};}
   assert.fail('expected real observation stall');
  }
  const text=await readFile(path.join(cwd,'report.md'),'utf8');
  assert.ok(text.startsWith('kept first\n'));
  await writeFile(path.join(cwd,'report.md'),text.replace(hunk('current second\n','incoming second\n'),'combined second\n'));
  await git('add','--','report.md');
  assert.equal(await options.completionGuard(),null);return {status:'completed'};
 }});
 assert.equal(result.status,'completed');assert.equal(calls,2);
 assert.equal(await readFile(path.join(cwd,'report.md'),'utf8'),'kept first\ncombined second\n');
 assert.equal((await git('rev-parse','--verify','CHERRY_PICK_HEAD')).trim().length,40,'only the host may continue the pending operation');
});
