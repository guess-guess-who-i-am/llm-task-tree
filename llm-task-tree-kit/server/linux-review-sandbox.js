import {spawn} from 'node:child_process';
import {access,mkdtemp,mkdir,realpath,lstat} from 'node:fs/promises';
import path from 'node:path';

// Bubblewrap owns namespaces and mount isolation. Never mount a real project
// tree: Linux cannot enforce the macOS filename-deny policy on future files.
// Instead mount credential-filtered snapshots, with only the test copy writable.
export async function createLinuxReviewSandbox({executable='/usr/bin/bwrap',readOnlyRuntimeRoots=[]}={}){
  const systemRoots=[];
  for(const root of ['/usr','/bin','/sbin','/lib','/lib64','/etc/ld.so.cache','/etc/alternatives','/etc/localtime']){
    try{await access(root);systemRoots.push(root);}catch(error){if(error.code!=='ENOENT')throw error;}
  }
  const base=['--unshare-all','--die-with-parent','--new-session','--cap-drop','ALL',
    ...systemRoots.flatMap(root=>['--ro-bind',root,root]),'--proc','/proc','--dev','/dev','--tmpfs','/tmp'];
  let stderr='';
  const probe=await new Promise(resolve=>{
    const child=spawn(executable,[...base,'--','/bin/true'],{env:{PATH:'/usr/bin:/bin',LANG:'C'},stdio:['ignore','ignore','pipe']});
    child.stderr.setEncoding('utf8').on('data',text=>{stderr+=text;});
    child.once('error',error=>resolve({available:false,errorCode:error.code,message:error.message}));
    child.once('close',code=>resolve(code===0?{available:true}:{available:false,errorCode:'REVIEW_SANDBOX_UNAVAILABLE',message:stderr.trim(),exitCode:code}));
  });
  if(!probe.available)return {...probe,backend:'bubblewrap'};
  const nodeExecutable=await realpath(process.execPath);
  const runtimeRoot=path.dirname(path.dirname(nodeExecutable));
  const runtimeRoots=[...new Set(await Promise.all([runtimeRoot,...readOnlyRuntimeRoots].map(root=>realpath(root))))]
    .sort((a,b)=>a.length-b.length).filter((root,index,roots)=>!roots.slice(0,index).some(parent=>root===parent||root.startsWith(parent+path.sep))
      &&!systemRoots.some(parent=>root===parent||root.startsWith(parent+path.sep)));
  return {available:true,backend:'bubblewrap',
    async prepare({cwd,readRoots,scratch,testWorkspace,copyWorkspace,signal}){
      signal.throwIfAborted();
      const directory=await mkdtemp(path.join(scratch,'linux-'));
      const workspace=path.join(directory,'workspace'),temporary=path.join(directory,'tmp');
      await mkdir(temporary);
      await copyWorkspace(cwd,workspace);
      const original=await realpath(cwd),mounts=[];
      // Absolute paths still resolve to an immutable snapshot of the authorized
      // source. Symlinks into ungranted roots remain absent inside the namespace.
      const roots=[...new Set(await Promise.all(readRoots.map(root=>realpath(root))))].sort((a,b)=>a.length-b.length);
      const mounted=[original];
      for(const root of roots){
        if(mounted.some(parent=>root===parent||root.startsWith(parent+path.sep)))continue;
        const target=path.join(directory,`source-${mounted.length}`);
        await copyWorkspace(root,target);
        if(original.startsWith(root+path.sep)){
          // bwrap cannot create a nested mountpoint after its parent is ro.
          // Create only empty directories in our private snapshot, never copy
          // the excluded reserve. Refuse symlink parents when making them.
          let current=target;
          for(const part of path.relative(root,original).split(path.sep)){
            current=path.join(current,part);
            await mkdir(current).catch(error=>{if(error.code!=='EEXIST')throw error;});
            const info=await lstat(current);
            if(!info.isDirectory()||info.isSymbolicLink())throw new Error('验收快照挂载点不是普通目录');
          }
        }
        mounts.push('--ro-bind',target,root);mounted.push(root);
      }
      // A granted parent snapshot must not hide the candidate mounted below it.
      mounts.push('--ro-bind',workspace,original);
      signal.throwIfAborted();
      return {cwd:workspace,temporary,linuxArgs:[...base,...mounts,
        ...runtimeRoots.flatMap(root=>['--ro-bind',root,root]),
        '--bind',temporary,temporary,testWorkspace?'--bind':'--ro-bind',workspace,workspace,
        '--chdir',workspace]};
    },
    spawnCommand(command,options,context){
      return spawn(executable,[...context.linuxArgs,'--','/bin/sh','-c',command],{
        ...options,shell:false,cwd:context.cwd,
        env:{...options.env,HOME:context.temporary,TMPDIR:context.temporary+'/',TMP:context.temporary,TEMP:context.temporary}});
    }
  };
}
