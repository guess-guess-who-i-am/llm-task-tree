// Real configured model + installed global Hooks + shared tool broker. This is
// an isolated capability/omission-recovery smoke test, not a quality benchmark.
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {startDeepSeekTurn} from '../server/deepseek-run.js';
import {createSharedAgentRuntime} from '../server/shared-agent-worker.js';
import {createWorkerDeliveryGuard} from '../server/execution-coordination.js';

const source=path.resolve(import.meta.dirname,'..');
const cwd=await mkdtemp(path.join(os.tmpdir(),'worker-runtime-live-'));
const output=path.join(source,'docs/worker-runtime-live-20261023.json');
const job={workerPath:cwd,deliverables:[...Array.from({length:4},(_,i)=>({path:`test-${i+1}.cjs`,mode:'present'})),{path:'evidence.md',mode:'present'}]};
const facts={kind:'isolated-live-capability-smoke',startedAt:new Date().toISOString(),hooks:[],tools:[]};
try {
  await writeFile(path.join(cwd,'task-tree.md'),'# LLM Task Graph\n## ROOT - 隔离能力验收\n- Problem: 验证独立工具并行和交付缺项续接\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
  const guard=createWorkerDeliveryGuard(job,{projectRoot:cwd});
  const result=await startDeepSeekTurn({cwd,waitForCompletion:true,persistDialogue:false,
    environment:{TASK_TREE_PROJECT_ROOT:source,TASK_TREE_CONTEXT_NODE_ID:'ROOT',TASK_TREE_QUALITY_MODE:'advisory',
      MODEL_AGENT_MAIN_HEADERS_TIMEOUT_MS:'30000',MODEL_AGENT_MAIN_STREAM_IDLE_TIMEOUT_MS:'30000'},
    prompt:'这是隔离的子分支运行能力验收，不修改任何外部项目。分别创建 test-1.cjs 到 test-4.cjs，使用 Node assert 验证四个简单且互不依赖的算术断言；每个测试等待约200毫秒再结束，便于测量真实重叠。随后在同一轮发出四个 exec_command 工具调用，每条只运行一个测试，全部 parallel:true；不合成一条串行命令。成功后用中文简短报告。不要为了这个简单任务再拆 Agent。',
    systemPrompt:'只执行这份隔离能力验收；全局规则和适用方法照常加载。不要访问密钥或外部业务文件。',
    completionGuard:guard,
    runtimeFactory:async options=>{
      const runtime=await createSharedAgentRuntime(options),hooks=runtime.hooks;
      facts.runtime={workerPid:runtime.worker?.pid,skillCount:runtime.skillCount,indexFile:runtime.indexFile,
        instructionSources:runtime.instructionSources,hookSources:runtime.hookSources,
        parallelShellSchema:runtime.tools.find(tool=>tool.function.name==='exec_command')?.function.parameters.properties.parallel};
      runtime.hooks=async(event,input)=>{
        const result=await hooks(event,input);
        if(['SessionStart','UserPromptSubmit'].includes(event))facts.hooks.push({event,
          hasGlobalParallelReminder:/Complete tasks quickly|5 to 8|独立.*并行/.test(result.context||''),
          blocked:result.blocked,reports:(result.reports||[]).map(({durationMs,source})=>({durationMs,source}))});
        return result;
      };
      return runtime;
    },
    onNotification:notification=>{
      if(notification.method==='tool/started')facts.tools.push({name:notification.params.toolName,
        parallel:notification.params.arguments?.parallel===true});
    }
  });
  facts.status=result.status;facts.error=result.error;
  facts.model=result.timing?.model;facts.totalMs=result.timing?.totalMs;
  facts.rounds=result.timing?.rounds?.length;
  facts.commandPools=(result.timing?.readWaves||[]).filter(wave=>wave.kind==='commands');
  facts.deliveryContinuations=(result.timing?.continuations||[]).filter(item=>item.reason==='delivery').length;
  facts.deliveryReceipt=job.deliveryReceipt;
  facts.finishedAt=new Date().toISOString();
  await mkdir(path.dirname(output),{recursive:true});await writeFile(output,JSON.stringify(facts,null,2)+'\n');
  console.log(JSON.stringify({status:facts.status,model:facts.model,totalMs:facts.totalMs,rounds:facts.rounds,
    skillCount:facts.runtime?.skillCount,hookCount:facts.runtime?.hookSources?.length,globalReminder:facts.hooks.some(h=>h.hasGlobalParallelReminder),
    commandPeak:Math.max(0,...facts.commandPools.map(pool=>pool.width)),deliveryContinuations:facts.deliveryContinuations,output,error:facts.error},null,2));
  assert.equal(result.status,'completed',result.error?.message);
  assert.ok(facts.runtime.parallelShellSchema);
  assert.ok(facts.hooks.some(h=>h.hasGlobalParallelReminder),'installed global concurrency reminder was actually injected');
  assert.ok(facts.commandPools.some(pool=>pool.width>=4),'real model chose and ran four commands together');
  assert.ok(facts.deliveryContinuations>=1,'injected omission was supplemented in the same session');
  assert.ok(job.deliveryReceipt.every(item=>item.status==='satisfied'));
} finally {await rm(cwd,{recursive:true,force:true});}
