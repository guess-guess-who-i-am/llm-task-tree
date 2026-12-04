import {readFile,writeFile} from 'node:fs/promises';
import {createAgentWebTools} from '../server/agent-web-tools.js';
const report=JSON.parse(await readFile('docs/web-search-research/hundred-pages-live.json'));
const web=createAgentWebTools({cwd:process.cwd(),env:process.env});
const start=performance.now();
const records=await Promise.all(report.records.map(async record=>{
 if(record.status!=='failed' || !record.error.includes('这是 PDF 或二进制文件'))return record;
 const began=performance.now(),target=`docs/web-search-research/hundred-pages/${record.index}.pdf`;
 try{
  const download=await web.download_file({url:record.url,path:target});
  const result=await web.read_document({path:target});
  const file=`docs/web-search-research/hundred-pages/${record.index}.json`;
  await writeFile(file,JSON.stringify({url:record.url,download,...result},null,2));
  return {...record,status:'completed',error:undefined,previousError:record.error,recoveryMs:Math.round(performance.now()-began),characters:result.content.length,truncated:false,kind:'pdf',path:file,pdfPath:target,bytes:download.bytes,sha256:download.sha256};
 }catch(error){return {...record,recoveryMs:Math.round(performance.now()-began),recoveryError:error.message};}
}));
const result={...report,records,completed:records.filter(x=>x.status==='completed').length,pdfRecoveryMs:Math.round(performance.now()-start),initialTotalMs:report.totalMs,totalMs:report.totalMs+Math.round(performance.now()-start),note:'两段实际执行时间之和，不是连续端到端执行；中间人工分析间隔不计入。HTTP成功与相关性验证分别报告。'};
await writeFile('docs/web-search-research/hundred-documents-live.json',JSON.stringify(result,null,2));console.log(JSON.stringify({completed:result.completed,initialTotalMs:result.initialTotalMs,pdfRecoveryMs:result.pdfRecoveryMs,totalMs:result.totalMs,pdfs:records.filter(x=>x.kind==='pdf').map(x=>({index:x.index,recoveryMs:x.recoveryMs,characters:x.characters})),remainingFailures:records.filter(x=>x.status==='failed').length}));
