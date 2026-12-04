import {readFile,writeFile,mkdir,cp} from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';
const files=process.argv.slice(2);
if(!files.length)throw Error('Pass experiment result files');
async function archiveCheckpoints(row,entry){
 entry.checkpoints ||= [];
 for(const checkpoint of row.checkpoints||[]){
  const inline=typeof checkpoint.path!=='string';
  const content=inline?JSON.stringify(checkpoint,null,2)+'\n':null;
  const sha256=inline?createHash('sha256').update(content).digest('hex'):null;
  const source=inline?`inline:${sha256}`:checkpoint.path;
  if(entry.checkpoints.some(c=>c.source===source&&c.archived))continue;
  const stage=String(checkpoint.stage||'checkpoint').replace(/[^\w.-]/g,'_');
  const saved=path.join(entry.workspace,`audit-checkpoint-${stage}${inline?'-'+sha256.slice(0,12):''}.json`);
  try{
   if(inline)await writeFile(saved,content,{flag:'wx'});
   else await cp(checkpoint.path,saved,{errorOnExist:true,force:false});
   entry.checkpoints.push({source,path:saved,archived:true,...(inline?{kind:'inline',sha256}:{kind:'file'})});
  }catch(error){entry.checkpoints.push({source,archived:false,error:error.code||error.message});}
 }
}
for(const file of files){
 const raw=await readFile(file),report=JSON.parse(raw),base=file.replace(/\.json$/,'');
 const folder=base+'.workspaces',indexFile=base+'.archive.json';
 let index;try{index=JSON.parse(await readFile(indexFile,'utf8'));}catch{index={source:path.resolve(file),rows:[]};}
 index.sourceHash=createHash('sha256').update(raw).digest('hex');index.version=report.version;index.updatedAt=new Date().toISOString();
 await mkdir(folder,{recursive:true});
 for(const row of report.rows.filter(r=>r.status!=='running')){
  if(!row.workspace)continue;
  const sourceRowSha256=createHash('sha256').update(JSON.stringify(row)).digest('hex');
  const existing=index.rows.find(x=>x.sourceWorkspace===row.workspace&&x.sourceRowSha256===sourceRowSha256&&x.archived);
  if(existing){
   await archiveCheckpoints(row,existing);
   continue;
  }
  const destination=path.resolve(folder,`${row.seed}-${row.method}-${createHash('sha256').update(row.workspace).digest('hex').slice(0,10)}-${sourceRowSha256.slice(0,12)}`);
  try{
   await cp(row.workspace,destination,{recursive:true,errorOnExist:true,force:false});
   const entry={seed:row.seed,method:row.method,status:row.status,sourceWorkspace:row.workspace,sourceRowSha256,sourceReportSha256:index.sourceHash,workspace:destination,archived:true,checkpoints:[]};
   await archiveCheckpoints(row,entry);index.rows.push(entry);
  }catch(error){index.rows.push({seed:row.seed,method:row.method,sourceWorkspace:row.workspace,sourceRowSha256,archived:false,error:error.code||error.message});}
 }
 // Original results remain immutable, retaining exact paths and timing. The
 // archive index is the explicit durable path mapping for later artifact QA.
 await writeFile(indexFile,JSON.stringify(index,null,2)+'\n');
 console.log(JSON.stringify({file,archived:index.rows.filter(r=>r.archived).length,failures:index.rows.filter(r=>!r.archived).length}));
}
