import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createMergeConflictSession} from './merge-conflict-session.js';
import {validateToolArguments} from './tool-arguments.js';
import {createParallelCodexCoordinator} from './codex-coordinator.js';
import {createGitWorkspaceManager} from './parallel-worktree.js';
const exec=promisify(execFile);
const hunk=i=>`<<<<<<< HEAD\ncurrent-${i}\n=======\nincoming-${i}\n>>>>>>> incoming\n`;

async function fixture(t,count=3){
  const cwd=await mkdtemp(path.join(tmpdir(),'merge-authored-batch-'));
  t.after(()=>rm(cwd,{recursive:true,force:true}));
  const git=async(...args)=>(await exec('git',args,{cwd})).stdout;
  await git('init','-q');await git('config','user.name','Fixture');await git('config','user.email','fixture@invalid');
  await writeFile(path.join(cwd,'report.md'),'base\n');await writeFile(path.join(cwd,'untouched.txt'),'keep');
  await git('add','.');await git('commit','-qm','base');const base=(await git('rev-parse','HEAD')).trim();
  await writeFile(path.join(cwd,'report.md'),'incoming\n');await git('commit','-am','incoming');const incoming=(await git('rev-parse','HEAD')).trim();
  await git('switch','--detach',base);await writeFile(path.join(cwd,'report.md'),'current\n');await git('commit','-am','current');await assert.rejects(git('cherry-pick',incoming));
  const prefix='outside evidence\n'.repeat(1000),text=prefix+Array.from({length:count},(_,i)=>hunk(i)).join('separator\n');
  await writeFile(path.join(cwd,'report.md'),text);
  const session=await createMergeConflictSession({cwd,files:['report.md']});
  const read=await session.toolHandler('merge_conflict_read_hunks',{path:'report.md',start:0});
  assert.equal(read.hunks.length,count);
  const decisions=read.hunks.map((view,i)=>({hunkId:view.hunk.id,content:`current-${i}\nincoming-${i}\n`,reason:'保留双方已核对的独立成果'}));
  return {cwd,git,prefix,text,session,decisions};
}

test('one read and one authored batch merge eight hunks in a large real Git conflict without rereading',async t=>{
  const {cwd,git,prefix,session,decisions}=await fixture(t,8);
  const result=await session.toolHandler('merge_conflict_write_hunks',{path:'report.md',decisions});
  assert.equal(result.staged,true);assert.deepEqual(result.remaining,[]);
  assert.equal(await readFile(path.join(cwd,'report.md'),'utf8'),prefix+decisions.map(d=>d.content).join('separator\n'));
  assert.equal(await readFile(path.join(cwd,'untouched.txt'),'utf8'),'keep');
  assert.equal(await git('ls-files','-u'),'');assert.equal(await session.completionGuard(),null);
  assert.ok(await git('rev-parse','--verify','CHERRY_PICK_HEAD'),'only the host may continue integration');
});

test('authored batch rejects every malformed member before any bytes or Git index change',async t=>{
  const {cwd,git,text,session,decisions}=await fixture(t);
  const initialIndex=await git('ls-files','--stage');
  const invalid=[
    [{...decisions[1],content:'still\n<<<<<<< HEAD\nconflict\n'}],
    [{...decisions[1],content:'binary\0data'}],
    [{...decisions[1],take:'incoming'}],
    [{...decisions[1],reason:'   '}],
    [{...decisions[1],content:undefined}],
    [{...decisions[1],hunkId:'invented'}],
    [decisions[0]]
  ];
  for(const tail of invalid){
    await assert.rejects(session.toolHandler('merge_conflict_write_hunks',{path:'report.md',decisions:[decisions[0],...tail]}));
    assert.equal(await readFile(path.join(cwd,'report.md'),'utf8'),text);
    assert.equal(await git('ls-files','--stage'),initialIndex);
  }
});

test('authored batch rejects an old file version before applying any remaining decisions',async t=>{
  const {cwd,session,decisions}=await fixture(t);
  await session.toolHandler('merge_conflict_write_hunk',{path:'report.md',...decisions[0]});
  const current=await readFile(path.join(cwd,'report.md'),'utf8');
  await assert.rejects(session.toolHandler('merge_conflict_write_hunks',{path:'report.md',decisions:decisions.slice(1)}),/过期/);
  assert.equal(await readFile(path.join(cwd,'report.md'),'utf8'),current);
  assert.ok(await session.completionGuard());
});

test('partial authored batches keep Git unresolved and allow a freshly inspected final block',async t=>{
  const {cwd,session,decisions,prefix}=await fixture(t);
  const partial=await session.toolHandler('merge_conflict_write_hunks',{path:'report.md',decisions:decisions.slice(0,2)});
  assert.equal(partial.staged,false);assert.equal(partial.hunksRemaining,1);assert.ok(await session.completionGuard());
  const last=await session.toolHandler('merge_conflict_read',{path:'report.md',hunk:0});
  const final=await session.toolHandler('merge_conflict_write_hunks',{path:'report.md',decisions:[{hunkId:last.hunk.id,content:'',reason:'该块内容已由前两块完整涵盖'}]});
  assert.equal(final.staged,true);
  assert.equal(await readFile(path.join(cwd,'report.md'),'utf8'),prefix+decisions.slice(0,2).map(d=>d.content).join('separator\n')+'separator\n');
});

