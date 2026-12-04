import {readFile,writeFile} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

const input=path.resolve(process.argv[2]);
const report=JSON.parse(await readFile(input,'utf8'));
const sum=(items,key)=>items.reduce((total,item)=>total+(item[key]||0),0);
const cases=[];
for(const item of report.cases){
  const review=item.turns.find(turn=>turn.role==='review');
  const progress=(item.events||[]).filter(event=>event.type==='final_review_progress').map(event=>({...event.notification,at:event.at}));
  const threadId=progress.find(event=>event.params?.threadId)?.params.threadId;
  const dialogue=threadId?JSON.parse(await readFile(path.join(os.homedir(),'.codex/task-tree-dialogues',threadId+'.json'),'utf8')):null;
  const prompt=dialogue?.messages.find(message=>message.role==='user')?.content||'';
  const markers=['【独立合并检查】','用户目标：','Planner统一接口与验收约定','执行者报告：','实际改动文件：','从基线到候选版本的完整差异','GraphState.Current','你是该节点唯一的最终验收者'];
  const positions=markers.map(marker=>({marker,start:prompt.indexOf(marker)})).filter(marker=>marker.start>=0).sort((a,b)=>a.start-b.start);
  const promptParts=positions.map((part,i)=>({...part,chars:(positions[i+1]?.start??prompt.length)-part.start,
    percent:100*((positions[i+1]?.start??prompt.length)-part.start)/prompt.length}));
  const diffs=[...prompt.matchAll(/^diff --git a\/(.+?) b\/(.+)$/gm)];
  const diffParts=diffs.map((match,i)=>{
    const end=diffs[i+1]?.index??prompt.indexOf('GraphState.Current',match.index);
    const chars=(end>=0?end:prompt.length)-match.index;
    const file=match[2];return {file,chars,generatedExecutionMetadata:/^(?:trees\/parallel-|subtrees\/P_)/.test(file),
      sourceTree:file==='task-tree.md',flow:/^scripts\/(?:project|run)\.json$/.test(file)};
  });
  const tools=progress.filter(event=>event.method==='tool/started').map(event=>{
    const finished=progress.find(other=>other.method==='tool/completed'&&other.params.toolCallId===event.params.toolCallId);
    const args=event.params.arguments||{};
    return {at:event.at,tool:event.params.toolName,durationMs:finished?.params.durationMs,
      paths:args.path||args.file||args.paths||args.nodeId||'',
      commandPrefix:typeof(args.command||args.cmd)==='string'?(args.command||args.cmd).slice(0,200):undefined,
      argumentChars:JSON.stringify(args).length};
  });
  const timing=review?.timing||{};
  cases.push({width:item.width,status:item.status,wallMs:item.wallMs,criticalWorkerMs:item.criticalWorkerMs,
    review:{totalMs:timing.totalMs,modelMs:sum(timing.rounds||[],'totalMs'),summaryMs:sum(timing.summaryRequests||[],'totalMs'),
      hooksMs:sum(timing.hooks||[],'durationMs'),toolsMs:sum(timing.tools||[],'durationMs'),runtimeMs:timing.runtimeMs,
      rounds:timing.rounds?.length,outputTokens:(timing.rounds||[]).reduce((sum,round)=>sum+(round.tokenUsage?.outputTokens||0),0),
      reasoningChars:sum(timing.rounds||[],'reasoningChars'),outputChars:sum(timing.rounds||[],'outputChars'),
      stopHooks:(timing.hooks||[]).filter(hook=>hook.event==='Stop').map(hook=>({durationMs:hook.durationMs,reportCount:hook.reports?.length||0})),
      promptChars:prompt.length,promptParts,diffParts,
      generatedMetadataDiffChars:sum(diffParts.filter(part=>part.generatedExecutionMetadata),'chars'),
      sourceTreeDiffChars:sum(diffParts.filter(part=>part.sourceTree),'chars'),flowDiffChars:sum(diffParts.filter(part=>part.flow),'chars'),
      tools,verdict:item.review},tokens:item.tokens,quality:item.quality});
}
const analysis={source:input,checkedAt:new Date().toISOString(),cases,comparison:report.comparison,
  cautions:['模型/Hook/工具时间为资源累计，不可不加分析直接相加当墙钟；同批工具可以重叠。','标题层级修复有文档整合动机，但原共享约定未给精确标题模板，不能把章号风格认定为预先明确的硬验收条件。','两组均有实际修复与复验；一个checker会话不等于只有一次模型请求。']};
const output=input.replace(/\.json$/,'.analysis.json');
await writeFile(output,JSON.stringify(analysis,null,2)+'\n');
console.log(JSON.stringify({output,cases:cases.map(item=>({width:item.width,wallMs:item.wallMs,review:{...item.review,promptParts:undefined,diffParts:undefined,tools:undefined,verdict:undefined}})),comparison:report.comparison},null,2));
