import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { verifyFixture } from './benchmark-node-granularity.mjs';
const args=process.argv.slice(2);
const inputIndex=args.indexOf('--input');
const file=inputIndex<0?path.resolve(import.meta.dirname,'../docs/node-granularity-live.json'):path.resolve(args.splice(inputIndex,2)[1]);
const evidence=JSON.parse(await readFile(file,'utf8'));
for(const port of args) {
  const base=`http://127.0.0.1:${Number(port)}`;
  const project=await(await fetch(base+'/api/project')).json();
  const item=evidence.cases.find(c=>c.fixture===project.root);
  if(!item)throw new Error('不是本次实验项目');
  const runs=await(await fetch(base+'/api/codex/runs')).json();
  for(const run of runs.runs) {
    if(['starting','running','stopping'].includes(run.status)) {
      const res=await fetch(base+'/api/codex/run/'+run.id+'/stop',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({treeId:run.treeId,nodeId:run.nodeId})});
      if(!res.ok)throw new Error('停止实验失败：'+await res.text());
    }
    let snapshot=run;
    for(let i=0;i<50;i++){
      snapshot=(await(await fetch(base+'/api/codex/run/'+run.id)).json()).run;
      if(['completed','failed','stopped'].includes(snapshot.status))break;
      await new Promise(r=>setTimeout(r,100));
    }
    item.base=base;item.run=snapshot;item.wallMs=Date.parse(snapshot.updatedAt)-Date.parse(snapshot.createdAt);
    if(snapshot.parallel?.id)item.parallelRun=(await(await fetch(base+'/api/codex/parallel/'+snapshot.parallel.id)).json()).run;
    item.actualWorkers=snapshot.parallel?.jobs?.length||1;
    item.modeMatched=item.actualWorkers===item.width;
    item.quality=await verifyFixture(item.fixture,item.family);
    item.finishedAt=new Date().toISOString();
    item.eligible=snapshot.status==='completed'&&item.modeMatched&&item.quality.ok;
    if(snapshot.status==='stopped')item.interruption='暂停旧条件矩阵，保留已完成写入与失败证据，避免混版比较';
    console.log(JSON.stringify({id:item.id,status:snapshot.status,seconds:item.wallMs/1000}));
  }
}
evidence.blocked={reason:'旧条件矩阵已冻结，不再派发；已完成且合格样本保留，修复后使用新证据文件',at:new Date().toISOString()};
await writeFile(file,JSON.stringify(evidence,null,2)+'\n');
