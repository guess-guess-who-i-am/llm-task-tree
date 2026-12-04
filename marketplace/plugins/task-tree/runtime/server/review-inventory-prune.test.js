import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm,chmod} from 'node:fs/promises';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import path from 'node:path';
import os from 'node:os';
import {createReviewInputWatch} from './review-input-watch.js';
const run=promisify(execFile);
test('ignored parent inventory prunes nested IDE reserves before walking, while retaining real ignored inputs',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'review-prune-'));t.after(()=>rm(root,{recursive:true,force:true}));
 await run('/usr/bin/git',['init','-q',root]);
 await writeFile(path.join(root,'.gitignore'),'stash/\n备用/\n');
 await mkdir(path.join(root,'stash/.runtime/large'),{recursive:true});
 await mkdir(path.join(root,'备用/IDE分支/workers'),{recursive:true});
 await writeFile(path.join(root,'stash/useful.txt'),'original input');
 await writeFile(path.join(root,'stash/.runtime/large/runtime.txt'),'runtime scratch');
 await writeFile(path.join(root,'备用/IDE分支/workers/repeated.txt'),'repeated snapshot');
 const bin=path.join(root,'.task-tree-probe-bin');await mkdir(bin);
 const wrapper=path.join(bin,'git');
 await writeFile(wrapper,'#!'+process.execPath+'\n'+String.raw`
const {spawnSync}=require('node:child_process');const args=process.argv.slice(2);
if(args.includes('ls-files')&&args.includes('--ignored')&&!args.includes('--directory')){
 process.stderr.write('UNPRUNED_IGNORED_DIRECTORY_WALK');process.exit(91);
}
const result=spawnSync('/usr/bin/git',args,{stdio:'inherit'});process.exit(result.status??1);
`);await chmod(wrapper,0o755);
 const previous=process.env.PATH;process.env.PATH=bin+path.delimiter+previous;t.after(()=>process.env.PATH=previous);
 const input=await createReviewInputWatch({projectRoot:root,candidatePath:root,platform:'linux'});t.after(()=>input.close());
 await input.observe({method:'tool/started',params:{toolName:'exec_command',arguments:{cmd:'check'}}});
 await input.validate();await writeFile(path.join(root,'stash/useful.txt'),'changed input');
 await assert.rejects(input.validate(),{code:'REVIEW_INPUT_CHANGED'});
});
