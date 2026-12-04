import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {startDeepSeekTurn} from '../server/deepseek-run.js';
import {localNetworkEnvironment} from '../server/network-environment.js';

// Real configured model, synthetic read-only history. Intentionally small test
// window forces real compaction; never resumes or mutates a business task.
if(!process.argv.includes('--network-ready')) {
  const child=spawn(process.execPath,[import.meta.filename,'--network-ready'],{env:await localNetworkEnvironment(),stdio:'inherit'});
  process.exitCode=await new Promise(resolve=>child.once('close',resolve));
} else {
  let probes=0;
  const keyFacts='测试工程历史：接口是 POST /api/v2/people；验收码是 TULIP-73；旧预算900已经更正为720；成功保存动作已经执行，不得重放。';
  const messages=[{role:'user',content:keyFacts+'\n历史检查：保留原文，不把旁白当验收。'.repeat(65)},
    ...Array.from({length:3},(_,i)=>({role:'assistant',content:`第${i}段历史操作记录：`+'已读同一资料，暂无新增决定；不重复读取。'.repeat(55)})),
    {role:'user',content:'这是只读记忆交接验收，不执行真实任务。请调用 probe_status 一次，收到回执后不要再调。最后只报告历史里的接口路径、验收码、更正后预算、探针返回值，并包含 HANDOFF_OK。不得读写任何文件。'}];
  const original=JSON.stringify(messages);
  const result=await startDeepSeekTurn({cwd:process.cwd(),waitForCompletion:true,historyPolicy:'full',messages,
    environment:{TASK_TREE_GLOBAL_ENV_FILE:'/Library/hyf/并行ide/.env',MODEL_AGENT_MAIN_CONTEXT_WINDOW:'8192'},
    runtimeFactory:async()=>({systemPrompt:'只完成只读记忆交接验收，中文答复，不执行树内任务。历史明确更正覆盖旧值。',tools:[],skillCount:0,hookSources:[],hooks:async()=>({blocked:false,context:''})}),
    tools:[{type:'function',function:{name:'probe_status',description:'只读探针，只需一次，不写文件。',parameters:{type:'object',properties:{},additionalProperties:false}}}],
    toolHandler:async name=>{
      assert.equal(name,'probe_status');probes++;
      return {ok:true,reading:'NEON-42',details:'只读扫描日志，无新增决定。'.repeat(320),tailConstraint:'探针已完成，切勿重放；最终必须报告 NEON-42。'};
    }});
  const assertions={completed:result.status==='completed',realCompaction:(result.timing.compactions||[]).some(c=>c.phase==='completed'),
    realSummaryRequests:(result.timing.summaryRequests||[]).length>0,probeExactlyOnce:probes===1,
    path:result.output.includes('/api/v2/people'),acceptanceCode:result.output.includes('TULIP-73'),
    correction:result.output.includes('720'),tailFact:result.output.includes('NEON-42'),marker:result.output.includes('HANDOFF_OK'),
    originalUnchanged:JSON.stringify(messages)===original};
  console.log(JSON.stringify({scope:'真实配置模型、合成相关历史、强制小窗口的只读交接验收；不是原业务任务重放或生产全局Hook测试',
    checkedAt:new Date().toISOString(),model:result.timing.model,status:result.status,error:result.error,assertions,
    timing:{totalMs:result.timing.totalMs,rounds:result.timing.rounds.map(r=>({round:r.round,totalMs:r.totalMs,tokenUsage:r.tokenUsage})),
      compactions:result.timing.compactions,summaryRequests:result.timing.summaryRequests?.map(s=>({purpose:s.purpose,status:s.status,totalMs:s.totalMs,outputBytes:s.outputBytes,outputBudgetBytes:s.outputBudgetBytes,tokenUsage:s.tokenUsage}))}}));
  assert.ok(Object.values(assertions).every(Boolean),'live handoff assertions failed');
}
