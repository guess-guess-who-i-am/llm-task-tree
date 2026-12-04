import {mkdtemp,readFile,writeFile,mkdir} from 'node:fs/promises';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createHash} from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import {createDirectNodeWorkspace} from '../server/direct-node-workspace.js';
const exec=promisify(execFile),hash=value=>createHash('sha256').update(value).digest('hex');
const tree='# LLM Task Graph\n## ROOT - 字符串模块\n- Problem: 实现独立字符串模块\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n';
const declarations=[
 ['lower','s=>s.toLowerCase()',"assert.equal(m.lower('ABC'),'abc');assert.equal(m.lower(''),'');"],
 ['prefix','(s,n)=>n<=0?"":Array.from(s).slice(0,n).join("")',"assert.equal(m.prefix('😀ab',2),'😀a');assert.equal(m.prefix('x',-1),'');"],
 ['packet','s=>({value:s.toLowerCase(),kind:"text"})',"assert.deepEqual(m.packet('A'),{value:'a',kind:'text'});"]
];
async function run(mode){
 const root=await mkdtemp(path.join(os.tmpdir(),'review-pipeline-experiment-')),started=performance.now(),events=[];let sharedPromise,sharedExecutions=0,commonReuse=0;
 await writeFile(path.join(root,'task-tree.md'),tree);
 await writeFile(path.join(root,'contract.json'),JSON.stringify({unicode:'code-points',packetKeys:['value','kind']}));
 const commonTests=async cwd=>{sharedExecutions++;const content=await readFile(path.join(cwd,'contract.json'));const key=hash(content);
  await exec(process.execPath,['--input-type=module','-e',"import assert from 'node:assert/strict';import{readFileSync}from'node:fs';const c=JSON.parse(readFileSync('contract.json'));assert.equal(c.unicode,'code-points');assert.deepEqual(c.packetKeys,['value','kind']);for(let i=0;i<20000;i++)JSON.stringify(c);"],{cwd});return{key};};
 const reviewTurn=async options=>{
  const name=options.prompt.match(/节点：(.+)/)?.[1],at=()=>Math.round(performance.now()-started);
  events.push({node:name,event:'review-start',at:at()});
  const currentKey=hash(await readFile(path.join(options.cwd,'contract.json')));
  if(mode==='pipeline-reuse'){
   sharedPromise||=commonTests(options.cwd);const receipt=await sharedPromise;
   if(receipt.key===currentKey)commonReuse++;else await commonTests(options.cwd);
  }else await commonTests(options.cwd);
  const [id,,checks]=declarations.find(row=>row[0]===name);
  await exec(process.execPath,['--input-type=module','-e',`import assert from 'node:assert/strict';import * as m from './${id}.mjs';${checks}`],{cwd:options.cwd});
  events.push({node:name,event:'review-end',at:at()});
  return{status:'completed',output:JSON.stringify({verdict:'pass',reason:'本地真实断言及公共契约通过',evidence:[`${id}行为实测通过`,`公共契约版本${currentKey}`]})};
 };
 const manager=createDirectNodeWorkspace({projectRoot:root,reviewTurn});
 const states=await Promise.all(declarations.map(([name])=>manager.prepare(mode+'-'+name)));
 const ready=declarations.map(async([id,code],index)=>{
  // Controlled worker output generation, not model speed evidence. No artificial sleeps.
  await exec(process.execPath,['--input-type=module','-e',`import{createHash}from'node:crypto';for(let i=0;i<${[100,30000,90000][index]};i++)createHash('sha256').update(String(i)).digest();`],{cwd:states[index].workerPath});
  await writeFile(path.join(states[index].workerPath,id+'.mjs'),'export const '+id+'='+code+';\n');
  events.push({node:id,event:'worker-ready',at:Math.round(performance.now()-started)});return index;
 });
 const finish=async index=>{
  const id=declarations[index][0],receipt=await manager.finish(states[index],{nodeId:id,status:'completed',objective:'实现'+id});
  events.push({node:id,event:'applied',at:Math.round(performance.now()-started)});assert.ok(receipt.appliedFiles.includes(id+'.mjs'));
 };
 if(mode==='barrier')await Promise.all((await Promise.all(ready)).map(finish));
 else await Promise.all(ready.map(p=>p.then(finish)));
 const end=Math.round(performance.now()-started),latestReady=Math.max(...events.filter(e=>e.event==='worker-ready').map(e=>e.at));
 for(const[id,,checks]of declarations)await exec(process.execPath,['--input-type=module','-e',`import assert from 'node:assert/strict';import * as m from './${id}.mjs';${checks}`],{cwd:root});
 return{mode,root,wallMs:end,tailMs:end-latestReady,sharedExecutions,commonReuse,events,quality:'all-final-artifacts-independently-verified',modelRequests:0,
  limitation:'Real IDE Git pipeline with deterministic review adapter, controlled Worker generation. Measures scheduling and test sharing only, not live model end-to-end latency.'};
}
const results=[];
for(let repeat=0;repeat<3;repeat++)for(const mode of ['barrier','pipeline','pipeline-reuse'])results.push({repeat,...await run(mode)});
await mkdir('docs/review-efficiency-20261013',{recursive:true});
await writeFile('docs/review-efficiency-20261013/pipeline-results.json',JSON.stringify({schema:'review-pipeline/v1',observedAt:new Date().toISOString(),results},null,2)+'\n');
console.log(JSON.stringify(results.map(({mode,repeat,wallMs,tailMs,sharedExecutions,commonReuse})=>({mode,repeat,wallMs,tailMs,sharedExecutions,commonReuse})),null,2));
