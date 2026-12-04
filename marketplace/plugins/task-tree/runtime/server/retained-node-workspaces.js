import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {lstat,readFile,readdir,realpath} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {promisify} from 'node:util';
import {createGitWorkspaceManager} from './parallel-worktree.js';

const exec=promisify(execFile);
const inside=(root,file)=>{const r=path.relative(root,file);return r!==''&&!r.startsWith(`..${path.sep}`)&&r!=='..'&&!path.isAbsolute(r);};
const info=file=>lstat(file).catch(error=>{if(error.code==='ENOENT')return null;throw error;});
const commonDir=async cwd=>realpath((await exec('git',['-C',cwd,'rev-parse','--path-format=absolute','--git-common-dir'],{timeout:2000,maxBuffer:65536})).stdout.trim());

// accept() retires these disposable apply attempts when their inputs change.
// A cancelled/failed reviewer alone is NOT retirement: it may hold new repairs.
// Use the owner's exact attempt identity, never path existence or receipt age.
function retiredApplyCandidate(run) {
  const ids=new Set((run?.integrationTimings||[])
    .filter(sample=>sample?.role==='review-invalidated'
      && (sample.phase===undefined||sample.phase==='during-review')
      && typeof sample.candidateId==='string'&&sample.candidateId.startsWith('apply-'))
    .map(sample=>sample.candidateId));
  return file=>typeof file==='string'&&path.basename(file)==='integration'
    && ids.has(path.basename(path.dirname(file)));
}

export function continuationWorkspaceReceipts(run) {
  const retired=retiredApplyCandidate(run);
  return (Array.isArray(run?.retainedWorkspaces)?run.retainedWorkspaces:[])
    .filter(entry=>entry?.role!=='review-candidate'||!retired(entry.workspacePath||entry.sourcePath));
}

