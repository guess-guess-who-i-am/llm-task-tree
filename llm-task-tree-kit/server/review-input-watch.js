import {watch,createReadStream} from 'node:fs';
import {readFile,lstat,readlink,mkdir,copyFile,chmod,readdir} from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {spawn,execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {runReadWaves} from './read-wave.js';

const gitFile=promisify(execFile);
async function gitIgnored(root,file,signal){
  signal?.throwIfAborted();
  try{await gitFile('git',['check-ignore','-q','--no-index','--',file],{cwd:root,signal});return true;}
  catch(error){if(error.code===1)return false;if(error.code===128&&/not a git repository/i.test(error.stderr||''))return undefined;throw error;}
}

let recursiveWatchUnavailable = false;
const MAX_LINUX_REVIEW_WATCH_DIRECTORIES = 32;

export function validateReviewScopeFiles(files) {
  if (!Array.isArray(files) || files.length === 0 || files.some(file => typeof file !== 'string'
    || !file || path.isAbsolute(file) || path.win32.isAbsolute(file)
    || file.split(/[\\/]/).includes('..') || file.startsWith(':')))
    throw new TypeError('reviewScopeFiles 必须是非空的项目内相对路径或 Git 路径模式数组');
  return [...files];
}

export function validateReviewDependencyScope(scope) {
  if(!scope||scope.complete!==true)throw new TypeError('验收依赖必须明确声明 complete=true');
  const files=validateReviewScopeFiles(scope.files).map(file=>file.replaceAll('\\','/').replace(/\/$/,''));
  if(files.some(file=>/[\*?\[\]]/.test(file)||file.startsWith(':')||file==='.'||file.includes('//')))
    throw new TypeError('验收依赖需要实际文件或目录，不接受通配符、全项目或 Git 路径模式');
  const normalized=files.map(file=>path.posix.normalize(file));
  if(normalized.some(file=>file==='.'))throw new TypeError('验收依赖不能声明整个项目');
  return [...new Set(normalized)];
}

// Git's inventory/pathspec semantics define the declared boundary. Content
// signatures (not index entries or timestamps) determine whether it changed.
function pathspecBatches(paths, maxBytes = 64 * 1024) {
  const batches = [[]];
  let bytes = 0;
  for (const file of paths || []) {
    const size = Buffer.byteLength(String(file)) + 1;
    if (batches.at(-1).length && bytes + size > maxBytes) {
      batches.push([]);
      bytes = 0;
    }
    batches.at(-1).push(file);
    bytes += size;
  }
  return batches;
}

async function ignoredFiles(root,files,signal){
  signal?.throwIfAborted();
  const ignoredNames=new Set();
  for(const batch of pathspecBatches(files).filter(batch=>batch.length))await new Promise((resolve,reject)=>{
    const child=spawn('git',['check-ignore','--no-index','-z','--stdin'],{cwd:root,signal});
    let output='',stderr='';
    child.stdout.setEncoding('utf8');child.stderr.setEncoding('utf8');
    child.stdout.on('data',chunk=>output+=chunk);child.stderr.on('data',chunk=>stderr+=chunk);
    child.once('error',reject);child.stdin.on('error',reject);
    child.once('close',code=>{
      if(code!==0&&code!==1)return reject(new Error(`检查忽略输入清单失败：${stderr}`));
      for(const file of output.split('\0'))if(file)ignoredNames.add(file);
      resolve();
    });
    child.stdin.end(batch.join('\0')+'\0');
  });
  return [...ignoredNames];
}

// Match the existing nonbusiness filter in Git itself, before inventory output
// and content reads. Git-ignored business inputs remain eligible when declared.
const inventoryExcludes = [':(top,exclude,literal)备用/IDE分支',
  ...['.git','.task-tree-*','versions'].flatMap(name=>[
    `:(exclude,glob)**/${name}`,`:(exclude,glob)**/${name}/**`]),
  ':(exclude,glob)**/.DS_Store'];

// Git --ignored may collapse a useful parent containing both business inputs
// and enormous IDE reserves. Expand it with pruning BEFORE descent; filtering
// Git's fully expanded output has already paid for walking every reserve file.
async function ignoredDirectoryFiles(root,directory,signal){
  const pending=[directory.replace(/\/$/,'')],files=[];
  while(pending.length){
    signal?.throwIfAborted();
    const current=pending.pop();if(ignored(current))continue;
    let entries;
    try{entries=await readdir(path.join(root,current),{withFileTypes:true});}
    catch(error){if(['ENOENT','ENOTDIR'].includes(error.code))continue;throw error;}
    for(const entry of entries){
      const file=path.posix.join(current,entry.name);if(ignored(file))continue;
      if(entry.isDirectory())pending.push(file);else files.push(file);
    }
  }
  return files;
}

// --ignored --directory can emit an ignored ancestor shorter than the
// pathspec's common prefix. Git then dies in show_dir_entry(), or widens a
// directory scope to that ancestor. Actual paths need neither path matching
// nor Git's directory collapsing: walk exactly their declared boundary.
async function scopedInputFiles(root,file,signal){
  signal?.throwIfAborted();
  file=path.posix.normalize(file);
  if(ignored(file))return [];
  try{
    // Like Git's inventory, never descend through a directory symlink.
    const parts=file.replace(/\/$/,'').split('/');
    for(let i=1;i<parts.length;i++)if((await lstat(path.join(root,...parts.slice(0,i)))).isSymbolicLink())return [];
    const stat=await lstat(path.join(root,file));
    return stat.isDirectory()?await ignoredDirectoryFiles(root,file,signal):[file];
  }catch(error){if(['ENOENT','ENOTDIR'].includes(error.code))return [];throw error;}
}

// Record names before any reviewer shell command can generate or stage files.
// This is an inventory only; do not hash a second copy of the whole project.
async function initialCandidateFiles(root,signal){
  signal?.throwIfAborted();
  const names=new Set(),directories=[];
  const list=(options,pathspecs)=>new Promise((resolve,reject)=>{
    const child=spawn('git',['ls-files',...options,'--exclude-standard','-z','--',...pathspecs],{cwd:root,signal});
    let pending='',stderr='';
    child.stdout.setEncoding('utf8');child.stderr.setEncoding('utf8');
    child.stdout.on('data',chunk=>{
      pending+=chunk;let end;
      while((end=pending.indexOf('\0'))>=0){
        const file=pending.slice(0,end);pending=pending.slice(end+1);
        if(!file||ignored(file))continue;
        if(file.endsWith('/'))directories.push(file);else names.add(file);
      }
    });
    child.stderr.on('data',chunk=>stderr+=chunk);child.once('error',reject);
    child.once('close',code=>{
      if(code===0||(code===128&&/not a git repository/i.test(stderr)))resolve();
      else reject(new Error(`读取验收候选原始目录失败：${stderr}`));
    });
  });
  // Prune ignored runtime/backup directories before descending. Excluding their
  // resulting names after --ignored has already walked them saves no IO.
  await Promise.all([
    list(['--cached','--others'],['.',...inventoryExcludes]),
    list(['--others','--ignored','--directory'],['.',...inventoryExcludes])
  ]);
  await runReadWaves(directories,async directory=>{for(const file of await ignoredDirectoryFiles(root,directory,signal))names.add(file);},{initialWidth:8,maxWidth:8,signal});
  return names;
}

async function projectSnapshot(root, scope, selectFiles, signal, readSignature = signature) {
  signal?.throwIfAborted();
  const names = new Set();
  const batches = scope?.length ? pathspecBatches(scope) : [null];
  // Enumerating ignored files directly walked 9.8 million paths under the
  // reserve tree and cost 82-162 s for one baseline, on every review, twice.
  // Pathspec exclusions do not prune that walk. Git does prune with
  // --directory, so ignored areas are listed as directories first and only the
  // ones that are real inputs are expanded to individual files.
  const list = (options, pathspecs, onName) => new Promise((resolve, reject) => {
    // Options must precede `--`: anything after it is a pathspec, including a
    // misplaced -z, which would silently switch the whole inventory to
    // newline framing.
    const child = spawn('git', ['ls-files', ...options, '--exclude-standard', '-z', '--', ...pathspecs], { cwd: root, signal });
    let pending = '', stderr = '';
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      pending += chunk; let end;
      while ((end = pending.indexOf('\0')) >= 0) { onName(pending.slice(0, end)); pending = pending.slice(end + 1); }
    });
    child.stdout.on('end', () => { if (pending) onName(pending); });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', code => code === 0 ? resolve() : reject(new Error(`检查输入清单读取失败：${stderr}`)));
  });
  for (const batch of batches) {
    const pathspec = batch || ['.'];
    const excludes = [...pathspec, ...inventoryExcludes];
    await list(['--cached', '--others'], excludes,
      name => { if (name && !ignored(name)) names.add(name); });
    if(batch){
      const literals=[],patterns=[];
      for(const spec of batch)(spec.startsWith(':(literal)')||!/[\*?\[\\]/.test(spec)?literals:patterns).push(spec);
      const scopedNames=await runReadWaves(literals,async spec=>{
        const file=spec.startsWith(':(literal)')?spec.slice(':(literal)'.length):spec;
        return await scopedInputFiles(root,file,signal);
      },{initialWidth:8,maxWidth:8,signal});
      // Preserve Git's tracked/untracked boundary (including nested repos):
      // only ignored names supplement the ordinary inventory above.
      for(const name of await ignoredFiles(root,[...new Set(scopedNames.flat())],signal))names.add(name);
      // Keep Git's wildcard semantics. Without directory collapsing its
      // output is already limited to matching files, not ignored ancestors.
      if(patterns.length)await list(['--others','--ignored'],[...patterns,...inventoryExcludes],
        name=>{if(name&&!ignored(name))names.add(name);});
      continue;
    }
    const ignoredDirectories = [];
    await list(['--others', '--ignored', '--directory'], excludes, name => {
      if (!name || ignored(name)) return;
      if (name.endsWith('/')) ignoredDirectories.push(name); else names.add(name);
    });
    for (const directory of ignoredDirectories) {
      signal?.throwIfAborted();
      for(const file of await ignoredDirectoryFiles(root,directory,signal))names.add(file);
    }
  }
  const files = (selectFiles?await selectFiles([...names]):[...names]).sort();
  const snapshot = new Map();
  for (let offset = 0; offset < files.length; offset += 64) {
    const entries = await Promise.all(files.slice(offset, offset + 64).map(async file => {
      return [file, await readSignature(path.join(root, file),signal)];
    }));
    for (const [file, value] of entries) if (value !== 'absent') snapshot.set(file, value);
  }
  return snapshot;
}

