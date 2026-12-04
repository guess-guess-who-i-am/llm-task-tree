import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';

// Execute the actual coordinator persistence owner in a bounded child. Only
// filesystem dependencies are replaced; snapshots use the production codecs.
const program=String.raw`
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import {runStorageSnapshot} from './run-storage.js';
import {contextStorageSnapshot} from './shared-context-storage.js';
const source=await readFile('./codex-coordinator.js','utf8');
const body=source.slice(source.indexOf('  function persist(run) {'),source.indexOf('  async function updateContextIndex(run)'));
const queue=await import('./checkpoint-queue.js').catch(()=>null);
let release;const gate=new Promise(resolve=>release=resolve);let writes=0,last;
const files=new Map();
const dependencies={randomUUID,path,runStorageSnapshot,contextStorageSnapshot,
 createCheckpointQueue:queue?.createCheckpointQueue,runsDir:'/synthetic/runs',projectRoot:'/synthetic',
 agentDirectory:{capture:run=>({id:run.id}),record:()=>{}},runtimeTree:run=>({generation:run.generation}),
 writeContextBlobs:async()=>{},mkdir:async()=>{},writeFile:async(file,text)=>{writes++;await gate;files.set(file,text);},
 rename:async(from,to)=>{files.set(to,files.get(from));files.delete(from);},unlink:async()=>{},updateContextIndex:async()=>{}};
const owner=vm.runInNewContext('(function(){let persistQueue=Promise.resolve(); const checkpointQueue=createCheckpointQueue?createCheckpointQueue(writeCheckpoint):null;'+body+';return {persist,drain:()=>checkpointQueue?checkpointQueue.drain():persistQueue};})()',dependencies);
const events=Array.from({length:2400},(_,i)=>({id:String(i),type:'worker_execution',detail:'汉字'.repeat(200)}));
const run={id:'bounded-memory',status:'running',jobs:[],events};
const baseline=process.memoryUsage();const pending=[];
for(let generation=0;generation<80;generation++){run.generation=generation;pending.push(owner.persist(run));}
setImmediate(release);await Promise.all(pending);await owner.drain();
last=JSON.parse(files.get('/synthetic/runs/bounded-memory.json'));
if(last.generation!==79||last.events.length!==2400)throw Error('latest durable generation or events lost');
console.log(JSON.stringify({heapLimitMiB:128,requests:80,eventCount:2400,eventPayloadUtf8Bytes:Buffer.byteLength(JSON.stringify(events)),
 writes,lastGeneration:last.generation,baselineHeapUsed:baseline.heapUsed,finalHeapUsed:process.memoryUsage().heapUsed,maxRSSKiB:process.resourceUsage().maxRSS}));
`;
test('blocked checkpoint IO does not retain one giant serialized snapshot per request',{timeout:30000},()=>{
 const result=spawnSync(process.execPath,['--max-old-space-size=128','--input-type=module','-e',program],
  {cwd:new URL('.',import.meta.url),encoding:'utf8',timeout:25000,maxBuffer:1024*1024});
 assert.equal(result.status,0,JSON.stringify({status:result.status,signal:result.signal,error:result.error?.message,stderr:result.stderr?.slice(-4000)}));
 const measured=JSON.parse(result.stdout.trim());
 assert.equal(measured.lastGeneration,79);assert.equal(measured.eventCount,2400);
 console.log(JSON.stringify(measured));
});
