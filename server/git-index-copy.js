import {copyFile,stat,utimes} from 'node:fs/promises';

// Git uses the index timestamp to detect same-size edits within a filesystem
// clock tick. A new copy timestamp would falsely make those entries look old
// and clean. Round DOWN so lost nanoseconds can only cause an extra read.
export async function copyGitIndex(source,destination){
 const before=await stat(source);
 await copyFile(source,destination);
 await utimes(destination,Math.floor(before.atimeMs/1000),Math.floor(before.mtimeMs/1000));
}
