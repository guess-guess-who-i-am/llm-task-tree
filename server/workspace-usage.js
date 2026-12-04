import {createHash,randomUUID} from 'node:crypto';
import {link,lstat,mkdir,readFile,readdir,rename,rm,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {setTimeout as pause} from 'node:timers/promises';

const absent=error=>{if(error.code==='ENOENT')return null;throw error;};
const alive=pid=>{
 if(!Number.isSafeInteger(pid)||pid<=0)return false;
 try{process.kill(pid,0);return true;}catch(error){if(error.code==='ESRCH')return false;if(error.code==='EPERM')return true;throw error;}
};
// Small opaque ownership records live outside the checkout. Registration and
// final removal use the same cross-process gate, so a reader either pins the
// current directory or restores its exact snapshot after removal has finished.
export function createWorkspaceUsage(projectRoot){
 async function directory(cwd){
  let current=path.resolve(projectRoot);
  for(const part of ['备用','IDE分支','使用租约',createHash('sha256').update(path.resolve(cwd)).digest('hex')]){
   current=path.join(current,part);await mkdir(current).catch(error=>{if(error.code!=='EEXIST')throw error;});
   const info=await lstat(current);
   if(!info.isDirectory()||info.isSymbolicLink())throw Object.assign(new Error('工作区使用租约目录不是普通目录'),{code:'WORKSPACE_USAGE_PATH_INVALID'});
  }
  return current;
 }
 async function record(file){
  const info=await lstat(file).catch(absent);if(!info)return null;
  if(!info.isFile()||info.isSymbolicLink())throw Object.assign(new Error('工作区使用租约不是普通文件'),{code:'WORKSPACE_USAGE_INVALID'});
  const text=await readFile(file,'utf8').catch(absent);return text===null?null:JSON.parse(text);
 }
 async function gate(cwd,operation,{signal,name='gate.json'}={}){
  const folder=await directory(cwd),file=path.join(folder,name),token=randomUUID();
  const ticket=path.join(folder,token+'.pending');
  await writeFile(ticket,JSON.stringify({pid:process.pid,token}),{flag:'wx',mode:0o600});
  try{for(;;){
   signal?.throwIfAborted();
   try{await link(ticket,file);}
   catch(error){
    if(error.code!=='EEXIST')throw error;
    const previous=await record(file);
    if(previous&&!alive(previous.pid)){
     // Compare the token again before unlinking a departed owner's gate.
     if((await record(file))?.token===previous.token)await rm(file,{force:true});
    }else await pause(20,undefined,{signal});
    continue;
   }
   try{return await operation(folder);}
   finally{if((await record(file))?.token===token)await rm(file,{force:true});}
  }}finally{await rm(ticket,{force:true});}
 }
 async function hasLive(cwd){
  const folder=await directory(cwd);
  for(const name of await readdir(folder)){
   if(!/^[0-9]+-[a-f0-9-]{36}\.json$/.test(name))continue;
   const file=path.join(folder,name),value=await record(file);if(!value)continue;
   if(value.workspacePath!==path.resolve(cwd))throw Object.assign(new Error('工作区使用租约路径不匹配'),{code:'WORKSPACE_USAGE_INVALID'});
   if(alive(value.pid))return true;
   await rm(file,{force:true});
  }
  return false;
 }
 return {hasLive,
  async acquire(cwd,restore,{signal}={}){
   const lease=await gate(cwd,async folder=>{
    signal?.throwIfAborted();const file=path.join(folder,`${process.pid}-${randomUUID()}.json`),pending=file+'.pending';
    await writeFile(pending,JSON.stringify({pid:process.pid,workspacePath:path.resolve(cwd)}),{flag:'wx',mode:0o600});
    await rename(pending,file);let released=false;
    return {release:async()=>{if(!released){released=true;await gate(cwd,()=>rm(file,{force:true}));}}};
   },{signal});
   // Publish ownership before waiting for directory activation. A compactor
   // already holding the directory transaction can then see us and yield.
   try{await gate(cwd,restore,{signal,name:'restore.json'});signal?.throwIfAborted();return lease;}
   catch(error){await lease.release();throw error;}
  },
  async remove(cwd,operation){
   return gate(cwd,async()=>{
    if(await hasLive(cwd))throw Object.assign(new Error(`工作区仍有运行时读取：${cwd}`),{code:'WORKSPACE_IN_USE',workspacePath:cwd});
    return operation();
   });
  }
 };
}
