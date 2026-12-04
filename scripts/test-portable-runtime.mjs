import assert from 'node:assert/strict';
import {mkdtemp,mkdir,copyFile,rm} from 'node:fs/promises';
import {spawn} from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import {fileURLToPath} from 'node:url';
const source=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const project=await mkdtemp(path.join(os.tmpdir(),'fresh IDE project '));
const port=await new Promise(resolve=>{const s=net.createServer();s.listen(0,'127.0.0.1',()=>{const p=s.address().port;s.close(()=>resolve(p));});});
await mkdir(path.join(project,'.codex'),{recursive:true});
await copyFile(path.join(source,'llm-task-tree-kit/templates/task-tree.starter.md'),path.join(project,'task-tree.md'));
const child=spawn(process.execPath,[path.join(source,'llm-task-tree-kit/server.js')],{cwd:project,env:{...process.env,
    PORT:String(port),HOST:'127.0.0.1',CODEX_HOME:path.join(project,'.codex'),TASK_TREE_PROJECT_ROOT:project,TASK_TREE_STUB_DIR:path.join(project,'llm-task-tree')},detached:process.platform!=='win32',stdio:['ignore','pipe','pipe']});
let diagnostics='',closed=false;child.stdout.on('data',b=>{diagnostics=(diagnostics+b).slice(-6000);});child.stderr.on('data',b=>{diagnostics=(diagnostics+b).slice(-6000);});
child.on('close',()=>{closed=true;});
try{
 const base=`http://127.0.0.1:${port}`;let response;
 for(let i=0;i<100;i++){
  if(closed)throw new Error('Fresh runtime exited: '+diagnostics);
  try{response=await fetch(base,{signal:AbortSignal.timeout(1000)});if(response.ok)break;}catch{}
  await new Promise(resolve=>setTimeout(resolve,200));
 }
 assert.ok(response?.ok,'Fresh server did not start: '+diagnostics);
 const html=await response.text();assert.match(html,/<html/i);
 const files=[...new Set([...html.matchAll(/["'](\/[^"'?#\s]+\.(?:css|js|woff2?))(?:\?[^"']*)?["']/g)].map(m=>m[1]))];
 assert.ok(files.length>0,'No boot assets were inspected');
 for(const file of files){const result=await fetch(new URL(file,base));assert.equal(result.status,200,`missing asset: ${file}`);}
 for(const endpoint of ['/api/tree','/api/trees','/api/tree-reading']){
  const result=await fetch(base+endpoint);assert.equal(result.status,200,endpoint);await result.json();
 }
 console.log(JSON.stringify({ok:true,platform:process.platform,arch:process.arch,node:process.version,
  isolatedProject:true,html:true,localAssets:files.length,endpoints:3,modelRequests:0}));
}finally{
 if(process.platform==='win32')await new Promise(resolve=>{const stop=spawn('taskkill',['/PID',String(child.pid),'/T','/F'],{stdio:'ignore'});stop.once('close',resolve);stop.once('error',resolve);});
 else try{process.kill(-child.pid,'SIGTERM');}catch(error){if(error.code!=='ESRCH')throw error;}
 await Promise.race([new Promise(resolve=>child.once('close',resolve)),new Promise(resolve=>setTimeout(resolve,4000))]);
 if(!closed)child.kill('SIGKILL');
 await rm(project,{recursive:true,force:true,maxRetries:10,retryDelay:200});
}
