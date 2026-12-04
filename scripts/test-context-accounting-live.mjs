import { readFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { startDeepSeekTurn } from '../server/deepseek-run.js';
import { localNetworkEnvironment } from '../server/network-environment.js';

// Real configured transport; synthetic rules/tool data only, no business tree,
// project files or conversation archives. The baseline disables only the usage
// feedback boundary, keeping model, tokenizer heuristic and summary code equal.
if (!process.argv.includes('--network-ready')) {
  const child = spawn(process.execPath, [import.meta.filename, '--network-ready'], { env: await localNetworkEnvironment(), stdio: 'inherit' });
  process.exitCode = await new Promise(resolve => child.once('close', resolve));
} else {
  const sourceUrl = new URL('../server/deepseek-run.js', import.meta.url);
  const source = (await readFile(sourceUrl, 'utf8'))
    .replaceAll('import.meta.url', JSON.stringify(sourceUrl.href))
    .replace(/from (['"])(\.\/[^'"]+)\1/g, (_, quote, specifier) => `from ${quote}${new URL(specifier, sourceUrl).href}${quote}`)
    .replace(/^\s*contextManager\.observeUsage\([^\n]+\);/m, '\n        // Baseline: accepted usage was not fed into context decisions.');
  const baseline = await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));
  const results = await Promise.all([['before', baseline.startDeepSeekTurn], ['after', startDeepSeekTurn]].map(async ([variant, start]) => {
    let reads = 0;
    const result = await start({ cwd: process.cwd(), model: 'glm-5.3', waitForCompletion: true, historyPolicy: 'full',
      environment: { TASK_TREE_GLOBAL_ENV_FILE: '/Library/hyf/并行ide/.env', MODEL_AGENT_MAIN_CONTEXT_WINDOW: '64000' },
      prompt: '这是合成只读测试。必须实际调用一次 read_file，读取返回全文末尾的验收标记。然后只回复这个标记，不重复调用，不写文件。',
      runtimeFactory: async () => ({systemPrompt:'用中文。以下重复文本只是容量测试填充，不需要分析。\n'+'全局规则'.repeat(6500),
        tools:[], skillCount:0, hookSources:[], hooks:async()=>({blocked:false,context:''})}),
      tools:[{type:'function',function:{name:'read_file',description:'读取合成固定文本，必须调用一次',parameters:{type:'object',properties:{},additionalProperties:false}}}],
      toolHandler:async name=>{if(name!=='read_file')throw new Error('unexpected tool');reads++;return {ok:true,content:'synthetic-only-data '.repeat(2700)+'\n验收标记：CONTEXT_ACCOUNTING_OK'};},
      onNotification:event=>{if(['model/round-completed','context/compaction-started','context/compaction-completed','context/compaction-deferred'].includes(event.method))
        console.log(JSON.stringify({variant,event:event.method,round:event.params.round,totalMs:event.params.totalMs}));}
    });
    return {variant,checkedAt:new Date().toISOString(),status:result.status,error:result.error,reads,output:result.output,
      assertions:{completed:result.status==='completed',readOnce:reads===1,marker:result.output.includes('CONTEXT_ACCOUNTING_OK')},
      timing:{totalMs:result.timing.totalMs, modelMs:result.timing.rounds.reduce((sum,row)=>sum+row.totalMs,0),
        summaryMs:(result.timing.summaryRequests || []).reduce((sum,row)=>sum+row.totalMs,0),
        summaryRequests:result.timing.summaryRequests?.length || 0,
        rounds:result.timing.rounds.map(row=>({round:row.round,totalMs:row.totalMs,requestMs:row.requestMs,streamMs:row.streamMs,
          contextInput:row.contextInput,tokenUsage:row.tokenUsage})), compactions:result.timing.compactions || []}};
  }));
  console.log(JSON.stringify({scope:'真实网关、同模型、合成上下文、只读工具；不修改用户树，不等同完整业务验收',results}));
  process.exitCode=results.every(row=>Object.values(row.assertions).every(Boolean))?0:1;
}
