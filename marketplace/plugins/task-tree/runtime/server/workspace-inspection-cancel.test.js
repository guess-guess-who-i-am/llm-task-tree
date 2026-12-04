import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,rm,mkdir,chmod} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createGitWorkspaceManager} from './parallel-worktree.js';
test('cancelled workspace inspection does not start a full Git scan',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'inspect-cancel-'));t.after(()=>rm(root,{recursive:true,force:true}));
 await writeFile(path.join(root,'result.txt'),'keep output');
 const workspace=createGitWorkspaceManager({projectRoot:root}),state=await workspace.prepare('cancel');
 const controller=new AbortController();controller.abort();
 await assert.rejects(workspace.inspectChanges(state.integrationPath,state.snapshotCommit,undefined,{signal:controller.signal}),{name:'AbortError'});
});

test('aborting an in-flight inspection terminates its Git child and preserves work',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'inspect-active-cancel-'));t.after(()=>rm(root,{recursive:true,force:true}));
 await writeFile(path.join(root,'result.txt'),'preserved output');
 const workspace=createGitWorkspaceManager({projectRoot:root}),state=await workspace.prepare('active-cancel');
 const bin=path.join(root,'.task-tree-probe-bin');await mkdir(bin);const marker=path.join(bin,'started');
 const wrapper=path.join(bin,'git');
 await writeFile(wrapper,'#!'+process.execPath+'\n'+
  `const fs=require('node:fs');const args=process.argv.slice(2);
`+
  `if(args[0]==='diff'){fs.writeFileSync(${JSON.stringify(marker)},String(process.pid));setTimeout(()=>process.exit(0),30000);}
`+
  `else{const r=require('node:child_process').spawnSync('/usr/bin/git',args,{stdio:'inherit'});process.exit(r.status??1);}`);
 await chmod(wrapper,0o755);const previous=process.env.PATH;process.env.PATH=bin+path.delimiter+previous;t.after(()=>process.env.PATH=previous);
 const controller=new AbortController(),pending=workspace.inspectChanges(state.integrationPath,state.snapshotCommit,undefined,{signal:controller.signal});
 const rejected=assert.rejects(pending,error=>error.code==='ABORT_ERR'||error.name==='AbortError');
 let pid;
 try{for(let i=0;i<200&&!pid;i++){pid=Number(await readFile(marker,'utf8').catch(()=>0));if(!pid)await new Promise(resolve=>setTimeout(resolve,10));}}
 finally{controller.abort();}
 assert.ok(pid,'test must reach a real in-flight child before cancellation');await rejected;
 for(let i=0;i<100;i++){try{process.kill(pid,0);}catch(error){if(error.code==='ESRCH')break;throw error;}await new Promise(resolve=>setTimeout(resolve,10));}
 assert.throws(()=>process.kill(pid,0),{code:'ESRCH'});
 assert.equal(await readFile(path.join(root,'result.txt'),'utf8'),'preserved output');
});
