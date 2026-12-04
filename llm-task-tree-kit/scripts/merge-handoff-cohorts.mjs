import{readFile,writeFile}from'node:fs/promises';
import{createHash}from'node:crypto';
import path from'node:path';
const args=process.argv.slice(2),out=args.find(a=>a.startsWith('--out='))?.slice(6),files=args.filter(a=>!a.startsWith('--'));
if(!out||files.length<2)throw Error('Pass at least two cohort paths and --out=new-merged.json');
if(files.some(f=>path.resolve(f)===path.resolve(out)))throw Error('Do not overwrite original cohorts');
const inputs=await Promise.all(files.map(async file=>{const raw=await readFile(file,'utf8');return{file,hash:createHash('sha256').update(raw).digest('hex'),data:JSON.parse(raw)};}));
const first=inputs[0].data;
if(inputs.some(i=>i.data.version!==first.version||i.data.model!==first.model))throw Error('Different model or canonical source version; cannot combine');
const rows=inputs.flatMap(i=>i.data.rows),ids=rows.map(r=>r.seed+':'+r.method);
if(new Set(ids).size!==ids.length)throw Error('Duplicate treatment; choose repetitions explicitly instead of silently selecting best');
const report={...first,rows,attempts:inputs.flatMap(i=>i.data.attempts||[]),
 plannedJobs:inputs.flatMap(i=>i.data.plannedJobs||[]),
 plannedSeeds:[...new Set(inputs.flatMap(i=>i.data.plannedSeeds||[]))],
 sources:inputs.map(({file,hash})=>({file:path.resolve(file),sha256:hash})),updatedAt:new Date().toISOString()};
await writeFile(out,JSON.stringify(report,null,2)+'\n');
console.log(JSON.stringify({out,rows:rows.length,planned:report.plannedJobs.length,counts:rows.reduce((a,r)=>(a[r.status]=(a[r.status]||0)+1,a),{})}));
