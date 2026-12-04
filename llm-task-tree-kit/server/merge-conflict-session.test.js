import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,rm,symlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createMergeConflictSession} from './merge-conflict-session.js';
import {createServer} from 'node:http';
import {startDeepSeekTurn} from './deepseek-run.js';
import {readRequestText} from './test-request-body.js';
const exec=promisify(execFile);

async function fixture(t,{binary=false}={}){
  const cwd=await mkdtemp(path.join(tmpdir(),'merge-scope-'));
  t.after(()=>rm(cwd,{recursive:true,force:true}));
  const git=async(...args)=>(await exec('git',args,{cwd})).stdout;
  await git('init');await git('config','user.name','Fixture');await git('config','user.email','fixture@invalid');
  const content=text=>binary?Buffer.from(text+'\0'):text+'\n';
  await writeFile(path.join(cwd,'result.txt'),content('base'));await writeFile(path.join(cwd,'other.txt'),'untouched');
  await git('add','.');await git('commit','-m','base');const base=await git('rev-parse','HEAD');
  await writeFile(path.join(cwd,'result.txt'),content('worker'));await git('commit','-am','worker');const worker=await git('rev-parse','HEAD');
  await git('switch','--detach',base.trim());await writeFile(path.join(cwd,'result.txt'),content('user'));await git('commit','-am','live');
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


test('a semantic merge blocker needs actual three-way reads and leaves Git unresolved',async t=>{
 const {cwd,git}=await fixture(t),session=await createMergeConflictSession({cwd,files:['result.txt']});
 assert.ok(session.tools.some(tool=>tool.function.name==='merge_conflict_blocked'));
 const prepared=await session.toolHandler('merge_conflict_blocked',{reason:'两种业务语义不能同时满足'});
 assert.equal(prepared.status,'evidence-prepared');
 assert.equal(prepared.evidence.base,'base\n');
 assert.equal(prepared.evidence.current,'user\n');
 assert.equal(prepared.evidence.incoming,'worker\n');
 await assert.rejects(session.toolHandler('merge_conflict_blocked',{reason:'两边对同一字段的含义互斥，需要确认采用定义'}),
  e=>e.code==='MERGE_CONFLICT_BLOCKED'&&e.failureCategory==='merge-blocked'&&e.workspacePath===cwd);
 assert.ok(await session.completionGuard());assert.notEqual(await git('diff','--name-only','--diff-filter=U'),'');
});

test('binary conflict can be inspected and handed back without a lossy text overwrite',async t=>{
  const {cwd,git}=await fixture(t,{binary:true});
  const before=await readFile(path.join(cwd,'result.txt'));
  const session=await createMergeConflictSession({cwd,files:['result.txt']});
  const receipt=await session.toolHandler('merge_conflict_read',{path:'result.txt'});
  assert.equal(receipt.binary,true);assert.equal(receipt.versions.incoming.binary,true);
  await assert.rejects(session.toolHandler('merge_conflict_resolve',{path:'result.txt',content:'lossy text'}),/二进制/);
  await assert.rejects(session.toolHandler('merge_conflict_replace',{path:'result.txt',oldText:'user',newText:'lossy text'}),/二进制/);
  await assert.rejects(session.toolHandler('merge_conflict_blocked',{reason:'三方为二进制且内容不同，需要专用合并器或确认版本取舍'}),
    error=>error.code==='MERGE_CONFLICT_CAPABILITY_REQUIRED');
  assert.deepEqual(await readFile(path.join(cwd,'result.txt')),before);
  assert.match(await git('diff','--name-only','--diff-filter=U'),/result.txt/);
});

test('real HTTP runner turns a premature blocker into evidence and completes the merge in two requests',{timeout:15000},async t=>{
 const {cwd,git}=await fixture(t),requests=[],notifications=[];
 const session=await createMergeConflictSession({cwd,files:['result.txt']});
 const server=createServer(async(req,res)=>{
  const body=await readRequestText(req);
  requests.push(JSON.parse(body));const index=requests.length;
  const call=(name,args)=>({id:'step-'+index,type:'function',function:{name,arguments:JSON.stringify(args)}});
  const hasEvidence=JSON.stringify(requests.at(-1).messages).includes('evidence-prepared');
  const message=hasEvidence?{tool_calls:[call('merge_conflict_resolve',{path:'result.txt',content:'user + worker\n'})]}
    :{tool_calls:[call('merge_conflict_blocked',{reason:'缺少真实三方输入，先补证据'})]};
  // Only the replay fixture has a ceiling; no paid endpoint is involved.
  if(index>=6){res.writeHead(403,{'content-type':'application/json'});res.end('{"error":"fixture replay ended"}');return;}
  res.setHeader('content-type','application/json');
  res.end(JSON.stringify({choices:[{message,finish_reason:index<3?'tool_calls':'stop'}]}));
 });
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 try{
  const result=await startDeepSeekTurn({...session,cwd,signal:AbortSignal.timeout(10000),
   environment:{TASK_TREE_GLOBAL_ENV_FILE:path.join(cwd,'.env'),TASK_TREE_API_CONNECTIONS_FILE:path.join(cwd,'test-api.json'),
    MODEL_AGENT_MAIN_BASE_URL:`http://127.0.0.1:${server.address().port}/v1`,MODEL_AGENT_MAIN_API_KEY:'test-only',
    MODEL_AGENT_MAIN_MODEL:'gpt-6.1-sol',MODEL_AGENT_MAIN_FALLBACK_BASE_URLS:'',MODEL_AGENT_MAIN_FALLBACK_MODELS:''},
   runtimeFactory:async()=>({systemPrompt:'受控传输实验',skillCount:0,hookSources:[],tools:[],hooks:async()=>({blocked:false,context:''}),close:async()=>{}}),
   onNotification:message=>notifications.push(message)});
  if(process.env.TASK_TREE_CTMS_HTTP_REPORT)await writeFile(process.env.TASK_TREE_CTMS_HTTP_REPORT,JSON.stringify({
   requests:requests.length,status:result.status,rounds:result.timing?.rounds?.length,
   recoverableErrors:notifications.filter(event=>event.method==='execution/continuing'&&event.params.reason==='tool-error-recovery').length,
   note:'真实HTTP传输及生产运行器，模型响应由固定规则生成；没有在线模型性能结论'}));
  assert.equal(result.status,'completed',result.error?.message);assert.equal(requests.length,2);
  assert.match(JSON.stringify(requests[1].messages),/evidence-prepared/);
  assert.equal(notifications.filter(event=>event.method==='execution/continuing'&&event.params.reason==='tool-error-recovery').length,0);
  assert.equal(await git('diff','--name-only','--diff-filter=U'),'');
  assert.equal(await readFile(path.join(cwd,'result.txt'),'utf8'),'user + worker\n');
 }finally{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
});
