// Paired, synthetic task: real model + real Git coordinator + one final model
// checker. Predefined allocation isolates execution width, not planner quality.
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,readFile,writeFile} from 'node:fs/promises';
import {spawn} from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import {createHash} from 'node:crypto';
import {createParallelCodexCoordinator} from '../server/codex-coordinator.js';
import {startDeepSeekTurn,loadDeepSeekConfig} from '../server/deepseek-run.js';
import {localNetworkEnvironment} from '../server/network-environment.js';

const source=path.resolve(import.meta.dirname,'..');
if(!process.argv.includes('--network-ready')){
  const child=spawn(process.execPath,[import.meta.filename,'--network-ready'],{env:await localNetworkEnvironment(),stdio:'inherit'});
  process.exitCode=await new Promise(resolve=>child.once('close',resolve));
}else{
  const environment={TASK_TREE_GLOBAL_ENV_FILE:'/Library/hyf/并行ide/.env'};
  const config=loadDeepSeekConfig(source,{environment});
  const stamp=new Date().toISOString().replace(/[:.]/g,'-');
  const reportFile=path.join(source,`docs/parallel-document-live-${stamp}.json`);
  const sectionSpecs=[
    {id:'01',title:'重试与幂等',facts:['操作号 R-31','最多请求 3 次','首次等待 2 秒','第二次等待 4 秒','总退避 6 秒','已成功写入不重放'],topic:'网络请求失败后的退避、幂等与不重放成功写入'},
    {id:'02',title:'依赖与关键路径',facts:['A 用时 6 分钟','B 用时 9 分钟','C 用时 4 分钟','C 依赖 A 和 B','总墙钟 13 分钟','资源工作量 19 分钟'],topic:'A与B立即并行、C依赖两者，说明墙钟与资源工作量不可混用'},
    {id:'03',title:'缓存与过期',facts:['容量为 2','TTL 为 10 秒','t=0 写入 a 和 b','t=3 读取 a','t=4 写入 c','b 被淘汰','t=10 时 a 过期'],topic:'可注入时钟的LRU加TTL，不定时器清理、读取清除过期，逐步解释示例'},
    {id:'04',title:'分支消息与续接',facts:['咨询号 Q-17','A 的检查点是继续缓存测试','B 的回复字段是 id/error','同一会话边界批量投递','持久化失败不确认送达','不额外创建回答会话'],topic:'并行分支批量咨询、持久收件箱、恢复自己的任务，避免接管别人的任务'}
  ];
  const shared='交付4个中文独立章节文件 sections/01.md 至 sections/04.md。每节600—900汉字，依次包含：问题、规则、逐步例子、常见错误。统一文档接口：首行严格为 # <两位编号> <本节标题>（例如 # 01 重试与幂等），四段标题严格为 ## 问题、## 规则、## 逐步例子、## 常见错误，不另造章号或标题层级。事实标记原文各出现至少一次，解释不能互相矛盾。章节各自独立，不互相改写；最终由宿主按01到04顺序确定性拼接为deliverable.md，不另开组装Agent。不读写其它项目或秘密，不联网，不伪造测试。';
  const sectionsInstruction=sections=>sections.map(section=>`章节${section.id}《${section.title}》：${section.topic}。写入sections/${section.id}.md。必须逐字包含这些事实标记：${section.facts.join('；')}。`).join('\n');
  const report={createdAt:new Date().toISOString(),model:config.model,design:{variant:'shared-document-schema-and-role-specific-review-evidence',widths:[1,4],repeats:1,
    lifecycle:'真实模型、完整生产共享runtime、全局Hook、生产协调器、Git增量整合、唯一最终LLM验收；各组同一合成输入和质量规则，预定义分工，不额外规划调用。',
    limitations:['单次小样本，不证明所有任务都应多Agent。','不验证自动planner选择或10—15分钟粒度最优性。','两组同时运行，可能共享上游吞吐。','最终文档为确定性宿主组装，不要求多个Agent并发覆盖同一文件。']},cases:[]};
  const sourceFiles=['server/codex-coordinator.js','server/deepseek-run.js','server/peer-mailbox.js'];
  report.sourceHashes=Object.fromEntries(await Promise.all(sourceFiles.map(async file=>[file,createHash('sha256').update(await readFile(path.join(source,file))).digest('hex')])));
  let saveQueue=Promise.resolve();
  const save=()=>{const snapshot=JSON.stringify(report,null,2)+'\n';const next=saveQueue.catch(()=>{}).then(()=>writeFile(reportFile,snapshot));saveQueue=next;return next;};
  function tokenTotals(turns){
    let inputTokens=0,outputTokens=0,totalTokens=0,missingUsage=0,requests=0;
    for(const turn of turns)for(const request of [...(turn.timing?.rounds||[]),...(turn.timing?.summaryRequests||[])]){
      if(!request.tokenUsage){missingUsage++;continue;}
      const usage=request.tokenUsage;inputTokens+=usage.inputTokens||0;outputTokens+=usage.outputTokens||0;totalTokens+=usage.totalTokens||0;requests++;
    }
    return {inputTokens,outputTokens,totalTokens,missingUsage,requests,complete:missingUsage===0&&requests>0};
  }
  async function runCase(width){
    const root=await mkdtemp(path.join(os.tmpdir(),`parallel-document-${width}-`));
    await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 合成文档交付\n- Problem: 完整交付四节教程。\n- Metrics: 事实正确，章节完整，无其它树修改。\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
    await writeFile(path.join(root,'AGENTS.md'),'# 合成实验\n只执行用户给定完整任务，不访问外部目录。自己的执行节点是汇报入口，不更改来源ROOT。\n');
    const turns=[],starts=[],ends=[];let active=0,maxActive=0;
    const begin=Date.now();
    const invoke=role=>async options=>{
      const taskId=options.prompt?.match(/^Task id: (.+)$/m)?.[1]||'review';
      if(role==='worker'){active++;maxActive=Math.max(maxActive,active);starts.push({taskId,at:Date.now()-begin});}
      console.log(JSON.stringify({event:'turn_started',width,role,taskId}));
      try{
        const result=await startDeepSeekTurn({...options,environment:{...environment,...options.environment}});
        turns.push({role,taskId,status:result.status,error:result.error,timing:result.timing});
        report.activeCases ||= {};report.activeCases[width]={root,turns,workerStarts:starts,workerEnds:ends};await save();
        return result;
      }finally{if(role==='worker'){active--;ends.push({taskId,at:Date.now()-begin});}}
    };
    const coordinator=createParallelCodexCoordinator({projectRoot:root,startTurn:invoke('worker'),reviewTurn:invoke('review')});
    const baseInstruction='按共享约定写完分配章节。事实标记原文必须保留，并在上下文中解释。读写文件工具可批量调用。完成后只一次回写自己的执行节点结果。本小实验分工已固定，不继续拆分，不重复检查其它章节。\n';
    const jobs=width===1?[{taskId:'all',nodeId:'ROOT',title:'完成全部四节',instruction:baseInstruction+sectionsInstruction(sectionSpecs),writeSet:['sections/**']}]:
      sectionSpecs.map(section=>({taskId:'section-'+section.id,nodeId:'ROOT',title:section.title,instruction:baseInstruction+sectionsInstruction([section]),writeSet:[`sections/${section.id}.md`]}));
    let final;
    try{
      const started=await coordinator.start(jobs,{nodeId:'ROOT',treeId:'method',incremental:true,finalReviewOnly:true,
        objective:'交付四节中文工程教程；按共享规则逐节核对事实与连贯解释，每节应有问题、规则、逐步例子、常见错误，必要修复在这一次验收会话完成。'+sectionsInstruction(sectionSpecs),sharedContract:shared});
      final=await coordinator.wait(started.id);await coordinator.drain();
      const texts=await Promise.all(sectionSpecs.map(section=>readFile(path.join(root,'sections',section.id+'.md'),'utf8').catch(()=>'')));
      const quality=sectionSpecs.map((section,i)=>({id:section.id,chars:texts[i].length,hanChars:(texts[i].match(/[\u3400-\u9fff]/g)||[]).length,
        allFacts:section.facts.every(fact=>texts[i].includes(fact)),
        structure:texts[i].split('\n')[0]===`# ${section.id} ${section.title}`&&['问题','规则','逐步例子','常见错误'].every(heading=>texts[i].includes('## '+heading))}));
      const combined=texts.join('\n\n---\n\n');await writeFile(path.join(root,'deliverable.md'),combined);
      const result={width,root,runId:started.id,status:final.status,error:final.error||'',wallMs:Date.now()-begin,maxActive,
        workerStarts:starts,workerEnds:ends,review:final.review,quality,tokens:tokenTotals(turns),turns,
        criticalWorkerMs:Math.max(...starts.map(start=>(ends.find(end=>end.taskId===start.taskId)?.at||start.at)-start.at)),
        reviewCount:turns.filter(turn=>turn.role==='review').length,
        events:final.events.filter(event=>event.type!=='final_review_progress'||event.notification?.method!=='item/updated').map(event=>
          event.type==='final_review_progress'&&event.notification?.method==='tool/completed'
            ?{...event,notification:{...event.notification,params:{...event.notification.params,result:undefined}}}:event),
        passed:final.status==='accepted'&&quality.every(item=>item.allFacts&&item.structure&&item.hanChars>=600&&item.hanChars<=900)};
      report.cases.push(result);await save();
      console.log(JSON.stringify({event:'case_completed',width,status:result.status,wallMs:result.wallMs,maxActive,tokens:result.tokens,passed:result.passed}));
    }catch(error){report.cases.push({width,root,status:'harness-failed',error:error.message,wallMs:Date.now()-begin,turns});await save();}
  }
  await save();console.log(JSON.stringify({event:'experiment_started',model:config.model,reportFile,widths:[1,4]}));
  await Promise.all([1,4].map(runCase));
  const single=report.cases.find(item=>item.width===1),parallel=report.cases.find(item=>item.width===4);
  report.finishedAt=new Date().toISOString();
  report.comparison={eligible:Boolean(single?.passed&&parallel?.passed),wallSpeedup:single?.wallMs/parallel?.wallMs,
    tokenRatio:single?.tokens?.complete&&parallel?.tokens?.complete?parallel.tokens.totalTokens/single.tokens.totalTokens:null};
  await save();console.log(JSON.stringify({event:'experiment_completed',reportFile,comparison:report.comparison}));
  process.exitCode=report.comparison.eligible?0:1;
}
