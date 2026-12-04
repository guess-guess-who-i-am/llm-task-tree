import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import os from 'node:os';
import path from 'node:path';

// Two launchers racing for the same fixed project port used to kill whichever
// process lost: the EADDRINUSE error had no listener, so Node rethrew it and the
// process died mid-run. The loser must instead recognise a healthy instance of
// this same app and exit successfully.
const environment=root=>({...process.env,HOST:'127.0.0.1',PORT:'0',
  TASK_TREE_PROJECT_ROOT:root,TASK_TREE_NO_OPEN:'1',CODEX_HOME:path.join(root,'home'),
  TASK_TREE_GLOBAL_ENV_FILE:path.join(root,'absent.env')});

async function project(t){
  const root=await mkdtemp(path.join(os.tmpdir(),'listener-conflict-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 测试\n- Problem: 验证端口冲突\n- Approach: 启动两次\n- Metrics: 第二个进程正常退出\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
  return root;
}

async function startServer(root,t){
  let log='';
  const child=spawn(process.execPath,[path.resolve(import.meta.dirname,'../server.js')],{env:environment(root),stdio:['ignore','pipe','pipe']});
  child.stdout.on('data',chunk=>{log+=chunk;});
  child.stderr.on('data',chunk=>{log+=chunk;});
  t.after(async()=>{if(child.exitCode===null){const done=once(child,'exit');child.kill('SIGKILL');await done;}});
  const port=await new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>reject(Error('startup timeout: '+log)),20000);
    const watch=()=>{const match=log.match(/running at http:\/\/127\.0\.0\.1:(\d+)/);if(match){clearTimeout(timer);resolve(Number(match[1]));}};
    child.stdout.on('data',watch);child.stderr.on('data',watch);child.once('error',reject);
  });
  return {child,port,log:()=>log};
}

test('a losing launcher on an occupied port exits successfully instead of crashing',{timeout:60000},async t=>{
  const root=await project(t);
  const first=await startServer(root,t);
  let secondLog='';
  const second=spawn(process.execPath,[path.resolve(import.meta.dirname,'../server.js')],{
    env:{...environment(root),PORT:String(first.port)},stdio:['ignore','pipe','pipe']});
  second.stdout.on('data',chunk=>{secondLog+=chunk;});
  second.stderr.on('data',chunk=>{secondLog+=chunk;});
  t.after(async()=>{if(second.exitCode===null){const done=once(second,'exit');second.kill('SIGKILL');await done;}});
  const [code]=await once(second,'exit');
  assert.equal(code,0,`第二个进程应以 0 退出，实际 ${code}\n${secondLog}`);
  assert.doesNotMatch(secondLog,/Unhandled 'error' event/);
  assert.match(secondLog,/正常退出/);
  // The original owner is still serving.
  const info=await fetch(`http://127.0.0.1:${first.port}/api/server-info`,{signal:AbortSignal.timeout(5000)});
  assert.equal(info.ok,true);
});
