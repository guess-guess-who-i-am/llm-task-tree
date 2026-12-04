import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';

test('storage maintenance cannot block status, browser presence or stop controls; writes still wait',{timeout:20000},async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'maintenance-http-'));
 const release=path.join(root,'release'),entered=path.join(root,'entered');
 const target=new URL('./workspace-maintenance.js',import.meta.url).href;
 const loader=path.join(root,'loader.mjs');
 await writeFile(loader,`export async function load(url,context,next){
 if(url===${JSON.stringify(target)})return {format:'module',shortCircuit:true,source:
  ${JSON.stringify(`import {createWorkspaceMaintenance as create} from '${target}?real';
export {requiresWorkspaceMaintenance} from '${target}?real';
import {writeFile,access} from 'node:fs/promises';
export function createWorkspaceMaintenance(options){return create({...options,manager:{
 managedWorkspaces:async()=>{await writeFile(${JSON.stringify(entered)},'entered');for(;;){try{await access(${JSON.stringify(release)});return [];}catch{}await new Promise(r=>setTimeout(r,20));}}
}});}`)}};
 return next(url,context);
}`);
 const registration='data:text/javascript,'+encodeURIComponent(`import {register} from 'node:module';register(${JSON.stringify(pathToFileURL(loader).href)});`);
 await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 测试\n- Problem: 验证状态响应\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
 let log='';
 const child=spawn(process.execPath,['--import',registration,path.resolve(import.meta.dirname,'../server.js')],{env:{...process.env,HOST:'127.0.0.1',PORT:'0',TASK_TREE_PROJECT_ROOT:root,TASK_TREE_NO_OPEN:'1',CODEX_HOME:path.join(root,'home'),TASK_TREE_GLOBAL_ENV_FILE:path.join(root,'absent.env')},stdio:['ignore','pipe','pipe']});
 child.stderr.on('data',c=>{log+=c;});
 t.after(async()=>{await writeFile(release,'done');if(child.exitCode===null){const done=once(child,'exit');child.kill();await done;}await rm(root,{recursive:true,force:true});});
 const base=await new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(Error('startup timeout: '+log)),10000);child.once('error',reject);child.stdout.on('data',c=>{log+=c;const match=log.match(/running at (http:\/\/127\.0\.0\.1:\d+)/);if(match){clearTimeout(timer);resolve(match[1]);}});});
 const maintenance=fetch(base+'/api/maintenance/storage',{method:'POST'});
 for(;;){try{await (await import('node:fs/promises')).access(entered);break;}catch{}await new Promise(r=>setTimeout(r,10));}
 let writeFinished=false;
 const writing=fetch(base+'/api/tree',{method:'PUT',headers:{'content-type':'application/json'},body:'{}'}).then(r=>{writeFinished=true;return r;});
 const observed=await Promise.allSettled([
  fetch(base+'/api/project',{signal:AbortSignal.timeout(1500)}),
  fetch(base+'/api/codex/runs',{signal:AbortSignal.timeout(1500)}),
  fetch(base+'/api/codex/run/not-a-run/stop',{method:'POST',headers:{'content-type':'application/json'},body:'{}',signal:AbortSignal.timeout(1500)}),
  fetch(base+'/api/browser-session/ack?id=fixture',{method:'POST',signal:AbortSignal.timeout(1500)})
 ]);
 assert.ok(observed.every(r=>r.status==='fulfilled'),'status and stop requests must finish while compaction remains pending');
 assert.equal(observed[0].value.status,200);assert.equal(observed[1].value.status,200);
 assert.equal(writeFinished,false,'tree mutation must not race storage maintenance');
 await writeFile(release,'done');assert.equal((await maintenance).status,200);assert.equal((await writing).status,400);
});
