import test from 'node:test';
import assert from 'node:assert/strict';
import {chmod,mkdir,mkdtemp,readFile,rm,symlink,writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {createCommandSessions} from './command-sessions.js';
import {createCodexPortableTools} from './codex-portable-tools.js';
import {CODEX_PUBLIC_PROMPT,CODEX_PROMPT_SOURCE} from './codex-public-prompt.js';
import {codexExecutable} from './global-mcp.js';
import {createAgentRuntime} from './agent-runtime.js';
import {isCompletionReviewReadTool} from './completion-review-readonly.js';
import {CODEX_PORTABLE_TOOLS} from './codex-portable-tools.js';

async function fixture(t){
  const cwd=await mkdtemp(path.join(os.tmpdir(),'codex-portable-'));
  const commands=createCommandSessions({cwd,env:process.env});
  const portable=createCodexPortableTools({cwd,commands,codexExecutable:codexExecutable(process.env)});
  t.after(async()=>{commands.close();await rm(cwd,{recursive:true,force:true});});
  return {cwd,commands,portable};
}
test('public prompt preserves the pinned gpt-6.1-sol template and Apache license',async()=>{
  assert.equal(createHash('sha256').update(CODEX_PUBLIC_PROMPT).digest('hex'),CODEX_PROMPT_SOURCE.sha256);
  assert.equal(CODEX_PROMPT_SOURCE.sha256,'e1bdd4f8f0df4b20f4a0ffc8a861ce819df45325d8cecdfb92e80379cf8d142e');
  assert.equal(Buffer.byteLength(CODEX_PUBLIC_PROMPT),21779);
  assert.match(CODEX_PUBLIC_PROMPT,/You are Codex, an agent based on GPT-6/);
  assert.match(await readFile(new URL('./vendor/codex/LICENSE',import.meta.url),'utf8'),/Apache License/);
  assert.match(await readFile(new URL('./vendor/codex/NOTICE',import.meta.url),'utf8'),/OpenAI Codex/);
});
test('native patch adds, updates, moves and deletes with host readback, preserving literal shell syntax',async t=>{
  const {cwd,portable}=await fixture(t);
  let r=await portable.call('apply_patch',{patch:'*** Begin Patch\n*** Add File: 中文 文档.txt\n+$(touch SHOULD_NOT_EXIST) `echo injected`\n+第二行\n*** End Patch'});
  assert.equal(r.ok,true,JSON.stringify(r));assert.equal(r.running,false);
  assert.equal(r.implementation,'codex-standalone-apply-patch');
  assert.equal(await readFile(path.join(cwd,'中文 文档.txt'),'utf8'),'$(touch SHOULD_NOT_EXIST) `echo injected`\n第二行\n');
  await assert.rejects(readFile(path.join(cwd,'SHOULD_NOT_EXIST')),error=>error.code==='ENOENT');
  assert.equal(r.changes[0].verified,true);assert.equal(r.changes[0].sha256,createHash('sha256').update(await readFile(r.changes[0].path)).digest('hex'));
  r=await portable.call('apply_patch',{patch:'*** Begin Patch\n*** Update File: 中文 文档.txt\n*** Move to: moved.txt\n@@\n-第二行\n+新的第二行\n*** End Patch'});
  assert.equal(r.ok,true,JSON.stringify(r));assert.match(await readFile(path.join(cwd,'moved.txt'),'utf8'),/新的第二行/);
  await assert.rejects(readFile(path.join(cwd,'中文 文档.txt')),error=>error.code==='ENOENT');
  r=await portable.call('apply_patch',{patch:'*** Begin Patch\n*** Delete File: moved.txt\n*** End Patch'});
  assert.equal(r.ok,true);assert.deepEqual(r.changes,[{path:path.join(cwd,'moved.txt'),action:'delete',verified:true}]);
});
test('native patch rejects invalid contexts without claiming a write',async t=>{
  const {cwd,portable}=await fixture(t);await writeFile(path.join(cwd,'a.txt'),'original\n');
  const r=await portable.call('apply_patch',{patch:'*** Begin Patch\n*** Update File: a.txt\n@@\n-missing\n+bad\n*** End Patch'});
  assert.equal(r.ok,false);assert.notEqual(r.exitCode,0);assert.equal(r.changes.length,0);
  assert.equal(await readFile(path.join(cwd,'a.txt'),'utf8'),'original\n');assert.ok(r.stderr);
});
test('npm launcher preserves native patch dispatch and streams a patch larger than argv limits',async t=>{
  const {cwd,commands}=await fixture(t);
  const root=path.join(cwd,'node_modules','@openai','codex');
  await mkdir(path.join(root,'bin'),{recursive:true});
  await writeFile(path.join(root,'package.json'),JSON.stringify({name:'@openai/codex',version:'0.166.0',type:'module'}));
  const target={darwin:{arm64:'aarch64-apple-darwin',x64:'x86_64-apple-darwin'},linux:{arm64:'aarch64-unknown-linux-musl',x64:'x86_64-unknown-linux-musl'}}[process.platform]?.[process.arch];
  assert.ok(target,'Fixture needs a supported Unix Codex platform');
  const platformPackage=path.join(cwd,'node_modules','@openai',`codex-${process.platform}-${process.arch}`);
  await mkdir(platformPackage,{recursive:true});
  await writeFile(path.join(platformPackage,'package.json'),JSON.stringify({name:`@openai/codex-${process.platform}-${process.arch}`,version:'0.166.0'}));
  const native=path.join(platformPackage,'vendor',target,'bin','codex');
  await mkdir(path.dirname(native),{recursive:true});await symlink(codexExecutable(process.env),native);
  const launcher=path.join(root,'bin','codex.js');
  await writeFile(launcher,`#!${process.execPath}\nimport {spawnSync} from 'node:child_process';\nconst r=spawnSync(${JSON.stringify(native)},process.argv.slice(2),{stdio:'inherit'});process.exit(r.status??1);\n`);
  await chmod(launcher,0o755);
  const portable=createCodexPortableTools({cwd,commands,codexExecutable:launcher});
  const content='x'.repeat(300_000);
  const r=await portable.call('apply_patch',{patch:'*** Begin Patch\n*** Add File: npm-native.txt\n+'+content+'\n*** End Patch'});
  assert.equal(r.ok,true,JSON.stringify(r));assert.equal(r.running,false);
  assert.equal(await readFile(path.join(cwd,'npm-native.txt'),'utf8'),content+'\n');
  assert.equal(r.changes[0].verified,true);
});
test('write_stdin resumes existing sessions, returns final status, and cannot cross runtime boundaries',async t=>{
  const {commands,portable}=await fixture(t);
  const {portable:other}=await fixture(t);
  const q=await commands.start('cat',{keepStdinOpen:true,yieldMs:0});assert.equal(q.running,true);
  await assert.rejects(other.call('write_stdin',{session_id:q.sessionId,chars:'forbidden'}),/sessionId/);
  const written=await portable.call('write_stdin',{session_id:q.sessionId,chars:'你好\n',yield_time_ms:20});assert.equal(written.running,true);
  const final=await commands.control({sessionId:q.sessionId,action:'write',endStdin:true});
  assert.equal(final.exitCode,0);assert.equal(written.stdout+final.stdout,'你好\n');
  assert.equal((await portable.call('write_stdin',{session_id:q.sessionId,yield_time_ms:0})).running,false);
});
test('plan statuses obey the native contract and plans do not leak to sibling runtimes',async t=>{
  const {portable}=await fixture(t);const {portable:other}=await fixture(t);
  const p=[{step:'实现',status:'in_progress'},{step:'验证',status:'pending'}];
  const r=await portable.call('update_plan',{plan:p});assert.deepEqual(r.plan,p);p[0].step='mutated';assert.equal(r.plan[0].step,'实现');
  await assert.rejects(portable.call('update_plan',{plan:[{step:'1',status:'in_progress'},{step:'2',status:'in_progress'}]}),/At most one/);
  await assert.rejects(portable.call('update_plan',{plan:[{step:'1',status:'done'}]}),/必须选自/);
  assert.deepEqual((await other.call('update_plan',{plan:[]})).plan,[]);
});
test('new standalone patch and stdin capabilities remain excluded from read-only completion review',()=>{
  for(const tool of CODEX_PORTABLE_TOOLS)assert.equal(isCompletionReviewReadTool(tool),false);
});
test('host-owned standalone program support cannot bypass a sandbox spawn factory',async t=>{
  const cwd=await mkdtemp(path.join(os.tmpdir(),'codex-patch-sandbox-'));let spawned=false;
  const commands=createCommandSessions({cwd,env:process.env,spawnCommand:()=>{spawned=true;throw Error('unexpected spawn');}});
  t.after(async()=>{commands.close();await rm(cwd,{recursive:true,force:true});});
  const portable=createCodexPortableTools({cwd,commands,codexExecutable:codexExecutable(process.env)});
  await assert.rejects(portable.call('apply_patch',{patch:'*** Begin Patch\n*** Add File: forbidden\n+bad\n*** End Patch'}),/sandbox/);
  assert.equal(spawned,false);await assert.rejects(readFile(path.join(cwd,'forbidden')),e=>e.code==='ENOENT');
});
test('runtime injects exact public prompt once, registers working tools, and retains its IDE backend',async t=>{
  const {cwd}=await fixture(t);
  const r=await createAgentRuntime({cwd,homeDir:cwd,codexHome:path.join(cwd,'.codex'),treeBridgeFactory:async()=>({tools:[],instructions:'',close:async()=>{}})});
  t.after(()=>r.close());
  assert.ok(r.systemPrompt.startsWith(CODEX_PUBLIC_PROMPT+'\n\n'));
  assert.equal(r.systemPrompt.split(CODEX_PUBLIC_PROMPT).length,2);
  assert.match(r.systemPrompt,/这里没有 functions.exec 工具/);
  for(const name of ['apply_patch','update_plan','write_stdin','exec_command','view_image','mcp_call_tool'])assert.ok(r.tools.some(t=>t.function.name===name));
  assert.ok(!r.tools.some(t=>t.function.name==='open_in_codex'));
  assert.equal((await r.call('update_plan',{plan:[]})).ok,true);
  const out=await r.call('apply_patch',{patch:'*** Begin Patch\n*** Add File: runtime.txt\n+OK\n*** End Patch'});
  assert.equal(out.ok,true);assert.equal(await readFile(path.join(cwd,'runtime.txt'),'utf8'),'OK\n');
  const status=await r.call('global_config_status',{});
  assert.equal(status.builtinPrompt.host,'existing-ide-engine');assert.equal(status.desktopTools.status,'not-included');
});
