import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtemp,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {startDeepSeekTurn} from './deepseek-run.js';
import {serveAgentCapacity} from './agent-capacity.js';
import {readRequestText} from './test-request-body.js';

for(const limit of [1,2])test(`native HTTP history resumes business with host limit ${limit} and no unhelpful reduce`,async()=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'summary-capacity-'));
  const socketPath=path.join(root,'capacity.sock');
  const broker=await serveAgentCapacity(socketPath,{limit,idleGraceMs:0});
  const controller=new AbortController(),events=[],maps=[],reductions=[],business=[];
  const server=createServer(async(req,res)=>{
    const wire=await readRequestText(req);
    const body=JSON.parse(wire),isBusiness=body.messages[0].content.includes('SUMMARY_CAPACITY_GLOBAL_RULE');
    let content;
    if(isBusiness){business.push(body);content='已恢复业务执行，只验收，不重放保存。';}
    else if(body.messages.at(-1).content.includes('【派生历史片段')){
      reductions.push(body);content='已保存候选；按最新更正只验收，不重放保存。';
    }else{
      const order=Number(body.messages.at(-1).content.match(/ORDER_(\d+)/)?.[1]);
      assert.ok(Number.isInteger(order),'every transport map contains an original source order marker');
      maps.push({body,order});
      content=`MAP_SEGMENT_${order}：已保存候选与来源，按最新更正只验收，不重放保存。`.repeat(20);
    }
    assert.ok(broker.stats().active>=1&&broker.stats().active<=limit,'every real HTTP request must hold a host slot');
    res.setHeader('content-type','application/json');
    res.end(JSON.stringify({choices:[{message:{role:'assistant',content},finish_reason:'stop'}],
      usage:{prompt_tokens:100,completion_tokens:20,total_tokens:120}}));
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const timer=setTimeout(()=>controller.abort(Error('one-slot summary fixture did not finish')),8000);
  try{
    const result=await startDeepSeekTurn({cwd:root,prompt:'只验收，不重放保存',waitForCompletion:true,
      messages:[{role:'assistant',content:Array.from({length:65},(_,i)=>`ORDER_${String(i).padStart(3,'0')}\n`+'x'.repeat(8000)).join('')+'末尾更正：只验收，不重放保存。'},
        {role:'user',content:'只验收，不重放保存'}],historyPolicy:'full',persistDialogue:false,signal:controller.signal,
      agentCapacityOptions:{socketPath,limit},providerCircuitOptions:{directory:path.join(root,'circuit')},
      environment:{MODEL_AGENT_MAIN_BASE_URL:`http://127.0.0.1:${server.address().port}/v1`,
        MODEL_AGENT_MAIN_API_KEY:'fixture-only',MODEL_AGENT_MAIN_MODEL:'fixture-model',
        MODEL_AGENT_MAIN_CONTEXT_WINDOW:'64000',MODEL_AGENT_MAIN_COMPACTION_THRESHOLD_TOKENS:'60000',
        MODEL_AGENT_MAIN_FALLBACK_BASE_URLS:'',MODEL_AGENT_MAIN_FALLBACK_MODELS:''},
      runtimeFactory:async()=>({systemPrompt:'SUMMARY_CAPACITY_GLOBAL_RULE',skillCount:0,hookSources:[],tools:[],
        hooks:async()=>({blocked:false,context:'',reports:[]}),close:async()=>{}}),
      onNotification:event=>events.push(event)});
    assert.equal(result.status,'completed',result.error?.message);
    const mapEvents=events.filter(e=>e.method==='context/summary-started'&&e.params.purpose==='history-map');
    if(limit===1){
      assert.equal(mapEvents.length,0,'a one-slot host must retain rolling summaries without an extra reduce');
      assert.equal(reductions.length,0);assert.ok(maps.length>=4);
      assert.ok(result.timing.summaryRequests.every(request=>request.purpose==='history'));
    }else{
      assert.ok(mapEvents.length>=4,'a two-slot host uses the independent map pipeline');
      assert.equal(maps.length,mapEvents.length);assert.equal(reductions.length,1);
      const reducedInput=reductions[0].messages.at(-1).content;
      let cursor=-1;for(const map of maps.toSorted((a,b)=>a.order-b.order)){
        const index=reducedInput.indexOf(`MAP_SEGMENT_${map.order}：`);assert.ok(index>cursor);cursor=index;
      }
    }
    assert.equal(business.length,1);
    assert.ok(business[0].messages.some(m=>m.content?.includes('按最新更正只验收')));
    assert.ok(result.timing.summaryRequests.every(request=>Number.isFinite(request.capacityWaitMs)&&request.capacityWaitMs>=0));
    assert.equal(broker.stats().peak,limit);assert.equal(broker.stats().active,0,'all leases are released after completion');
  }finally{
    clearTimeout(timer);controller.abort();server.closeAllConnections();
    await new Promise(resolve=>server.close(resolve));await broker.close();await rm(root,{recursive:true,force:true});
  }
});
