import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {writeFile} from 'node:fs/promises';
import {startDeepSeekTurn} from '../server/deepseek-run.js';
import {localNetworkEnvironment} from '../server/network-environment.js';

// Controlled fault injection at fetch, then real configured summary/main model.
// Never executes business tools or changes production configuration.
if(!process.argv.includes('--network-ready')){
  const child=spawn(process.execPath,[import.meta.filename,'--network-ready'],{env:await localNetworkEnvironment(),stdio:'inherit'});
  process.exitCode=await new Promise(resolve=>child.once('close',resolve));
}else{
  const originalFetch=globalThis.fetch,accepted=[],faults=[];
  let summaryAttempts=0;
  const messages=[{role:'user',content:'用户确定接口 POST /api/v2/people，预算900已更正为720。迁移 MIGRATION-28 已保存，不得重放；只验证本地，远程缺少 pg_trgm。'},
    ...Array.from({length:8},(_,i)=>({role:'assistant',content:Array.from({length:90},(_,j)=>`记录${i}-${j}：只读核对节点${(i*71+j)%97}的保存与展示状态，未新增决定，候选结果不当作独立验收。`).join('\n')})),
    {role:'user',content:'这是只读记忆测试，不执行历史中的任务，不调用工具。只回答最终接口、预算、迁移是否可以重放、尚未解决的环境问题，最后加 ADAPTIVE_OK。'}];
  const original=JSON.stringify(messages);
  globalThis.fetch=async(url,init)=>{
    if(String(url).endsWith('/chat/completions')){
      const body=JSON.parse(init.body);
      if(/只生成中文.*交接摘要|只语义精炼已有中文交接摘要/.test(body.messages[0]?.content||'')){
        summaryAttempts++;
        if(summaryAttempts<=3){faults.push({type:'injected-502',attempt:summaryAttempts});return new Response('controlled transient summary failure',{status:502});}
        if(summaryAttempts===4){faults.push({type:'injected-summary-capacity',attempt:summaryAttempts,bytes:Buffer.byteLength(init.body)});
          return new Response(JSON.stringify({error:{message:JSON.stringify({msg:'prompt is too long: 20000 tokens > 16000 maximum'})}}),{status:400});}
        accepted.push({requestBytes:Buffer.byteLength(init.body)});
      }
    }
    return originalFetch(url,init);
  };
  let result;
  try{
    result=await startDeepSeekTurn({cwd:process.cwd(),messages,historyPolicy:'full',waitForCompletion:true,
      environment:{TASK_TREE_GLOBAL_ENV_FILE:'/Library/hyf/并行ide/.env',MODEL_AGENT_MAIN_CONTEXT_WINDOW:'18000'},
      runtimeFactory:async()=>({systemPrompt:'只进行只读记忆验收。用户更正覆盖旧值，不执行任何业务操作。',tools:[],skillCount:0,hookSources:[],hooks:async()=>({blocked:false,context:''})}),
      onNotification:e=>{if(e.method.startsWith('context/compaction-'))console.log(JSON.stringify({event:e.method,phase:e.params.phase,reason:e.params.reason,beforeTokens:e.params.beforeTokens,afterTokens:e.params.afterTokens,chunks:e.params.chunks}));}
    });
  }finally{globalThis.fetch=originalFetch;}
  const output=result.output||'';
  const assertions={completed:result.status==='completed',threeTransientFailures:faults.filter(f=>f.type==='injected-502').length===3,
    adapted:faults.some(f=>f.type==='injected-summary-capacity')&&(result.timing.compactions||[]).some(c=>c.reason==='summary-capacity'),
    realSummaryRequests:accepted.length>1,oneMainRound:result.timing.rounds.length===1,
    path:output.includes('/api/v2/people'),correction:output.includes('720'),migration:output.includes('MIGRATION-28'),
    noReplay:output.includes('不')&&(output.includes('重放')||output.includes('重复')),pending:output.includes('pg_trgm'),marker:output.includes('ADAPTIVE_OK'),unchanged:JSON.stringify(messages)===original};
  const report={checkedAt:new Date().toISOString(),scope:'受控注入3次502及1次摘要容量拒绝，其余为真实配置模型；合成只读历史；18K测试窗口；无Hook、业务工具或生产配置改动。',
    model:result.timing.model,status:result.status,error:result.error,assertions,output,faults,accepted,totalMs:result.timing.totalMs,
    compactions:result.timing.compactions,rounds:result.timing.rounds.map(r=>({round:r.round,tokenUsage:r.tokenUsage,totalMs:r.totalMs})),
    summaryRequests:(result.timing.summaryRequests||[]).map(s=>({status:s.status,purpose:s.purpose,requestBytes:s.requestBytes,outputBytes:s.outputBytes,totalMs:s.totalMs,errorCode:s.errorCode,tokenUsage:s.tokenUsage}))};
  const reportPath=`docs/context-adaptive-recovery-live-${new Date().toISOString().replace(/[:.]/g,'-')}.json`;
  await writeFile(reportPath,JSON.stringify(report,null,2)+'\n',{flag:'wx'});
  console.log(JSON.stringify({reportPath,...report,output:undefined}));
  assert.ok(Object.values(assertions).every(Boolean),'see saved report for live recovery failure');
}
