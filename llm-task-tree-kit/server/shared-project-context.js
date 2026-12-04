import {lstat,mkdir,readFile,readdir,realpath,rename,writeFile,rm} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import {projectHookForwarder,resolveManagedProjectHook} from './managed-project-hooks.js';

// Refresh only Kit-owned context in an already installed project. Business trees,
// custom skills/Hooks, settings, conversations and credentials are not installers.
export async function refreshProjectSharedContext({projectRoot,kitDir,stubDir=path.join(projectRoot,'llm-task-tree')}){
 projectRoot=path.resolve(projectRoot);stubDir=path.resolve(stubDir);kitDir=path.resolve(kitDir);
 const changed=[],preserved=[];
 const read=async file=>readFile(file).catch(error=>{if(error.code==='ENOENT')return null;throw error;});
 const configFile=path.join(stubDir,'task-tree.config.json'),raw=await read(configFile);
 if(!raw)return {changed,preserved,skipped:'not-installed'};
 const config=JSON.parse(raw.toString().replace(/^\uFEFF/,''));
 if(!config.sharedKitDir)return {changed,preserved,skipped:'not-shared'};
 if(await realpath(path.resolve(stubDir,config.sharedKitDir))!==await realpath(kitDir))return {changed,preserved,skipped:'different-installation'};
 async function put(file,bytes){
  const existing=await read(file);if(existing?.equals(bytes))return;
  const relative=path.relative(projectRoot,file);
  // Never follow a project symlink outside the managed destination.
  for(let dir=file;dir!==path.resolve(projectRoot);dir=path.dirname(dir)){
   if(dir===path.dirname(dir))throw new Error('Managed context escaped project root');
   const info=await lstat(dir).catch(error=>{if(error.code==='ENOENT')return null;throw error;});
   if(info?.isSymbolicLink()){preserved.push(relative);return;}
  }
  await mkdir(path.dirname(file),{recursive:true});const temp=file+'.'+randomUUID()+'.tmp';
  try{await writeFile(temp,bytes);await rename(temp,file);}finally{await rm(temp,{force:true});}
  changed.push(relative);
 }
 async function copy(relative){
  const source=path.join(kitDir,relative),target=path.join(stubDir,relative);
  const info=await lstat(source).catch(error=>{if(error.code==='ENOENT')return null;throw error;});
  if(!info)return;
  if(info.isSymbolicLink())throw new Error('Shared context source must be a regular file/directory: '+relative);
  if(info.isDirectory())for(const name of await readdir(source))await copy(path.join(relative,name));
  else if(info.isFile())await put(target,await readFile(source));
 }
 for(const file of ['AGENTS.task-tree.md','AGENTS.node-writing.md','skills'])await copy(file);
 const agentsFile=path.join(projectRoot,'AGENTS.md'),agents=await read(agentsFile);
 if(agents){
  let next=agents.toString();
  for(const [id,template]of [['llm-task-tree','AGENTS.merge.md'],['llm-task-tree:tool-calling','AGENTS.tool-calling-rules.md']]){
   const begin=`<!-- ${id}:begin -->`,end=`<!-- ${id}:end -->`,start=next.indexOf(begin),finish=next.indexOf(end,start);
   if(start<0||finish<0)continue;
   const replacement=await read(path.join(kitDir,'templates',template));
   if(replacement)next=next.slice(0,start)+replacement.toString().trim()+next.slice(finish+end.length);
  }
  await put(agentsFile,Buffer.from(next));
 }
 for(const name of ['turn-start.mjs','stop-postflight.mjs']){
  const file=path.join(projectRoot,'.codex/hooks',name),original=await read(file);if(!original)continue;
  const forward=Buffer.from(projectHookForwarder(name));if(original.equals(forward))continue;
  const command='node .codex/hooks/'+name;
  if(await resolveManagedProjectHook({cwd:projectRoot,sourceFile:path.join(projectRoot,'.codex/hooks.json'),command})!==command)await put(file,forward);
  else preserved.push(path.relative(projectRoot,file));
 }
 return {changed,preserved};
}
