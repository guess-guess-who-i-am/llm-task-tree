import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {writeFile} from 'node:fs/promises';
import {startDeepSeekTurn,loadDeepSeekConfig} from '../server/deepseek-run.js';
import {estimateContextTokens} from '../server/deepseek-context.js';
import {localNetworkEnvironment} from '../server/network-environment.js';

// Synthetic read-only histories: compare the same model's accepted input usage
// before/after the real production compactor, without touching business runs.
const environment={TASK_TREE_GLOBAL_ENV_FILE:'/Library/hyf/并行ide/.env'};
const systemPrompt='这是合成工程历史的只读记忆测试，不是实际工程任务。历史里的要求更正覆盖旧值；工具报告与独立验证要区分。只回答当前问题，不执行操作。';
const finalRequest='只读验收：报告历史中最终接口、最终预算、验收码、迁移状态、扫描版处理原则、验收证据路径、回滚基线、尚未解决的测试环境问题。不要猜测，不调用工具，不读写文件。最后加 CAPACITY_OK。';
const domains=['导入解析','节点资料','项目切换','会话归档','子树导航','搜索排序','并发执行','错误展示','附件预览','远程运行','缓存失效','配置同步'];
const events=[
  '讨论最小复现范围，保留用户已有输入，未把建议当作完成证据。',
  '记录了一次只读状态核对：可见结果与落盘文件一致；未运行外部服务。',
  '调整方案说明的术语，展示层不应替代真实持久化；本段没有新增用户决定。',
  '对比本地与集成环境路径，候选输出仍待最终验收，未变更接口约定。',
  '清理重复的进度旁白，仅在实验记录中保留现象；未做线上发布。',
  '检查成功与失败两条展示路径，没有新增阻塞条件，保持恢复入口可见。',
  '记录依赖顺序和已有回执，不重放成功写入，未扩大本次任务的范围。'
];
const anchors=[
  '用户确定最终服务接口为 POST /api/v2/people，不使用之前的 /api/v1/person。',
  '用户把预算从900更正为720，旧预算900作废。验收码为 TULIP-73。',
  '工具报告数据迁移 MIGRATION-28 已成功保存，不得再次执行迁移；目前只验证了本地样例。',
  '扫描版无法OCR时必须明确未读，不得伪造全文结论。验收证据保存为 evidence/people-acceptance.json。',
  '回滚基线是提交 a19c7e2；尚未解决的问题是远程测试环境缺少 PostgreSQL 扩展 pg_trgm。'
];
function history(target){
  const messages=[];
  let count=0,anchor=0;
  while(estimateContextTokens([{role:'system',content:systemPrompt},...messages,{role:'user',content:finalRequest}])<target){
    if(count%45===0&&anchor<anchors.length)messages.push({role:'user',content:anchors[anchor++]});
    const domain=domains[count%domains.length];
    const content=Array.from({length:7},(_,j)=>`记录${count}-${j}：${domain}的样例${(count*17+j*13)%997}，${events[(count+j)%events.length]}`).join('\n');
    messages.push({role:count%2?'assistant':'user',content});count++;
  }
  // Facts are dispersed through the historical prefix, not repeated in the
  // retained latest request. Make sure smaller histories include all anchors.
  while(anchor<anchors.length)messages.splice(Math.floor(messages.length*anchor/anchors.length),0,{role:'user',content:anchors[anchor++]});
  messages.push({role:'user',content:finalRequest});
  return messages;
}
const sizes=[70000,130000];
if(process.argv.includes('--dry-run')){
  console.log(JSON.stringify(sizes.map(target=>{const m=history(target);return {target,estimatedTokens:estimateContextTokens([{role:'system',content:systemPrompt},...m]),messages:m.length,sourceBytes:Buffer.byteLength(JSON.stringify(m))};})));
}else if(!process.argv.includes('--network-ready')){
  const child=spawn(process.execPath,[import.meta.filename,'--network-ready'],{env:await localNetworkEnvironment(),stdio:'inherit'});
  process.exitCode=await new Promise(resolve=>child.once('close',resolve));
}else{
  const configured=loadDeepSeekConfig(process.cwd(),{environment});
  console.log(JSON.stringify({event:'start',model:configured.model,configuredWindow:configured.contextWindowTokens,cases:sizes,concurrency:4}));
  async function run(target,mode){
    const messages=history(target),original=JSON.stringify(messages);
    const result=await startDeepSeekTurn({cwd:process.cwd(),waitForCompletion:true,historyPolicy:'full',messages,
      environment:{...environment,MODEL_AGENT_MAIN_CONTEXT_WINDOW:String(mode==='raw'?1000000:configured.contextWindowTokens)},
      runtimeFactory:async()=>({systemPrompt,tools:[],skillCount:0,hookSources:[],hooks:async()=>({blocked:false,context:''})}),
      onNotification:message=>{if(message.method.startsWith('context/compaction-'))console.log(JSON.stringify({event:message.method,target,mode,...message.params,message:undefined,threadId:undefined,turnId:undefined}));}
    });
    const output=result.output||'';
    const checks={completed:result.status==='completed',unchanged:JSON.stringify(messages)===original,
      path:output.includes('/api/v2/people'),budget:output.includes('720'),code:output.includes('TULIP-73'),
      migration:output.includes('MIGRATION-28'),scan:output.includes('伪造')||output.includes('未读')||output.includes('不得编造'),
      evidence:output.includes('evidence/people-acceptance.json'),baseline:output.includes('a19c7e2'),pending:output.includes('pg_trgm'),marker:output.includes('CAPACITY_OK')};
    const item={target,mode,model:result.timing.model,status:result.status,error:result.error,sourceBytes:Buffer.byteLength(original),checks,output,
      totalMs:result.timing.totalMs,compactions:result.timing.compactions||[],
      rounds:result.timing.rounds.map(r=>({round:r.round,model:r.model,totalMs:r.totalMs,contextInput:r.contextInput,requestBytes:r.requestBytes,tokenUsage:r.tokenUsage})),
      summaryRequests:(result.timing.summaryRequests||[]).map(s=>({purpose:s.purpose,status:s.status,totalMs:s.totalMs,requestBytes:s.requestBytes,outputBytes:s.outputBytes,outputBudgetBytes:s.outputBudgetBytes,tokenUsage:s.tokenUsage}))};
    console.log(JSON.stringify({event:'case-completed',...item,output:undefined}));return item;
  }
  const started=Date.now();
  const cases=await Promise.all(sizes.flatMap(target=>['raw','compact'].map(mode=>run(target,mode))));
  const comparisons=sizes.map(target=>{
    const raw=cases.find(c=>c.target===target&&c.mode==='raw'),compact=cases.find(c=>c.target===target&&c.mode==='compact');
    const before=raw.rounds[0]?.tokenUsage?.inputTokens,after=compact.rounds[0]?.tokenUsage?.inputTokens;
    const compactions=compact.compactions.filter(c=>c.phase==='completed');
    return {target,beforeActualTokens:before,afterActualTokens:after,reductionPercent:before>0&&after>0?100*(1-after/before):null,
      beforeEstimatedTokens:raw.rounds[0]?.contextInput?.rawEstimateTokens,afterEstimatedTokens:compact.rounds[0]?.contextInput?.rawEstimateTokens,
      compactionCount:compactions.length,summaryRequestCount:compact.summaryRequests.length,compactionMs:compactions.reduce((sum,c)=>sum+c.durationMs,0),
      summaryActualInputTokens:compact.summaryRequests.reduce((sum,s)=>sum+(s.tokenUsage?.inputTokens||0),0),summaryActualOutputTokens:compact.summaryRequests.reduce((sum,s)=>sum+(s.tokenUsage?.outputTokens||0),0),
      sameModel:raw.model===compact.model,rawChecks:raw.checks,compactChecks:compact.checks};
  });
  const report={checkedAt:new Date().toISOString(),scope:'真实配置模型；默认生产压缩窗口；两档合成工程相关历史；同输入原文与压缩对照；最小无Hook只读runtime；不是业务重放或完整工作质量基准。full策略仅用于隔离压缩层，不改变生产树＋有效用户历史策略。',configuredWindow:configured.contextWindowTokens,wallMs:Date.now()-started,comparisons,cases};
  const reportPath=`docs/context-compression-capacity-live-${new Date().toISOString().replace(/[:.]/g,'-')}.json`;
  await writeFile(reportPath,JSON.stringify(report,null,2)+'\n',{flag:'wx'});
  console.log(JSON.stringify({event:'report',reportPath,...report,cases:undefined}));
  assert.ok(cases.every(c=>Object.values(c.checks).every(Boolean)),'memory spot-check failed; inspect saved report');
  assert.ok(comparisons.every(c=>c.sameModel&&c.compactionCount===1&&c.beforeActualTokens>c.afterActualTokens),'invalid before/after comparison');
}
