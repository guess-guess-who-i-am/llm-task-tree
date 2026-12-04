import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,copyFile,rm,readFile} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createAgentRuntime} from './agent-runtime.js';
import {createSharedAgentRuntime} from './shared-agent-worker.js';

for(const shared of [false,true])test(`managed Stop Hook survives project-hook removal during ${shared?'shared':'local'} session`,async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'hook-session-binding-'));
  const cwd=path.join(root,'project'),home=path.join(root,'home');
  await mkdir(path.join(cwd,'.codex/hooks'),{recursive:true});
  await mkdir(path.join(cwd,'server'));await mkdir(home);
  await writeFile(path.join(cwd,'task-tree.md'),'# Task tree\n');
  // Real shipped hook executes against tiny maintenance collaborators, so the
  // regression isolates entry lifetime without unrelated model or tree work.
  await writeFile(path.join(cwd,'server/maintenance.js'),
    `export async function repairTurnMaintenance(){return {changedFiles:[],repairs:[]};}
     export async function auditTurnMaintenance(){return {ok:true,activeTree:{id:'method'},tree:{path:'task-tree.md'},substantiveFiles:[],issues:[],warnings:[]};}`);
  await writeFile(path.join(cwd,'server/turn-tracker.js'),
    'export async function treeChangeIndex(){return {files:{}};} export function diffWorkspaceSnapshots(){return [];}');
  await writeFile(path.join(cwd,'server/turn-marker.js'),'export function expandTurnMarker(marker){return marker;}');
  await copyFile(new URL('../templates/codex/hooks/stop-postflight.mjs',import.meta.url),path.join(cwd,'.codex/hooks/stop-postflight.mjs'));
  await writeFile(path.join(cwd,'.codex/hooks.json'),JSON.stringify({hooks:{Stop:[{hooks:[{
    type:'command',command:'node .codex/hooks/stop-postflight.mjs'
  }]}]}}));
  const options={cwd,homeDir:home,codexHome:home};
  const runtime=shared?await createSharedAgentRuntime({...options,socketPath:path.join(root,'worker.sock')})
    :await createAgentRuntime({...options,treeBridgeFactory:async()=>({tools:[],instructions:'',close:async()=>{}})});
  t.after(async()=>{await runtime.close();if(shared)try{process.kill(runtime.worker.pid,'SIGTERM');}catch{}await rm(root,{recursive:true,force:true});});
  await rm(path.join(cwd,'.codex'),{recursive:true});
  const result=await runtime.hooks('Stop',{session_id:'test',turn_id:'turn'});
  assert.equal(result.blocked,false);
  assert.equal(result.reports.length,1);
  assert.equal(result.reports[0].ok,true);
  const status=JSON.parse(await readFile(path.join(cwd,'.task-tree-maintenance/latest/status.json'),'utf8'));
  assert.equal(status.ok,true,'the maintenance hook ran; it was not bypassed');
});

test('custom project Stop Hook retains its command and real blocking result',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'custom-hook-session-'));
  await mkdir(path.join(root,'.codex/hooks'),{recursive:true});
  const home=path.join(root,'home');await mkdir(home);
  await writeFile(path.join(root,'.codex/hooks/stop-postflight.mjs'),
    `console.log(JSON.stringify({decision:'block',reason:'CUSTOM_REQUIRED_CHECK'}));`);
  await writeFile(path.join(root,'.codex/hooks.json'),JSON.stringify({hooks:{Stop:[{hooks:[{
    type:'command',command:'node .codex/hooks/stop-postflight.mjs'
  }]}]}}));
  const runtime=await createAgentRuntime({cwd:root,codexHome:home,homeDir:home,
    treeBridgeFactory:async()=>({tools:[],instructions:'',close:async()=>{}})});
  t.after(async()=>{await runtime.close();await rm(root,{recursive:true,force:true});});
  const result=await runtime.hooks('Stop');
  assert.equal(result.blocked,true);assert.match(result.context,/CUSTOM_REQUIRED_CHECK/);
});

test('missing project Hook entry is reported before a model session can start',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'missing-hook-entry-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  await mkdir(path.join(root,'.codex'));
  await writeFile(path.join(root,'.codex/hooks.json'),JSON.stringify({hooks:{Stop:[{hooks:[{
    type:'command',command:'node .codex/hooks/stop-postflight.mjs'
  }]}]}}));
  let bridgeStarted=false;
  await assert.rejects(createAgentRuntime({cwd:root,homeDir:root,codexHome:path.join(root,'home'),
    treeBridgeFactory:async()=>{bridgeStarted=true;return {tools:[],instructions:'',close:async()=>{}};}}),error=>{
      assert.equal(error.code,'HOOK_ENTRY_MISSING');
      assert.equal(error.hookSource,path.join(root,'.codex/hooks.json'));
      assert.equal(error.workspacePath,root);
      return true;
    });
  assert.equal(bridgeStarted,false,'no tool service or model work starts with a broken hook entry');
});

// Reducing bookkeeping must not silently accept an unknown/core failure.
test('managed Stop still blocks concrete non-bookkeeping failures',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'hook-core-failure-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 await mkdir(path.join(root,'.codex/hooks'),{recursive:true});await mkdir(path.join(root,'server'));
 await writeFile(path.join(root,'task-tree.md'),'# Task tree\n');
 await writeFile(path.join(root,'server/maintenance.js'),
  `export async function repairTurnMaintenance(){return {changedFiles:[],repairs:[]};}
   export async function auditTurnMaintenance(){return {ok:false,activeTree:{id:'method'},tree:{path:'task-tree.md'},substantiveFiles:[],issues:[{code:'REQUIRED_OUTPUT_MISSING',message:'用户明确要求的结果文件不存在'}],warnings:[]};}`);
 await writeFile(path.join(root,'server/turn-tracker.js'),'export async function treeChangeIndex(){return {files:{}};} export function diffWorkspaceSnapshots(){return [];}');
 await writeFile(path.join(root,'server/turn-marker.js'),'export function expandTurnMarker(marker){return marker;}');
 await copyFile(new URL('../templates/codex/hooks/stop-postflight.mjs',import.meta.url),path.join(root,'.codex/hooks/stop-postflight.mjs'));
 await writeFile(path.join(root,'.codex/hooks.json'),JSON.stringify({hooks:{Stop:[{hooks:[{type:'command',command:'node .codex/hooks/stop-postflight.mjs'}]}]}}));
 const runtime=await createAgentRuntime({cwd:root,homeDir:root,codexHome:path.join(root,'home'),treeBridgeFactory:async()=>({tools:[],instructions:'',close:async()=>{}})});
 t.after(()=>runtime.close());
 const result=await runtime.hooks('Stop',{session_id:'core',turn_id:'one'});
 assert.equal(result.blocked,true);assert.match(result.context,/REQUIRED_OUTPUT_MISSING/);
});
