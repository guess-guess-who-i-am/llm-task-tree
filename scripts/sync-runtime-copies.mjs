// Non-destructive packaging: copy canonical runtime files, preserve extras, and
// retain one replaced-file backup for the current publication.
import {readdir,lstat,readFile,writeFile,chmod,mkdir,copyFile,rm} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

async function regularFiles(root,relative){
  const info=await lstat(path.join(root,relative));
  if(info.isSymbolicLink())throw Error(`运行时打包不跟随符号链接：${relative}`);
  if(info.isFile())return [relative];
  if(!info.isDirectory())throw Error(`运行时输入不是普通文件或目录：${relative}`);
  const nested=await Promise.all((await readdir(path.join(root,relative))).sort()
    .filter(name=>relative!=='server'||name!=='backups')
    .map(name=>regularFiles(root,path.posix.join(relative,name))));
  return nested.flat();
}
export async function syncRuntimeCopies({root,write=false,only,targets=['.','marketplace/plugins/task-tree/runtime']}){
  const sourceRoot=path.join(root,'llm-task-tree-kit');
  const safeRelative=relative=>{
    if(typeof relative!=='string'||!relative||path.isAbsolute(relative)||relative.includes('\\')||relative.split('/').some(part=>!part||part==='.'||part==='..'))throw Error('分发路径必须是项目内相对路径');
    return relative;
  };
  for(const target of targets){
    if(target!=='.')safeRelative(target);
    if(path.resolve(root,target)===path.resolve(sourceRoot))throw Error('规范 Kit 是分发源，不能作为覆盖目标');
  }
  const files=only===undefined?(await Promise.all(['server.js','package.json','package-lock.json','server','public','skills','AGENTS.task-tree.md','AGENTS.node-writing.md','templates','start-task-tree.sh','scripts/install-codex-hooks.mjs','scripts/install-linux-project.mjs','scripts/mcp-server.mjs','scripts/mcp-call.mjs','scripts/remote-workspace-bootstrap.mjs','scripts/project-service.mjs','scripts/project-service-macos.mjs'].map(relative=>regularFiles(sourceRoot,relative)))).flat().filter(file=>!/(?:[.]test[.][cm]?js$|[.](?:orig|bak)$|^server\/fixtures\/|^server\/worker-[^/]+\/|\/\.task-tree-runs\/|\/\.task-tree-[^/]+$)/.test(file))
    :[...new Set(only.map(safeRelative))];
  // Login helpers are optional in older packages and canonical in the Kit.
  if(only===undefined)for(const name of ['install-shared-worker-macos','prewarm-agent-worker','graph-pool-prewarm','worker-prewarm-lifetime']){
    const relative=`scripts/${name}.mjs`;
    if(await lstat(path.join(sourceRoot,relative)).catch(error=>{if(error.code==='ENOENT')return null;throw error;}))files.push(relative);
  }
  const contents=new Map();
  const modes=new Map();
  for(const relative of files){
    if(/^server\/backups(?:\/|$)/.test(relative))throw Error('未授权的历史备份分发路径');
    if(!/^(server\.js$|package(?:-lock)?\.json$|start-task-tree\.sh$|AGENTS[.](?:task-tree|node-writing)[.]md$|server\/|public\/|skills\/|templates\/|scripts\/(?:install-codex-hooks|install-linux-project|mcp-server|mcp-call|probe-mcp-cwd|test-mcp-server|test-plugin-package|remote-workspace-bootstrap|project-service|project-service-macos|install-shared-worker-macos|graph-pool-prewarm|worker-prewarm-lifetime|prewarm-agent-worker)\.mjs$)/.test(relative))throw Error('未授权的运行时分发路径');
    await regularFiles(sourceRoot,relative);
    const content=await readFile(path.join(sourceRoot,relative));
    contents.set(relative,content);
    modes.set(relative,(await lstat(path.join(sourceRoot,relative))).mode);
    // Same literal ESM dependency contract as workerRuntimeRevision: follow
    // authored imports/re-exports and literal dynamic imports, never execute
    // modules. A targeted publisher must not ship a new importer alone.
    if(only!==undefined&&/\.[cm]?js$/.test(relative)){
      for(const match of content.toString('utf8').matchAll(/\b(?:from\s*|import\s*\(\s*|import\s*)(['"])(\.[^'"]+)\1/g)){
        const dependency=path.relative(sourceRoot,path.resolve(sourceRoot,path.dirname(relative),match[2])).split(path.sep).join('/');
        safeRelative(dependency);
        // The login helper consumes the existing broker's stable public API.
        // Publishing a keepalive fix must not upgrade an in-use broker/source
        // generation along with unrelated concurrent IDE changes.
        if(relative==='scripts/prewarm-agent-worker.mjs'&&dependency==='server/shared-agent-worker.js')continue;

        if(/\.(?:[cm]?js|json)$/.test(dependency)&&!files.includes(dependency))files.push(dependency);
      }
    }
  }
  // Fail before touching consumers if another editor changed this publication
  // while its closure was being collected. All targets receive these same bytes.
  for(const [relative,content] of contents)if(!content.equals(await readFile(path.join(sourceRoot,relative))))throw Error(`发布源在读取期间变化，请重新验证后发布：${relative}`);
  const differences=[];let backup='';
  for(const target of targets){
    const targetRoot=path.join(root,target);
    const targetInfo=await lstat(targetRoot);
    if(!targetInfo.isDirectory()||targetInfo.isSymbolicLink())throw Error(`分发目标必须是已有普通目录：${target}`);
    for(const relative of files){
      const destination=path.join(targetRoot,relative);
      let existing;
      try {
        // Validate every existing component; a package symlink is not writable.
        let current=targetRoot;
        for(const part of relative.split('/')){
          current=path.join(current,part);const info=await lstat(current);
          if(info.isSymbolicLink())throw Error(`分发目标不跟随符号链接：${target}/${relative}`);
        }
        existing=await readFile(destination);
      }catch(error){if(error.code!=='ENOENT')throw error;}
      if(existing?.equals(contents.get(relative)))continue;
      differences.push({target,path:relative,existed:!!existing});
      if(!write)continue;
      if(existing){
        if(!backup){
          backup=path.join(root,'备用/IDE发行备份/latest');
          const info=await lstat(backup).catch(error=>{if(error.code==='ENOENT')return null;throw error;});
          if(info?.isSymbolicLink()||(info&&!info.isDirectory()))throw Error('发行备份必须是普通目录');
          await rm(backup,{recursive:true,force:true});
          await mkdir(backup,{recursive:true});
        }
        const retained=path.join(backup,target,relative);await mkdir(path.dirname(retained),{recursive:true});await copyFile(destination,retained);
      }
      await mkdir(path.dirname(destination),{recursive:true});await writeFile(destination,contents.get(relative));
      await chmod(destination,modes.get(relative));
    }
  }
  return {files:files.length,targets,differences,backup};
}
if(path.resolve(process.argv[1]||'')===fileURLToPath(import.meta.url)){
  const result=await syncRuntimeCopies({root:path.resolve(import.meta.dirname,'..'),write:process.argv.includes('--write')});
  console.log(JSON.stringify({...result,differences:result.differences.map(item=>`${item.target}/${item.path}`)},null,2));
  if(!process.argv.includes('--write')&&result.differences.length)process.exitCode=1;
}
