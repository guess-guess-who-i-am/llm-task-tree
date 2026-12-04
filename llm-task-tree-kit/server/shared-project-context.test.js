import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,readFile,writeFile,rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {runtimeRevision} from './runtime-revision.js';
import {refreshProjectSharedContext} from './shared-project-context.js';
import {projectHookForwarder} from './managed-project-hooks.js';
const run=promisify(execFile);
const canonical=path.resolve(import.meta.dirname,'..');
async function fixture(t){const root=await mkdtemp(path.join(os.tmpdir(),'ide-shared-context-'));t.after(()=>rm(root,{recursive:true,force:true}));return root;}

test('published revision includes shipped instructions, skills and Hook templates',async t=>{
 const kit=await fixture(t);for(const dir of ['server','scripts','skills/method','templates/codex/hooks'])await mkdir(path.join(kit,dir),{recursive:true});
 await writeFile(path.join(kit,'server.js'),'source');
 let previous=await runtimeRevision(kit);
 for(const file of ['AGENTS.task-tree.md','AGENTS.node-writing.md','skills/method/SKILL.md','skills/method/reference.md','templates/AGENTS.merge.md','templates/codex/hooks/turn-start.mjs']){
  await writeFile(path.join(kit,file),'updated '+file);const current=await runtimeRevision(kit);assert.notEqual(current,previous,file+' affects real model behavior');previous=current;
 }
});

test('terminal Hook uses the configured shared runtime even if embedded modules have the same name',async t=>{
 const project=await fixture(t),kit=path.join(project,'shared');for(const dir of ['shared/server','server','llm-task-tree'])await mkdir(path.join(project,dir),{recursive:true});
 await writeFile(path.join(project,'task-tree.md'),'# LLM Task Graph');await writeFile(path.join(project,'llm-task-tree/task-tree.config.json'),JSON.stringify({sharedKitDir:kit}));
 for(const name of ['turn-tracker.js','turn-context.js','execution-scope.js','turn-marker.js','execution-tree-context.js','tree-quality.js'])await writeFile(path.join(project,'server',name),"throw Error('STALE_EMBEDDED_MODULE');");
 const modules={
  'turn-tracker.js':'export const snapshotWorkspace=async()=>({files:{}});',
  'turn-context.js':"export const buildTaskTreeCheckpointContext=()=> 'SHARED_RUNTIME_USED';",
  'execution-scope.js':'export const createExecutionScopeStore=()=>({});',
  'turn-marker.js':'export const compactTurnMarker=x=>x;export const prunePriorTurnMarkers=async()=>{};',
  'execution-tree-context.js':"export const resolveExecutionTree=async()=>({path:'task-tree.md',id:'method'});",
  'tree-quality.js':'export const parseTreeNodeFields=()=>[];'};
 for(const [name,source]of Object.entries(modules))await writeFile(path.join(kit,'server',name),source);
 const hook=path.join(canonical,'templates/codex/hooks/turn-start.mjs');
 const code=`import {spawn} from 'node:child_process';const c=spawn(process.execPath,[${JSON.stringify(hook)}],{cwd:${JSON.stringify(project)},stdio:['pipe','inherit','inherit']});c.stdin.end(JSON.stringify({cwd:${JSON.stringify(project)},session_id:'s',turn_id:'t'}));c.on('close',x=>process.exit(x));`;
 const result=await run(process.execPath,['--input-type=module','-e',code]);assert.match(result.stdout,/SHARED_RUNTIME_USED/);
});

