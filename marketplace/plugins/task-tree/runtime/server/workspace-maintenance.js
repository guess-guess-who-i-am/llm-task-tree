import {removeOrphanedSharedCheckouts,removeOrphanedTemplateBuilds} from './workspace-checkout-sharing.js';
import {retainLatestBackup} from './backup-retention.js';
import {createGitWorkspaceManager} from './parallel-worktree.js';
import {lstat,mkdir,readFile,readdir,rm,rmdir,writeFile} from 'node:fs/promises';
import {uptime} from 'node:os';
import path from 'node:path';
import {deduplicateReviewInputStorage,pruneUnreferencedReviewInputs} from './review-input-materials.js';
import {isCandidateWorkspace} from './candidate-service-lifetime.js';
import {compactRunRecords} from './run-record-retention.js';
import {removeOrphanedStateTempFiles} from './state-temp-cleanup.js';
import {maintainSharedAssets,sharedAssetRoots} from './workspace-asset-sharing.js';
import {describeProjects} from './projects.js';

// Cached private indexes are owned only by their creating process, unlike
// checkpoint refs, recovery records and candidate indexes. A dead owner cannot
// reuse this acceleration cache after restart. Never descend into a checkout.
export async function removeOrphanedSnapshotIndexes(projectRoot,{signal}={}){
 const result={removedSnapshotIndexes:0,savedSnapshotIndexBytes:0};
 let directory=projectRoot;
 for(const part of ['', '备用','IDE分支','工作区']){
  directory=path.join(directory,part);
  const info=await lstat(directory).catch(error=>{if(error.code==='ENOENT')return null;throw error;});
  if(!info||!info.isDirectory()||info.isSymbolicLink())return result;
 }
 const missingProcess=pid=>{
  try{process.kill(pid,0);return false;}
  catch(error){if(error.code==='ESRCH')return true;if(error.code==='EPERM')return false;throw error;}
 };
 async function trim(folder){
  for(const entry of await readdir(folder,{withFileTypes:true})){
   signal?.throwIfAborted();
   const file=path.join(folder,entry.name);
   if(folder===directory&&entry.isDirectory()&&/^scope-[a-f0-9]{12}$/.test(entry.name)){
    const info=await lstat(file).catch(error=>{if(error.code==='ENOENT')return null;throw error;});
    if(info?.isDirectory()&&!info.isSymbolicLink())await trim(file);
    continue;
   }
   const match=/^\.snapshot-([1-9][0-9]*)-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.index$/.exec(entry.name);
   if(!entry.isFile()||!match)continue;
   const pid=Number(match[1]);if(!Number.isSafeInteger(pid)||!missingProcess(pid))continue;
   const info=await lstat(file).catch(error=>{if(error.code==='ENOENT')return null;throw error;});
   if(!info?.isFile()||info.isSymbolicLink())continue;
   try{await rm(file);result.removedSnapshotIndexes++;result.savedSnapshotIndexBytes+=info.size;}
   catch(error){if(error.code!=='ENOENT')throw error;}
  }
 }
 await trim(directory);return result;
}

