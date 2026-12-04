import {lstat,open,readFile,readdir,realpath,rename,rm,symlink,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {randomUUID} from 'node:crypto';

const releaseName=/^[a-f0-9]{24}$/;
const allowed=new Set(['.ready','server','public','scripts','skills','templates','server.js','package.json','package-lock.json','node_modules','AGENTS.task-tree.md','AGENTS.node-writing.md','start-task-tree.sh']);
const inside=(root,file)=>file===root||file.startsWith(root+path.sep);

// A host has one published installation. Project processes follow this stable
// path on their next idle refresh; release directories are packaging only.
export async function publishRemoteRuntime(runtime){
 const lexical=path.resolve(runtime);
 if(path.basename(path.dirname(lexical))!=='runtimes'||!releaseName.test(path.basename(lexical)))return runtime;
 const current=await realpath(runtime),base=path.dirname(current);
 const ready=await lstat(path.join(current,'.ready'));
 if(!ready.isFile()||ready.isSymbolicLink())throw new Error('远程发行包尚未完成安装');
 const target=path.join(base,'current');
 const existing=await lstat(target).catch(error=>{if(error.code==='ENOENT')return null;throw error;});
 if(existing&&!existing.isSymbolicLink())throw new Error('共享运行时入口不是符号链接，未覆盖');
 const temp=path.join(base,'.current-'+randomUUID());
 try{await symlink(current,temp);await rename(temp,target);}finally{await rm(temp,{force:true});}
 return target;
}
export function sessionSupervisor(name,args){
 return name==='systemd'&&['/usr/lib/systemd/systemd','/lib/systemd/systemd'].includes(args[0])&&args.includes('--user')
  ||name==='(sd-pam)'&&args[0]==='(sd-pam)'
  ||name==='sshd'&&args[0]?.startsWith('sshd: ')
  ||name==='ssh-agent'&&['/usr/bin/ssh-agent','/bin/ssh-agent'].includes(args[0]);
}
async function packagingMetadata(file){
 if(!path.basename(file).startsWith('._'))return false;
 const info=await lstat(file);if(!info.isFile()||info.isSymbolicLink())return false;
 const handle=await open(file,'r'),magic=Buffer.alloc(4);
 try{await handle.read(magic,0,4,0);return magic.readUInt32BE()===0x00051607;}finally{await handle.close();}
}

// Read process locations, never environments or credentials. A release in use
// (including an npm installation cwd) remains intact until its last user exits.
export async function runtimeProcessPaths(){
 if(process.platform!=='linux')throw new Error('无法在本平台核实远程发行包使用情况');
 const paths=[];
 for(const entry of await readdir('/proc',{withFileTypes:true})){
  if(!/^\d+$/.test(entry.name))continue;
  const root='/proc/'+entry.name;
  try{
   if((await lstat(root)).uid!==process.getuid())continue;
   const args=(await readFile(root+'/cmdline','utf8')).split('\0');
   for(const arg of args)if(path.isAbsolute(arg)){
    paths.push(arg);
    // argv can contain a rewritten process title, not a filesystem name.
    // Keep its raw reference above; only resolvable filenames gain an alias.
    const resolved=await realpath(arg).catch(error=>{if(['ENOENT','ENOTDIR','ENAMETOOLONG'].includes(error.code))return '';throw error;});
    if(resolved)paths.push(resolved);
   }
   // Session/authentication supervisors do not execute IDE modules. Their
   // children are checked individually; ptrace-protected supervisor cwd is
   // not evidence that an IDE release is in use. Unknown processes fail closed.
   const name=(await readFile(root+'/comm','utf8')).trim();
   if(sessionSupervisor(name,args))continue;
   const cwd=await realpath(root+'/cwd').catch(error=>{if(error.code==='ENOENT')return '';throw error;});
   if(cwd)paths.push(cwd);
  }catch(error){if(!['ENOENT','ESRCH'].includes(error.code))throw error;}
 }
 return paths;
}

// Old published URLs/configs become references to the current shared code,
// rather than copies of historical code plus another node_modules directory.
// Only recognized installed releases are eligible; custom directories remain.
export async function retainRemoteRuntimeStorage({runtime,activePaths=runtimeProcessPaths,now=Date.now()}){
 const base=path.dirname(runtime),current=path.resolve(runtime);
 if(path.basename(base)!=='runtimes'||!releaseName.test(path.basename(current)))return {skipped:'unmanaged-runtime'};
 if((await lstat(current)).isSymbolicLink())throw new Error('当前发行包必须是普通目录');
 const lock=path.join(base,'.storage.lock');let handle;
 try{handle=await open(lock,'wx');}catch(error){if(error.code==='EEXIST')return {skipped:'locked'};throw error;}
 try{
  const live=await activePaths(),result={redirected:[],kept:[]};
  // Legacy launchers put the moving alias in argv. Resolving it today does
  // not reveal the release the process loaded at startup.
  const legacyEntries=[base,await realpath(base)].map(root=>path.join(root,'current','server.js'));
  if(legacyEntries.some(file=>live.includes(file)))return {skipped:'unresolved-live-release'};
  const previous=path.join(base,'.previous');
  for(const entry of await readdir(base,{withFileTypes:true})){
   if(!releaseName.test(entry.name)||entry.name===path.basename(current))continue;
   const file=path.join(base,entry.name);
   if(live.some(p=>inside(file,p))){result.kept.push({path:file,reason:'in-use'});continue;}
   if(entry.isSymbolicLink()){
    const target=await realpath(file);
    if(target===current)continue;
    if(!inside(base,target)){result.kept.push({path:file,reason:'foreign-reference'});continue;}
   }else{
    if(!entry.isDirectory()){result.kept.push({path:file,reason:'not-directory'});continue;}
    const ready=await lstat(path.join(file,'.ready')).catch(error=>{if(error.code==='ENOENT')return null;throw error;});
    // A concurrent client may be between installation and bootstrap. Newly
    // published releases must settle before they can be retired.
    const installed=await lstat(file);
    if(ready&&(!ready.isFile()||ready.isSymbolicLink())||now-(ready?.mtimeMs??installed.mtimeMs)<600000){result.kept.push({path:file,reason:'unpublished-or-recent'});continue;}
    let custom=false;
    for(const name of await readdir(file))if(!allowed.has(name)&&!await packagingMetadata(path.join(file,name))){custom=true;break;}
    if(custom){result.kept.push({path:file,reason:'custom-files'});continue;}
    if(live.some(p=>inside(previous,p))){result.kept.push({path:file,reason:'backup-in-use'});continue;}
    await rm(previous,{recursive:true,force:true});
    await rename(file,previous);
   }
   const pending=path.join(base,'.reference-'+process.pid);
   await symlink(current,pending);
   await rename(pending,file);
   result.redirected.push(file);
  }
  await writeFile(path.join(base,'.storage.json'),JSON.stringify({...result,checkedAt:new Date(now).toISOString()})+'\n');
  return result;
 }finally{await handle.close();await rm(lock,{force:true});}
}
