import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm,chmod} from 'node:fs/promises';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import path from 'node:path';
import os from 'node:os';
import {createReviewInputWatch} from './review-input-watch.js';
const run=promisify(execFile);
async function fixture(t){
 const root=await mkdtemp(path.join(os.tmpdir(),'review-ignored-prefix-'));
 t.after(()=>rm(root,{recursive:true,force:true}));await run('git',['init','-q',root]);
 await writeFile(path.join(root,'.gitignore'),'inputs/\n');
 for(const file of ['inputs/deep/data.txt','inputs/sibling/other.txt','inputs/中文/a[b].txt','inputs/deep/.runtime/cache.txt']){
  await mkdir(path.dirname(path.join(root,file)),{recursive:true});await writeFile(path.join(root,file),'original');
 }
 return root;
}
for(const late of [false,true])for(const mutation of ['unchanged','modify','delete'])test(`deep ignored file scope (${late?'reviewer':'host'}, ${mutation})`,async t=>{
 const root=await fixture(t),files=['inputs/deep/data.txt'];
 const input=await createReviewInputWatch({projectRoot:root,candidatePath:root,platform:'linux',...(!late?{dependencyScope:{complete:true,files}}:{})});
 t.after(()=>input.close());
 if(mutation==='modify')await writeFile(path.join(root,files[0]),'changed');
 if(mutation==='delete')await rm(path.join(root,files[0]));
 const options=late?{dependencyScope:{complete:true,files}}:undefined;
 if(mutation==='unchanged')await input.validate(options);
 else await assert.rejects(input.validate(options),{code:'REVIEW_INPUT_CHANGED',file:files[0]});
});
for(const late of [false,true])test(`deep ignored directory excludes siblings and caches, detects new descendants (${late?'reviewer':'host'})`,async t=>{
 const root=await fixture(t),files=['inputs/deep'];
 const input=await createReviewInputWatch({projectRoot:root,candidatePath:root,platform:'linux',...(!late?{dependencyScope:{complete:true,files}}:{})});t.after(()=>input.close());
 const options=late?{dependencyScope:{complete:true,files}}:undefined;
 await input.validate(options);
 await writeFile(path.join(root,'inputs/sibling/other.txt'),'unrelated');
 await writeFile(path.join(root,'inputs/deep/.runtime/cache.txt'),'cache changed');
 await input.validate(options);
 await writeFile(path.join(root,'inputs/deep/new.txt'),'new business input');
 await assert.rejects(input.validate(options),{code:'REVIEW_INPUT_CHANGED',file:'inputs/deep/new.txt'});
});
test('observed deep ignored directory retains its boundary when final scope excludes it',async t=>{
 const root=await fixture(t);
 const input=await createReviewInputWatch({projectRoot:root,candidatePath:root,platform:'linux'});t.after(()=>input.close());
 await input.observe({method:'tool/started',params:{toolName:'read_file',arguments:{path:'inputs/deep'}}});
 await input.validate({dependencyScope:{complete:true,files:['unrelated.txt']}});
 await writeFile(path.join(root,'inputs/deep/data.txt'),'changed');
 await assert.rejects(input.validate({dependencyScope:{complete:true,files:['unrelated.txt']}}),{code:'REVIEW_INPUT_CHANGED',file:'inputs/deep/data.txt'});
});
test('Git patterns preserve exact matching inside ignored parents',async t=>{
 const root=await fixture(t);
 const input=await createReviewInputWatch({projectRoot:root,candidatePath:root,platform:'linux',dependencyScope:{complete:true,files:['inputs/deep/*.txt']}});t.after(()=>input.close());
 await input.validate();await writeFile(path.join(root,'inputs/sibling/other.txt'),'unrelated');await input.validate();
 await writeFile(path.join(root,'inputs/deep/data.txt'),'changed');await assert.rejects(input.validate(),{code:'REVIEW_INPUT_CHANGED',file:'inputs/deep/data.txt'});
});
test('literal Chinese and bracket filenames remain literal for reviewer scopes',async t=>{
 const root=await fixture(t);
 const input=await createReviewInputWatch({projectRoot:root,candidatePath:root,platform:'linux'});t.after(()=>input.close());
 // The public reviewer contract excludes glob punctuation; an observed read
 // still protects literal filesystem names containing those characters.
 await input.observe({method:'tool/started',params:{toolName:'read_file',arguments:{path:'inputs/中文'}}});
 await input.validate();await writeFile(path.join(root,'inputs/中文/a[b].txt'),'changed');
 await assert.rejects(input.validate(),{code:'REVIEW_INPUT_CHANGED',file:'inputs/中文/a[b].txt'});
});
test('scoped ignored directories keep the pruned traversal and do not flatten caches through Git',async t=>{
 const root=await fixture(t),bin=path.join(root,'.task-tree-probe-bin');await mkdir(bin);
 const wrapper=path.join(bin,'git');await writeFile(wrapper,'#!'+process.execPath+'\n'+String.raw`
const {spawnSync}=require('node:child_process');const args=process.argv.slice(2);
if(args.includes('ls-files')&&args.includes('--ignored')&&!args.includes('--directory')){
 process.stderr.write('UNPRUNED_IGNORED_DIRECTORY_WALK');process.exit(91);
}
const r=spawnSync('/usr/bin/git',args,{stdio:'inherit'});process.exit(r.status??1);
`);await chmod(wrapper,0o755);
 const previous=process.env.PATH;process.env.PATH=bin+path.delimiter+previous;t.after(()=>process.env.PATH=previous);
 const input=await createReviewInputWatch({projectRoot:root,candidatePath:root,platform:'linux',dependencyScope:{complete:true,files:['inputs/deep']}});t.after(()=>input.close());
 await input.validate();await writeFile(path.join(root,'inputs/deep/data.txt'),'changed');await assert.rejects(input.validate(),{code:'REVIEW_INPUT_CHANGED'});
});
test('mixed literal and wildcard scopes preserve both boundaries',async t=>{
 const root=await fixture(t);
 const input=await createReviewInputWatch({projectRoot:root,candidatePath:root,platform:'linux',dependencyScope:{complete:true,files:['./inputs/deep/data.txt','inputs/中文/*.txt']}});t.after(()=>input.close());
 await input.validate();await writeFile(path.join(root,'inputs/sibling/other.txt'),'unrelated');await input.validate();
 await writeFile(path.join(root,'inputs/中文/a[b].txt'),'changed');await assert.rejects(input.validate(),{code:'REVIEW_INPUT_CHANGED',file:'inputs/中文/a[b].txt'});
});
test('a genuine Git inventory error still rejects instead of returning an empty input set',async t=>{
 const root=await fixture(t),bin=path.join(root,'.task-tree-error-bin');await mkdir(bin);
 const wrapper=path.join(bin,'git');await writeFile(wrapper,'#!'+process.execPath+'\n'+String.raw`
const {spawnSync}=require('node:child_process');const args=process.argv.slice(2);
if(args.includes('ls-files')&&args.includes('--cached')&&args.includes('inputs/deep/data.txt')){
 process.stderr.write('REAL_INVENTORY_FAILURE');process.exit(92);
}
const r=spawnSync('/usr/bin/git',args,{stdio:'inherit'});process.exit(r.status??1);
`);await chmod(wrapper,0o755);
 const previous=process.env.PATH;process.env.PATH=bin+path.delimiter+previous;t.after(()=>process.env.PATH=previous);
 const input=await createReviewInputWatch({projectRoot:root,candidatePath:root,platform:'linux',dependencyScope:{complete:true,files:['inputs/deep/data.txt']}});t.after(()=>input.close());
 await assert.rejects(input.validate(),/REAL_INVENTORY_FAILURE/);
});
test('cancelled scoped inventory does not report a successful validation',async t=>{
 const root=await fixture(t),controller=new AbortController();
 const input=await createReviewInputWatch({projectRoot:root,candidatePath:root,platform:'linux',signal:controller.signal,dependencyScope:{complete:true,files:['inputs/deep']}});t.after(()=>input.close());
 controller.abort(new Error('cancel inventory'));
 await assert.rejects(input.validate(),/cancel inventory/);
});
