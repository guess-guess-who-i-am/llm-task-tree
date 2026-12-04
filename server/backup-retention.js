import {lstat,readdir,rm} from 'node:fs/promises';
import path from 'node:path';

// One previous copy per independently restorable file/tree. Candidate products
// are not backups and must never be selected by this routine.
export async function retainLatestBackup(directory,{extension='.md',keepName}={}) {
 const info=await lstat(directory).catch(error=>{if(error.code==='ENOENT')return null;throw error;});
 if(!info)return {removed:0,bytes:0};
 if(!info.isDirectory()||info.isSymbolicLink())throw new Error('备份保留目录必须是普通目录');
 const rows=[];
 for(const entry of await readdir(directory,{withFileTypes:true})){
  if(!entry.isFile()||!entry.name.endsWith(extension)||entry.name.startsWith('_'))continue;
  const file=path.join(directory,entry.name),stat=await lstat(file);
  if(stat.isFile()&&!stat.isSymbolicLink())rows.push({file,name:entry.name,mtime:stat.mtimeMs,size:stat.size});
 }
 rows.sort((a,b)=>(b.name===keepName?1:0)-(a.name===keepName?1:0)||b.mtime-a.mtime||b.name.localeCompare(a.name));
 let bytes=0;
 for(const row of rows.slice(1)){await rm(row.file);bytes+=row.size;}
 return {removed:Math.max(0,rows.length-1),bytes};
}
