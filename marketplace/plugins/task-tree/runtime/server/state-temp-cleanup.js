import {lstat,readdir,rm} from 'node:fs/promises';
import path from 'node:path';

// Every state write stages a `<file>.<pid>.tmp` (or a uuid variant) and then
// renames it. A process killed mid-write leaves the staging file behind, and
// those leftovers accumulated to 131 MB across projects — invisible to every
// reader, never reclaimed. Age is the safety gate: a live staging file exists
// for milliseconds, so anything older than the quiet window is dead.
// Root state files stage as `.name.<pid>.tmp`; run records stage beside
// themselves as `name.json.<pid>.tmp`. Both end in a short token plus `.tmp`.
const STAGING=/^\..+?[.][A-Za-z0-9_-]+(?:[.][A-Za-z0-9_-]+)*[.]tmp$/;
const RECORD_STAGING=/^.+?[.]json[.][A-Za-z0-9_-]+(?:[.][A-Za-z0-9_-]+)*[.]tmp$/;

export async function removeOrphanedStateTempFiles(projectRoot,{signal,maxAgeMs=3600000,now=Date.now()}={}){
  const result={removedStateTempFiles:0,savedStateTempBytes:0,errors:[]};
  const roots=[projectRoot,path.join(projectRoot,'.task-tree-runs'),path.join(projectRoot,'.task-tree-maintenance')];
  for(const directory of roots){
    const entries=await readdir(directory,{withFileTypes:true}).catch(error=>{if(error.code==='ENOENT')return[];throw error;});
    for(const entry of entries){
      signal?.throwIfAborted();
      if(!entry.isFile()||!(STAGING.test(entry.name)||RECORD_STAGING.test(entry.name)))continue;
      const file=path.join(directory,entry.name);
      const info=await lstat(file).catch(error=>{if(error.code==='ENOENT')return null;throw error;});
      if(!info?.isFile()||info.isSymbolicLink())continue;
      // birthtime catches a file whose mtime was touched by a copy; the newest
      // of the three timestamps must be old, exactly like apply-scratch cleanup.
      if(now-Math.max(info.mtimeMs,info.ctimeMs,info.birthtimeMs)<maxAgeMs)continue;
      try{await rm(file);result.removedStateTempFiles++;result.savedStateTempBytes+=info.size;}
      catch(error){if(error.code==='ENOENT')continue;result.errors.push({path:file,code:error.code||'STATE_TEMP_REMOVE_FAILED',message:error.message});}
    }
  }
  return result;
}
