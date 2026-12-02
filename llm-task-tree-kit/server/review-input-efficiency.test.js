import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rm,chmod} from 'node:fs/promises';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import path from 'node:path';
import os from 'node:os';
import {createReviewInputWatch} from './review-input-watch.js';
const exec=promisify(execFile);
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function fixture(t){
 const root=await mkdtemp(path.join(os.tmpdir(),'review-io-'));
 const realGit=(await exec('which',['git'])).stdout.trim();
 await exec(realGit,['init','-q',root]);
 await writeFile(path.join(root,'input.txt'),'original');
 const bin=path.join(root,'.task-tree-shim');await mkdir(bin);
 const log=path.join(bin,'log'),gate=path.join(bin,'gate'),stopped=path.join(bin,'stopped');
 const shim=path.join(bin,'git');
 await writeFile(shim,`#!${process.execPath}\nconst fs=require('node:fs'),cp=require('node:child_process');
const args=process.argv.slice(2);fs.appendFileSync(${JSON.stringify(log)},JSON.stringify(args)+'\\n');
if(fs.existsSync(${JSON.stringify(gate)})){
 process.on('SIGTERM',()=>{fs.appendFileSync(${JSON.stringify(stopped)},'stopped\\n');process.exit(0)});
 setTimeout(()=>process.exit(0),2000);
}else{const r=cp.spawnSync(${JSON.stringify(realGit)},args,{cwd:process.cwd()});if(r.stdout){process.stdout.write(r.stdout);fs.appendFileSync(${JSON.stringify(log+'.output')},r.stdout);}if(r.stderr)process.stderr.write(r.stderr);process.exit(r.status??1);}
`);await chmod(shim,0o755);
 const oldPath=process.env.PATH;process.env.PATH=bin+path.delimiter+oldPath;
 t.after(async()=>{process.env.PATH=oldPath;await delay(50);await rm(root,{recursive:true,force:true});});
 const calls=async()=>{try{return (await readFile(log,'utf8')).trim().split('\n').filter(Boolean).map(JSON.parse);}catch{return [];}};
 const waitCalls=async n=>{for(let i=0;i<150;i++){if((await calls()).length>=n)return;await delay(10);}throw Error('Git shim did not start');};
 return {root,gate,stopped,log,calls,waitCalls};
}
test('already cancelled review starts no Git inventory',async t=>{
 const f=await fixture(t),controller=new AbortController(),reason=Error('cancelled by user');controller.abort(reason);
 await assert.rejects(createReviewInputWatch({projectRoot:f.root,candidatePath:f.root,signal:controller.signal,platform:'linux'}),error=>error===reason);
 assert.equal((await f.calls()).length,0);
});
test('cancellation stops initial inventory children instead of waiting for Git',async t=>{
 const f=await fixture(t),controller=new AbortController();await writeFile(f.gate,'hang');
 const pending=createReviewInputWatch({projectRoot:f.root,candidatePath:f.root,signal:controller.signal,platform:'linux'});
 const outcome=pending.then(value=>({value}),error=>({error}));await f.waitCalls(2);
 const start=performance.now();controller.abort(Error('cancel setup'));
 const result=await outcome;result.value?.close();t.diagnostic(JSON.stringify({operation:'cancel-setup',durationMs:performance.now()-start}));
 assert.ok(result.error,'setup must reject cancellation');assert.ok(performance.now()-start<700,'cancellation must not await the 2s Git fixture');
 for(let i=0;i<50;i++){if((await readFile(f.stopped,'utf8').catch(()=>'' )).split('\n').filter(Boolean).length===2)break;await delay(10);}
 assert.equal((await readFile(f.stopped,'utf8')).split('\n').filter(Boolean).length,2,'both owned Git children stopped');
});
test('cancellation interrupts an in-flight final input inspection',async t=>{
 const f=await fixture(t),controller=new AbortController();
 const input=await createReviewInputWatch({projectRoot:f.root,candidatePath:f.root,signal:controller.signal,platform:'linux'});t.after(()=>input.close());
 await input.observe({method:'tool/started',params:{toolName:'exec_command'}});
 const count=(await f.calls()).length;await writeFile(f.gate,'hang');
 const pending=input.inspect().then(value=>({value}),error=>({error}));await f.waitCalls(count+1);
 const start=performance.now();controller.abort(Error('cancel inspection'));const result=await pending;
 t.diagnostic(JSON.stringify({operation:'cancel-inspect',durationMs:performance.now()-start}));
 assert.ok(result.error,'inspection must reject cancellation');assert.ok(performance.now()-start<700,'inspection must not await hung Git');
});
test('Git inventories omit existing nonbusiness paths natively while declared ignored business input stays protected',async t=>{
 const f=await fixture(t);
 for(const file of ['.task-tree-runs/a','nested/.task-tree-cache/a','versions/old.md','nested/versions/a','nested/.DS_Store','archives/source.zip']){
  await mkdir(path.dirname(path.join(f.root,file)),{recursive:true});await writeFile(path.join(f.root,file),'original');
 }
 await writeFile(path.join(f.root,'.gitignore'),'archives/\n');
 const input=await createReviewInputWatch({projectRoot:f.root,candidatePath:f.root,files:['archives/source.zip'],platform:'linux'});t.after(()=>input.close());
 await input.observe({method:'tool/started',params:{toolName:'exec_command'}});await input.validate();
 const output=await readFile(f.log+'.output','utf8');
 for(const file of ['.task-tree-runs/a','nested/.task-tree-cache/a','versions/old.md','nested/versions/a','nested/.DS_Store'])assert.ok(!output.split('\0').includes(file),`Git enumerated excluded runtime path ${file}`);
 // Git is asked for ignored *directories* so it never walks a huge reserve;
 // the declared input inside is enumerated locally. Asserting the file name in
 // Git's own output would demand the very walk this avoids. The declared input
 // is still retained, which the change below proves behaviorally.
 assert.ok(output.split('\0').includes('archives/'),'ignored directory is listed without walking its contents');
 assert.ok(!output.split('\0').includes('archives/source.zip'),'Git must not expand ignored directories');
 await writeFile(path.join(f.root,'archives/source.zip'),'changed');await assert.rejects(input.validate(),{code:'REVIEW_INPUT_CHANGED'});
});
test('known input watcher checks only that input, without rescanning the project on unchanged bytes',async t=>{
 const f=await fixture(t);
 const input=await createReviewInputWatch({projectRoot:f.root,candidatePath:f.root,files:['input.txt'],platform:'darwin'});t.after(()=>input.close());
 await input.observe({method:'tool/started',params:{toolName:'exec_command'}});
 const count=(await f.calls()).length;
 await writeFile(path.join(f.root,'input.txt'),'original');await delay(250);
 assert.equal((await f.calls()).length,count,'watch notification must not trigger a full Git inventory');
 const changed=assert.rejects(input.changed,{code:'REVIEW_INPUT_CHANGED',file:'input.txt'});
 await writeFile(path.join(f.root,'input.txt'),'actual change');
 await Promise.race([changed,delay(1500).then(()=>{throw Error('known input change missed');})]);
});