// Rebuildable apply scratch is not candidate output. A reboot proves its
// creator has exited; checkouts, other evidence and same-boot files stay put.
export async function removeOrphanedApplyFiles(projectRoot,{signal,bootTimeMs=Date.now()-uptime()*1000}={}){
 const result={removedApplyScratchFiles:0,savedApplyScratchBytes:0};
 if(!Number.isFinite(bootTimeMs))return result;
 let reserve=path.resolve(projectRoot);
 for(const part of ['', '备用','IDE分支','工作区']){
  reserve=path.join(reserve,part);const info=await lstat(reserve).catch(e=>{if(e.code==='ENOENT')return null;throw e;});
  if(!info?.isDirectory()||info.isSymbolicLink())return result;
 }
 const stamp=s=>`${s.dev}:${s.ino}:${s.mode}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`;
 const apply=/^apply-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
 async function scan(directory){
  for(const entry of await readdir(directory,{withFileTypes:true})){
   signal?.throwIfAborted();if(!entry.isDirectory()||entry.isSymbolicLink())continue;
   const folder=path.join(directory,entry.name),info=await lstat(folder);
   if(!info.isDirectory()||info.isSymbolicLink())continue;
   if(directory===reserve&&/^scope-[a-f0-9]{12}$/.test(entry.name)){await scan(folder);continue;}
   if(!apply.test(entry.name))continue;
   const files=[];let eligible=true;
   for(const item of await readdir(folder,{withFileTypes:true})){
    if(!item.isFile()||!/^(?:apply[.]patch|(?:snapshot(?:-[a-f0-9-]{36})?|delivery)[.]index(?:[.]lock)?|[.]DS_Store)$/.test(item.name)){eligible=false;break;}
    const file=path.join(folder,item.name),s=await lstat(file);
    if(!s.isFile()||s.isSymbolicLink()||Math.max(s.birthtimeMs,s.ctimeMs,s.mtimeMs)>=bootTimeMs){eligible=false;break;}
    files.push({file,info:s});
   }
   if(!eligible||!files.length||stamp(await lstat(folder))!==stamp(info))continue;
   for(const row of files)if(stamp(await lstat(row.file))!==stamp(row.info)){eligible=false;break;}
   if(!eligible)continue;
   for(const row of files){signal?.throwIfAborted();await rm(row.file);result.removedApplyScratchFiles++;result.savedApplyScratchBytes+=row.info.size;}
   await rmdir(folder);
  }
 }
 await scan(reserve);return result;
}

// Only the *current* run state pins a context checkout. Finished-run receipts
// are history: treating every old receipt as a permanent pin kept a 13 GiB
// input re-materialized once per dependency context forever. A context is a
// cache that Git checkpoints rebuild; age is the right retention bound.
async function referencedWorkspacePaths(projectRoot,{signal}={}){
 const paths=new Set(),marker=/["']([^"'\n]*备用\/IDE分支\/工作区[^"'\n]*)["']/g;
 const file=path.join(projectRoot,'.task-tree-direct-state.json');
 const info=await lstat(file).catch(error=>{if(error.code==='ENOENT')return null;throw error;});
 if(!info)return {paths,complete:true};
 if(!info.isFile()||info.isSymbolicLink())return {paths,complete:false};
 // An unreadably large state file cannot prove what is live: skip pruning.
 if(info.size>16*1024*1024)return {paths,complete:false};
 const text=await readFile(file,'utf8');
 marker.lastIndex=0;let match;while((match=marker.exec(text)))paths.add(path.resolve(match[1]));
 return {paths,complete:true};
}

// Snapshots survive only while a durable record still names them: the direct
// state and every run record, including ones that were stopped or failed.
async function referencedReviewInputSnapshots(projectRoot,{signal}={}){
 const ids=new Set(),pattern=/review-inputs[\/\\]([0-9a-f-]{36})/gi;
 const scan=text=>{pattern.lastIndex=0;let match;while((match=pattern.exec(text)))ids.add(match[1]);};
 const direct=path.join(projectRoot,'.task-tree-direct-state.json');
 const info=await lstat(direct).catch(error=>{if(error.code==='ENOENT')return null;throw error;});
 if(info?.isFile()&&!info.isSymbolicLink()&&info.size<=64*1024*1024)scan(await readFile(direct,'utf8'));
 const dir=path.join(projectRoot,'.task-tree-runs');
 for(const entry of await readdir(dir,{withFileTypes:true}).catch(error=>{if(error.code==='ENOENT')return[];throw error;})){
  signal?.throwIfAborted();
  if(!entry.isFile()||!entry.name.endsWith('.json')||entry.name==='context-index.json')continue;
  const file=path.join(dir,entry.name);
  const record=await lstat(file).catch(()=>null);
  if(!record?.isFile()||record.size>128*1024*1024)continue;
  scan(await readFile(file,'utf8').catch(()=>''));
 }
 return ids;
}

