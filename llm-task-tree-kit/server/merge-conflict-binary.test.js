import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,rm,chmod,lstat,symlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createMergeConflictSession} from './merge-conflict-session.js';
const exec=promisify(execFile);
async function fixture(t,{deleted=false,invalidUtf8=false}={}){
  const cwd=await mkdtemp(path.join(tmpdir(),'merge-binary-'));t.after(()=>rm(cwd,{recursive:true,force:true}));
  const file='evidence, capture\n.png',full=path.join(cwd,file);
  const git=async(...args)=>(await exec('git',args,{cwd})).stdout;
  const raw=async(...args)=>(await exec('git',args,{cwd,encoding:'buffer'})).stdout;
  const data=n=>Buffer.from(invalidUtf8?[0xff,0xfe,n]:[0x89,0x50,0,0x47,n]);
  await git('init','-q');await git('config','user.name','Fixture');await git('config','user.email','fixture@invalid');
  await writeFile(full,data(1));await writeFile(path.join(cwd,'other.txt'),'base\n');await git('add','.');await git('commit','-qm','base');const base=(await git('rev-parse','HEAD')).trim();
  if(deleted)await rm(full);else await writeFile(full,data(2));
  await writeFile(path.join(cwd,'other.txt'),'incoming\n');await git('add','-A');await git('commit','-qm','incoming');const incoming=(await git('rev-parse','HEAD')).trim();
  await git('switch','--detach',base);await writeFile(full,data(3));await chmod(full,0o755);await writeFile(path.join(cwd,'other.txt'),'current\n');await git('add','-A');await git('commit','-qm','current');
  await assert.rejects(git('cherry-pick',incoming));
  const session=await createMergeConflictSession({cwd,files:[file,'other.txt']});
  return {cwd,file,full,git,raw,session,data};
}
const take=(f,view,side='current')=>f.session.toolHandler('merge_conflict_take_file',{path:f.file,version:view.version,take:side,reason:'已核对三方；保留与当前交付配套的实际文件'});

test('unresolved binary metadata escalates to execution rather than declaring missing external input',async t=>{
 const f=await fixture(t);
 for(const file of [f.file,'other.txt'])await f.session.toolHandler('merge_conflict_read',{path:file});
 await assert.rejects(f.session.toolHandler('merge_conflict_blocked',{reason:'需要核对包内源码，当前只能读取二进制元数据'}),
  {code:'MERGE_CONFLICT_CAPABILITY_REQUIRED',workspacePath:f.cwd});
 assert.ok(await f.session.completionGuard(),'handoff retains the exact unresolved index');
});

test('binary file selection keeps exact Git blob and mode, stages only the named conflict',async t=>{
  const f=await fixture(t),view=await f.session.toolHandler('merge_conflict_read',{path:f.file});
  const schema=f.session.tools.find(x=>x.function.name==='merge_conflict_take_file')?.function.parameters;
  assert.ok(schema,'binary conflict must have an exact file-side capability');
  assert.deepEqual(schema.required,['path','version','take','reason']);assert.equal(view.binary,true);
  assert.equal(view.versions.current.mode,'100755');assert.equal(view.versions.current.bytes,f.data(3).length);
  const beforeOther=await f.git('ls-files','--stage','--','other.txt');
  const receipt=await take(f,view);assert.equal(receipt.staged,true);assert.equal(receipt.oid,view.versions.current.oid);
  assert.deepEqual(await readFile(f.full),f.data(3));assert.equal((await lstat(f.full)).mode&0o111,0o111);
  assert.deepEqual(await f.raw('show',':0:'+f.file),f.data(3));assert.equal(await f.git('ls-files','--stage','--','other.txt'),beforeOther);
  assert.deepEqual(receipt.remaining,['other.txt']);assert.ok(await f.session.completionGuard());
  assert.ok(await f.git('rev-parse','--verify','CHERRY_PICK_HEAD'),'host still owns continue');
});

test('modify-delete binary conflict keeps current bytes without fabricating missing incoming',async t=>{
  const f=await fixture(t,{deleted:true}),view=await f.session.toolHandler('merge_conflict_read',{path:f.file});
  assert.equal(view.versions.incoming.exists,false);
  await assert.rejects(take(f,view,'incoming'),/不存在|删除/);
  assert.equal((await take(f,view)).staged,true);assert.deepEqual(await readFile(f.full),f.data(3));
});

test('non-UTF8 binary without NUL is never decoded and can select incoming exact bytes',async t=>{
  const f=await fixture(t,{invalidUtf8:true}),view=await f.session.toolHandler('merge_conflict_read',{path:f.file});
  assert.equal(view.binary,true);assert.equal(view.versions.incoming.binary,true);
  await assert.rejects(f.session.toolHandler('merge_conflict_resolve',{path:f.file,content:'lossy'}),/二进制/);
  await assert.rejects(f.session.toolHandler('merge_conflict_replace',{path:f.file,oldText:'x',newText:'lossy'}),/二进制/);
  const hunks=await f.session.toolHandler('merge_conflict_read_hunks',{path:f.file});assert.equal(hunks.hunkUnavailable,true);assert.equal(hunks.binary,true);
  const receipt=await take(f,view,'incoming');assert.equal(receipt.staged,true);assert.deepEqual(await readFile(f.full),f.data(2));
  assert.deepEqual(await f.raw('show',':0:'+f.file),f.data(2));
});

test('exact file-side selection rejects stale working or index evidence before mutation',async t=>{
  const f=await fixture(t),view=await f.session.toolHandler('merge_conflict_read',{path:f.file});
  const edited=f.data(9);await writeFile(f.full,edited);await assert.rejects(take(f,view),/过期|变化/);
  assert.deepEqual(await readFile(f.full),edited);assert.match(await f.git('ls-files','--stage','--',f.file),/ 2\t/);
  const fresh=await f.session.toolHandler('merge_conflict_read',{path:f.file});
  await f.git('update-index','--force-remove','--',f.file);await assert.rejects(take(f,fresh),/过期|变化/);
  assert.deepEqual(await readFile(f.full),edited);
});

test('file selection requires complete three-way observation, reason and authorized ordinary path',async t=>{
  const f=await fixture(t);const partial=await f.session.toolHandler('merge_conflict_read',{path:f.file,side:'current'});
  await assert.rejects(take(f,partial),/三方|读取/);
  const full=await f.session.toolHandler('merge_conflict_read',{path:f.file});
  await assert.rejects(f.session.toolHandler('merge_conflict_take_file',{path:f.file,version:full.version,take:'current',reason:''}),/理由|reason/);
  await assert.rejects(f.session.toolHandler('merge_conflict_take_file',{path:'outside.png',version:full.version,take:'current',reason:'无授权'}),/冲突范围/);
  await rm(f.full);await symlink('other.txt',f.full);await assert.rejects(take(f,full),/符号链接/);
  assert.match(await readFile(path.join(f.cwd,'other.txt'),'utf8'),/current/);
});
