import path from 'node:path';
import os from 'node:os';
import {existsSync,realpathSync} from 'node:fs';

export function isCandidateWorkspace(root) {
  const absolute=path.resolve(root);
  return absolute.includes(path.sep+['备用','IDE分支'].join(path.sep)+path.sep)
    ||absolute.includes(path.sep+'llm-task-tree-worktrees'+path.sep);
}

// Detached helpers created for disposable workspaces belong to their caller.
// Use storage boundaries/explicit markers, never names such as "test".
export function isEphemeralWorkspace(root){
 const physical=value=>{try{return realpathSync(value);}catch{return path.resolve(value);}};
 const temporaryRoots=new Set([path.resolve(os.tmpdir()),physical(os.tmpdir())]);
 for(const start of new Set([path.resolve(root),physical(root)])){
  if(isCandidateWorkspace(start)||[...temporaryRoots].some(temporary=>start===temporary||start.startsWith(temporary+path.sep)))return true;
  for(let dir=start;;){
   if(existsSync(path.join(dir,'.task-tree-internal-project')))return true;
   const parent=path.dirname(dir);if(parent===dir)break;dir=parent;
  }
 }
 return false;
}

// A candidate's detached HTTP helper belongs to its MCP process, not to the
// installation. Keep user project servers and explicitly opened tabs alive.
export function watchCandidateOwner({projectRoot,ownerPid,isIdle,onOrphan,
  kill=(pid,signal)=>process.kill(pid,signal),intervalMs=1000}={}) {
  const pid=Number(ownerPid);
  if(!isEphemeralWorkspace(projectRoot)||!Number.isSafeInteger(pid)||pid<=0||pid===process.pid)
    return {close(){}};
  let stopped=false;
  const timer=setInterval(()=>{
    if(stopped||!isIdle())return;
    try {kill(pid,0);return;}
    catch(error){if(error.code!=='ESRCH')return;} // EPERM does not mean dead.
    stopped=true;clearInterval(timer);onOrphan();
  },intervalMs);
  timer.unref?.();
  return {close(){stopped=true;clearInterval(timer);}};
}