test('authored batch has an unambiguous required-content schema and retains dedicated side selection',async t=>{
  const {session,decisions}=await fixture(t);
  const authored=session.tools.find(tool=>tool.function.name==='merge_conflict_write_hunks')?.function.parameters;
  assert.ok(authored,'the model can discover the new batch capability');
  assert.equal(authored.properties.decisions.items.properties.take,undefined);
  assert.ok(authored.properties.decisions.items.required.includes('content'));
  validateToolArguments(authored,{path:'report.md',decisions});
  assert.throws(()=>validateToolArguments(authored,{path:'report.md',decisions:[{hunkId:decisions[0].hunkId,reason:'missing'}]}),/content/);
  const selection=session.tools.find(tool=>tool.function.name==='merge_conflict_resolve_hunks').function.parameters;
  assert.equal(selection.properties.decisions.items.properties.content,undefined);
  assert.ok(selection.properties.decisions.items.required.includes('take'));
  assert.match(session.prompt,/merge_conflict_write_hunks/);
  assert.match((await session.completionGuard()).message,/merge_conflict_write_hunks/);
});

test('real parallel Git pipeline batches eight authored merges before releasing the consumer',async t=>{
  const root=await mkdtemp(path.join(tmpdir(),'merge-authored-pipeline-'));
  const tempRoot=await mkdtemp(path.join(tmpdir(),'merge-authored-pipeline-git-'));
  t.after(async()=>{await rm(tempRoot,{recursive:true,force:true});await rm(root,{recursive:true,force:true});});
  await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 合并双方实物\n- Problem: 两个分支各交付八个结果\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
  const prefix='unchanged evidence\n'.repeat(1000),separator='unchanged separator\n'.repeat(10);
  const text=label=>prefix+Array.from({length:8},(_,i)=>`${label}-${i}\n`).join(separator);
  await writeFile(path.join(root,'report.md'),text('base'));
  let started=0,release,mergeSessions=0,mergeToolCalls=0,consumers=0;
  const both=new Promise(resolve=>release=resolve);
  const assertMerged=async cwd=>{
    const actual=await readFile(path.join(cwd,'report.md'),'utf8');
    assert.ok(actual.startsWith(prefix));
    for(let i=0;i<8;i++)for(const label of ['A','B'])assert.equal(actual.split(`${label}-${i}\n`).length-1,1);
  };
  const coordinator=createParallelCodexCoordinator({projectRoot:root,workspace:createGitWorkspaceManager({projectRoot:root,tempRoot}),startTurn:async o=>{
    if(o.executionMode==='supervision')return {status:'completed',output:'隔离实验观察，无需干预'};
    if(o.executionMode==='merge-conflict'){
      mergeSessions++;
      const view=await o.toolHandler('merge_conflict_read_hunks',{path:'report.md',start:0});mergeToolCalls++;
      assert.equal(view.hunks.length,8);assert.equal(view.nextHunk,null);
      const receipt=await o.toolHandler('merge_conflict_write_hunks',{path:'report.md',decisions:view.hunks.map(item=>({
        hunkId:item.hunk.id,content:item.current+item.incoming,reason:'每块均保留两个执行者的独立结果'}))});mergeToolCalls++;
      assert.equal(receipt.staged,true);assert.equal(await o.completionGuard(),null);
      return {status:'completed',output:'八块双方实物已保留，Git索引冲突清零'};
    }
    const id=o.prompt.match(/^Task id: (.+)$/m)?.[1];
    if(id==='consumer'){consumers++;await assertMerged(o.cwd);await writeFile(path.join(o.cwd,'delivery.txt'),'both delivered');}
    else {assert.ok(['A','B'].includes(id));if(++started===2)release();await both;await writeFile(path.join(o.cwd,'report.md'),text(id));}
    return {status:'completed',output:`${id}实物已落盘`};
  },reviewTurn:async()=>({status:'completed',output:'{"verdict":"pass","reason":"隔离夹具实物符合预期"}'})});
  try{
    const run=await coordinator.start([{taskId:'A',nodeId:'ROOT',instruction:'交付A的八项实物'},{taskId:'B',nodeId:'ROOT',instruction:'交付B的八项实物'},{taskId:'consumer',nodeId:'ROOT',instruction:'消费双方八项结果',dependsOn:['A','B']}],{incremental:true,objective:'保留双方八项实物，再交给消费者'});
    const done=await coordinator.wait(run.id);await coordinator.drain();
    assert.equal(done.status,'accepted',done.error);assert.equal(mergeSessions,1);assert.equal(mergeToolCalls,2);assert.equal(consumers,1);
    await assertMerged(root);assert.equal(await readFile(path.join(root,'delivery.txt'),'utf8'),'both delivered');
  }finally{release();await coordinator.drain();}
});
