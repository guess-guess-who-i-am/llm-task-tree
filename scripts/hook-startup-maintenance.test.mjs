import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,readFile,writeFile,rm,stat,utimes} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';

const installed=path.join(os.homedir(),'.codex/hooks');
async function fixture(t){
 const root=await mkdtemp(path.join(os.tmpdir(),'hook-startup-maintenance-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 const hooks=path.join(root,'hooks');await mkdir(hooks);
 await writeFile(path.join(hooks,'hook-dispatch.mjs'),await readFile(path.join(installed,'hook-dispatch.mjs')));
 await writeFile(path.join(hooks,'context-refresh.mjs'),`process.stdin.resume();process.stdin.on('end',()=>console.log(JSON.stringify({hookSpecificOutput:{additionalContext:'standing instructions'}})));`);
 await writeFile(path.join(hooks,'refresh-skill-registry.mjs'),`process.stdin.resume();process.stdin.on('end',()=>console.log('{}'));`);
 await writeFile(path.join(hooks,'skill-router.mjs'),`import{writeFileSync}from'node:fs';let raw='';for await(const c of process.stdin)raw+=c;const input=JSON.parse(raw);if(input.hook_event_name==='SessionStart'){writeFileSync(${JSON.stringify(path.join(root,'pruned-in-startup'))},'wrong critical path');await new Promise(r=>setTimeout(r,7500));}if(input.prompt==='router failure'){console.error('actual routing failure');process.exit(1);}console.log(JSON.stringify({hookSpecificOutput:{additionalContext:'task routing retained'}}));`);
 return{root,hooks};
}
async function run({root,hooks},event,prompt){
 const start=performance.now();let stdout='',stderr='';
 const child=spawn(process.execPath,[path.join(hooks,'hook-dispatch.mjs')],{env:{...process.env,CODEX_HOME:root},stdio:['pipe','pipe','pipe']});
 child.stdout.on('data',c=>stdout+=c);child.stderr.on('data',c=>stderr+=c);
 child.stdin.end(JSON.stringify({hook_event_name:event,...(prompt?{prompt}:{})}));
 const code=await new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',resolve);});
 return{code,stdout,stderr,durationMs:performance.now()-start};
}
test('SessionStart never waits for historical routing checkpoint housekeeping',async t=>{
 const f=await fixture(t),r=await run(f,'SessionStart');
 assert.equal(r.code,0,r.stderr);assert.ok(r.durationMs<2000,`startup took ${r.durationMs}ms`);
 assert.match(r.stdout,/standing instructions/);await assert.rejects(stat(path.join(f.root,'pruned-in-startup')),{code:'ENOENT'});
 t.diagnostic(JSON.stringify({startupMs:r.durationMs,simulatedHousekeepingMs:7500}));
});
test('UserPromptSubmit still receives task routing and still reports a real router failure',async t=>{
 const f=await fixture(t),ok=await run(f,'UserPromptSubmit','fix IDE');
 assert.equal(ok.code,0,ok.stderr);assert.match(ok.stdout,/task routing retained/);
 const fail=await run(f,'UserPromptSubmit','router failure');assert.equal(fail.code,1);assert.match(fail.stderr,/actual routing failure/);
});

test('direct SessionStart routing also avoids pruning, and background pruning still expires old receipts',async t=>{
 const f=await fixture(t);
 await writeFile(path.join(f.hooks,'skill-router.mjs'),await readFile(path.join(installed,'skill-router.mjs')));
 await writeFile(path.join(f.hooks,'routing-context.mjs'),'export const routingQuery=()=>{};');
 const names=['toolRoutingSignal','claimCheckpoint','finishCheckpoint','novelCandidates','rememberCandidates'];
 await writeFile(path.join(f.hooks,'routing-checkpoint.mjs'),names.map(n=>`export const ${n}=()=>{};`).join('\n')+`\nexport const pruneCheckpoints=()=>{throw Error('SessionStart must not scan history');};`);
 const child=spawn(process.execPath,[path.join(f.hooks,'skill-router.mjs')],{env:{...process.env,CODEX_HOME:f.root},stdio:['pipe','pipe','pipe']});
 let stdout='',stderr='';child.stdout.on('data',c=>stdout+=c);child.stderr.on('data',c=>stderr+=c);child.stdin.end(JSON.stringify({hook_event_name:'SessionStart'}));
 const code=await new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',resolve);});
 assert.equal(code,0,stderr);assert.equal(stdout,'{}');
 const {pruneCheckpoints}=await import(path.join(installed,'routing-checkpoint.mjs'));
 const root=path.join(f.hooks,'routing-checkpoints'),old=path.join(root,'a'.repeat(64)),current=path.join(root,'b'.repeat(64));
 await mkdir(old,{recursive:true});await mkdir(current,{recursive:true});
 const before=new Date(Date.now()-9*86400000);await utimes(old,before,before);
 await pruneCheckpoints(f.root);
 await assert.rejects(stat(old),{code:'ENOENT'});assert.ok((await stat(current)).isDirectory());
});