function changedPaths(before, after) {
  return [...new Set([...before.keys(), ...after.keys()])].filter(file=>before.get(file)!==after.get(file));
}

// Generated caches are not review inputs: a skill's .runtime tree alone held
// 74 000 files that were re-hashed on every review baseline. They are rebuilt
// on demand, and an input the checker actually reads is still tracked
// individually by its own content signature.
const generatedInputArea = /(^|\/)(\.runtime|node_modules|\.venv|__pycache__)(\/|$)/;
const ignored = file => file === '备用/IDE分支' || file.startsWith('备用/IDE分支/')
  || path.posix.basename(file)==='.DS_Store'
  || /(^|\/)(\.git|\.task-tree-[^/]*|versions)(\/|$)/.test(file)
  || generatedInputArea.test(file);
// Registered input copies intentionally lose write permission. Keep executable
// and read bits meaningful, but do not confuse host-enforced read-only mode
// with a source input change.
const immutableInputSignature=value=>value.replace(/^\d+:/,mode=>`${Number(mode.slice(0,-1))&~0o222}:`);
const fileVersion=stat=>[stat.dev,stat.ino,stat.mode,stat.size,stat.mtimeNs,stat.ctimeNs].join(':');
async function signature(file, signal, retryTypeChange = true, cache) {
  signal?.throwIfAborted();
  try {
    const stat=await lstat(file,{bigint:true});
    if(stat.isSymbolicLink())return `${stat.mode}:`+await readlink(file);
    if(stat.isDirectory())return `directory:${stat.mode}`;
    // Never open sockets/devices/FIFOs as content streams (a FIFO can hang).
    if(!stat.isFile())return `special:${stat.mode}:${stat.rdev}`;
    const version=fileVersion(stat),cached=cache?.get(file);
    if(cached?.version===version)return await cached.pending;
    const pending=(async()=>{
    if(path.basename(file)==='task-trees.json') {
      const bytes=await readFile(file,{signal});
      try {
        const canonical=value=>Array.isArray(value)?value.map(canonical):value&&typeof value==='object'
          ?Object.fromEntries(Object.keys(value).sort().map(key=>[key,canonical(value[key])])):value;
        return `${stat.mode}:`+JSON.stringify(canonical(JSON.parse(bytes.toString('utf8'))));
      }catch{/* Invalid registry still compares exact bytes. */}
    }
    // Canvas saves are not new acceptance inputs. Keep every semantic field,
    // edge and execution instruction; omit only scalar presentation metadata
    // in an actual task graph, never similarly named lines in ordinary docs.
    if(/(?:\/task-tree\.md|\/(?:subtrees|trees)\/.*\.md)$/.test(file.replaceAll('\\','/'))) {
      const text=await readFile(file,{encoding:'utf8',signal});
      if(/^\uFEFF?# LLM Task Graph(?: Subtree)?\s*$/m.test(text)) {
        const content=text.split(/\r?\n/).filter(line=>!/^-(?:\s+)(?:Position|Size|LabelOffset|ReadStatus|ReadFingerprint|Folded):/.test(line)).join('\n');
        return `${stat.mode}:`+createHash('sha256').update(content).digest('hex');
      }
    }
    const hash=createHash('sha256');
    for await (const bytes of createReadStream(file,{signal})) hash.update(bytes);
    return `${stat.mode}:`+hash.digest('hex');
    })();
    const entry={version,pending};cache?.set(file,entry);
    try {
      const value=await pending;
      // Cache only a stable read, scoped to this review. ctime and inode prevent
      // same-size writes or atomic replacement with restored mtime being reused.
      if(cache&&fileVersion(await lstat(file,{bigint:true}))!==version&&cache.get(file)===entry)cache.delete(file);
      return value;
    }catch(error){if(cache?.get(file)===entry)cache.delete(file);throw error;}
  } catch(error){
    if(['ENOENT','ENOTDIR'].includes(error.code))return 'absent';
    // A file can become a directory between lstat and opening the stream.
    if(error.code==='EISDIR'&&retryTypeChange)return signature(file,signal,false,cache);
    throw error;
  }
}

