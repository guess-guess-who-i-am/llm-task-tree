import {lstat} from 'node:fs/promises';
import path from 'node:path';

// The inventory already names exact leaves. Treating each leaf as a pathspec
// makes Git repeatedly match the whole list while walking the worktree.
// Native plumbing consumes literal NUL-separated names, with the same clean
// filters/modes, and never stages a path outside the caller's inventory.
export async function stageExactPaths(git,cwd,paths,env={}) {
  const leaves=[],directories=[];
  for(const file of paths){
    const info=await lstat(path.join(cwd,file)).catch(error=>{
      if(error.code==='ENOENT'||error.code==='ENOTDIR')return null;throw error;
    });
    (info?.isDirectory()?directories:leaves).push(file);
  }
  if(leaves.length)await git(cwd,['update-index','--add','--remove','--replace','-z','--stdin'],{
    env,input:Buffer.from(leaves.join('\0')+'\0')
  });
  // Directory entries (notably populated gitlinks) need native add semantics.
  if(directories.length)await git(cwd,['--literal-pathspecs','add','-f','-A','--pathspec-from-file=-','--pathspec-file-nul'],{
    env,input:Buffer.from(directories.join('\0')+'\0')
  });
}
