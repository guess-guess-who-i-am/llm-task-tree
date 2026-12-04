import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, utimes, mkdir } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import os from 'node:os';
import path from 'node:path';
import { createReviewInputWatch,validateReviewDependencyScope } from './review-input-watch.js';

const run = promisify(execFile);

for(const declared of [true,false])test(`Git-ignored existing input is not absence (declared=${declared})`,async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'review-ignored-input-'));
  t.after(()=>rm(root,{recursive:true,force:true}));await run('git',['init','-q',root]);
  await writeFile(path.join(root,'.gitignore'),'package.tar.gz\n');
  await writeFile(path.join(root,'package.tar.gz'),'immutable archive');
  const input=await createReviewInputWatch({projectRoot:root,candidatePath:root,platform:'linux',...(declared?{files:['package.tar.gz']}:{})});
  t.after(()=>input.close());
  if(!declared)await input.observe({method:'tool/started',params:{toolName:'read_file',arguments:{path:'package.tar.gz'}}});
  await input.validate();
  await writeFile(path.join(root,'package.tar.gz'),'real input change');
  await assert.rejects(input.validate(),{code:'REVIEW_INPUT_CHANGED',file:'package.tar.gz'});
});

test('explicit input watching remains available outside Git projects',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'review-no-git-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  await writeFile(path.join(root,'input.txt'),'before');
  const input=await createReviewInputWatch({projectRoot:root,candidatePath:root,files:['input.txt'],platform:'linux'});
  t.after(()=>input.close());
  await input.validate();
  await writeFile(path.join(root,'input.txt'),'changed');
  await assert.rejects(input.validate(),{code:'REVIEW_INPUT_CHANGED',file:'input.txt'});
});

test('attempted directory reads do not crash validation or lose descendant protection',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'review-directory-read-'));
  t.after(()=>rm(root,{recursive:true,force:true}));await run('git',['init','-q',root]);
  await mkdir(path.join(root,'inputs'));await writeFile(path.join(root,'inputs/facts.txt'),'before');
  const input=await createReviewInputWatch({projectRoot:root,candidatePath:root,platform:'linux'});t.after(()=>input.close());
  await input.observe({method:'tool/started',params:{toolName:'read_file',arguments:{path:'inputs'}}});
  const narrowed={dependencyScope:{complete:true,files:['other.txt']}};
  await input.validate(narrowed);
  await writeFile(path.join(root,'inputs/facts.txt'),'changed');
  await assert.rejects(input.validate(narrowed),{code:'REVIEW_INPUT_CHANGED',file:'inputs/facts.txt'});
});

test('large declared review scopes are chunked before Git inventory', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'review-large-scope-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await run('git', ['init', '-q', root]);
  const scope = Array.from({ length: 5000 }, (_, index) => `bulk/segment-${String(index % 80).padStart(3, '0')}/input-${String(index).padStart(5, '0')}-${'x'.repeat(200)}.txt`);
  assert.ok(Buffer.byteLength(scope.join('\0')) > 1024 * 1024);
  for (const file of [scope[0], scope.at(-1)]) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), 'tracked input');
  }
  const input = await createReviewInputWatch({
    projectRoot: root,
    candidatePath: root,
    platform: 'linux',
    dependencyScope: { complete: true, files: scope }
  });
  t.after(() => input.close());
  await input.validate();
  await writeFile(path.join(root, scope.at(-1)), 'last-batch input changed');
  await assert.rejects(input.validate(), { code: 'REVIEW_INPUT_CHANGED' });
});

test('directory reads outside a predeclared shell scope have a complete observed baseline',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'review-directory-extra-read-'));
  t.after(()=>rm(root,{recursive:true,force:true}));await run('git',['init','-q',root]);
  await mkdir(path.join(root,'inputs'));await writeFile(path.join(root,'inputs/facts.txt'),'before');
  const input=await createReviewInputWatch({projectRoot:root,candidatePath:root,platform:'linux',
    dependencyScope:{complete:true,files:['owned.txt']}});t.after(()=>input.close());
  await input.observe({method:'tool/started',params:{toolName:'read_file',arguments:{path:'inputs'}}});
  await input.validate();
  await writeFile(path.join(root,'inputs/facts.txt'),'changed');
  await assert.rejects(input.validate(),{code:'REVIEW_INPUT_CHANGED',file:'inputs/facts.txt'});
});

