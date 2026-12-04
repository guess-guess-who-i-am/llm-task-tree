import assert from 'node:assert/strict';
import http from 'node:http';
import { readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import path from 'node:path';
import { projectActiveUserHistory } from '../server/active-user-history.js';
import { readTreeSummary } from '../server/tree-context.js';
import { startDeepSeekTurn } from '../server/deepseek-run.js';

// Mechanism benchmark, not an LLM quality/speed benchmark. Only the HTTP model
// and runtime are controlled; input projection and tree reads use production.
const root = path.resolve(import.meta.dirname, '..');
const percentile = (values, q) => [...values].sort((a,b)=>a-b)[Math.ceil(values.length*q)-1];
const samples = [];
const messages = Array.from({length:100}, (_,i)=>[
  {role:'user',content:`要求${i}：保留验收、接口约束和当前未解决问题。`},
  {role:'assistant',content:`旧过程旁白${i}。`+'当时讨论过定位、调查和查看，不是已交付的证明。'.repeat(30)}
]).flat();
messages.push({role:'user',content:'按最新树继续实现，验收保持不变。'});
const original = JSON.stringify(messages);
for (const width of [1,8,100]) for (let repeat=0;repeat<3;repeat++) {
  const started = performance.now(), cpu = process.cpuUsage(), projections=[];
  let loopLagMs;
  const heartbeat = new Promise(resolve=>setImmediate(()=>{loopLagMs=performance.now()-started;resolve();}));
  await Promise.all(Array.from({length:width},async()=>{
    const begin=performance.now(), projectionBegin=performance.now();
    const a=projectActiveUserHistory(messages), b=projectActiveUserHistory(messages);
    const projectionMs=performance.now()-projectionBegin;
    const summary=await readTreeSummary({projectRoot:root});
    assert.equal(a.messages.filter(m=>m.role==='user').length,101);
    assert.equal(b.messages.filter(m=>m.role==='assistant').length,1);
    assert.ok(summary.nodes.length>0);
    projections.push({projectionMs,prepareMs:performance.now()-begin});
  }));
  await heartbeat;
  const used=process.cpuUsage(cpu);
  assert.equal(JSON.stringify(messages),original);
  samples.push({width,repeat,wallMs:performance.now()-started,cpuMs:(used.user+used.system)/1000,
    loopLagMs,projectionP95Ms:percentile(projections.map(p=>p.projectionMs),.95),
    prepareP50Ms:percentile(projections.map(p=>p.prepareMs),.5),prepareP95Ms:percentile(projections.map(p=>p.prepareMs),.95)});
}

const controlled=[];
for (const width of [1,8,100]) {
  let arrived=0, peak=0; const pending=[];
  const server=http.createServer(async(req,res)=>{
    let raw='';for await(const chunk of req)raw+=chunk;
    const body=JSON.parse(raw);
    assert.ok(body.messages.some(m=>m.content?.includes('【当前任务树状态】')));
    assert.ok(!JSON.stringify(body.messages).includes('旧过程旁白0。'));
    arrived++;pending.push(res);peak=Math.max(peak,pending.length);
    if(arrived===width) for(const response of pending.splice(0)) {
      response.writeHead(200,{'content-type':'application/json'});
      response.end(JSON.stringify({choices:[{finish_reason:'stop',message:{content:'机制探针完成'}}],
        usage:{prompt_tokens:100,completion_tokens:1,total_tokens:101}}));
    }
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const started=performance.now();let timer;
  try {
    const results=await Promise.race([
      Promise.all(Array.from({length:width},()=>startDeepSeekTurn({
        cwd:root,messages,waitForCompletion:true,
        environment:{MODEL_AGENT_MAIN_BASE_URL:`http://127.0.0.1:${server.address().port}`,
          MODEL_AGENT_MAIN_API_KEY:'controlled-fixture',MODEL_AGENT_MAIN_MODEL:'controlled-fixture'},
        runtimeFactory:async()=>({systemPrompt:'受控机制探针',tools:[],skillCount:0,hookSources:[],
          hooks:async()=>({blocked:false,reports:[],context:''})})
      }))),
      new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('受控网关未同时收到全部请求；检查是否有排队')),60000);})
    ]);
    assert.ok(results.every(r=>r.status==='completed'));
    assert.ok(results.every(r=>!r.timing.summaryRequests?.length));
    controlled.push({width,wallMs:performance.now()-started,peakRequestsAtBarrier:peak,
      historyP50Ms:percentile(results.map(r=>r.timing.historyProjection.durationMs),.5),
      historyP95Ms:percentile(results.map(r=>r.timing.historyProjection.durationMs),.95),
      completed:results.length});
  } finally {clearTimeout(timer);server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
}
const files=['server/active-user-history.js','server/tree-context.js','server/deepseek-run.js'];
const hashes=Object.fromEntries(await Promise.all(files.map(async f=>[f,createHash('sha256').update(await readFile(path.join(root,f))).digest('hex')])));
const result={schema:'history-preparation/v1',at:new Date().toISOString(),hashes,
  environment:{node:process.version,platform:process.platform,arch:process.arch},historyBytes:Buffer.byteLength(original),
  samples,controlled,limitations:'本地机制测试；受控网关不模拟模型耗时、真实Hook或技能检索，也不是LLM token或质量收益。同步JS在单事件循环运行，并发读树和请求不经过全局历史队列。'};
const file=path.join(root,'docs/history-preparation-20261012.json');
await writeFile(file,JSON.stringify(result,null,2)+'\n');
console.log(JSON.stringify({file,...result},null,2));
