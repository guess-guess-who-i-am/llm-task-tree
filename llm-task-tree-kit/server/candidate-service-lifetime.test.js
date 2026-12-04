import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createTaskTreeAgentTools} from './task-tree-agent-tools.js';
import {createSharedAgentRuntime} from './shared-agent-worker.js';
import {watchCandidateOwner} from './candidate-service-lifetime.js';

const idle=ms=>new Promise(resolve=>setTimeout(resolve,ms));
for(const item of [
 {name:'ordinary project',root:'/project',pid:12345},
 {name:'invalid owner',root:'/project/备用/IDE分支/工作区/a',pid:'bad'},
 {name:'own process',root:'/project/备用/IDE分支/工作区/a',pid:process.pid},
 {name:'live owner',root:'/project/备用/IDE分支/工作区/a',pid:12345,live:true},
 {name:'permission denied is not dead',root:'/project/备用/IDE分支/工作区/a',pid:12345,code:'EPERM'}
])test(`owner watcher preserves ${item.name}`,async()=>{
 let retired=0;
 const watcher=watchCandidateOwner({projectRoot:item.root,ownerPid:item.pid,isIdle:()=>true,onOrphan:()=>retired++,intervalMs:5,
  kill:()=>{if(!item.live)throw Object.assign(Error('probe'),{code:item.code||'ESRCH'});}});
 try{await idle(25);assert.equal(retired,0);}finally{watcher.close();}
});
test('orphan watcher waits for idle, retires once, and can be closed',async()=>{
 let busy=true,retired=0,probes=0;
 const options={projectRoot:'/project/备用/IDE分支/工作区/a',ownerPid:12345,isIdle:()=>!busy,onOrphan:()=>retired++,intervalMs:5,
  kill:()=>{probes++;throw Object.assign(Error('gone'),{code:'ESRCH'});}};
 const watcher=watchCandidateOwner(options);
 try{
  await idle(25);assert.equal(retired,0);assert.equal(probes,0);
  busy=false;await idle(25);assert.equal(retired,1);assert.equal(probes,1);
 }finally{watcher.close();}
 const closed=watchCandidateOwner(options);closed.close();await idle(25);assert.equal(retired,1);
});
for(const kind of ['candidate','temporary','internal'])test(`an MCP-started ${kind} HTTP service exits after its MCP owner closes`,{timeout:20000},async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'candidate-server-owner-'));
 const cwd=kind==='candidate'?path.join(root,'备用/IDE分支/工作区/fixture/worker-review'):path.join(root,'project');await mkdir(cwd,{recursive:true});
 if(kind==='internal')await writeFile(path.join(root,'.task-tree-internal-project'),'fixture');
 await writeFile(path.join(cwd,'task-tree.md'),'# LLM Task Graph\n\n## ROOT - 测试\n- Problem: 读取任务\n\n# GraphState\n- Current: ROOT\n- Next: ROOT\n\n# Edges\n');
 const api=await createTaskTreeAgentTools({cwd});let pid;
 t.after(async()=>{await api.close();if(pid)try{process.kill(pid,'SIGTERM');}catch{}await rm(root,{recursive:true,force:true});});
 await api.call('task_tree_server',{action:'start'});
 const port=Number(await readFile(path.join(cwd,'.task-tree-port'),'utf8'));
 const project=await fetch(`http://127.0.0.1:${port}/api/project`).then(r=>r.json());pid=project.pid;
 assert.equal(project.root,cwd);
 await api.close();
 const deadline=Date.now()+6500;let running=true;
 while(Date.now()<deadline){
  running=await fetch(`http://127.0.0.1:${port}/api/project`,{signal:AbortSignal.timeout(300)}).then(r=>r.ok,()=>false);
  if(!running)break;await idle(100);
 }
 assert.equal(running,false,'closing a worker MCP must not leave a detached candidate service sweeping shared storage');
});

for(const kind of ['candidate','temporary'])test(`closing the last ${kind} runtime retires its bridge while another project keeps the shared broker alive`,{timeout:20000},async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'candidate-bridge-owner-'));
 const cwd=path.join(root,kind==='candidate'?'备用/IDE分支/工作区/fixture/worker-node':'temporary'),home=path.join(root,'home');
 await mkdir(cwd,{recursive:true});await mkdir(home);
 await writeFile(path.join(cwd,'task-tree.md'),'# LLM Task Graph\n\n## ROOT - 测试\n- Problem: 读取任务\n\n# GraphState\n- Current: ROOT\n- Next: ROOT\n\n# Edges\n');
 const settings={homeDir:home,codexHome:home,socketPath:path.join(root,'worker.sock'),environment:{CODEX_HOME:home}};
 const runtimes=[];let pid;
 t.after(async()=>{await Promise.all(runtimes.map(r=>r.close()));if(pid)try{process.kill(pid,'SIGTERM');}catch{}await rm(root,{recursive:true,force:true});});
 runtimes.push(await createSharedAgentRuntime({...settings,cwd:root}));
 runtimes.push(...await Promise.all([0,1].map(()=>createSharedAgentRuntime({...settings,cwd}))));
 await runtimes[1].call('task_tree_server',{action:'start'});
 const port=Number(await readFile(path.join(cwd,'.task-tree-port'),'utf8'));
 pid=(await fetch(`http://127.0.0.1:${port}/api/project`).then(r=>r.json())).pid;
 await runtimes[1].close();await idle(1200);
 assert.equal((await fetch(`http://127.0.0.1:${port}/api/project`)).ok,true,'one remaining caller still owns the shared bridge');
 await runtimes[2].close();
 const deadline=Date.now()+5000;let running=true;
 while(Date.now()<deadline){running=await fetch(`http://127.0.0.1:${port}/api/project`,{signal:AbortSignal.timeout(300)}).then(r=>r.ok,()=>false);if(!running)break;await idle(100);}
 assert.equal(running,false,'another active project must not keep a finished candidate bridge resident');
 assert.equal((await runtimes[0].call('exec_command',{command:'echo other-project-alive'})).ok,true);
});

test('temporary and explicitly internal helpers retire only after owner death and idle',async()=>{
 const {isEphemeralWorkspace}=await import('./candidate-service-lifetime.js');
 assert.equal(isEphemeralWorkspace(path.join(os.tmpdir(),'project')),true);
 assert.equal(isEphemeralWorkspace('/a/user/project'),false);
});

test('explicit internal marker applies outside the OS temporary directory',async t=>{
 const {isEphemeralWorkspace}=await import('./candidate-service-lifetime.js');
 const root=await mkdtemp(path.join(os.homedir(),'.task-tree-owner-fixture-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const cwd=path.join(root,'child');await mkdir(cwd);
 assert.equal(isEphemeralWorkspace(cwd),false);
 await writeFile(path.join(root,'.task-tree-internal-project'),'fixture');
 assert.equal(isEphemeralWorkspace(cwd),true);
 let retired=0;
 const watcher=watchCandidateOwner({projectRoot:cwd,ownerPid:12345,isIdle:()=>true,onOrphan:()=>retired++,intervalMs:5,kill:()=>{throw Object.assign(Error('gone'),{code:'ESRCH'});}});
 try{await idle(25);assert.equal(retired,1);}finally{watcher.close();}
});
