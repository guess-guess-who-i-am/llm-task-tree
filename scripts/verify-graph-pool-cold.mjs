import {mkdtemp,readFile,writeFile,rm} from 'node:fs/promises';
import {spawn} from 'node:child_process';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {performance} from 'node:perf_hooks';
import assert from 'node:assert/strict';
import {warmGraphPool} from './graph-pool-prewarm.mjs';
const root=path.resolve(import.meta.dirname,'..'),codex=path.join(os.homedir(),'.codex');
const temporary=await mkdtemp('/tmp/hook-cold-pool-');
const socket=path.join(temporary,'worker.sock');
const graph=JSON.parse(await readFile(path.join(codex,'skill-registry/skills-index.json'),'utf8')).externalGraphPath;
const child=spawn(path.join(codex,'tools/graph-tool-call-venv/bin/python'),[path.join(codex,'hooks/graph_skill_index.py'),'serve','--graph',graph,'--socket',socket],{stdio:'ignore'});
const closed=new Promise(resolve=>child.once('close',resolve));
function queryGraph(query){return new Promise((resolve,reject)=>{
 const connection=net.createConnection(socket);let data='';
 connection.setTimeout(55000,()=>connection.destroy(Error('diagnostic socket timeout')));
 connection.on('error',reject);connection.setEncoding('utf8');
 connection.on('connect',()=>connection.write(JSON.stringify({query,top_k:8,deadline:Date.now()+55000})+'\n'));
 connection.on('data',chunk=>{data+=chunk;if(data.includes('\n')){connection.end();const response=JSON.parse(data.slice(0,data.indexOf('\n')));response.ok?resolve(response):reject(Error(response.error));}});
 });}
try{
 const until=Date.now()+5000;
 for(;;){try{await queryGraph('');break;}catch(e){if(!['ENOENT','ECONNREFUSED'].includes(e.code)||Date.now()>until)throw e;await new Promise(resolve=>setTimeout(resolve,30));}}
 const begin=performance.now();const warmed=await warmGraphPool(queryGraph);const warmMs=performance.now()-begin;
 const data=JSON.parse(await readFile(path.join(root,'docs/tree-history-parallel-20261012.json'),'utf8')),row=data.cases.find(c=>c.id==='small-w4-r0');
 const state=JSON.parse(await readFile(path.join(codex,'task-tree-dialogues',row.parallelRun.jobs[0].threadId+'.json'),'utf8'));
 const prompt=state.messages.findLast(m=>m.role==='user'&&typeof m.content==='string').content;
 const waveStart=performance.now();
 const queries=await Promise.all(Array.from({length:4},async(_,i)=>{const start=performance.now();const result=await queryGraph(prompt+`\n独立冷启动验证 ${waveStart}-${i}`);assert.equal(result.results.length,8);return {wallMs:performance.now()-start,queryPid:result.queryPid,loads:result.loads};}));
 const report={scope:'isolated production implementation, cold four-process pool; no existing service restart',warmMs,warmedProcesses:warmed.warmedProcesses,pids:warmed.warmedProcessPids,waveMs:performance.now()-waveStart,queries};
 await writeFile(path.join(root,'docs/hook-pool-cold-20261012.json'),JSON.stringify(report,null,2)+'\n');console.log(JSON.stringify(report));
}finally{child.kill('SIGTERM');await closed;await rm(temporary,{recursive:true});}
