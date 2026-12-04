import {createHash,randomUUID} from 'node:crypto';
import {copyFile,lstat,mkdir,readFile,readdir,rename,rm,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {shareWorkspaceFiles} from './workspace-reflink.js';

const identity={GIT_AUTHOR_NAME:'Task Tree Storage',GIT_AUTHOR_EMAIL:'task-tree@local',GIT_COMMITTER_NAME:'Task Tree Storage',GIT_COMMITTER_EMAIL:'task-tree@local'};
const key=file=>createHash('sha256').update(path.resolve(file)).digest('hex');
const inside=(root,file)=>{const r=path.relative(root,file);return r&&r!=='..'&&!r.startsWith('..'+path.sep)&&!path.isAbsolute(r);};
const disposable=new Set(['node_modules','.venv','venv','__pycache__','.pytest_cache','.mypy_cache','.ruff_cache','.task-tree-diagnostics','.task-tree-dialogue-backups','.task-tree-maintenance']);
const secret=name=>name!=='.env.example'&&/^(?:\.env(?:\..*)?|auth\.json|credentials(?:\.json)?|id_rsa|id_ed25519)$/.test(name);
const omitted=file=>/^(?:[.]agents|[.]codex)\/skills\/[^/]+\/[.]runtime(?:\/|$)/.test(file)||file.split('/').some(p=>disposable.has(p))||/^\.task-tree-server\.(?:log(?:\.\d+)?|pid)$/.test(file);
const fail=(code,message)=>Object.assign(new Error(message),{code});
const version=s=>`${s.dev}:${s.ino}:${s.size}:${s.mode}:${s.mtimeNs}:${s.ctimeNs}`;

// Git already is a content-addressed store. A cold workspace owns two small
// references (product + exact filesystem/index state), never a second archive
// directory or a writable hard link. Worktree paths remain stable on recovery.
export function createWorkspaceStorage({projectRoot,managedRoots,git}){
 const directory=path.join(projectRoot,'备用/IDE分支/恢复索引');
 const recordPath=file=>path.join(directory,key(file)+'.json');
 const storageRef=file=>'refs/task-tree/storage/'+key(file);
 async function safe(file,{missing=false}={}){
  const absolute=path.resolve(file);
  const root=managedRoots.find(root=>inside(path.resolve(root),absolute));
  if(!root)throw fail('WORKSPACE_STORAGE_PATH_INVALID','工作区不属于本项目的可回收存储');
  // The trusted project/temp anchor may itself be reached through macOS's
  // system /var alias. Reject redirected components below that anchor.
  let current=inside(path.resolve(projectRoot),absolute)?path.resolve(projectRoot):path.resolve(root);
  const anchor=await lstat(current).catch(e=>{if(missing&&e.code==='ENOENT')return null;throw e;});
  if(anchor&&(!anchor.isDirectory()||anchor.isSymbolicLink()))throw fail('WORKSPACE_STORAGE_PATH_INVALID','存储根路径不是普通目录');
  for(const part of path.relative(current,absolute).split(path.sep)){
   current=path.join(current,part);
   const info=await lstat(current).catch(e=>{if(missing&&e.code==='ENOENT')return null;throw e;});
   if(info&&(!info.isDirectory()||info.isSymbolicLink()))throw fail('WORKSPACE_STORAGE_PATH_INVALID','工作区路径不是普通目录');
  }
  return absolute;
 }
 async function read(file,{sourcePath=file}={}){
  await safe(file,{missing:true});
  if(sourcePath!==file){
   const marker=path.sep+'备用'+path.sep+'IDE分支'+path.sep;
   const offset=sourcePath.indexOf(marker);
   if(!path.isAbsolute(sourcePath)||offset<0||path.join(projectRoot,sourcePath.slice(offset+1))!==path.resolve(file))
    throw fail('WORKSPACE_STORAGE_PATH_INVALID','移动后的工作区与原回执相对位置不一致');
  }
  let value;
  try{
   const target=recordPath(sourcePath),s=await lstat(target);
   if(!s.isFile()||s.isSymbolicLink())throw fail('WORKSPACE_STORAGE_RECORD_INVALID','恢复索引不是普通文件');
   value=JSON.parse(await readFile(target,'utf8'));
  }catch(e){if(e.code==='ENOENT')return null;throw e;}
  if(value.schema!==1||value.workspacePath!==path.resolve(sourcePath)||!['storageCommit','productCommit','originalHead','indexCommit'].every(k=>/^[a-f0-9]{40,64}$/.test(value[k]||'')))
   throw fail('WORKSPACE_STORAGE_RECORD_INVALID','恢复索引内容无效');
  const actual=String(await git(projectRoot,['rev-parse','--verify',storageRef(sourcePath)])).trim();
  if(actual!==value.storageCommit)throw fail('WORKSPACE_STORAGE_RECORD_INVALID','恢复索引与 Git 保存内容不一致');
  return value;
 }
 async function inventory(root,signal){
  const files=[],versions=new Map(),omittedPaths=[],privatePaths=[];
  async function visit(relative){
   signal?.throwIfAborted();
   const file=path.join(root,relative),info=await lstat(file,{bigint:true});
   if(relative&&secret(path.basename(relative))){
    if(!info.isFile()&&!info.isSymbolicLink())throw fail('WORKSPACE_SECRET_PRESENT','私有输入不是普通文件，保留原目录');
    versions.set(relative,version(info));privatePaths.push(relative);return;
   }
   if(relative&&omitted(relative)){omittedPaths.push(relative);return;}
   versions.set(relative,version(info));
   if(info.isDirectory()){
    const entries=await readdir(file,{withFileTypes:true});
    if(relative&&entries.some(entry=>entry.name==='.git'))
     throw fail('WORKSPACE_NESTED_REPOSITORY','工作区内还有独立仓库，先保留原目录');
    const leaves=entries.filter(entry=>entry.name!=='.git'&&!entry.isDirectory()).sort((a,b)=>a.name.localeCompare(b.name));
    // Match the existing reflink scanner: overlap only independent leaf
    // metadata reads, with bounded batches; directory traversal stays serial.
    for(let offset=0;offset<leaves.length;offset+=8)
     await Promise.all(leaves.slice(offset,offset+8).map(entry=>visit(relative?relative+'/'+entry.name:entry.name)));
    for(const entry of entries.filter(entry=>entry.name!=='.git'&&entry.isDirectory()).sort((a,b)=>a.name.localeCompare(b.name)))
     await visit(relative?relative+'/'+entry.name:entry.name);
   }else if(info.isFile()||info.isSymbolicLink())files.push(relative);
   else throw fail('WORKSPACE_SPECIAL_FILE','工作区含特殊文件，保留原目录');
  }
  await visit('');return {files,versions,omittedPaths,privatePaths};
 }
 async function privateTarget(file,relative,{retainedId}={}){
  if(typeof relative!=='string'||!relative||relative.split('/').some(p=>!p||p==='.'||p==='..')||path.isAbsolute(relative))
   throw fail('WORKSPACE_STORAGE_RECORD_INVALID','私有输入路径无效');
  let current=directory;
  for(const part of [retainedId?'private-retained':'private',key(file),...(retainedId?[retainedId]:[]),...relative.split('/').slice(0,-1)]){
   current=path.join(current,part);await mkdir(current,{mode:0o700}).catch(e=>{if(e.code!=='EEXIST')throw e;});
   const info=await lstat(current);if(!info.isDirectory()||info.isSymbolicLink())throw fail('WORKSPACE_STORAGE_PATH_INVALID','私有输入存储路径不是普通目录');
  }
  return path.join(directory,retainedId?'private-retained':'private',key(file),...(retainedId?[retainedId]:[]),relative);
 }
 async function restorePrivate(file,record){
  for(const relative of record.privatePaths||[]){
   const source=await privateTarget(record.workspacePath,relative),target=path.join(file,relative);
   // Validate parents before probing the leaf: a checkout may contain a
   // symlink, and even an existence check must not follow it outside the owner.
   let current=file;
   for(const part of relative.split('/').slice(0,-1)){
    current=path.join(current,part);await mkdir(current).catch(e=>{if(e.code!=='EEXIST')throw e;});
    const parent=await lstat(current);if(!parent.isDirectory()||parent.isSymbolicLink())throw fail('WORKSPACE_STORAGE_PATH_INVALID','私有输入恢复路径不是普通目录');
   }
   const info=await lstat(source).catch(e=>{if(e.code==='ENOENT')return null;throw e;});
   const existing=await lstat(target).catch(e=>{if(e.code==='ENOENT')return null;throw e;});
   for(const value of [info,existing])if(value&&!value.isFile()&&!value.isSymbolicLink())
    throw fail('WORKSPACE_STORAGE_PATH_INVALID','私有输入不是普通文件或符号链接');
   if(!info){
    if(existing)continue;
    throw fail('WORKSPACE_PRIVATE_INPUT_MISSING','私有输入在保存位置和恢复位置均不存在，不能确认恢复完成');
   }
   if(existing){
    // The materialized workspace owns its current input. An interrupted
    // recovery or another input producer can legitimately have populated it.
    // Keep both versions without reading opaque bytes or overwriting either.
    // Moving the pending input out of the active slot makes replay idempotent
    // and allows the next compaction to save the current version normally.
    await rename(source,await privateTarget(record.workspacePath,relative,{retainedId:randomUUID()}));
    continue;
   }
   await rename(source,target);
  }
 }
 async function assertIndexSafe(root){
  // A conflicted index cannot be represented by a single tree. Keep the
  // checkout in place so continuation can resolve the conflict first.
  const unmerged=String(await git(root,['ls-files','-u','-z']));
  if(unmerged.replace(/\0/g,'').trim())
   throw fail('WORKSPACE_UNMERGED_INDEX','工作区存在未合并索引，不能压缩；先解决 Git 冲突并保留原工作区');
  // Unpopulated gitlinks have no nested payload: their exact object IDs
  // survive in the saved index. Only populated paths need a separate owner.
  const staged=String(await git(root,['ls-files','-s','-z']));
  for(const entry of staged.split('\0').filter(entry=>/^160000\s/.test(entry))){
   const relative=entry.slice(entry.indexOf('\t')+1),file=path.resolve(root,relative);
   if(!inside(root,file))throw fail('WORKSPACE_STORAGE_PATH_INVALID','Git 链接不属于工作区');
   const info=await lstat(file).catch(error=>{if(error.code==='ENOENT')return null;throw error;});
   if(info&&(!info.isDirectory()||info.isSymbolicLink()||(await readdir(file)).length))
    throw fail('WORKSPACE_NESTED_REPOSITORY','工作区包含有实际内容的 Git 子模块或嵌套仓库，先保留原目录');
  }
 }
 return {read,
  async restorePrivate(file){const record=await read(file);if(record)await restorePrivate(file,record);},
  async shareFiles(file,options={}){
   const absolute=await safe(file);
   const common=async cwd=>String(await git(cwd,['rev-parse','--path-format=absolute','--git-common-dir'])).trim();
   if(await common(absolute)!==await common(projectRoot))throw fail('WORKSPACE_STORAGE_PATH_INVALID','工作区属于其它 Git 仓库');
   return shareWorkspaceFiles({...options,sourceRoot:projectRoot,workspacePath:absolute});
  },
  async compact(file,{productCommit,signal}){
   signal?.throwIfAborted();
   const absolute=await safe(file);
   const common=async cwd=>String(await git(cwd,['rev-parse','--path-format=absolute','--git-common-dir'])).trim();
   if(await common(absolute)!==await common(projectRoot))throw fail('WORKSPACE_STORAGE_PATH_INVALID','工作区属于其它 Git 仓库');
   const previous=await read(absolute);if(previous)await restorePrivate(absolute,previous);
   await assertIndexSafe(absolute);
   const before=await inventory(absolute,signal);
   productCommit=typeof productCommit==='function'?await productCommit({excludedPaths:before.privatePaths}):productCommit;
   const originalHead=String(await git(absolute,['rev-parse','HEAD'])).trim();
   await mkdir(directory,{recursive:true,mode:0o700});
   const temporary=path.join(directory,randomUUID()+'.index'),env={GIT_INDEX_FILE:temporary};
   let storageCommit,indexCommit;
   try{
    const originalIndex=String(await git(absolute,['rev-parse','--git-path','index'])).trim();
    const sourceIndex=path.resolve(absolute,originalIndex);
    try{await copyFile(sourceIndex,temporary);}
    catch(error){
     // Git treats a missing index as empty. Materialize that state only in
     // our private index; every working file is still saved by inventory.
     if(error.code!=='ENOENT'||await lstat(sourceIndex).catch(e=>{if(e.code==='ENOENT')return null;throw e;}))throw error;
     await git(absolute,['read-tree','--empty'],{env});
    }
    // Snapshotting must not write the caller's index or acquire its index.lock.
    // Its staged tree is computed from the same private copy used below.
    const indexTree=String(await git(absolute,['write-tree'],{env})).trim();
    indexCommit=String(await git(absolute,['commit-tree',indexTree,'-p',originalHead,'-m','Stored workspace index'],{env:identity})).trim();
    const indexed=String(await git(absolute,['ls-files','-z'],{env})).split('\0').filter(Boolean);
    const excluded=indexed.filter(f=>omitted(f)||f.split('/').some(secret));
    if(excluded.length)await git(absolute,['update-index','--force-remove','-z','--stdin'],{env,input:excluded.join('\0')+'\0'});
    // First mirror deletions and tracked edits, then force-add only explicitly
    // retained ignored inputs. This preserves a dirty filesystem rather than
    // accidentally reviving a file deleted in the candidate.
    await git(absolute,['add','-u'],{env});
    const included=before.files.filter(file=>!omitted(file)&&!excluded.includes(file));
    // Inventory already classified every leaf. Do not stat the same 100k+
    // files again merely to rediscover that none of them is a directory.
    if(included.length)await git(absolute,['update-index','--add','--remove','--replace','-z','--stdin'],{
     env,input:Buffer.from(included.join('\0')+'\0')
    });
    const tree=String(await git(absolute,['write-tree'],{env})).trim();
    storageCommit=String(await git(absolute,['commit-tree',tree,'-p',productCommit,'-p',indexCommit,'-m','Cold workspace; shared Git objects'],{env:identity})).trim();
   }finally{await rm(temporary,{force:true});await rm(temporary+'.lock',{force:true});}
   const after=await inventory(absolute,signal);
   if(before.versions.size!==after.versions.size||[...before.versions].some(([p,v])=>after.versions.get(p)!==v))
    throw fail('WORKSPACE_CHANGED_DURING_COMPACTION','保存期间工作区发生修改，保留原目录');
   const record={schema:1,workspacePath:absolute,productCommit,storageCommit,originalHead,indexCommit,fileCount:before.files.length,omittedPaths:before.omittedPaths,...(before.privatePaths.length?{privatePaths:before.privatePaths}:{})};
   await git(projectRoot,['update-ref',storageRef(absolute),storageCommit]);
   const target=recordPath(absolute),pending=target+'.'+randomUUID()+'.tmp';
   await writeFile(pending,JSON.stringify(record)+'\n',{flag:'wx',mode:0o600});await rename(pending,target);
   // One force permits dirty files, but still respects a review lock acquired
   // while this snapshot was being built. Never override a live reader's lock.
   const moved=[];
   try{
    for(const relative of before.privatePaths){
     signal?.throwIfAborted();const target=await privateTarget(absolute,relative);
     if(await lstat(target).catch(e=>{if(e.code==='ENOENT')return null;throw e;}))throw fail('WORKSPACE_PRIVATE_INPUT_EXISTS','已有私有输入恢复文件，保留原工作区');
     if(version(await lstat(path.join(absolute,relative),{bigint:true}))!==before.versions.get(relative))throw fail('WORKSPACE_CHANGED_DURING_COMPACTION','私有输入已变化，保留原工作区');
     await rename(path.join(absolute,relative),target);moved.push(relative);
    }
    await git(projectRoot,['worktree','remove','--force',absolute]);
   }catch(error){
    for(const relative of moved.reverse())await rename(await privateTarget(absolute,relative),path.join(absolute,relative));
    throw error;
   }
   return {...record,removed:true,recordPath:target};
  },
  async restore(file,{checkpointCommit,sourcePath=file}={}){
   const record=await read(file,{sourcePath});
   if(!record||(checkpointCommit&&checkpointCommit!==record.productCommit))return null;
   await mkdir(path.dirname(file),{recursive:true});
   await git(projectRoot,['worktree','add','--force','--detach',file,record.storageCommit]);
   // Restore both the caller's staging choices and its original HEAD; the
   // materialized files keep the exact saved dirty and ignored inputs.
   await git(file,['read-tree',record.indexCommit]);
   await git(file,['update-ref','HEAD',record.originalHead]);
   await restorePrivate(file,record);
   if(sourcePath!==file){
    await git(projectRoot,['update-ref',storageRef(file),record.storageCommit]);
    const target=recordPath(file),temporary=target+'.'+randomUUID()+'.tmp';
    await writeFile(temporary,JSON.stringify({...record,workspacePath:path.resolve(file)})+'\n',{flag:'wx',mode:0o600});
    await rename(temporary,target);
   }
   return {restored:true,commit:record.originalHead,workspacePath:file,storageCommit:record.storageCommit};
  }
 };
}
