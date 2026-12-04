import {readFile,writeFile,mkdir} from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';

export async function snapshotResults(file){
 const raw=await readFile(file,'utf8');JSON.parse(raw);
 const sha256=createHash('sha256').update(raw).digest('hex');
 const folder=file.replace(/\.json$/,'.snapshots');await mkdir(folder,{recursive:true});
 const snapshot=path.join(folder,sha256+'.json');
 try{await writeFile(snapshot,raw,{flag:'wx'});}catch(error){
  if(error.code!=='EEXIST'||await readFile(snapshot,'utf8')!==raw)throw error;
 }
 return {source:path.resolve(file),snapshot:path.resolve(snapshot),sha256};
}
if(process.argv[1]===fileURLToPath(import.meta.url))for(const file of process.argv.slice(2))console.log(JSON.stringify(await snapshotResults(file)));