// Deterministic dependency invalidation, not an LLM judge. Files read by the
// checker join the watch set. Unknown shell dependencies conservatively cover
// the project unless the caller explicitly declares a COMPLETE dependency scope.
// An output list alone is never evidence of a complete shell dependency set.
export async function createReviewInputWatch({projectRoot,candidatePath,files=[],dependencyScope,signal,platform=process.platform}) {
  signal?.throwIfAborted();
  const signatureCache=new Map();
  const readSignature=(file,signal)=>signature(file,signal,true,signatureCache);
  const takeSnapshot=(root,scope,selectFiles,signal)=>projectSnapshot(root,scope,selectFiles,signal,readSignature);
  const scope = dependencyScope?.complete === true ? dependencyScope.files : undefined;
  if (scope !== undefined) validateReviewScopeFiles(scope);
  const controller=new AbortController(), baseline=new Map(), directoryBaselines=new Map();
  const unrelatedVersions=new Map();
  let rejectChanged,watcher,closed=false,watchAll=false;
  const observations=new Set();
  const linuxWatchers=new Map(), dirtyFiles=new Set();
  let checkingDirty=false,linuxWatchQuotaUnavailable=false;
  const changed=new Promise((_,reject)=>{rejectChanged=reject;});
  changed.catch(()=>{});
  const invalidate=file=>{
    if(closed||controller.signal.aborted)return;
    const error=Object.assign(new Error(`检查输入已更新：${file}`),{code:'REVIEW_INPUT_CHANGED',file});
    controller.abort(error);rejectChanged(error);
  };
  async function checkDirtyFiles(){
    checkingDirty=true;
    try{
      for(const file of dirtyFiles){
        dirtyFiles.delete(file);
        if(closed||controller.signal.aborted)break;
        try{
          if(await readSignature(path.join(projectRoot,file),signal)!==baseline.get(file))invalidate(file);
        }catch{/* Always recheck through validate() before accepting a review. */}
      }
    }finally{checkingDirty=false;}
  }
  function watchKnownInput(relative){
    if(platform!=='linux'||closed||linuxWatchQuotaUnavailable)return;
    const directory=path.posix.dirname(relative);
    if(linuxWatchers.has(directory)||linuxWatchers.size>=MAX_LINUX_REVIEW_WATCH_DIRECTORIES)return;
    const unavailable=error=>{
      if(['ENOSPC','EMFILE','ENFILE'].includes(error.code))linuxWatchQuotaUnavailable=true;
    };
    // Watch only the known input's immediate parent. A directory watch also
    // sees atomic replacement and does not follow an obsolete file inode.
    try{
      const handle=watch(path.join(projectRoot,directory),{persistent:false},(_,name)=>{
        if(!name||closed||controller.signal.aborted)return;
        const file=path.posix.join(directory,String(name));
        if(!baseline.has(file))return;
        dirtyFiles.add(file);
        if(!checkingDirty)void checkDirtyFiles();
      });
      linuxWatchers.set(directory,handle);
      handle.on('error',error=>{
        unavailable(error);
        linuxWatchers.delete(directory);
        handle.close();
      });
    }catch(error){unavailable(error);}
  }
  const abort=()=>controller.abort(signal.reason);
  signal?.addEventListener('abort',abort,{once:true});
  try {
  const candidateFiles=await initialCandidateFiles(candidatePath,signal);
  const initialStamp = scope?.length === 0 ? Promise.resolve(new Map()) : takeSnapshot(projectRoot,scope,undefined,signal);
  initialStamp.catch(()=>{});
  // A Git inventory omits existing ignored inputs (archives, local test data).
  // Capture caller-known inputs at review start independently of that inventory.
  const relativeFile=file=>path.relative(candidatePath,path.resolve(candidatePath,file)).replaceAll('\\','/');
  const initialFiles=new Map(await runReadWaves(
    [...new Set(files.map(relativeFile).filter(file=>!file.startsWith('../')&&!ignored(file)))],
    async file=>[file,await readSignature(path.join(projectRoot,file),signal)],
    {initialWidth:8,maxWidth:8,signal}));
  const add=async file=>{
    const relative=relativeFile(file);
    if(relative.startsWith('../')||ignored(relative)||baseline.has(relative))return;
    // Capture the pre-review version, even if the live source changed before
    // its first explicit read. A late live baseline would miss that change.
    const initial=await initialStamp.catch(()=>null);
    const current=await readSignature(path.join(projectRoot,relative),signal);
    if(current.startsWith('directory:')&&!initial?.has(relative)){
      // Git inventories files, not directories. Do not invent an absent-file
      // baseline for an attempted directory read. Protect its original children
      // separately, even when the reviewer later narrows shell dependencies.
      baseline.set(relative,current);
      // A predeclared shell scope inventories only that scope. Its absence of
      // other directory entries is not proof those entries did not exist.
      // Explicit extra reads extend the boundary from their first observation,
      // just like files outside that scope; the host scope still independently
      // compares its original pre-review content in inspect().
      directoryBaselines.set(relative,scope===undefined&&initial&&!await gitIgnored(projectRoot,relative,signal)
        ?new Map([...initial].filter(([file])=>file.startsWith(relative+'/')))
        :await takeSnapshot(projectRoot,[`:(literal)${relative}`],undefined,signal));
    }else baseline.set(relative,initialFiles.has(relative)?initialFiles.get(relative)
      :initial?.has(relative)?initial.get(relative)
      // Previously unknown ignored reads join from their first observation,
      // like reads outside a caller scope; omission is not proof of absence.
      :scope!==undefined||(await gitIgnored(projectRoot,relative,signal))!==false?current:'absent');
    watchKnownInput(relative);
  };
  // Delivery manifests may contain tens of thousands of files. Bound both
  // content streams and directory/Git observations; Promise.all exhausts the
  // host's descriptors before the reviewer or another Git process can start.
  await runReadWaves([...new Set(files)],add,{initialWidth:8,maxWidth:8,signal});
  signal?.throwIfAborted();
  // Inspection is not cancellation: an unknown shell read-set may include a
  // sibling edit. Let the current checker clarify it using its retained real
  // receipts before throwing away that entire session. Explicit inputs and
  // actual reads remain independently protected, even after scope refinement.
  const inspect=async({dependencyScope}={})=>{
    signal?.throwIfAborted();
    await Promise.all([...observations]);
    const declared=dependencyScope===undefined||dependencyScope?.complete===false?undefined:validateReviewDependencyScope(dependencyScope);
    const changes=new Set(),changeVersions=new Map();
    if (watchAll || scope !== undefined || declared !== undefined) {
      let previous = await initialStamp;
      // The explicit host boundary remains authoritative. A final receipt can
      // narrow only the otherwise-unknown shell fallback, never caller inputs.
      const narrowed=scope===undefined&&declared!==undefined;
      let omitted=new Map();
      if(narrowed){
        const withinScope=file=>declared.some(dep=>file===dep||file.startsWith(dep+'/'));
        previous=new Map([...previous].filter(([file])=>withinScope(file)));
        // Explicit/observed ignored files already have a stronger pre-review
        // source baseline. The narrowed inventory must use it too, rather than
        // independently labelling those unchanged entries as additions.
        for(const entries of [baseline,...directoryBaselines.values()])for(const [file,value]of entries)
          if(withinScope(file)&&!previous.has(file)&&value!=='absent'&&!value.startsWith('directory:'))previous.set(file,value);
        // The initial ambient inventory omits Git-ignored inputs, whereas an
        // explicit final scope includes them. Recover only that missing part
        // from the immutable, read-only review candidate, not the later live
        // source. Otherwise an unchanged archive looks newly added, and a
        // deleted archive silently disappears from both inventories.
        omitted=await takeSnapshot(candidatePath,declared.map(file=>`:(literal)${file}`),
          files=>ignoredFiles(projectRoot,files.filter(file=>candidateFiles.has(file)&&!previous.has(file)&&!baseline.has(file)
            &&![...directoryBaselines.keys()].some(directory=>file.startsWith(directory+'/'))),signal),signal);
        for(const [file,value]of omitted)previous.set(file,immutableInputSignature(value));
      }
      const current = scope?.length === 0 ? new Map() : await takeSnapshot(projectRoot,narrowed?declared.map(file=>`:(literal)${file}`):scope,undefined,signal);
      for(const file of omitted.keys())if(current.has(file))current.set(file,immutableInputSignature(current.get(file)));
      for(const file of changedPaths(previous,current)){changes.add(file);changeVersions.set(file,current.get(file)??'absent');}
    }
    const protectedChanges=[];
    for(const [directory,previous]of directoryBaselines){
      const current=await takeSnapshot(projectRoot,[`:(literal)${directory}`],undefined,signal);
      for(const file of changedPaths(previous,current)){
        changes.add(file);changeVersions.set(file,current.get(file)??'absent');protectedChanges.push(file);
      }
    }
    for(const [file,previous]of baseline){
      const current=await readSignature(path.join(projectRoot,file),signal);
      if(current!==previous){changes.add(file);changeVersions.set(file,current);protectedChanges.push(file);}
    }
    signal?.throwIfAborted();
    return {strategy:scope!==undefined?'declared-complete-scope':declared!==undefined?'reviewer-complete-scope':watchAll?'conservative-project-content':'observed-inputs',
      changedFiles:[...changes],protectedChanges,changeVersions};
  };
  // A checker need not claim it knows the entire project's dependency graph
  // to reject one specific unrelated delta. Bind that narrower judgment to
  // the inspected content versions; later edits and observed/owned inputs
  // can never be excluded by such a receipt.
  const confirmUnrelated=async(receipts,basis)=>{
    if(scope!==undefined||!basis?.changeVersions||!Array.isArray(receipts))return [];
    await Promise.all([...observations]);
    const initial=await initialStamp,accepted=[];
    for(const item of receipts){
      const file=item?.file;
      if(typeof file!=='string'||typeof item.reason!=='string'||!item.reason.trim()
        ||!basis.changeVersions.has(file)||!basis.snapshotFiles?.has(file)||basis.protectedChanges.includes(file)||baseline.has(file))continue;
      // The candidate must still contain the old ambient input. Never bless
      // an unreported checker edit as an unrelated concurrent change.
      if(await readSignature(path.join(candidatePath,file),signal)!==(initial.get(file)??'absent'))continue;
      const current=await readSignature(path.join(projectRoot,file),signal);
      if(current!==basis.changeVersions.get(file))continue;
      unrelatedVersions.set(file,current);accepted.push(file);
    }
    return accepted;
  };
  const snapshotDelta=async(basis)=>{
    const initial=await initialStamp,relative='.task-tree-runs/review-concurrent-inputs';
    await mkdir(path.join(candidatePath,relative),{recursive:true});
    basis.snapshotFiles=new Set();
    const snapshot=async(root,file,expected,label)=>{
      try{
        if(expected==='absent')return await readSignature(path.join(root,file),signal)==='absent'?{kind:'absent'}:{kind:'changed-again'};
        const source=path.join(root,file),stat=await lstat(source);
        if(stat.isSymbolicLink()){
          const target=await readlink(source);
          return await readSignature(source,signal)===expected?{kind:'symlink',target}:{kind:'changed-again'};
        }
        if(!stat.isFile()||stat.size>1024*1024)return {kind:'unavailable',reason:'变化文件过大或不是普通文件；未提供完整副本，不能按无关变化排除'};
        const name=`${relative}/${label}${path.extname(file)}`,destination=path.join(candidatePath,name);
        await copyFile(source,destination);await chmod(destination,stat.mode);
        return await readSignature(destination,signal)===expected?{kind:'file',path:name}:{kind:'changed-again'};
      }catch(error){if(error.code==='ENOENT')return {kind:'changed-again'};throw error;}
    };
    const changes=await runReadWaves(basis.changedFiles,async(file,index)=>{
      const [before,after]=await Promise.all([snapshot(candidatePath,file,initial.get(file)??'absent',`${index}-before`),
        snapshot(projectRoot,file,basis.changeVersions.get(file),`${index}-after`)]);
      if([before,after].every(entry=>['file','absent','symlink'].includes(entry.kind)))basis.snapshotFiles.add(file);
      return {file,before,after};
    },{initialWidth:8,maxWidth:8,signal});
    return {schema:'review-concurrent-inputs/v1',changedFiles:basis.changedFiles,changes};
  };
  const validate=async options=>{
    const result=await inspect(options);
    const changed=result.changedFiles.find(file=>result.protectedChanges.includes(file)
      ||unrelatedVersions.get(file)!==result.changeVersions.get(file));
    if(changed)invalidate(changed);
    controller.signal.throwIfAborted();
    return result;
  };
  // Capture before tool execution on every platform, including before the first
  // shell call. A watcher event only prompts a content check; it is not proof.
  if (platform !== 'linux' && !recursiveWatchUnavailable) try {watcher=watch(projectRoot,{recursive:true},(_,file)=>{
    const relative=String(file||'').replaceAll('\\','/');
    if(!relative||ignored(relative))return;
    // A known-file notification needs only its content signature. Full shell
    // dependency comparison still runs before accepting the verdict.
    if(baseline.has(relative)){dirtyFiles.add(relative);if(!checkingDirty)void checkDirtyFiles();}
  });
    watcher.on('error', () => {
      recursiveWatchUnavailable = true;
      watcher.close();
      // Rebuild the review once with a fresh content baseline, without killing
      // the host or accepting an interval whose changes could not be observed.
      invalidate('文件监听不可用，重新核对输入');
    });
  }catch{recursiveWatchUnavailable = true;}
  // Establish the fallback baseline before the checker can run shell tools.
  // Explicit file-only reviews also work outside Git. A shell review must
  // surface an inventory failure when validate() awaits this same promise.
  await initialStamp.catch(()=>{});
  signal?.throwIfAborted();
  return {signal:controller.signal,changed,validate,inspect,confirmUnrelated,snapshotDelta,
    observe(message){
      const pending=(async()=>{
      if(message.method!=='tool/started')return;
      const {toolName,arguments:args}=message.params||{};
      if(['read_file','view_image'].includes(toolName)&&args?.path)await add(args.path);
      if(toolName==='exec_command')watchAll=true;
      })();
      observations.add(pending);
      void pending.finally(()=>observations.delete(pending)).catch(()=>{});
      return pending;
    },
    close(){closed=true;watcher?.close();for(const handle of linuxWatchers.values())handle.close();linuxWatchers.clear();dirtyFiles.clear();signal?.removeEventListener('abort',abort);}
  };
  } catch(error) {
    watcher?.close();for(const handle of linuxWatchers.values())handle.close();
    signal?.removeEventListener('abort',abort);
    throw error;
  }
}
