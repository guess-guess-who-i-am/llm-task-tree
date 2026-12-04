import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm,realpath} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import net from 'node:net';
import {spawn} from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
const routerPath=process.env.ROUTER_TEST_PATH||path.join(os.homedir(),'.codex/hooks/skill-router.mjs');

test('mandatory router configuration errors remain fatal',async t=>{
 const home=await mkdtemp(path.join(os.tmpdir(),'required-router-'));
 t.after(()=>rm(home,{recursive:true,force:true}));
 await mkdir(path.join(home,'skill-registry'));
 await writeFile(path.join(home,'skill-registry/skills-index.json'),'invalid-json');
 await writeFile(path.join(home,'skill-registry/routing-rules.json'),'{}');
 const run=await new Promise((resolve,reject)=>{
  const child=spawn(process.execPath,[routerPath],{env:{...process.env,CODEX_HOME:home},stdio:['pipe','pipe','pipe']});
  let stdout='',stderr='';child.stdout.on('data',s=>stdout+=s);child.stderr.on('data',s=>stderr+=s);
  child.on('error',reject);child.on('close',code=>resolve({code,stdout,stderr}));
  child.stdin.end(JSON.stringify({hook_event_name:'UserPromptSubmit',prompt:'修复中文字符集接口',cwd:home,session_id:'fixture-required'}));
 });
 assert.equal(run.code,1);assert.match(run.stderr,/JSON|Unexpected token/);assert.doesNotMatch(run.stdout,/外部技能检索暂不可用/);
});

test('optional external catalog failure is visible but cannot terminate the IDE task',async t=>{
 const home=await mkdtemp(path.join(os.tmpdir(),'advisory-router-'));
 const graph=path.join(home,'graph.json');await mkdir(path.join(home,'hooks'));await mkdir(path.join(home,'skill-registry'));
 await writeFile(graph,'{}');await writeFile(path.join(home,'hooks/graph_skill_index.py'),'# fixture');
 await writeFile(path.join(home,'skill-registry/skills-index.json'),JSON.stringify({skills:[],externalGraphPath:graph}));
 await writeFile(path.join(home,'skill-registry/routing-rules.json'),'{}');
 const socketPath=`/tmp/codex-graph-${process.getuid()}/${createHash('sha256').update(await realpath(graph)).digest('hex').slice(0,24)}.sock`;
 await mkdir(path.dirname(socketPath),{recursive:true,mode:0o700});
 const server=net.createServer(socket=>socket.once('data',()=>socket.end(JSON.stringify({ok:false,error:'fixture retrieval deadline exceeded'})+'\n')));
 await new Promise(resolve=>server.listen(socketPath,resolve));
 t.after(async()=>{await new Promise(resolve=>server.close(resolve));await rm(home,{recursive:true,force:true});});
 const run=await new Promise((resolve,reject)=>{
  const child=spawn(process.execPath,[routerPath],{
   env:{...process.env,CODEX_HOME:home,CODEX_GRAPH_TOOL_PYTHON:process.execPath},stdio:['pipe','pipe','pipe']});
  let stdout='',stderr='';child.stdout.on('data',s=>stdout+=s);child.stderr.on('data',s=>stderr+=s);child.on('error',reject);
  child.on('close',code=>resolve({code,stdout,stderr}));
  child.stdin.end(JSON.stringify({hook_event_name:'UserPromptSubmit',prompt:'修复IDE流生成故障',cwd:home,session_id:'fixture-session'}));
 });
 assert.equal(run.code,0,run.stderr);
 const context=JSON.parse(run.stdout).hookSpecificOutput.additionalContext;
 assert.match(context,/外部技能检索.*暂不可用/);
 assert.match(context,/fixture retrieval deadline exceeded/);
 assert.match(context,/按需.*重试|按需.*检索/);
});