for(const mutation of ['file-to-directory','directory-to-file','directory-delete','directory-add-child'])test(`observed input type/inventory change is an invalidation, not EISDIR (${mutation})`,async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'review-type-change-'));
  t.after(()=>rm(root,{recursive:true,force:true}));await run('git',['init','-q',root]);
  const target=path.join(root,'input');
  if(mutation==='file-to-directory')await writeFile(target,'before');else await mkdir(target);
  const input=await createReviewInputWatch({projectRoot:root,candidatePath:root,platform:'linux'});t.after(()=>input.close());
  await input.observe({method:'tool/started',params:{toolName:'read_file',arguments:{path:'input'}}});
  const options={dependencyScope:{complete:true,files:['other.txt']}};
  await input.validate(options);
  if(mutation==='file-to-directory'){await rm(target);await mkdir(target);}
  if(mutation==='directory-to-file'){await rm(target,{recursive:true});await writeFile(target,'new file');}
  if(mutation==='directory-delete')await rm(target,{recursive:true});
  if(mutation==='directory-add-child')await writeFile(path.join(target,'new.txt'),'new');
  await assert.rejects(input.validate(options),error=>error.code==='REVIEW_INPUT_CHANGED');
});

for(const mode of ['observed','changed-again','unshown','incomplete-snapshot'])test(`version-bound delta receipts preserve the conservative boundary (${mode})`,async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'review-version-bound-'));
  const candidate=await mkdtemp(path.join(os.tmpdir(),'review-version-candidate-'));
  t.after(()=>rm(root,{recursive:true,force:true}));t.after(()=>rm(candidate,{recursive:true,force:true}));
  await run('git',['init','-q',root]);
  await writeFile(path.join(root,'input.txt'),'old');await writeFile(path.join(candidate,'input.txt'),'old');
  const input=await createReviewInputWatch({projectRoot:root,candidatePath:candidate,platform:'linux'});t.after(()=>input.close());
  await input.observe({method:'tool/started',params:{toolName:'exec_command'}});
  if(mode==='observed')await input.observe({method:'tool/started',params:{toolName:'read_file',arguments:{path:'input.txt'}}});
  await writeFile(path.join(root,'input.txt'),mode==='incomplete-snapshot'?'x'.repeat(1024*1024+1):'new');
  const basis=await input.inspect();await input.snapshotDelta(basis);
  if(mode==='changed-again')await writeFile(path.join(root,'input.txt'),'newer');
  const accepted=await input.confirmUnrelated([{file:mode==='unshown'?'not-shown.txt':'input.txt',reason:'asserted unrelated'}],basis);
  assert.deepEqual(accepted,[]);
  await assert.rejects(input.validate(),{code:'REVIEW_INPUT_CHANGED',file:'input.txt'});
});

for(const mutation of ['add','delete'])test(`exact irrelevant input versions support ${mutation} without hiding future changes`,async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'review-delta-kind-'));
  const candidate=await mkdtemp(path.join(os.tmpdir(),'review-delta-kind-candidate-'));
  t.after(()=>rm(root,{recursive:true,force:true}));t.after(()=>rm(candidate,{recursive:true,force:true}));
  await run('git',['init','-q',root]);
  if(mutation==='delete')for(const dir of [root,candidate])await writeFile(path.join(dir,'sibling.txt'),'old');
  const input=await createReviewInputWatch({projectRoot:root,candidatePath:candidate,platform:'linux'});t.after(()=>input.close());
  await input.observe({method:'tool/started',params:{toolName:'exec_command'}});
  if(mutation==='delete')await rm(path.join(root,'sibling.txt'));else await writeFile(path.join(root,'sibling.txt'),'new');
  const basis=await input.inspect(),packet=await input.snapshotDelta(basis);
  assert.equal(packet.changes[0][mutation==='add'?'before':'after'].kind,'absent');
  assert.deepEqual(await input.confirmUnrelated([{file:'sibling.txt',reason:'independent task'}],basis),['sibling.txt']);
  await input.validate();
  await writeFile(path.join(root,'sibling.txt'),'changed after confirmation');
  await assert.rejects(input.validate(),{code:'REVIEW_INPUT_CHANGED',file:'sibling.txt'});
});