test('context refresh updates only owned context, preserves business and custom content, and is idempotent',async t=>{
 const root=await fixture(t),kit=path.join(root,'kit'),project=path.join(root,'project');
 for(const dir of ['kit/templates/codex/hooks','kit/skills/builtin','project/llm-task-tree/skills/custom','project/.codex/hooks'])await mkdir(path.join(root,dir),{recursive:true});
 await writeFile(path.join(project,'llm-task-tree/task-tree.config.json'),JSON.stringify({sharedKitDir:kit}));
 await writeFile(path.join(kit,'AGENTS.task-tree.md'),'current protocol');
 await writeFile(path.join(kit,'AGENTS.node-writing.md'),'current writing');
 await writeFile(path.join(kit,'skills/builtin/SKILL.md'),'current skill');
 await writeFile(path.join(kit,'templates/AGENTS.merge.md'),'<!-- llm-task-tree:begin -->\ncurrent rules\n<!-- llm-task-tree:end -->');
 await writeFile(path.join(project,'AGENTS.md'),'my business rules\n<!-- llm-task-tree:begin -->old rules<!-- llm-task-tree:end -->\nmy footer');
 await writeFile(path.join(project,'task-tree.md'),'business tree');
 await writeFile(path.join(project,'llm-task-tree/skills/custom/SKILL.md'),'custom skill');
 await writeFile(path.join(project,'.codex/hooks/turn-start.mjs'),'// custom Hook');
 await writeFile(path.join(project,'.codex/hooks/stop-postflight.mjs'),projectHookForwarder('stop-postflight.mjs'));
 const first=await refreshProjectSharedContext({projectRoot:project,kitDir:kit});
 assert.ok(first.changed.includes('AGENTS.md'));assert.deepEqual(first.preserved,['.codex/hooks/turn-start.mjs']);
 assert.equal(await readFile(path.join(project,'AGENTS.md'),'utf8'),'my business rules\n<!-- llm-task-tree:begin -->\ncurrent rules\n<!-- llm-task-tree:end -->\nmy footer');
 assert.equal(await readFile(path.join(project,'task-tree.md'),'utf8'),'business tree');
 assert.equal(await readFile(path.join(project,'llm-task-tree/skills/custom/SKILL.md'),'utf8'),'custom skill');
 assert.deepEqual((await refreshProjectSharedContext({projectRoot:project,kitDir:kit})).changed,[]);
 await writeFile(path.join(kit,'skills/builtin/SKILL.md'),'new skill');
 assert.deepEqual((await refreshProjectSharedContext({projectRoot:project,kitDir:kit})).changed,['llm-task-tree/skills/builtin/SKILL.md']);
 const wrong=path.join(root,'wrong');await mkdir(wrong);
 assert.equal((await refreshProjectSharedContext({projectRoot:project,kitDir:wrong})).skipped,'different-installation');
});

test('project Hook entry follows shared template updates in a new terminal process',async t=>{
 const project=await fixture(t),kit=path.join(project,'kit');
 for(const dir of ['kit/templates/codex/hooks','llm-task-tree','.codex/hooks'])await mkdir(path.join(project,dir),{recursive:true});
 await writeFile(path.join(project,'llm-task-tree/task-tree.config.json'),JSON.stringify({sharedKitDir:kit}));
 const entry=path.join(project,'.codex/hooks/turn-start.mjs'),implementation=path.join(kit,'templates/codex/hooks/turn-start.mjs');
 await writeFile(entry,projectHookForwarder('turn-start.mjs'));
 for(const value of ['first','updated']){
  await writeFile(implementation,`console.log('${value}');`);
  assert.equal((await run(process.execPath,[entry],{cwd:project})).stdout.trim(),value);
 }
});

test('terminal service launcher loads implementation from project shared config',async t=>{
 const project=await fixture(t),kit=path.join(project,'shared');
 await mkdir(path.join(kit,'server'),{recursive:true});await mkdir(path.join(project,'llm-task-tree'));
 await writeFile(path.join(project,'llm-task-tree/task-tree.config.json'),JSON.stringify({sharedKitDir:'../shared'}));
 await writeFile(path.join(kit,'server/shared-runtime-service.js'),`export async function startProjectService(options){console.log(JSON.stringify(options));return {done:Promise.resolve(0),stop(){}};}`);
 const {stdout}=await run(process.execPath,[path.join(canonical,'scripts/project-service.mjs')],{env:{...process.env,TASK_TREE_SHARED_RUNTIME:'/missing/obsolete-kit',TASK_TREE_PROJECT_ROOT:project,TASK_TREE_STUB_DIR:path.join(project,'llm-task-tree')}});
 const actual=JSON.parse(stdout);assert.equal(actual.kitDir,kit);assert.equal(actual.projectRoot,project);
});
