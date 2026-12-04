import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm,realpath} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {command,createAgentRuntime} from './agent-runtime.js';
import {createSharedAgentRuntime} from './shared-agent-worker.js';

const quote=value=>"'"+value.replaceAll("'","'\\''")+"'";
async function fixture(t){
 const root=await mkdtemp(path.join(os.tmpdir(),'hook-shell-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 const script=path.join(root,'读取 hook.mjs');
 await writeFile(script,`let input='';for await(const c of process.stdin)input+=c;console.log(JSON.stringify({receipt:process.env.CODEX_MEMORY_HOOK_RECEIPT,empty:process.env.HOOK_EMPTY,second:process.env.HOOK_SECOND,input,args:process.argv.slice(2),cwd:process.cwd()}));`);
 return {root,script,run:`${quote(process.execPath)} ${quote(script)}`};
}

test('Hook prefix assignments preserve quoted paths, empty values, stdin and argv without leaking to the host',async t=>{
 const {root,run}=await fixture(t),receipt=path.join(root,'记忆 回执.json');
 const original=process.env.CODEX_MEMORY_HOOK_RECEIPT;
 const result=await command(`CODEX_MEMORY_HOOK_RECEIPT=${quote(receipt)} HOOK_EMPTY='' HOOK_SECOND='two words' ${run} 'one argument'`,
  {cwd:root,env:{...process.env,CODEX_MEMORY_HOOK_RECEIPT:'inherited'},input:'{"prompt":"test"}',timeoutMs:5000});
 assert.equal(result.ok,true);
 assert.deepEqual(JSON.parse(result.stdout),{receipt,empty:'',second:'two words',input:'{"prompt":"test"}',args:['one argument'],cwd:await realpath(root)});
 assert.equal(process.env.CODEX_MEMORY_HOOK_RECEIPT,original);
});

test('Hook shell builtins retain their exit status',async()=>{
 const result=await command('exit 3',{cwd:process.cwd(),timeoutMs:5000});
 assert.equal(result.ok,false);assert.equal(result.exitCode,3);assert.equal(result.timedOut,false);
});

test('Hook comments are interpreted by the shell, not passed as program arguments',async t=>{
 const {root,run}=await fixture(t);
 const result=await command(`${run} argument # comment`,{cwd:root,timeoutMs:5000});
 assert.equal(result.ok,true);assert.deepEqual(JSON.parse(result.stdout).args,['argument']);
});

for(const shared of [false,true])test(`configured UserPromptSubmit assignment runs through ${shared?'shared worker RPC':'local runtime'}`,async t=>{
 const {root}=await fixture(t),home=path.join(root,'home'),project=path.join(root,'project');
 await mkdir(home);await mkdir(project);
 const script=path.join(root,'configured.mjs'),receipt=path.join(root,'private recall.json');
 await writeFile(script,`let raw='';for await(const c of process.stdin)raw+=c;const input=JSON.parse(raw);console.log(JSON.stringify({hookSpecificOutput:{additionalContext:JSON.stringify({receipt:process.env.CODEX_MEMORY_HOOK_RECEIPT,prompt:input.prompt,event:input.hook_event_name,cwd:process.cwd()})}}));`);
 await writeFile(path.join(home,'hooks.json'),JSON.stringify({hooks:{UserPromptSubmit:[{hooks:[{type:'command',command:`CODEX_MEMORY_HOOK_RECEIPT=${quote(receipt)} ${quote(process.execPath)} ${quote(script)}`}]}]}}));
 const options={cwd:project,codexHome:home,homeDir:home};
 const runtime=shared?await createSharedAgentRuntime({...options,socketPath:path.join(root,'worker.sock')}):await createAgentRuntime({...options,treeBridgeFactory:async()=>({tools:[],instructions:'',close:async()=>{}})});
 try{
  const result=await runtime.hooks('UserPromptSubmit',{prompt:'continue'});
  assert.deepEqual(JSON.parse(result.context),{receipt,prompt:'continue',event:'UserPromptSubmit',cwd:await realpath(project)});
 }finally{await runtime.close();if(shared)try{process.kill(runtime.worker.pid,'SIGTERM');}catch{}}
});

test('parallel-safe Hooks overlap within a group while unknown Hooks keep the group ordering barrier',async t=>{
 const {root}=await fixture(t),home=path.join(root,'home');await mkdir(home);
 const script=path.join(root,'ordered.mjs');
 await writeFile(script,`const start=Date.now();await new Promise(r=>setTimeout(r,150));console.log(JSON.stringify({additionalContext:JSON.stringify({id:process.argv[2],start,end:Date.now()})}));`);
 const hooks=['a','b','barrier','c','d'].map(id=>({type:'command',command:`${quote(process.execPath)} ${quote(script)} ${id}`,...(id==='barrier'?{}:{parallelSafe:true})}));
 await writeFile(path.join(home,'hooks.json'),JSON.stringify({hooks:{UserPromptSubmit:[{hooks}]}}));
 const runtime=await createAgentRuntime({cwd:root,codexHome:home,homeDir:home,treeBridgeFactory:async()=>({tools:[],instructions:'',close:async()=>{}})});
 try{
  const result=await runtime.hooks('UserPromptSubmit',{prompt:'ordering'});
  const [a,b,barrier,c,d]=result.context.split('\n\n').map(JSON.parse);
  assert.ok(a.start<b.end&&b.start<a.end,'first independent pair should overlap');
  assert.ok(barrier.start>=a.end&&barrier.start>=b.end,'unknown Hook must wait for its group inputs');
  assert.ok(c.start>=barrier.end&&d.start>=barrier.end,'later Hooks must wait for the barrier');
  assert.ok(c.start<d.end&&d.start<c.end,'second independent pair should overlap');
  assert.deepEqual(result.reports.map(r=>r.ok),[true,true,true,true,true]);
 }finally{await runtime.close();}
});