test('unknown shell changes can be clarified in the current review before invalidating it',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'review-clarify-'));
  t.after(()=>rm(root,{recursive:true,force:true}));await run('git',['init','-q',root]);
  await writeFile(path.join(root,'facts.txt'),'verified facts');
  const input=await createReviewInputWatch({projectRoot:root,candidatePath:root,platform:'linux'});
  t.after(()=>input.close());
  await input.observe({method:'tool/started',params:{toolName:'exec_command',arguments:{cmd:'verify'}}});
  await writeFile(path.join(root,'sibling.txt'),'another task');
  const delta=await input.inspect();
  assert.equal(delta.strategy,'conservative-project-content');
  assert.deepEqual(delta.changedFiles,['sibling.txt']);
  assert.equal(input.signal.aborted,false,'a possible dependency is not yet a cancelled review');
  const scope={complete:true,files:['facts.txt']};
  await input.validate({dependencyScope:scope});
  await writeFile(path.join(root,'facts.txt'),'actual dependency changed');
  await assert.rejects(input.validate({dependencyScope:scope}),{code:'REVIEW_INPUT_CHANGED',file:'facts.txt'});
});

test('dependency receipts accept literal paths only and require an explicit complete inventory',()=>{
  assert.deepEqual(validateReviewDependencyScope({complete:true,files:['./src/auth/','src/./auth','src\\auth','docs/report.md']}),['src/auth','docs/report.md']);
  for(const scope of [undefined,{files:['src']},{complete:false,files:['src']},
    ...['.','../outside','/absolute','C:\\outside',':(glob)src/**','src/**','src/[a]','src//auth'].map(file=>({complete:true,files:[file]})),
    {complete:true,files:[]},{complete:true,files:'src'}])assert.throws(()=>validateReviewDependencyScope(scope),TypeError);
});

test('late explicit reads retain the original baseline rather than a newer live version',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'review-late-read-'));
  t.after(()=>rm(root,{recursive:true,force:true}));await run('git',['init','-q',root]);
  await writeFile(path.join(root,'source.txt'),'before');
  const input=await createReviewInputWatch({projectRoot:root,candidatePath:root,platform:'linux'});t.after(()=>input.close());
  await writeFile(path.join(root,'source.txt'),'changed before first read');
  await input.observe({method:'tool/started',params:{toolName:'read_file',arguments:{path:'source.txt'}}});
  await assert.rejects(input.validate({dependencyScope:{complete:true,files:['other.txt']}}),{code:'REVIEW_INPUT_CHANGED',file:'source.txt'});
});

test('a file created before its first explicit read is compared with its initial absence',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'review-late-created-'));
  t.after(()=>rm(root,{recursive:true,force:true}));await run('git',['init','-q',root]);
  const input=await createReviewInputWatch({projectRoot:root,candidatePath:root,platform:'linux'});t.after(()=>input.close());
  await writeFile(path.join(root,'new-source.txt'),'created during review');
  await input.observe({method:'tool/started',params:{toolName:'read_file',arguments:{path:'new-source.txt'}}});
  await assert.rejects(input.validate({dependencyScope:{complete:true,files:['other.txt']}}),{code:'REVIEW_INPUT_CHANGED',file:'new-source.txt'});
});

