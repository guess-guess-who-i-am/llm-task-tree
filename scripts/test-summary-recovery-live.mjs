import { spawn } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { startDeepSeekTurn } from '../server/deepseek-run.js';
import { localNetworkEnvironment } from '../server/network-environment.js';

// Same configured credentials/routes; only synthetic, read-only input. Never
// execute/replay the user's business node or include credentials in the report.
if (!process.argv.includes('--network-ready')) {
  const child = spawn(process.execPath, [import.meta.filename, '--network-ready'], { env: await localNetworkEnvironment(), stdio: 'inherit' });
  process.exitCode = await new Promise(resolve => child.once('close', resolve));
} else {
  const messages = [...Array.from({length:8},(_,i)=>({role:'assistant',content:`合成历史${i}：`+'只读验收，不修改文件。'.repeat(140)})),
    {role:'user',content:'调用一次 read_file 读取验收标记，再用中文说明标记是什么。不要写文件。'}];
  let reads=0;
  const result=await startDeepSeekTurn({cwd:process.cwd(),waitForCompletion:true,messages,
    environment:{MODEL_AGENT_MAIN_CONTEXT_WINDOW:'22000'},
    runtimeFactory:async()=>({systemPrompt:'只读验收，用中文回答；不执行其他任务。',tools:[],skillCount:0,hookSources:[],hooks:async()=>({blocked:false,context:''})}),
    tools:[{type:'function',function:{name:'read_file',description:'读取固定验收标记',parameters:{type:'object',properties:{path:{type:'string'}},required:['path'],additionalProperties:false}}}],
    toolHandler:async(name)=>{if(name!=='read_file')throw new Error('未授权');reads++;return {ok:true,content:'摘要恢复验收标记：SUMMARY_OK'};},
    onNotification:event=>{if(['context/compaction-started','context/compaction-completed','context/compaction-deferred','context/compaction-failed','model/request-retrying','model/round-completed'].includes(event.method))console.log(JSON.stringify({event:event.method,message:event.params?.message,round:event.params?.round,totalMs:event.params?.totalMs}));}
  });
  const report={checkedAt:new Date().toISOString(),scope:'合成历史、真实已配置网关、流式摘要和只读工具；未运行用户业务任务或全局Hook质量验收',status:result.status,error:result.error,reads,output:result.output,timing:result.timing,
    assertions:{completed:result.status==='completed',summaryAttempted:!!result.timing.summaryRequests?.length,readOnce:reads===1,marker:result.output.includes('SUMMARY_OK'),summaryNotLeaked:!result.messages?.some(m=>m.content?.includes('【历史上下文摘要】'))}};
  await writeFile(new URL('../docs/summary-recovery-live.json',import.meta.url),JSON.stringify(report,null,2)+'\n');
  console.log(JSON.stringify(report));
  process.exitCode=Object.values(report.assertions).every(Boolean)?0:1;
}
