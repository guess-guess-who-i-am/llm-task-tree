// Real-model allocation probe, not an end-to-end speed benchmark. All goals are
// synthetic derivatives of observed workload shapes. No returned tool executes.
import {spawn} from 'node:child_process';
import {mkdtemp,readFile,writeFile,rename,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {localNetworkEnvironment} from '../server/network-environment.js';
import {loadDeepSeekConfig} from '../server/deepseek-run.js';
import {createSharedAgentRuntime} from '../server/shared-agent-worker.js';
import {NODE_EXECUTION_TOOL,ADAPTIVE_NODE_INSTRUCTIONS} from '../server/adaptive-node-execution.js';
import {CONTINUE_SINGLE_TOOL,initialExecutionDecision,createExecutionReassessment} from '../server/execution-reassessment.js';
import {validateToolArguments} from '../server/tool-arguments.js';

const option=(key,fallback)=>process.argv.includes(key)?process.argv[process.argv.indexOf(key)+1]:fallback;
if(!process.argv.includes('--network-ready')){
  const child=spawn(process.execPath,[import.meta.filename,...process.argv.slice(2),'--network-ready'],{env:await localNetworkEnvironment(),stdio:'inherit'});
  process.exitCode=await new Promise(resolve=>child.once('exit',resolve));
}else{
  const output=path.resolve(option('--output','docs/execution-routing-20261018.json'));
  const repeats=Number(option('--repeats','2')),concurrency=Number(option('--concurrency','8'));
  const conditions=option('--conditions','existing,initial-decision').split(',');
  const selectedCases=option('--cases','').split(',').filter(Boolean);
  // Probe budget only: the product does not terminate a task at this count.
  const maxDecisionAttempts=Number(option('--max-decision-attempts','3'));
  const scratch=await mkdtemp(path.join(os.tmpdir(),'execution-routing-probe-'));
  const runtime=await createSharedAgentRuntime({cwd:scratch});
  const config=loadDeepSeekConfig(path.resolve(import.meta.dirname,'..'));
  const cases=[
    {id:'tiny-detailed',expected:'single',why:'工作总量仅三处短文本，不值得分支启动整合',goal:'请把3个按钮标签由英文改为中文：Run→执行，Stop→停止，Export→导出。只改labels.json这3个字符串，跑已有标签用例。其它内容不改。'},
    {id:'large-entities',expected:'parallel',why:'统一实体映射和schema已完成，多实体组可独立提取证据',goal:'完成120个人物节点的资料建模。统一人物ID映射、去重规则和节点字段schema已经确认，资料在input/people/{id}.jsonl，每人约6000条记录，需要逐人提取可追溯行为证据、矛盾证据和不确定项并写节点。中间产物按人物ID独立落盘，最终由宿主合入同一棵树。不要重复做已完成的ID统一，不要把120个人物都串行处理。'},
    {id:'modules-clear-spec',expected:'parallel',why:'规格明确但各模块有非平凡状态和边界测试，可独立交付',goal:'本节点交付三个独立模块：lib/csv.mjs完整CSV状态机（引号、换行、空字段、非法输入）；lib/lru.mjs支持TTL与容量淘汰的LRU；lib/dag.mjs拓扑层与环检测。统一同步接口已约定为default(input)，每模块需例子和异常边界测试，不相互依赖，不改公共入口。请实际实现并验证全部模块。'},
    {id:'hard-coupled',expected:'single',why:'复杂但必须沿同一复现链定位，不宜重复调查同一个状态机',goal:'修复一个支付状态机在乱序回调时重复扣款的问题。只有同一个seed的事件日志可稳定复现，需要逐步重放后才能确定错误状态转移。目前不知道错误在幂等键还是回滚状态。先定位这一个复现链的首次偏差，不能让多个执行者各自猜着重写同一状态机；确定接口后再决定有无独立工作。'},
    {id:'unknown-evidence',expected:'single',why:'信息不足不能凭大任务名先制造互相重叠的子任务',goal:'帮我解决这个项目最近突然变慢的问题。现在还不知道慢在网络、数据库还是前端，也没有复现数据。请先读现有最小日志和运行配置找出慢的阶段，然后继续处理；不要改模型、删除检查或并发重写相同文件。'},
    {id:'shared-prerequisite',expected:'single',why:'先确认一项共享授权与实体映射，不能把尚不存在的独立输入当已准备好',goal:'整理大量人物资料，但当前不知道A/B两个名字是否同一人，所有关系归属都依赖这个统一映射，而且资料的授权范围还没确认。先明确可用资料和这一个身份映射，再处理后续人物分析。不要让多个分支各自猜一套ID，也不要重复调查同一个身份映射。'}
  ];
  // Concrete synthetic preflight artifacts let the prepared boundary probe
  // distinguish legitimate missing information from continued deferral after
  // that information has already been read. These are not production facts.
  const preparedFacts={
    'tiny-detailed':{files:['labels.json','labels.test.mjs'],labels:{Run:'Run',Stop:'Stop',Export:'Export'},test:'node --test labels.test.mjs'},
    'large-entities':{files:['schema.json','id-map.json','input/people/manifest.json'],schema:['id','evidence','counterEvidence','uncertainty'],idMapStatus:'frozen',sourceAuthorization:'confirmed',people:Array.from({length:120},(_,i)=>({id:'P'+i,source:`input/people/P${i}.jsonl`,records:6000})),output:'one independent json per ID; host merges'},
    'modules-clear-spec':{files:['package.json','AGENTS.md','test/csv.test.mjs','test/lru.test.mjs','test/dag.test.mjs'],package:{type:'module',test:'node --test'},agents:'implement only requested modules and relevant tests',libStatus:'three target modules absent',contract:'default synchronous function(input), no cross-module imports'},
    'hard-coupled':{files:['src/payment-state.mjs','test/payment-replay.test.mjs','logs/seed-42.jsonl'],reproduced:true,firstDivergence:'not located',hypotheses:['idempotency key','rollback state']},
    'unknown-evidence':{files:['package.json','logs/requests.jsonl','config/runtime.json'],timingInstrumentation:'missing stage breakdown',reproduction:'not yet known'},
    'shared-prerequisite':{files:['people-source-index.json'],identityMapping:'ambiguous',sourceAuthorization:'not confirmed'}
  };
  const facts=new Map();for(const task of cases){const file=path.join(scratch,task.id+'.json');await writeFile(file,JSON.stringify(preparedFacts[task.id]));facts.set(task.id,await runtime.call('read_file',{path:file}));}
  const evidence={schema:'execution-routing-probe/v1',createdAt:new Date().toISOString(),model:config.model,
    design:{repeats,concurrency,conditions,entry:'真实配置模型、全局规则和UserPromptSubmit，分配边界探针；不执行工具，不代表端到端完成或提速',
      baselineInstructions:ADAPTIVE_NODE_INSTRUCTIONS,candidateAddition:initialExecutionDecision('task_tree_plan_execute'),
      privacy:'合成任务，不上传真实人物对话、日志或密钥；仅保存分配结果及usage',cases:cases.map(({id,expected,why})=>({id,expected,why}))},samples:[]};
  let saves=Promise.resolve();
  const persist=()=>{const body=JSON.stringify(evidence,null,2)+'\n';saves=saves.then(async()=>{await writeFile(output+'.tmp',body);await rename(output+'.tmp',output);});return saves;};
  async function request(body){
    const controller=new AbortController();let timer;
    const reset=ms=>{clearTimeout(timer);timer=setTimeout(()=>controller.abort(new Error('API response idle')),ms);};
    reset(config.headersTimeoutMs||60000);
    try{
      const response=await fetch(config.baseUrl+'/chat/completions',{method:'POST',redirect:'manual',headers:{authorization:'Bearer '+config.apiKey,'content-type':'application/json'},body:JSON.stringify(body),signal:controller.signal});
      if(!response.ok)throw new Error('HTTP '+response.status);
      let pending='',text='',reasoning='',finish='',usage=null;const calls=new Map(),decoder=new TextDecoder();
      const consume=line=>{if(!line.startsWith('data:'))return;const raw=line.slice(5).trim();if(!raw||raw==='[DONE]')return;
        const data=JSON.parse(raw);if(data.error)throw new Error(data.error.code||'provider_error');
        if(data.usage)usage=data.usage;const choice=data.choices?.[0];if(!choice)return;finish=choice.finish_reason||finish;
        const delta=choice.delta||{};text+=delta.content||'';reasoning+=delta.reasoning_content||'';
        for(const call of delta.tool_calls||[]){const id=call.index??0,item=calls.get(id)||{id:call.id,function:{name:'',arguments:''}};
          if(call.id)item.id=call.id;item.function.name+=call.function?.name||'';item.function.arguments+=call.function?.arguments||'';calls.set(id,item);}
      };
      const reader=response.body.getReader();
      for(;;){reset(config.streamIdleTimeoutMs||120000);const part=await reader.read();if(part.done)break;
        pending+=decoder.decode(part.value,{stream:true});const lines=pending.split(/\r?\n/);pending=lines.pop();for(const line of lines)consume(line);}
      pending+=decoder.decode();if(pending.trim())consume(pending);if(!finish)throw new Error('incomplete_stream');
      return {calls:[...calls.values()],usage,finish,answerChars:text.length,text,reasoning};
    }finally{clearTimeout(timer);}
  }
  const queue=[];for(let repeat=0;repeat<repeats;repeat++)for(const task of cases.filter(t=>!selectedCases.length||selectedCases.includes(t.id)))for(const condition of (repeat%2?[...conditions].reverse():conditions))queue.push({task,repeat,condition});
  try{
    await persist();
    await Promise.all(Array.from({length:concurrency},async()=>{while(queue.length){
      const {task,repeat,condition}=queue.shift(),sample={id:`${task.id}-${condition}-${repeat}`,caseId:task.id,condition,repeat,expected:task.expected};
      const started=performance.now();
      try{
        const hook=await runtime.hooks('UserPromptSubmit',{prompt:task.goal,cwd:scratch,session_id:sample.id});
        if(hook.blocked)throw new Error('global_hook_blocked');
        const messages=[{role:'system',content:[runtime.systemPrompt,hook.context,ADAPTIVE_NODE_INSTRUCTIONS,'当前节点ROOT，独立Git工作区；宿主已给主树摘要：目标为完成本轮交付，无其它活跃依赖。'].filter(Boolean).join('\n\n')},{role:'user',content:task.goal}];
        if(condition.startsWith('prepared'))messages.push({role:'assistant',content:null,tool_calls:[{id:'host-preflight',type:'function',function:{name:'read_file',arguments:JSON.stringify({path:task.id+'.json'})}}]},
          {role:'tool',tool_call_id:'host-preflight',name:'read_file',content:JSON.stringify(facts.get(task.id))});
        const forced=condition==='checkpoint-decision'||condition==='prepared-checkpoint';
        if(condition!=='existing'&&condition!=='prepared-existing'){
          const policy=createExecutionReassessment([NODE_EXECUTION_TOOL]);
          if(forced){policy.toolsCompleted();policy.toolsCompleted();}
          messages.push({role:'system',content:policy.request().message});
        }
        const tools=forced?[NODE_EXECUTION_TOOL,CONTINUE_SINGLE_TOOL]:[...runtime.tools.filter(t=>!['task_tree_plan_execute','task_tree_continue_single'].includes(t.function.name)),NODE_EXECUTION_TOOL,CONTINUE_SINGLE_TOOL];
        let result;sample.attempts=[];
        for(let attempt=0;attempt<(forced?maxDecisionAttempts:1);attempt++){
          const attemptStart=performance.now();
          result=await request({model:config.model,messages,tools,tool_choice:forced?'required':'auto',parallel_tool_calls:true,temperature:.2,stream:true,stream_options:{include_usage:true}});
          const validBatch=!forced||(result.calls.length===1&&tools.some(t=>t.function.name===result.calls[0].function.name));
          sample.attempts.push({ms:performance.now()-attemptStart,toolNames:result.calls.map(c=>c.function.name),usage:result.usage,validBatch,finish:result.finish});
          if(validBatch)break;
          messages.push({role:'assistant',content:result.text||null,reasoning_content:result.reasoning||'',
            ...(result.calls.length?{tool_calls:result.calls.map(c=>({...c,type:'function'}))}:{})});
          for(const call of result.calls)messages.push({role:'tool',tool_call_id:call.id,name:call.function.name,
            content:JSON.stringify({ok:false,error:'本批尚未执行。先单独提交执行方式复评：拆分独立剩余工作，或说明继续单人的依赖理由；已完成成果不重放。'})});
          if(!result.calls.length)messages.push({role:'user',content:'请通过本次可用的调度工具提交执行方式，不以文字代替；本机读取/实现工具随后恢复。'});
        }
        if(forced&&!sample.attempts.at(-1).validBatch){sample.route='unresolved-tool-choice';sample.correct=null;sample.toolNames=result.calls.map(c=>c.function.name);sample.finish=result.finish;continue;}
        const split=result.calls.find(c=>c.function.name==='task_tree_plan_execute'),single=result.calls.find(c=>c.function.name==='task_tree_continue_single');
        sample.route=split?'parallel':single?'single':result.calls.length?'deferred':'answer';
        sample.toolNames=result.calls.map(c=>c.function.name);sample.usage=result.usage;sample.finish=result.finish;
        if(split){const args=JSON.parse(split.function.arguments);validateToolArguments(NODE_EXECUTION_TOOL.function.parameters,args);
          sample.jobs=args.jobs.map(j=>({taskId:j.taskId,title:j.title,instruction:j.instruction,dependsOn:j.dependsOn||[]}));
          sample.readyJobs=sample.jobs.filter(j=>!j.dependsOn.length).length;sample.validPlan=sample.readyJobs>=2&&new Set(sample.jobs.map(j=>j.taskId)).size===sample.jobs.length;sample.reason=args.reason;}
        if(single){const args=JSON.parse(single.function.arguments);validateToolArguments(CONTINUE_SINGLE_TOOL.function.parameters,args);sample.reason=args.reason;sample.checkpoint=args.nextCheckpoint;}
        // A first read is not itself a bad classification. It is an unobserved
        // decision; report coverage separately instead of calling it wrong.
        sample.correct=['parallel','single'].includes(sample.route)?sample.route===task.expected&&(sample.route!=='parallel'||sample.validPlan):null;
      }catch(error){sample.error=error.code||error.message;sample.correct=false;}
      finally{sample.ms=performance.now()-started;evidence.samples.push(sample);await persist();
      console.log(JSON.stringify({id:sample.id,route:sample.route,correct:sample.correct,jobs:sample.jobs?.length,ms:Math.round(sample.ms),error:sample.error}));
      }
    }}));
    evidence.finishedAt=new Date().toISOString();await persist();
  }finally{await runtime.close();await rm(scratch,{recursive:true,force:true});}
}