test('asynchronous watcher exhaustion never terminates the IDE process', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'watch-error-'));
  try {
    await writeFile(path.join(root, 'source.txt'), 'before');
    const script = `import fs from 'node:fs';import {syncBuiltinESMExports} from 'node:module';import {EventEmitter} from 'node:events';
      fs.watch=()=>{const emitter=new EventEmitter();emitter.close=()=>{};setImmediate(()=>emitter.emit('error',Object.assign(new Error('watch limit'),{code:'ENOSPC'})));return emitter;};syncBuiltinESMExports();
      const {createReviewInputWatch}=await import(${JSON.stringify(new URL('./review-input-watch.js', import.meta.url).href)});
      const input=await createReviewInputWatch({projectRoot:process.argv[1],candidatePath:process.argv[1],files:['source.txt'],platform:'darwin'});
      await new Promise(resolve=>setTimeout(resolve,30));try{await input.validate()}catch(e){if(e.code!=='REVIEW_INPUT_CHANGED')throw e;}finally{input.close()}console.log('survived');`;
    const result = await run(process.execPath, ['--input-type=module', '-e', script, root]);
    assert.match(result.stdout, /survived/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('Linux uses bounded inventory validation and still invalidates shell dependencies', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'watch-linux-'));
  let input;
  try {
    await run('git', ['init', '-q', root]);
    await writeFile(path.join(root, 'source.txt'), 'before');
    input = await createReviewInputWatch({ projectRoot: root, candidatePath: root, platform: 'linux' });
    await input.observe({ method: 'tool/started', params: { toolName: 'exec_command', arguments: { cmd: 'test' } } });
    await input.validate();
    await writeFile(path.join(root, 'source.txt'), 'changed');
    await assert.rejects(input.validate(), { code: 'REVIEW_INPUT_CHANGED' });
  } finally { input?.close(); await rm(root, { recursive: true, force: true }); }
});

test('final dependency receipt narrows unknown shell inputs but never excludes owned files or actual reads',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'review-final-scope-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  await run('git',['init','-q',root]);
  for(const f of ['owned.txt','source.txt','read.txt','sibling.txt'])await writeFile(path.join(root,f),'before');
  const input=await createReviewInputWatch({projectRoot:root,candidatePath:root,platform:'linux',files:['owned.txt']});
  t.after(()=>input.close());
  await input.observe({method:'tool/started',params:{toolName:'exec_command',arguments:{cmd:'verify source.txt'}}});
  await input.observe({method:'tool/started',params:{toolName:'read_file',arguments:{path:'read.txt'}}});
  await writeFile(path.join(root,'sibling.txt'),'unrelated edit');
  const scope={complete:true,files:['source.txt']};
  await input.validate({dependencyScope:scope});
  await writeFile(path.join(root,'owned.txt'),'owned changed');
  await assert.rejects(input.validate({dependencyScope:scope}),{code:'REVIEW_INPUT_CHANGED',file:'owned.txt'});
});

test('final dependency receipt protects added and deleted files, and absent receipt stays conservative',async t=>{
  for(const mutation of ['add','delete','read','unknown']){
    const root=await mkdtemp(path.join(os.tmpdir(),'review-final-scope-change-'));
    t.after(()=>rm(root,{recursive:true,force:true}));await run('git',['init','-q',root]);
    await mkdir(path.join(root,'inputs'));await writeFile(path.join(root,'inputs/old.txt'),'before');
    await writeFile(path.join(root,'read.txt'),'before');
    const input=await createReviewInputWatch({projectRoot:root,candidatePath:root,platform:'linux'});t.after(()=>input.close());
    await input.observe({method:'tool/started',params:{toolName:'exec_command',arguments:{cmd:'verify'}}});
    await input.observe({method:'tool/started',params:{toolName:'read_file',arguments:{path:'read.txt'}}});
    if(mutation==='add')await writeFile(path.join(root,'inputs/new.txt'),'new');
    if(mutation==='delete')await rm(path.join(root,'inputs/old.txt'));
    if(mutation==='read')await writeFile(path.join(root,'read.txt'),'changed');
    if(mutation==='unknown')await writeFile(path.join(root,'unrelated.txt'),'unknown dependency');
    await assert.rejects(input.validate(mutation==='unknown'?{}:{dependencyScope:{complete:true,files:['inputs']}}),{code:'REVIEW_INPUT_CHANGED'});
  }
});

