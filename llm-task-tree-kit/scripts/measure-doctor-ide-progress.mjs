import fs from 'node:fs/promises';
import path from 'node:path';
const directory=path.resolve(process.argv[2]);
const base=process.env.DOCTOR_IDE_URL || 'http://127.0.0.1:60619';
const runId='73d2d385-453e-4e31-90db-fd6643c27983';
const samples=[];
for(let repeat=0;repeat<3;repeat++)for(const view of repeat%2?['progress','full']:['full','progress']){
  const started=performance.now();
  const response=await fetch(`${base}/api/codex/parallel/${runId}${view==='progress'?'?view=progress':''}`);
  const headersMs=performance.now()-started;
  const bytes=await response.arrayBuffer();
  const transferMs=performance.now()-started;
  const parsed=JSON.parse(Buffer.from(bytes).toString());
  if(!response.ok)throw new Error(`HTTP ${response.status}`);
  samples.push({repeat,view,bytes:bytes.byteLength,headersMs,transferMs,totalMs:performance.now()-started,status:parsed.run.status,jobs:parsed.run.jobs.length});
}
const median=values=>values.sort((a,b)=>a-b)[Math.floor(values.length/2)];
const summary=Object.fromEntries(['full','progress'].map(view=>[view,Object.fromEntries(['bytes','headersMs','transferMs','totalMs'].map(key=>[key,median(samples.filter(s=>s.view===view).map(s=>s[key]))]))]));
const result={at:new Date().toISOString(),runId,location:process.env.DOCTOR_BENCHMARK_LOCATION||'脚本所在主机访问指定IDE地址；须结合DOCTOR_IDE_URL确认链路，非模型速度测试',baseUrl:base,summary,samples};
await fs.writeFile(path.join(directory,'progress-benchmark.json'),JSON.stringify(result,null,2)+'\n');
console.log(JSON.stringify(summary));