// Observability and cancellation do not touch compacted workspace data. They
// must stay available while retention runs, including to the update supervisor.
export function requiresWorkspaceMaintenance(req){
 if(['GET','HEAD','OPTIONS'].includes(req.method))return false;
 const pathname=new URL(req.url,'http://localhost').pathname;
 return !pathname.startsWith('/api/browser-session/')
  &&!['/api/maintenance/storage','/api/runtime/reload','/api/shutdown'].includes(pathname)
  &&!/^\/api\/codex\/run\/[A-Za-z0-9-]+\/stop$/.test(pathname);
}

// Only the main project owns retention. Candidate MCP/HTTP services have an
// independent idle flag but share the owner's Git worktrees and must not sweep.
export function createWorkspaceMaintenance({projectRoot,isIdle,manager=createGitWorkspaceManager({projectRoot}),limit=4,maintainAssets=maintainSharedAssets}){
 let pending=null,controller,cursor=0;
 const candidateRoot=isCandidateWorkspace(projectRoot);

 return {
  wait:({abort=false}={})=>{
   if(pending&&(abort||!isIdle()))controller.abort(Object.assign(new Error('前台执行或服务退出优先，停止后台工作区保存'),{code:'MAINTENANCE_PREEMPTED'}));
   return pending||Promise.resolve();
  },
  sweep(){
   if(candidateRoot)return Promise.resolve({skipped:'non-owner'});
   if(pending)return pending;
   const sharingOnly=!isIdle();
   if(sharingOnly&&!manager.deduplicateWorkspace)return Promise.resolve({skipped:'active'});
   controller=new AbortController();
   pending=(async()=>{
    const result={checked:0,removed:0,skipped:[],errors:[],deduplicatedFiles:0,sharedFileBytes:0,deduplicatedBlobs:0,savedInputBytes:0,removedBackups:0,removedDiagnosticLogs:0,savedDiagnosticBytes:0,removedSnapshotIndexes:0,savedSnapshotIndexBytes:0,removedCheckoutStaging:0,savedCheckoutStagingBytes:0,removedApplyScratchFiles:0,savedApplyScratchBytes:0,removedContexts:0,removedEmptyDirs:0,removedWorkspaceRefs:0,removedTempPackFiles:0,removedTempPackBytes:0,gcRan:false};
    try{Object.assign(result,await removeOrphanedSnapshotIndexes(projectRoot,{signal:controller.signal}));}
    catch(error){result.errors.push({code:error.code||'SNAPSHOT_INDEX_RETENTION_FAILED',message:error.message});}
    try{Object.assign(result,await removeOrphanedSharedCheckouts(projectRoot,{signal:controller.signal}));}
    catch(error){result.errors.push({code:error.code||'CHECKOUT_STAGING_RETENTION_FAILED',message:error.message});}
    try{Object.assign(result,await removeOrphanedApplyFiles(projectRoot,{signal:controller.signal}));}
    catch(error){result.errors.push({code:error.code||'APPLY_SCRATCH_RETENTION_FAILED',message:error.message});}
    try{Object.assign(result,await removeOrphanedTemplateBuilds(projectRoot,{signal:controller.signal}));}
    catch(error){if(!controller.signal.aborted)result.errors.push({code:error.code||'TEMPLATE_BUILD_RETENTION_FAILED',message:error.message});}
    // Staging files of interrupted state writes are pure garbage: no reader
    // ever opens them, and each holds a full copy of the state it replaced.
    try{Object.assign(result,await removeOrphanedStateTempFiles(projectRoot,{signal:controller.signal}));}
    catch(error){if(!controller.signal.aborted)result.errors.push({code:error.code||'STATE_TEMP_RETENTION_FAILED',message:error.message});}
    // A project that is not a Git repository has no managed worktrees at all.
    // That is a stable property, not a per-minute failure: report it once per
    // sweep as a skip so the timer cannot turn it into an error loop.
    const paths=await manager.managedWorkspaces().catch(error=>{
     const message=String(error?.stderr||error?.message||error||'');
     if(/not a git repository/i.test(message)){result.skipped.push({reason:'not-a-git-repository'});return [];}
     throw error;
    });
    const referenced=sharingOnly?await referencedWorkspacePaths(projectRoot,{signal:controller.signal}):null;
    if(paths.length){
     const ordered=[...paths.slice(cursor%paths.length),...paths.slice(0,cursor%paths.length)].slice(0,limit);
     cursor=(cursor+ordered.length)%paths.length;
     for(const file of ordered){
      if(controller.signal.aborted||(!sharingOnly&&!isIdle()))break;
      result.checked++;
      try{
       // Project-wide activity does not make every old context live. Only
       // persistent contexts may be saved and evicted while busy; run/review
       // candidates remain materialized. The manager rechecks cross-process
       // usage, context and Git leases at the destructive boundary.
       const relative=path.relative(path.join(projectRoot,'备用/IDE分支/工作区'),file).split(path.sep).join('/');
       const context=/^(?:scope-[a-f0-9]{12}\/)?contexts\/[^/]+$/.test(relative);
       const pinned=referenced&&[...referenced.paths].some(ref=>ref===file||ref.startsWith(file+path.sep)||file.startsWith(ref+path.sep));
       if(sharingOnly&&(!context||!referenced.complete||pinned)){
        const shared=await manager.deduplicateWorkspace(file,{signal:controller.signal});
        result.deduplicatedFiles+=shared.deduplicatedFiles||0;result.sharedFileBytes+=shared.sharedFileBytes||0;
        if(shared.reason)result.skipped.push({path:file,reason:shared.reason});
        continue;
       }
       const row=await manager.compactWorkspace(file,{signal:controller.signal});if(row.removed)result.removed++;else result.skipped.push({path:file,reason:row.reason||'missing'});
      }
      catch(error){
       if(controller.signal.aborted){result.skipped.push({path:file,reason:'foreground-request'});break;}
       if(['WORKSPACE_SECRET_PRESENT','WORKSPACE_NESTED_REPOSITORY'].includes(error.code)&&manager.deduplicateWorkspace){
        try{
         const shared=await manager.deduplicateWorkspace(file,{signal:controller.signal});
         result.deduplicatedFiles+=shared.deduplicatedFiles||0;result.sharedFileBytes+=shared.sharedFileBytes||0;
         result.skipped.push({path:file,reason:shared.reason||error.code});
         continue;
        }catch(sharingError){
         if(controller.signal.aborted){result.skipped.push({path:file,reason:'foreground-request'});break;}
         result.errors.push({path:file,code:sharingError.code||'WORKSPACE_REFLINK_FAILED',message:sharingError.message});
         continue;
        }
       }
       result.errors.push({path:file,code:error.code||'STORAGE_COMPACTION_FAILED',message:error.message});
      }
     }
    }
    if(sharingOnly){
     const dir=path.join(projectRoot,'.task-tree-maintenance');await mkdir(dir,{recursive:true});
     await writeFile(path.join(dir,'storage.json'),JSON.stringify({...result,sharingOnly,checkedAt:new Date().toISOString()})+'\n',{mode:0o600});
     return result;
    }
    // Static inputs can recur at different paths. Scan the
    // registered project roots at most daily while idle; APFS reflinks keep
    // every pathname and permission while physical blocks are shared.
    if(isIdle()){
     try{
      const roots=sharedAssetRoots(describeProjects({currentRoot:projectRoot}).map(row=>row.root));
      const shared=await maintainAssets(roots,{signal:controller.signal});
      result.deduplicatedAssetFiles=shared.deduplicatedFiles;
      result.sharedAssetBytes=shared.sharedFileBytes;
      result.scannedAssetFiles=shared.checkedFiles;
      result.hashedAssetBytes=shared.hashedBytes;
      result.scannedAssetDirectories=shared.scannedDirectories;
      result.assetDiscoveryMs=shared.discoveryMs;
      result.assetHashMs=shared.hashMs;
      result.assetNativeMs=shared.nativeMs;
      if(shared.deferredDiscovery)result.assetDiscoveryPending=true;
      if(shared.deferredPairs)result.deferredAssetPairs=shared.deferredPairs;
      if(shared.deferredBytes)result.deferredAssetBytes=shared.deferredBytes;
      if(shared.skipped)result.assetSharingSkipped=shared.skipped;
      if(shared.reason)result.assetSharingSkipped=shared.reason;
     }catch(error){if(!controller.signal.aborted)result.errors.push({code:error.code||'ASSET_SHARING_FAILED',message:error.message});}
    }
    // Context checkouts and dead checkpoint refs are the two parts of the
    // reserve that grow without a run ever failing. Reclaim them only when
    // idle, and only when every saved receipt was scanned completely.
    try{
     const referenced=await referencedWorkspacePaths(projectRoot,{signal:controller.signal});
     if(referenced.complete&&manager.pruneStaleContexts){
      const pruned=await manager.pruneStaleContexts({signal:controller.signal,referenced:referenced.paths});
      result.removedContexts+=pruned.removedContexts||0;result.removedEmptyDirs+=pruned.removedEmptyDirs||0;
     }else if(!referenced.complete)result.skipped.push({reason:'receipt-scan-incomplete'});
    }catch(error){if(!controller.signal.aborted)result.errors.push({code:error.code||'CONTEXT_RETENTION_FAILED',message:error.message});}
    // Finished run records keep their outcome; the event stream that only grew
    // while they ran is dropped. Records reached 60 MB each.
    try{
     const compacted=await compactRunRecords(projectRoot,{signal:controller.signal});
     result.compactedRunRecords=compacted.compacted||0;
     result.savedRunRecordBytes=compacted.savedBytes||0;
     for(const failure of compacted.errors||[])result.errors.push({code:'RUN_RECORD_COMPACT_FAILED',...failure});
    }catch(error){if(!controller.signal.aborted)result.errors.push({code:error.code||'RUN_RECORD_COMPACT_FAILED',message:error.message});}
    try{
     if(manager.collectGarbage){
      const stampFile=path.join(projectRoot,'.task-tree-maintenance','gc.json');
      const last=Number(JSON.parse(await readFile(stampFile,'utf8').catch(()=>'{}')).at)||0;
      const due=Date.now()-last>24*60*60*1000;
      const garbage=await manager.collectGarbage({signal:controller.signal,runGc:due});
      result.removedWorkspaceRefs+=garbage.removedWorkspaceRefs||0;
      result.removedTempPackFiles+=garbage.removedTempPackFiles||0;
      result.removedTempPackBytes+=garbage.removedTempPackBytes||0;
      result.gcRan=Boolean(garbage.gcRan);
      for(const item of garbage.errors||[])result.errors.push({code:item.code||'GIT_GARBAGE_FAILED',message:item.message});
      if(due&&garbage.gcRan){await mkdir(path.dirname(stampFile),{recursive:true});await writeFile(stampFile,JSON.stringify({at:Date.now()})+'\n',{mode:0o600});}
     }
    }catch(error){if(!controller.signal.aborted)result.errors.push({code:error.code||'GIT_GARBAGE_FAILED',message:error.message});}
    try{
     const review=path.join(projectRoot,'.task-tree-runs','review-inputs');
     const reclaimed=isIdle()?await deduplicateReviewInputStorage(review):{deduplicatedBlobs:0,savedBytes:0};
     result.deduplicatedBlobs=reclaimed.deduplicatedBlobs;result.savedInputBytes=reclaimed.savedBytes;
     // Snapshots of user inputs are kept only while a record still points at
     // them. Finished runs left their copies behind permanently.
     if(isIdle()){
      const referenced=await referencedReviewInputSnapshots(projectRoot,{signal:controller.signal});
      const pruned=await pruneUnreferencedReviewInputs(projectRoot,{referenced,signal:controller.signal});
      result.removedReviewInputSnapshots=pruned.removed;result.savedReviewInputBytes=pruned.removedBytes;
     }
    }catch(error){
     // Cancellation is a requested stop, not a storage fault: shutdown must
     // preempt this work without leaving a failure in the report.
     if(!controller.signal.aborted)result.errors.push({path:path.join(projectRoot,'.task-tree-runs','review-inputs'),code:error.code||'REVIEW_INPUT_MAINTENANCE_FAILED',message:error.message});
    }
    // Every directory represents one independently restorable tree or flow.
    const trim=async(directory,extension)=>{
     if(!isIdle())return;
     const info=await lstat(directory).catch(error=>{if(error.code==='ENOENT')return null;throw error;});
     if(!info||!info.isDirectory()||info.isSymbolicLink())return;
     result.removedBackups+=(await retainLatestBackup(directory,{extension})).removed;
     for(const entry of await readdir(directory,{withFileTypes:true}))if(entry.isDirectory())await trim(path.join(directory,entry.name),extension);
    };
    try{
     await trim(path.join(projectRoot,'.task-tree-maintenance','turns'),'.json');
     // User-visible tree history is not a disposable execution backup.
     await trim(path.join(projectRoot,'scripts/versions'),'.json');
     const steps=path.join(projectRoot,'scripts/steps');
     for(const entry of await readdir(steps,{withFileTypes:true}).catch(error=>{if(error.code==='ENOENT')return[];throw error;}))if(entry.isDirectory())await trim(path.join(steps,entry.name,'runs'),'.json');
    }catch(error){result.errors.push({code:'BACKUP_RETENTION_FAILED',message:error.message});}
    try{
     const directory=path.join(projectRoot,'.task-tree-diagnostics');
     const diagnosticInfo=await lstat(directory).catch(error=>{if(error.code==='ENOENT')return null;throw error;});
     if(diagnosticInfo?.isSymbolicLink()||(diagnosticInfo&&!diagnosticInfo.isDirectory()))throw new Error('诊断目录必须是普通目录');
     const entries=await readdir(directory,{withFileTypes:true}).catch(error=>{if(error.code==='ENOENT')return[];throw error;}),logs=[];
     for(const entry of entries)if(entry.isFile()&&/^[A-Za-z0-9_-]+[.]jsonl$/.test(entry.name)){
      const file=path.join(directory,entry.name),info=await lstat(file);
      if(info.isSymbolicLink())continue;
      logs.push({file,size:info.size,mtime:info.mtimeMs});
     }
     logs.sort((a,b)=>b.mtime-a.mtime);let bytes=0;
     // Retain whole runs: a tail cannot reproduce early failures or usage.
     // The newest run is kept even if it alone exceeds the storage budget.
     // Never rewrite a writer's inode or load large log bodies into memory.
     for(const [index,log] of logs.entries()){
      if(!isIdle())break;
      bytes+=log.size;
      if(index>0&&bytes>8*1024*1024){await rm(log.file);result.removedDiagnosticLogs++;result.savedDiagnosticBytes+=log.size;}
     }
    }catch(error){result.errors.push({code:'DIAGNOSTIC_RETENTION_FAILED',message:error.message});}
    const dir=path.join(projectRoot,'.task-tree-maintenance');await mkdir(dir,{recursive:true});
    await writeFile(path.join(dir,'storage.json'),JSON.stringify({...result,checkedAt:new Date().toISOString()})+'\n',{mode:0o600});
    return result;
   })().finally(()=>{pending=null;});
   return pending;
  }
 };
}