test('shell validation compares content, not timestamps or Git staging', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'watch-content-'));
  t.after(() => rm(root, {recursive:true,force:true}));
  await run('git', ['init', '-q', root]);
  await writeFile(path.join(root, 'source.txt'), 'same bytes');
  const input = await createReviewInputWatch({projectRoot:root,candidatePath:root,platform:'linux'});
  t.after(() => input.close());
  await input.observe({method:'tool/started',params:{toolName:'exec_command',arguments:{cmd:'test'}}});
  await utimes(path.join(root, 'source.txt'), new Date(0), new Date(0));
  await run('git', ['-C',root,'add','source.txt']);
  await input.validate();
});

test('a complete declared dependency boundary excludes unrelated work but retains actual reads', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'watch-scope-'));
  t.after(() => rm(root, {recursive:true,force:true}));
  await run('git', ['init', '-q', root]);
  for (const file of ['output.txt','dependency.txt','other-task.txt']) await writeFile(path.join(root,file),'before');
  const input = await createReviewInputWatch({projectRoot:root,candidatePath:root,platform:'linux',
    dependencyScope:{complete:true,files:['output.txt','dependency.txt']}});
  t.after(() => input.close());
  await input.observe({method:'tool/started',params:{toolName:'exec_command',arguments:{cmd:'test'}}});
  await writeFile(path.join(root,'other-task.txt'),'unrelated task changed');
  await input.validate();
  await writeFile(path.join(root,'dependency.txt'),'real dependency changed');
  await assert.rejects(input.validate(),{code:'REVIEW_INPUT_CHANGED',file:'dependency.txt'});
});

test('explicit read outside declared shell dependencies remains protected', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'watch-extra-read-'));
  t.after(() => rm(root, {recursive:true,force:true}));
  await run('git', ['init', '-q', root]);
  await writeFile(path.join(root,'extra.txt'),'before');
  const input = await createReviewInputWatch({projectRoot:root,candidatePath:root,platform:'linux',
    dependencyScope:{complete:true,files:['declared.txt']}});
  t.after(() => input.close());
  await input.observe({method:'tool/started',params:{toolName:'read_file',arguments:{path:'extra.txt'}}});
  await writeFile(path.join(root,'extra.txt'),'changed');
  await assert.rejects(input.validate(),{code:'REVIEW_INPUT_CHANGED',file:'extra.txt'});
});

test('an incomplete scope never narrows unknown shell dependencies', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'watch-unknown-'));
  t.after(() => rm(root, {recursive:true,force:true}));
  await run('git', ['init', '-q', root]);
  await writeFile(path.join(root,'unknown.txt'),'before');
  const input = await createReviewInputWatch({projectRoot:root,candidatePath:root,platform:'linux',
    dependencyScope:{files:[]}});
  t.after(() => input.close());
  await input.observe({method:'tool/started',params:{toolName:'exec_command',arguments:{cmd:'test'}}});
  await writeFile(path.join(root,'unknown.txt'),'changed');
  await assert.rejects(input.validate(),{code:'REVIEW_INPUT_CHANGED'});
});

test('declared Git pathspecs detect new/deleted dependencies without watching sibling tasks', async t => {
  for (const mutation of ['add','delete']) {
    const root = await mkdtemp(path.join(os.tmpdir(), 'watch-scope-inventory-'));
    t.after(() => rm(root, {recursive:true,force:true}));
    await run('git',['init','-q',root]);
    await mkdir(path.join(root,'owned'));
    await writeFile(path.join(root,'owned','old.txt'),'before');
    const input=await createReviewInputWatch({projectRoot:root,candidatePath:root,platform:'linux',
      dependencyScope:{complete:true,files:['owned/**']}});
    t.after(()=>input.close());
    await writeFile(path.join(root,'sibling.txt'),'unrelated');
    await input.validate();
    if (mutation==='add') await writeFile(path.join(root,'owned','new.txt'),'new');
    else await rm(path.join(root,'owned','old.txt'));
    await assert.rejects(input.validate(),{code:'REVIEW_INPUT_CHANGED',file:`owned/${mutation==='add'?'new':'old'}.txt`});
  }
});
