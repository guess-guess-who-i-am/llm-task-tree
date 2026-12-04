import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn,execFileSync} from 'node:child_process';
import {mkdtemp,mkdir,writeFile,readFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function until(check,label){
  const end=Date.now()+15000;
  while(Date.now()<end){const value=await check();if(value)return value;await delay(20);}
  throw new Error(`timeout: ${label}`);
}

test('pause then edit accepts before slow Git preparation, exposes ownership, cancels and can submit again', {timeout:45000},async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'direct-submit-http-'));
  const home=path.join(root,'codex'),bin=path.join(root,'bin');
  await mkdir(home);await mkdir(bin);
  let child;let stderr='',stdout='';
  t.after(async()=>{
    if(child&&child.exitCode===null&&child.signalCode===null)await new Promise(resolve=>{
      const timer=setTimeout(()=>child.kill('SIGKILL'),5000);
      child.once('exit',()=>{clearTimeout(timer);resolve();});child.kill('SIGTERM');
    });
    await rm(root,{recursive:true,force:true,maxRetries:3,retryDelay:50});
  });
  await writeFile(path.join(root,'.gitignore'),'codex/\nbin/\nslow-git-started\nfail-git\n');
  await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 提交\n- Problem: 编辑后可重新执行\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
  execFileSync('/usr/bin/git',['init','-q',root]);
  execFileSync('/usr/bin/git',['-C',root,'add','.']);
  execFileSync('/usr/bin/git',['-C',root,'-c','user.name=Fixture','-c','user.email=fixture@local','commit','-qm','initial']);
  const id='11111111-1111-4111-8111-111111111111',conversationId=JSON.stringify(['method','ROOT']);
  const messages=[{role:'user',content:'旧目标'},{role:'assistant',content:'停止前的旧输出'}];
  await writeFile(path.join(root,'.task-tree-direct-state.json'),JSON.stringify({schema:'task-tree-dialogues/v1',runs:[{
    id,conversationId,treeId:'method',nodeId:'ROOT',prompt:'旧目标',messages,status:'stopped',events:[],createdAt:new Date().toISOString(),updatedAt:new Date().toISOString()
  }],conversations:[{id:conversationId,treeId:'method',nodeId:'ROOT',messages,activeRunId:''}]}));
  // Real Git, delayed at the actual inventory boundary. No model or paid API.
  await writeFile(path.join(bin,'git'),`#!${process.execPath}\nconst fs=require('fs'),cp=require('child_process');const args=process.argv.slice(2);if(args[0]==='diff-index'){if(fs.existsSync(${JSON.stringify(path.join(root,'fail-git'))})){console.error('fixture inventory failure');process.exit(1);}fs.writeFileSync(${JSON.stringify(path.join(root,'slow-git-started'))},'started');setTimeout(run,2500);}else run();function run(){const p=cp.spawn('/usr/bin/git',args,{stdio:'inherit'});p.on('exit',code=>process.exit(code??1));}\n`,{mode:0o755});
  const source=path.resolve(import.meta.dirname,'..');
  child=spawn(process.execPath,[path.join(source,'server.js')],{cwd:source,env:{...process.env,
    PATH:bin+path.delimiter+process.env.PATH,CODEX_HOME:home,PORT:'0',TASK_TREE_PROJECT_ROOT:root,TASK_TREE_NO_OPEN:'1',
    TASK_TREE_GLOBAL_ENV_FILE:path.join(root,'absent.env'),TASK_TREE_API_CONNECTIONS_FILE:path.join(home,'api.json'),
    MODEL_AGENT_MAIN_BASE_URL:'http://127.0.0.1:1',MODEL_AGENT_MAIN_API_KEY:'fixture',MODEL_AGENT_MAIN_MODEL:'fixture',MODEL_AGENT_MAIN_FALLBACK_BASE_URLS:''
  },stdio:['ignore','pipe','pipe']});
  child.stdout.on('data',c=>stdout+=c);child.stderr.on('data',c=>stderr+=c);
  const base=await until(()=>{if(child.exitCode!==null)throw Error(stderr);return stdout.match(/running at (http:\/\/127\.0\.0\.1:\d+)/)?.[1];},'server');
  const post=async(endpoint,body)=>{const res=await fetch(base+endpoint,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});return {...await res.json(),httpStatus:res.status};};
  const selection={treeId:'method',nodeId:'ROOT'};
  const edit={...selection,progress:true,prompt:'修改后的真实目标',sourceRunId:id,editMessageIndex:0};
  const started=performance.now();
  const accepted=await post('/api/codex/run',edit);
  const acceptanceMs=performance.now()-started;
  assert.equal(accepted.httpStatus,202,JSON.stringify(accepted));
  assert.ok(acceptanceMs<1500,`HTTP must not wait for the 2500ms inventory; observed ${acceptanceMs}ms`);
  await until(()=>readFile(path.join(root,'slow-git-started'),'utf8').catch(()=>false),'inventory running');
  const live=(await(await fetch(base+'/api/codex/run/'+accepted.id)).json()).run;
  assert.equal(live.status,'starting');
  assert.match(live.progress.phase,/^preparing/);
  const duplicate=await post('/api/codex/run',edit);
  assert.equal(duplicate.httpStatus,409);
  assert.equal(duplicate.runId,accepted.id,'busy response identifies the running preparation');
  const stopStarted=performance.now();
  assert.equal((await post('/api/codex/run/'+accepted.id+'/stop',selection)).httpStatus,202);
  const stopped=await until(async()=>{const {run}=await(await fetch(base+'/api/codex/run/'+accepted.id)).json();return run.status==='stopped'&&run;},'stopped');
  const stopMs=performance.now()-stopStarted;
  assert.ok(stopMs<1500,'Stop cancels inventory instead of waiting for delayed Git');
  assert.equal(stopped.error,'');
  const durable=JSON.parse(await readFile(path.join(root,'.task-tree-direct-state.json'),'utf8'));
  assert.equal(durable.runs.find(r=>r.id===accepted.id).status,'stopped');
  assert.match(JSON.stringify(stopped.messages),/修改后的真实目标/);
  assert.doesNotMatch(JSON.stringify(stopped.messages),/停止前的旧输出/);
  const again=await post('/api/codex/run',{...edit,sourceRunId:accepted.id,prompt:'第二次修改后的目标'});
  assert.equal(again.httpStatus,202,JSON.stringify(again));
  await post('/api/codex/run/'+again.id+'/stop',selection);
  await until(async()=>{const {run}=await(await fetch(base+'/api/codex/run/'+again.id)).json();return run.status==='stopped';},'second stopped');
  await writeFile(path.join(root,'fail-git'),'fail next inventory');
  const failing=await post('/api/codex/run',{...edit,sourceRunId:again.id,prompt:'准备失败也要明确显示'});
  assert.equal(failing.httpStatus,202);
  const failed=await until(async()=>{const {run}=await(await fetch(base+'/api/codex/run/'+failing.id)).json();return run.status==='failed'&&run;},'failed preparation');
  assert.match(failed.error,/fixture inventory failure/);
  assert.equal(failed.threadId,'','failed preparation never starts the model');
  assert.equal(await readFile(path.join(root,'task-tree.md'),'utf8'),'# LLM Task Graph\n## ROOT - 提交\n- Problem: 编辑后可重新执行\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
  await rm(path.join(root,'fail-git'));
  const recovered=await post('/api/codex/run',{...edit,sourceRunId:failing.id,prompt:'修正条件后再次提交'});
  assert.equal(recovered.httpStatus,202,JSON.stringify(recovered));
  await post('/api/codex/run/'+recovered.id+'/stop',selection);
  await until(async()=>{const {run}=await(await fetch(base+'/api/codex/run/'+recovered.id)).json();return run.status==='stopped';},'recovered preparation stopped');
  t.diagnostic(JSON.stringify({acceptanceMs,slowInventoryMs:2500,stopMs,preparationFailureRecovered:true}));
});
