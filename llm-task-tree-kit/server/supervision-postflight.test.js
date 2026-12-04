import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,copyFile,rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createAgentRuntime} from './agent-runtime.js';
import {startDeepSeekTurn} from './deepseek-run.js';

async function fixture(t,{denyGlobal=false}={}) {
 const root=await mkdtemp(path.join(os.tmpdir(),'supervision-postflight-'));
 const cwd=path.join(root,'project'),home=path.join(root,'home');
 await Promise.all([mkdir(path.join(cwd,'.codex/hooks'),{recursive:true}),mkdir(path.join(cwd,'server'),{recursive:true}),mkdir(home)]);
 await writeFile(path.join(cwd,'task-tree.md'),'# Task tree\n');
 // Concurrent worker changes must not become the read-only observer's debt.
 await writeFile(path.join(cwd,'worker-result.txt'),'ongoing worker output');
 await writeFile(path.join(cwd,'server/maintenance.js'),
  `export async function auditTurnMaintenance(){return {ok:false,activeTree:{id:'method'},tree:{path:'task-tree.md'},substantiveFiles:['worker-result.txt'],warnings:[],issues:[{code:'TREE_NOT_UPDATED',message:'worker output pending tree update'}]};}`);
 await writeFile(path.join(cwd,'server/turn-tracker.js'),'export async function treeChangeIndex(){return {files:{}};} export function diffWorkspaceSnapshots(){return ["worker-result.txt"];}');
 await writeFile(path.join(cwd,'server/turn-marker.js'),'export function expandTurnMarker(marker){return marker;}');
 await copyFile(new URL('../templates/codex/hooks/stop-postflight.mjs',import.meta.url),path.join(cwd,'.codex/hooks/stop-postflight.mjs'));
 await writeFile(path.join(cwd,'.codex/hooks.json'),JSON.stringify({hooks:{Stop:[{hooks:[{type:'command',command:'node .codex/hooks/stop-postflight.mjs'}]}]}}));
 const global=path.join(home,'global-stop.mjs');
 await writeFile(global,`import fs from 'node:fs';fs.appendFileSync(${JSON.stringify(path.join(home,'global-ran'))},${JSON.stringify('stop\n')});console.log(JSON.stringify(${JSON.stringify(denyGlobal?{decision:'block',reason:'GLOBAL_REQUIRED_CHECK'}:{})}));`);
 await writeFile(path.join(home,'hooks.json'),JSON.stringify({hooks:{Stop:[{hooks:[{type:'command',command:`"${process.execPath}" "${global}"`}]}]}}));
 const runtime=await createAgentRuntime({cwd,homeDir:home,codexHome:home,treeBridgeFactory:async()=>({tools:[],instructions:'',close:async()=>{}})});
 t.after(async()=>{await runtime.close();await rm(root,{recursive:true,force:true});});
 return {cwd,home,runtime};
}

test('supervision finishes one model observation with real project Stop and global Stop, without repairing another worker',async t=>{
 const {cwd,home,runtime}=await fixture(t);let requests=0;
 t.mock.method(globalThis,'fetch',async()=>{
  requests++;assert.equal(requests,1,'observer must not return to the model for worker maintenance');
  return new Response(JSON.stringify({choices:[{message:{content:'各支正在必要工作，无需干预。'},finish_reason:'stop'}]}),{headers:{'content-type':'application/json'}});
 });
 const result=await startDeepSeekTurn({cwd,prompt:'观察正在运行的分支，不修改业务文件',waitForCompletion:true,executionMode:'supervision',
  persistDialogue:false,stopHookPolicy:'fail',runtimeToolNames:[],historyPolicy:'isolated-conflict',
  environment:{TASK_TREE_GLOBAL_ENV_FILE:path.join(home,'missing.env'),MODEL_AGENT_MAIN_BASE_URL:'https://fixture.invalid',MODEL_AGENT_MAIN_API_KEY:'test-only',MODEL_AGENT_MAIN_MODEL:'test-model'},
  runtimeFactory:async()=>runtime,providerCircuitOptions:{directory:path.join(home,'circuit')}});
 assert.equal(result.status,'completed',result.error?.message);assert.equal(requests,1);
 assert.equal(await readFile(path.join(home,'global-ran'),'utf8'),'stop\n','global Stop still executes');
 await assert.rejects(readFile(path.join(cwd,'.task-tree-maintenance/latest/status.json')),e=>e.code==='ENOENT','observer must not overwrite worker maintenance report');
 assert.equal(await readFile(path.join(cwd,'worker-result.txt'),'utf8'),'ongoing worker output');
});

for(const review of [false,true])test(`${review?'final reviewer':'business worker'} receives tree maintenance advice without a step-record gate`,async t=>{
 const {runtime}=await fixture(t);
 const result=await runtime.hooks('Stop',{session_id:'business',turn_id:'t',...(review?{completion_review:{status:'passed'}}:{})});
 assert.equal(result.blocked,false);
 assert.match(result.context,/TREE_NOT_UPDATED/);
 assert.doesNotMatch(result.context,/STEP_EVIDENCE_MISSING|FLOW_DRIFT/);
});

test('supervision retains an independent global Stop blocker',async t=>{
 const {runtime}=await fixture(t,{denyGlobal:true});
 const result=await runtime.hooks('Stop',{execution_mode:'supervision',session_id:'observer',turn_id:'t'});
 assert.equal(result.blocked,true);assert.equal(result.maintenanceOnly,false);assert.match(result.context,/GLOBAL_REQUIRED_CHECK/);
 assert.equal(result.reports.filter(x=>x.blocked).length,1,'business postflight must not add an unrelated blocker');
});