// Resolve the newest recoverable stage before starting a continuation. A known
// later candidate that cannot be located is a blocker, not permission to redo
// the task from an older Worker or a fresh, empty checkout.
export async function resolveContinuationWorkspace({projectRoot,run,workspacePath:explicitPath}={}) {
  const root=path.resolve(projectRoot),reserveDir=path.join(root,'备用/IDE分支');
  const rootKey=createHash('sha256').update(root.toLowerCase()).digest('hex').slice(0,12);
  const allowed=[reserveDir,path.join(os.tmpdir(),'llm-task-tree-worktrees',rootKey)];
  const managed=file=>typeof file==='string'&&path.isAbsolute(file)&&allowed.some(base=>inside(base,path.resolve(file)));
  const ordinary=async file=>{
    if(!managed(file))return false;
    let current=inside(reserveDir,path.resolve(file))?root:os.tmpdir();
    for(const part of path.relative(current,file).split(path.sep)){
      current=path.join(current,part);const s=await info(current);
      if(!s?.isDirectory()||s.isSymbolicLink())return false;
    }
    return true;
  };
  const worker=run?.checkpoint?.workerPath;
  const receipts=continuationWorkspaceReceipts(run);
  const retained=receipts
    .filter(source=>source&&typeof source==='object'&&source.role==='review-candidate').reverse();
  const latestRepair=receipts.find(source=>source.role==='repair-worker'&&source.workspacePath===run?.workspacePath);
  const selected=(explicitPath?{workspacePath:explicitPath,role:'review-candidate'}:null)||latestRepair||retained[0]||(run?.workspacePath&&run.workspacePath!==worker&&!retiredApplyCandidate(run)(run.workspacePath)
    ?{workspacePath:run.workspacePath,role:'candidate'}:{workspacePath:worker,role:'worker'});
  const sourcePath=selected.workspacePath||selected.sourcePath;
  const fail=()=>Object.assign(new Error(`上一轮${selected.role==='worker'?'工作区':'较新候选'}不可用，已暂停续跑，未退回旧成果或新建空分支：${sourcePath||'缺少工作区回执'}`),{
    status:409,
    code:selected.role==='worker'?'CONTINUATION_WORKSPACE_UNAVAILABLE':'CONTINUATION_CANDIDATE_UNAVAILABLE',
    workspacePath:sourcePath,retainedWorkspaces:run?.retainedWorkspaces||[]
  });
  let workerPath=sourcePath,movedRoot;
  if(!managed(sourcePath)){
    // A moved project carries its Git objects and recovery receipts, while the
    // saved run still names the old root. Rebase only that recorded root, never
    // guess by basename or fall back to an older candidate.
    const oldRoot=run?.projectRoot&&path.resolve(run.projectRoot);
    if(typeof sourcePath!=='string'||!oldRoot||oldRoot===root||await info(oldRoot)||!inside(path.join(oldRoot,'备用/IDE分支'),sourcePath))throw fail();
    workerPath=path.join(root,path.relative(oldRoot,sourcePath));
    if(!managed(workerPath))throw fail();
    movedRoot=oldRoot;
  }
  if(!await ordinary(workerPath)){
    const archiveDir=path.join(reserveDir,'归档');
    if(await ordinary(archiveDir))for(const entry of await readdir(archiveDir,{withFileTypes:true})){
      if(!entry.isDirectory()||entry.isSymbolicLink())continue;
      const recordPath=path.join(archiveDir,entry.name,'记录.json');
      try{
        const s=await info(recordPath);if(!s?.isFile()||s.isSymbolicLink())continue;
        const record=JSON.parse(await readFile(recordPath,'utf8'));
        if(record.schema==='branch-reserve/v1'&&record.kind==='worktree'&&record.sourcePath===sourcePath
          &&managed(record.workspacePath)&&inside(archiveDir,record.workspacePath)&&await ordinary(record.workspacePath)){
          workerPath=record.workspacePath;break;
        }
      }catch{}
    }
  }
  if(!await ordinary(workerPath)){
    const savedSource=movedRoot?sourcePath:selected.sourcePath;
    try{await createGitWorkspaceManager({projectRoot:root}).restoreWorkspace(workerPath,savedSource&&savedSource!==workerPath?{sourcePath:savedSource}:{});}
    catch(error){throw Object.assign(fail(),{cause:error});}
  }
  if(!await ordinary(workerPath))throw fail();
  if(movedRoot){
    try{await createGitWorkspaceManager({projectRoot:root}).restoreWorkspace(workerPath,{sourcePath});}
    catch(error){throw Object.assign(fail(),{cause:error});}
  }
  try{if(await commonDir(workerPath)!==await commonDir(root))throw fail();}
  catch{throw fail();}
  const relocate=value=>{
    if(typeof value==='string')return movedRoot&&(value===movedRoot||inside(movedRoot,value))&&path.isAbsolute(value)?path.join(root,path.relative(movedRoot,value)):value;
    if(Array.isArray(value))return value.map(relocate);
    if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value).map(([key,item])=>[key,relocate(item)]));
    return value;
  };
  const checkpoint=relocate(run?.checkpoint);
  if(movedRoot&&checkpoint?.integrationPath&&checkpoint.integrationPath!==workerPath){
    await createGitWorkspaceManager({projectRoot:root}).restoreWorkspace(checkpoint.integrationPath,{sourcePath:run.checkpoint.integrationPath});
  }
  // Recovery has registered the new path. Future continuations must use its
  // newest checkpoint rather than reopen the frozen pre-move storage record.
  const relocatedRetained=receipts.map(relocate);
  return {workerPath,sourcePath,role:selected.role,warnings:[],checkpoint,retainedWorkspaces:relocatedRetained};
}

