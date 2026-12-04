import test from 'node:test';
import assert from 'node:assert/strict';
import * as childProcess from 'node:child_process';
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {promisify} from 'node:util';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

for(const ignored of [true,false])test(`large delivery snapshots bound open streams and retain input protection (ignored=${ignored})`,async t=>{
 const run=promisify(childProcess.execFile),root=await mkdtemp(path.join(os.tmpdir(),'review-spawn-bound-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 await run('git',['init','-q',root]);await writeFile(path.join(root,'.gitignore'),ignored?'inputs/\n':'');await mkdir(path.join(root,'inputs'));
 const files=Array.from({length:128},(_,i)=>`inputs/file-${i}.txt`);
 for(const file of files)await writeFile(path.join(root,file),'original');
 let live=0,peak=0;
 const original=fs.createReadStream;
 t.mock.method(fs,'createReadStream',function(...args){
  const stream=original(...args);live++;peak=Math.max(peak,live);
  stream.once('close',()=>live--);return stream;
 });
 syncBuiltinESMExports();
 t.after(()=>{t.mock.restoreAll();syncBuiltinESMExports();});
 const {createReviewInputWatch}=await import('./review-input-watch.js?spawn-regression');
 const watch=await createReviewInputWatch({projectRoot:root,candidatePath:root,files,platform:'linux'});
 t.after(()=>watch.close());
 t.diagnostic(`peak content streams=${peak}; files=${files.length}`);
 assert.ok(peak<=80,`Snapshot opened ${peak} simultaneous content streams`);
 await watch.observe({method:'tool/started',params:{toolName:'exec_command'}});
 await watch.validate();
 await writeFile(path.join(root,files.at(-1)),'changed');
 await assert.rejects(watch.validate(),{code:'REVIEW_INPUT_CHANGED',file:files.at(-1)});
});
