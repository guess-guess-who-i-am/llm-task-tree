import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,copyFile,rm,readdir} from 'node:fs/promises';
import {spawn} from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import {expandTurnMarker} from './turn-marker.js';

for(const observer of [true,false])test(`${observer?'supervision':'business'} preflight retains tree context and only the business turn snapshots files`,async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'supervision-preflight-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 await mkdir(path.join(root,'.codex/hooks'),{recursive:true});
 await mkdir(path.join(root,'server'));
 await writeFile(path.join(root,'task-tree.md'),'# ROOT\nProblem: 当前用户目标\n');
 const modules={
  'turn-tracker.js':`import {appendFile} from 'node:fs/promises';export async function treeChangeIndex(root){await appendFile(root+'/scanned','scan');return {files:{'result.txt':{mtimeMs:1,size:2}}};}`,
  'turn-context.js':`export function buildTaskTreeCheckpointContext({markdown}){return 'TREE_CONTEXT_READY '+markdown;}`,
  'execution-scope.js':`export function createExecutionScopeStore(){return {get:async()=>null};}`,
  'execution-tree-context.js':`export async function resolveExecutionTree(){return {id:'method',path:'task-tree.md'};}`,
  'tree-quality.js':`export function parseTreeNodeFields(){return [];}`
 };
 for(const [name,source] of Object.entries(modules))await writeFile(path.join(root,'server',name),source);
 await copyFile(new URL('./turn-marker.js',import.meta.url),path.join(root,'server/turn-marker.js'));
 await copyFile(new URL('../templates/codex/hooks/turn-start.mjs',import.meta.url),path.join(root,'.codex/hooks/turn-start.mjs'));
 const result=await new Promise((resolve,reject)=>{
  const child=spawn(process.execPath,['.codex/hooks/turn-start.mjs'],{cwd:root,env:{...process.env,TASK_TREE_EXECUTION_SCOPE:''}});
  let stdout='',stderr='';child.stdout.on('data',chunk=>stdout+=chunk);child.stderr.on('data',chunk=>stderr+=chunk);
  child.on('error',reject);child.on('close',code=>resolve({code,stdout,stderr}));
  child.stdin.end(JSON.stringify({cwd:root,session_id:'s',turn_id:'t',...(observer?{execution_mode:'supervision'}:{})}));
 });
 assert.equal(result.code,0,result.stderr);
 assert.match(JSON.parse(result.stdout).hookSpecificOutput.additionalContext,/TREE_CONTEXT_READY.*# ROOT/s);
 const markerDir=path.join(root,'.task-tree-maintenance/turns');
 if(observer){
  await assert.rejects(readFile(path.join(root,'scanned')),e=>e.code==='ENOENT','observer must not scan concurrent workers files');
  await assert.rejects(readdir(markerDir),e=>e.code==='ENOENT','unused maintenance baseline must not be persisted');
 }else{
  assert.equal(await readFile(path.join(root,'scanned'),'utf8'),'scan');
  const marker=expandTurnMarker(JSON.parse(await readFile(path.join(markerDir,'s-t.json'),'utf8')));
  assert.equal(marker.baseline.files['result.txt'].size,2);
  assert.equal(marker.activeTreeId,'method');
 }
});