// Existing text-only run backups and archive receipts are the durable index.
// Read metadata only: never scan, copy or open the retained business payload.
export async function retainedNodeWorkspaces({projectRoot,treeId,nodeId,currentWorkerPath,currentRunId}={}) {
  const root=path.resolve(projectRoot),backupDir=path.join(root,'.task-tree-dialogue-backups');
  const reserveDir=path.join(root,'备用/IDE分支'),archiveDir=path.join(reserveDir,'归档');
  const rootKey=createHash('sha256').update(root.toLowerCase()).digest('hex').slice(0,12);
  const allowed=[reserveDir,path.join(os.tmpdir(),'llm-task-tree-worktrees',rootKey)];
  const managed=file=>typeof file==='string'&&path.isAbsolute(file)&&allowed.some(base=>inside(base,path.resolve(file)));
  const ordinaryDir=async file=>{const s=await info(file);return Boolean(s?.isDirectory()&&!s.isSymbolicLink());};
  const ordinaryManagedDir=async file=>{
    if(!managed(file)&&file!==reserveDir)return false;
    const anchor=file===reserveDir||inside(reserveDir,path.resolve(file))?root:os.tmpdir();
    let current=anchor;
    for(const part of path.relative(anchor,file).split(path.sep)){
      current=path.join(current,part);
      if(!await ordinaryDir(current))return false;
    }
    return true;
  };
  const metadata=async file=>{
    const s=await info(file);
    if(!s?.isFile()||s.isSymbolicLink())return null;
    return JSON.parse(await readFile(file,'utf8'));
  };
  if(!await ordinaryDir(backupDir))return {sources:[],prompt:''};
  const sources=[],warnings=[],seenRuns=new Set(),seenPaths=new Set();
  let archives,repository;
  async function archivePaths(sourcePath){
    if(!archives){
      archives=new Map();
      if(await ordinaryManagedDir(archiveDir))for(const entry of await readdir(archiveDir,{withFileTypes:true})){
        if(!entry.isDirectory()||entry.isSymbolicLink())continue;
        const file=path.join(archiveDir,entry.name,'记录.json');
        try {
          const record=await metadata(file);
          if(record?.schema==='branch-reserve/v1'&&record.kind==='worktree'&&managed(record.sourcePath)
            &&managed(record.workspacePath)&&inside(archiveDir,record.workspacePath))archives.set(path.resolve(record.sourcePath),record.workspacePath);
        }catch{warnings.push(file);}
      }
    }
    return archives.get(path.resolve(sourcePath));
  }
  for(const name of (await readdir(backupDir)).filter(name=>/^\d+-[a-f0-9-]+-(?:before-next-turn|edited|deleted|node-index)\.json$/i.test(name)).sort().reverse()){
    const file=path.join(backupDir,name);
    let backup;
    try {backup=await metadata(file);}catch{warnings.push(file);continue;}
    const runs=(Array.isArray(backup?.runs)?backup.runs:[]).filter(run=>run.treeId===treeId&&run.nodeId===nodeId);
    // Deleting a node conversation is a boundary: do not resurrect its history.
    if(name.endsWith('-deleted.json')&&(runs.length||(Array.isArray(backup?.conversations)&&backup.conversations.some(c=>c.treeId===treeId&&c.nodeId===nodeId))))break;
    for(const run of runs){
      if(!run.id||seenRuns.has(run.id))continue;
      seenRuns.add(run.id);
      if(!['failed','stopped'].includes(run.status))continue;
      // A run may own a Worker plus newer integration/review/repair candidates.
      // The continuation Worker is not a substitute for those later outputs.
      // Current-run extras must remain visible even when its Worker is reused.
      const retained=Array.isArray(run.retainedWorkspaces)?run.retainedWorkspaces:[];
      const candidates=[...[
        {workspacePath:run.workspacePath,role:'candidate'},
        {workspacePath:run.checkpoint?.workerPath,role:'worker'}
      ].filter(source=>run.id!==currentRunId||source.workspacePath!==run.checkpoint?.workerPath),
        ...retained.map(source=>typeof source==='string'?{workspacePath:source}:source)];
      for(const candidate of candidates){
        if(!candidate||typeof candidate!=='object')continue;
        const sourcePath=candidate.workspacePath||candidate.sourcePath;
        if(!managed(sourcePath))continue;
        let workerPath=sourcePath;
        if(!await ordinaryManagedDir(workerPath))workerPath=await archivePaths(sourcePath);
        if(!workerPath){
          try{if(await createGitWorkspaceManager({projectRoot:root}).storedWorkspace(sourcePath))workerPath=sourcePath;}
          catch{warnings.push(file);}
        }
        if(!workerPath||workerPath===currentWorkerPath||seenPaths.has(workerPath))continue;
        const cold=!await ordinaryManagedDir(workerPath);
        if(cold){
          try{if(!await createGitWorkspaceManager({projectRoot:root}).storedWorkspace(workerPath))continue;}
          catch{warnings.push(file);continue;}
        }
        try {
          // A stale or foreign backup must never attach another project's data.
          repository??=await commonDir(root);
          if(!cold&&await commonDir(workerPath)!==repository)continue;
        }catch{warnings.push(file);continue;}
        seenPaths.add(workerPath);
        sources.push({runId:run.id,workerPath,sourcePath,status:run.status,recordPath:file,
          ...(cold?{storage:'git-objects',restoreOnContinue:true}:{}),...(candidate.role?{role:candidate.role}:{})});
      }
    }
  }
  const prompt=sources.length||warnings.length?[
    '【历史未合入候选】以下来源来自同一树和节点的历史回执；宿主只核对目录存在及Git同仓关系，未读取产物正文，不代表验收通过。',
    `可定位候选共${sources.length}个：${JSON.stringify(sources.slice(0,8))}`,
    `完整定位依据：${JSON.stringify(backupDir)}；归档迁移依据：${JSON.stringify(archiveDir)}。需要其余来源时按这些回执定位，不扫描全盘。`,
    ...(warnings.length?[`有${warnings.length}份元数据无法读取或核对，不能据此宣称没有旧产物。`]:[]),
    '标记 restoreOnContinue 的候选已去掉重复检出，宿主续接时会恢复原路径；不存在的检出不代表成果丢失。先复用相关成果，不要重新提取或把候选当已合入。'
  ].join('\n'):'';
  return {sources,prompt};
}
