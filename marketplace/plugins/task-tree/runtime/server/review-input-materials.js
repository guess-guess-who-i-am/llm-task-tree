import {createHash,randomUUID} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {copySharedFile} from './shared-file-copy.js';
import {chmod,link,lstat,mkdir,readFile,readdir,realpath,rename,rm,writeFile} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
const registrationQueues=new Map();

export const REVIEW_INPUT_REGISTRY='.task-tree-review-inputs.json';
export const REVIEW_INPUT_STATE='.task-tree-review-input-state.json';
const REVIEW_INPUT_STORAGE='.task-tree-runs/review-inputs';
export const REVIEW_INPUTS_TOOL={
  name:'task_tree_review_inputs',
  description:'登记或查看本分支测试/复现需要的本地非Git输入。宿主会保存隔离的只读快照供子分支和最终检查使用；不把输入加入Git。只登记实际需要的项目内相对路径（文件或目录），不要登记整个项目、凭据或缓存。目录内软链接与凭据只记安全排除清单，不读取；明确登记的文件须为普通文件。生成/取得输入后尽早登记，宿主在交接及结束时捕获。输入副本只读，待交付的修改/派生结果写入另一个产物路径，不能靠修改输入副本交付。',
  inputSchema:{type:'object',properties:{action:{type:'string',enum:['register','list']},paths:{type:'array',items:{type:'string'}}},required:['action'],additionalProperties:false}
};
const fail=(code,message,details={})=>Object.assign(new Error(message),{code,...details});
const SOURCE_INPUT_PREFIXES = new Set(['intake','corpus','data','dataset','datasets','fixtures','samples','input','inputs','evidence','workbuddy-extraction']);
const ARTIFACT_EXTENSIONS = /\.(?:cjs|css|html?|java|js|json|jsx|mjs|md|py|rs|sh|sql|swift|ts|tsx|vue|xml)$/i;
const blocked=file=>file==='.task-tree-runs/review-inputs'||file.startsWith('.task-tree-runs/review-inputs/')
  ||file.split('/').some(part=>/^(?:\.git|\.ssh|node_modules|\.task-tree-review-inputs\.json|\.task-tree-review-input-state\.json)$/.test(part)
  || part!=='.env.example'&&/^\.env(?:\..*)?$/.test(part)||/^(?:id_rsa|id_ed25519|credentials)(?:\..*)?$/.test(part)||/\.(?:pem|key|p12|pfx)$/i.test(part));

function relativeProjectPath(value) {
  if(typeof value!=='string'||!value||value.includes('\0')||value.includes('\\')||path.isAbsolute(value)||/^[A-Za-z]:/.test(value))
    throw fail('REVIEW_INPUT_PATH_INVALID',`检查输入必须是项目内相对路径：${String(value)}`);
  const relative=path.posix.normalize(value);
  if(relative==='.'||relative==='..'||relative.startsWith('../'))
    throw fail('REVIEW_INPUT_PATH_INVALID',`不允许整个项目或越界路径：${value}`);
  return relative;
}
function relativeInput(value) {
  const relative=relativeProjectPath(value);
  if(blocked(relative))throw fail('REVIEW_INPUT_PATH_INVALID',`不允许登记凭据或内部路径：${value}`);
  return relative;
}
async function safePath(root,relative,{missing=false}={}) {
  const parts=relative.split('/');
  let current=root;
  for(const [index,part]of parts.entries()){
    current=path.join(current,part);
    try {
      const info=await lstat(current);
      if(info.isSymbolicLink())throw fail('REVIEW_INPUT_SYMLINK',`检查输入不跟随符号链接：${relative}`,{file:relative});
      if(index<parts.length-1&&!info.isDirectory())
        throw fail(missing?'REVIEW_INPUT_COLLISION':'REVIEW_INPUT_PATH_INVALID',`检查输入的父路径不是目录：${relative}`,{file:relative});
    }catch(error){
      if(error.code==='ENOENT'){
        if(missing)return current;
        throw fail('REVIEW_INPUT_MISSING',`已登记的检查输入不存在：${path.join(root,relative)}`,{file:relative,sourceRoot:root});
      }
      throw error;
    }
  }
  return current;
}
export async function missingTaskInputs(root,paths=[]){
  const missing=[];
  for(const value of paths){
    const relative=relativeInput(value);
    try {await safePath(root,relative);}
    catch(error){
      if(error.code!=='REVIEW_INPUT_MISSING')throw error;
      missing.push(relative);
    }
  }
  return [...new Set(missing)];
}
export async function classifyMissingReviewInputs(root,paths=[]){
  const artifacts=[],sources=[];
  const generatedArtifact=mavenArtifactClassifier(root);
  for(const value of paths){
    const relative=relativeInput(value),parts=relative.split('/'),parent=parts.slice(0,-1).join('/');
    if(await generatedArtifact(relative)){artifacts.push(relative);continue;}
    let implementationParent=false;
    if(parent&&!SOURCE_INPUT_PREFIXES.has(parts[0].toLowerCase())){
      try{implementationParent=(await readdir(path.join(root,parent),{withFileTypes:true})).some(entry=>entry.isFile()&&ARTIFACT_EXTENSIONS.test(entry.name));}
      catch(error){if(error.code!=='ENOENT')throw error;}
    }
    (implementationParent&&ARTIFACT_EXTENSIONS.test(relative)?artifacts:sources).push(relative);
  }
  return {artifactPaths:artifacts,sourcePaths:sources};
}
export async function assertTaskInputs(root,paths=[]){
  const missing=await missingTaskInputs(root,paths);
  if(missing.length)throw fail('TASK_INPUT_UNAVAILABLE',`执行必需输入仍缺失：${missing.join('、')}。宿主已核对当前分支及明确来源；请补充这些实际资料后继续原分支，已有成果保留，无需手工登记或重做成功分支。`,{file:missing[0],missingPaths:missing,sourceRoot:root,stage:'input-handoff'});
}
export function reviewRequiredInputPaths(review=[]){
  const envelope=Array.isArray(review)?{issues:review}:review||{};
  const issues=Array.isArray(envelope.issues)?envelope.issues:[];
  const paths=new Set();
  for(const issue of issues){
    for(const value of Array.isArray(issue?.inputPaths)?issue.inputPaths:[])
      if(typeof value==='string'&&value.trim())paths.add(value.trim());
  }
  return [...paths];
}
async function registry(root) {
  let raw;
  try {raw=await readFile(await safePath(root,REVIEW_INPUT_REGISTRY),'utf8');}
  catch(error){if(error.code==='REVIEW_INPUT_MISSING')return {schema:1,paths:[],registered:false};throw error;}
  let value;
  try {value=JSON.parse(raw);}catch{throw fail('REVIEW_INPUT_MANIFEST_INVALID',`检查输入登记文件不是有效JSON：${path.join(root,REVIEW_INPUT_REGISTRY)}`);}
  if(value?.schema!==1||!Array.isArray(value.paths))throw fail('REVIEW_INPUT_MANIFEST_INVALID','检查输入登记需要 schema:1 与 paths 数组');
  return {schema:1,paths:[...new Set(value.paths.map(relativeInput))],registered:true};
}
export async function registerReviewInputs(cwd,{action='list',paths}={}) {
  const root=await realpath(cwd);
  if(action==='register'){
    const prior=registrationQueues.get(root)||Promise.resolve();
    const pending=prior.catch(()=>{}).then(()=>updateRegistry(root,paths));
    registrationQueues.set(root,pending);
    try{return await pending;}finally{if(registrationQueues.get(root)===pending)registrationQueues.delete(root);}
  }
  const current=await registry(root);
  if(action==='list')return {ok:true,sourceRoot:root,...current};
  throw fail('REVIEW_INPUT_MANIFEST_INVALID','action必须是register或list');
}
async function updateRegistry(root,paths) {
  const current=await registry(root);
  if(!Array.isArray(paths)||!paths.length)throw fail('REVIEW_INPUT_MANIFEST_INVALID','register需要非空paths数组');
  const additions=[...new Set(paths.map(relativeInput))];
  await Promise.all(additions.map(file=>safePath(root,file)));
  const registered=[...new Set([...current.paths,...additions])].sort();
  const target=path.join(root,REVIEW_INPUT_REGISTRY),temporary=`${target}.${randomUUID()}.tmp`;
  try {await writeFile(temporary,JSON.stringify({schema:1,paths:registered})+'\n',{flag:'wx',mode:0o600});await rename(temporary,target);}
  finally {await rm(temporary,{force:true}).catch(()=>{});}
  return {ok:true,sourceRoot:root,schema:1,paths:registered,registered:true};
}
async function digest(file,{signal}={}) {
  signal?.throwIfAborted();
  const hash=createHash('sha256');
  for await(const bytes of createReadStream(file,{signal}))hash.update(bytes);
  return hash.digest('hex');
}
const version=info=>[info.dev,info.ino,info.size,info.mtimeMs,info.ctimeMs].join(':');
const writableInput=(file,scopes)=>scopes.some(scope=>file===scope||file.startsWith(scope.replace(/\/$/,'')+'/')||path.matchesGlob(file,scope));

export async function changedWritableReviewInputs({candidatePath,receipts=[],overlayPaths=[],writablePaths=[]}){
  const root=await realpath(candidatePath),scopes=writablePaths.map(relativeProjectPath);
  const selected=new Set(overlayPaths.map(relativeInput).filter(file=>writableInput(file,scopes)));
  if(!selected.size)return [];
  const original=new Map();
  for(const receipt of receipts.filter(receipt=>receipt?.manifestPath)){
    const manifest=JSON.parse(await readFile(receipt.manifestPath,'utf8'));
    if(manifest.schema!==1||!Array.isArray(manifest.files))throw fail('REVIEW_INPUT_MANIFEST_INVALID','检查输入快照格式无效');
    for(const file of manifest.files)if(selected.has(file.path)){
      const hashes=original.get(file.path)||new Set();hashes.add(file.sha256);original.set(file.path,hashes);
    }
  }
  const products=[];
  for(const [file,hashes]of original){
    try {
      const target=await safePath(root,file),info=await lstat(target);
      if(info.isFile()&&!hashes.has(await digest(target)))products.push(file);
    }catch(error){if(error.code==='REVIEW_INPUT_MISSING')products.push(file);else throw error;}
  }
  return products;
}

// A directory name is not provenance. Only classify Maven's conventional
// compiler outputs when this workspace also has the POM and matching source.
// Unknown/custom layouts remain inputs; no user bytes or old receipts change.
export function mavenArtifactClassifier(root,incoming=new Map()) {
  const models=new Map();
  async function proofFile(relative) {
    try {
      const file=await safePath(root,relative);
      return (await lstat(file)).isFile()?file:null;
    }catch(error){
      if(error.code==='REVIEW_INPUT_MISSING'){
        const proof=incoming.get(relative);
        if(!proof)return null;
        const info=await lstat(proof.blob);
        if(!info.isFile()||info.isSymbolicLink()||await digest(proof.blob)!==proof.sha256)
          throw fail('REVIEW_INPUT_SNAPSHOT_CHANGED',`检查输入快照已损坏：${relative}`,{file:relative});
        return proof.blob;
      }
      if(['REVIEW_INPUT_SYMLINK','REVIEW_INPUT_PATH_INVALID'].includes(error.code))return null;
      throw error;
    }
  }
  async function model(modulePath,visited=new Set()) {
    const pomPath=`${modulePath}pom.xml`,file=await proofFile(pomPath);
    if(!file)return null;
    if(visited.has(pomPath))return null;
    visited.add(pomPath);
    const {load}=await import('cheerio');
    const $=load(await readFile(file,'utf8'),{xmlMode:true});
    const localName=element=>element.name?.split(':').at(-1);
    const projects=$.root().children().filter((_,element)=>localName(element)==='project');
    if(projects.length!==1)return null;
    // Build/profile/plugin overrides can change ownership. Fail conservatively
    // rather than interpreting a partial effective POM or executing Maven.
    const overrides=new Set(['directory','sourceDirectory','testSourceDirectory','outputDirectory','testOutputDirectory']);
    if(projects.find('*').toArray().some(element=>overrides.has(localName(element))
      &&(localName(element)!=='directory'||localName(element.parent)==='build')))return null;
    const pomPaths=[pomPath];let resources=[{directory:'src/main/resources',includes:[],excludes:[]}];
    const parent=projects.children().filter((_,element)=>localName(element)==='parent');
    if(parent.length){
      const relativePath=parent.children().filter((_,element)=>localName(element)==='relativePath');
      const reference=relativePath.length?relativePath.text().trim():'../pom.xml';
      if(!reference)return null;
      {
        if(reference.includes('\\')||reference.includes('\0')||reference.includes('${')||path.posix.isAbsolute(reference))return null;
        const parentPom=path.posix.normalize(path.posix.join(modulePath,reference));
        if(parentPom==='..'||parentPom.startsWith('../'))return null;
        if(await proofFile(parentPom)){
          // Inspect available local inheritance without resolving dependencies,
          // reading ~/.m2, invoking plugins, or leaving the selected project.
          const parentDirectory=path.posix.dirname(parentPom);
          if(path.posix.basename(parentPom)!=='pom.xml')return null;
          const inherited=await model(parentDirectory==='.'?'':`${parentDirectory}/`,visited);
          if(!inherited)return null;
          pomPaths.push(...inherited.pomPaths);
          resources=inherited.resources;
        }else return null;
      }
    }
    const declared=projects.children().filter((_,e)=>localName(e)==='build')
      .children().filter((_,e)=>localName(e)==='resources');
    if(declared.length){
      resources=[];
      for(const resource of declared.children().toArray()){
        if(localName(resource)!=='resource')continue;
        const child=name=>$(resource).children().filter((_,e)=>localName(e)===name);
        const directory=child('directory').text().trim();
        if(!directory||directory.includes('${')||directory.includes('\\')||path.posix.isAbsolute(directory)
          ||directory.split('/').includes('..')||child('targetPath').length)continue;
        resources.push({directory,includes:child('includes').children().toArray().map(e=>$(e).text().trim()),
          excludes:child('excludes').children().toArray().map(e=>$(e).text().trim())});
      }
    }
    return {pomPath,pomPaths,resources};
  }
  return async relative=>{
    const match=/^(.*\/)?target\/(classes|test-classes)\/(.+)$/.exec(relative);
    if(!match)return null;
    const modulePath=match[1]||'';
    if(!models.has(modulePath))models.set(modulePath,model(modulePath));
    const provenance=await models.get(modulePath);
    if(!provenance)return null;
    const filename=match[3],stem=filename.replace(/\.class$/,''),sourceRoot=`${modulePath}src/${match[2]==='classes'?'main':'test'}/java/`;
    // First preserve Java types whose legal name contains '$', then allow
    // javac's nested/anonymous classes to use their enclosing source file.
    const candidates=[stem,stem.replace(/\$[^/]*$/,'')];
    for(const source of filename.endsWith('.class')?new Set(candidates):[]){
      const sourcePath=`${sourceRoot}${source}.java`;
      if(await proofFile(sourcePath))return {path:relative,kind:'maven-class',...provenance,sourcePath};
    }
    if(match[2]==='classes')for(const resource of provenance.resources){
      if(resource.includes.length&&!resource.includes.some(pattern=>path.matchesGlob(filename,pattern)))continue;
      if(resource.excludes.some(pattern=>path.matchesGlob(filename,pattern)))continue;
      const sourcePath=`${modulePath}${resource.directory}/${filename}`;
      if(await proofFile(sourcePath))return {path:relative,kind:'maven-resource',...provenance,sourcePath};
    }
    return null;
  };
}

async function pythonCacheArtifact(root,relative) {
  // PEP 3147/488: tagged caches live beside their .py, under __pycache__.
  // Standalone bytecode may be shipped without source; it is a real input.
  const match=/^(.*\/)?__pycache__\/([^/.]+)\.[a-z][a-z0-9_-]*-[0-9]+[a-z0-9]*(?:\.opt-[a-z0-9]+)?\.pyc$/i.exec(relative);
  if(!match)return null;
  const sourcePath=`${match[1]||''}${match[2]}.py`;
  try{
    const source=await safePath(root,sourcePath);
    return (await lstat(source)).isFile()?{path:relative,kind:'python-bytecode-cache',sourcePath}:null;
  }catch(error){
    if(['ENOENT','REVIEW_INPUT_MISSING','REVIEW_INPUT_SYMLINK','REVIEW_INPUT_PATH_INVALID'].includes(error.code))return null;
    throw error;
  }
}

// Inputs are a separate filesystem channel, not project changes. A content
// snapshot survives the source worker's deletion and never follows a symlink.
// Directory selection is an inventory, not a claim that every descendant is
// a required regular file. Keep unsafe descendants in the exclusion receipt;
// explicitly selected inputs and destination paths still fail closed.
export async function captureReviewInputs({sourceRoot,snapshotRoot=path.join(os.tmpdir(),'llm-task-tree-review-inputs'),paths,excludePaths=[],signal}={}) {
  signal?.throwIfAborted();
  const root=await realpath(sourceRoot),declaration=paths===undefined?await registry(root):{
    paths:[...new Set(paths.map(relativeInput))],registered:true};
  const excludedProducts=new Set(excludePaths.map(relativeProjectPath));
  declaration.paths=declaration.paths.filter(file=>!excludedProducts.has(file));
  const generatedArtifact=mavenArtifactClassifier(root);
  // Omit bytes only when this selected handoff also contains the complete
  // source/POM evidence. A class-only registration may be the sole recoverable
  // user input; do not expand its registration or drop that input implicitly.
  const containsSource=proof=>declaration.paths.some(selected=>proof===selected||proof.startsWith(`${selected}/`));
  const selectedRebuildSources=generated=>generated&&[generated.sourcePath,...generated.pomPaths].every(containsSource);
  const omittedArtifacts=[];
  for(const relative of declaration.paths){
    signal?.throwIfAborted();
    try{await safePath(root,relative);}
    catch(error){
      if(error.code!=='REVIEW_INPUT_MISSING')throw error;
      const generated=await generatedArtifact(relative);
      if(generated&&!selectedRebuildSources(generated))continue;
      const classified=await classifyMissingReviewInputs(root,[relative]);
      if(classified.artifactPaths.includes(relative))omittedArtifacts.push(relative);
    }
  }
  declaration.paths=declaration.paths.filter(relative=>!omittedArtifacts.includes(relative));
  if(!declaration.paths.length)return {schema:1,sourceRoot:root,registered:declaration.registered,paths:[],fileCount:0,bytes:0,...(omittedArtifacts.length?{omittedArtifacts}:{})};
  const directory=path.join(snapshotRoot,randomUUID()),blobs=path.join(directory,'blobs'),sharedBlobs=path.join(snapshotRoot,'.blobs');
  const files=[],directories=[],excluded=[...omittedArtifacts],generatedArtifacts=[],seen=new Set(),versions=new Map(),required=new Set(declaration.paths);
  await mkdir(blobs,{recursive:true,mode:0o700});
  // Inputs are content-addressed. Every snapshot keeps a tiny manifest and a
  // hard link to one canonical blob, so repeated checks never copy the same
  // bytes again. The canonical store is private to this project; input
  // overlays remain independent copies so edits cannot mutate snapshots.
  await mkdir(sharedBlobs,{recursive:true,mode:0o700});
  const sharedInfo=await lstat(sharedBlobs);if(!sharedInfo.isDirectory()||sharedInfo.isSymbolicLink())throw fail('REVIEW_INPUT_PATH_INVALID','共享输入存储不是普通目录');
  async function visit(relative,{descendant=false}={}) {
    signal?.throwIfAborted();
    if(excludedProducts.has(relative))return;
    if(seen.has(relative))return;
    seen.add(relative);
    if(blocked(relative)){excluded.push(relative);return;}
    let source;
    try {source=await safePath(root,relative);}
    catch(error){
      if(descendant&&!required.has(relative)&&error.code==='REVIEW_INPUT_SYMLINK'){excluded.push(relative);return;}
      throw error;
    }
    const before=await lstat(source);
    if(before.isFile()){
      const python=required.has(relative)?null:await pythonCacheArtifact(root,relative);
      if(python&&!excludedProducts.has(python.sourcePath)&&containsSource(python.sourcePath)){
        generatedArtifacts.push(python);return;
      }
      const generated=await generatedArtifact(relative);
      if(selectedRebuildSources(generated)){generatedArtifacts.push(generated);return;}
    }
    versions.set(relative,version(before));
    if(before.isDirectory()){
      directories.push(relative);
      for(const child of (await readdir(source)).sort())await visit(`${relative}/${child}`,{descendant:true});
      return;
    }
    if(!before.isFile())throw fail('REVIEW_INPUT_PATH_INVALID',`检查输入不是普通文件：${relative}`);
    const sha256=await digest(source,{signal}),canonical=path.join(sharedBlobs,sha256),blob=path.join(blobs,sha256);
    const existing=await lstat(canonical).catch(error=>{if(error.code==='ENOENT')return null;throw error;});
    if(existing){
      if(!existing.isFile()||existing.isSymbolicLink()||await digest(canonical,{signal})!==sha256)
        throw fail('REVIEW_INPUT_SNAPSHOT_CHANGED',`共享检查输入摘要冲突：${sha256}`);
    }else{
      const pending=path.join(blobs,`${randomUUID()}.tmp`);
      try {
        await copySharedFile(source,pending);
        if(await digest(pending,{signal})!==sha256)throw fail('REVIEW_INPUT_CHANGED',`捕获期间输入发生变化：${relative}`,{file:relative});
        await chmod(pending,0o444);
        try{await link(pending,canonical);}catch(error){
          if(error.code!=='EEXIST')throw fail('REVIEW_INPUT_STORAGE_UNSUPPORTED',`检查输入无法进入共享存储：${error.message}`);
          const info=await lstat(canonical);
          if(!info.isFile()||info.isSymbolicLink()||await digest(canonical,{signal})!==sha256)throw fail('REVIEW_INPUT_SNAPSHOT_CHANGED','共享检查输入已损坏');
        }
      }finally{await rm(pending,{force:true});}
    }
    if(version(before)!==version(await lstat(source)))
      throw fail('REVIEW_INPUT_CHANGED',`捕获期间输入发生变化：${relative}`,{file:relative});
    try { await link(canonical,blob); }
    catch(error) { if(error.code!=='EEXIST') throw fail('REVIEW_INPUT_STORAGE_UNSUPPORTED',`检查输入无法建立共享链接：${error.message}`); }
    await chmod(blob,0o444);
    files.push({path:relative,sha256,bytes:before.size,executable:Boolean(before.mode&0o111)});
  }
  try {
    for(const relative of declaration.paths)await visit(relative);
    for(const [relative,before]of versions){
      signal?.throwIfAborted();
      const source=await safePath(root,relative);
      if(version(await lstat(source))!==before)throw fail('REVIEW_INPUT_CHANGED',`捕获期间输入发生变化，请重新捕获最新版本：${relative}`,{file:relative});
    }
    const manifest={schema:1,sourceRoot:root,paths:declaration.paths,files,directories,excluded,...(generatedArtifacts.length?{generatedArtifacts}:{})};
    const manifestPath=path.join(directory,'manifest.json');
    signal?.throwIfAborted();
    await writeFile(manifestPath,JSON.stringify(manifest)+'\n',{flag:'wx',mode:0o400});
    return {schema:1,sourceRoot:root,snapshotRoot:directory,manifestPath,registered:true,paths:declaration.paths,...(omittedArtifacts.length?{omittedArtifacts}:{}),
      fileCount:files.length,bytes:files.reduce((total,file)=>total+file.bytes,0),excluded,...(generatedArtifacts.length?{generatedArtifacts}:{})};
  } catch(error){await rm(directory,{recursive:true,force:true});throw error;}
}

// A captured snapshot is a copy of user inputs, so it is kept only while some
// run record still points at it. Finished runs were leaving their copies behind
// forever: one project held 3.9 GB of snapshots no record referenced.
export async function pruneUnreferencedReviewInputs(projectRoot,{referenced=new Set(),maxAgeMs=24*3600000,now=Date.now(),signal}={}){
  const root=path.resolve(projectRoot,REVIEW_INPUT_STORAGE);
  const result={scanned:0,removed:0,removedBytes:0,skipped:[]};
  const entries=await readdir(root,{withFileTypes:true}).catch(error=>{if(error.code==='ENOENT')return[];throw error;});
  for(const entry of entries){
    signal?.throwIfAborted();
    if(!entry.isDirectory()||!/^[a-f0-9-]{36}$/i.test(entry.name))continue;
    result.scanned++;
    if(referenced.has(entry.name)){result.skipped.push({name:entry.name,reason:'referenced'});continue;}
    const directory=path.join(root,entry.name);
    const info=await lstat(directory).catch(()=>null);
    if(!info?.isDirectory()||info.isSymbolicLink())continue;
    // A capture publishes its manifest last; a fresh directory may still be
    // mid-write, so age is the only safe gate besides the reference set.
    if(now-Math.max(info.mtimeMs,info.ctimeMs)<maxAgeMs){result.skipped.push({name:entry.name,reason:'recent'});continue;}
    const used=await directoryBytes(directory).catch(()=>0);
    try {await rm(directory,{recursive:true,force:true});result.removed++;result.removedBytes+=used;}
    catch(error){result.skipped.push({name:entry.name,reason:error.code||'remove-failed'});}
  }
  return result;
}

async function directoryBytes(directory){
  let total=0;
  for(const entry of await readdir(directory,{withFileTypes:true})){
    const file=path.join(directory,entry.name);
    if(entry.isDirectory())total+=await directoryBytes(file);
    else if(entry.isFile())total+=(await lstat(file)).size;
  }
  return total;
}

// Preserve every receipt: a cold Git candidate or dialogue can still reference
// its manifest. Deduplicate only equal verified blobs, atomically replacing the
// snapshot path by a hard link; a crash leaves either the old file or the link.
export async function deduplicateReviewInputStorage(snapshotRoot) {
  const root=path.resolve(snapshotRoot);
  const entries=await readdir(root,{withFileTypes:true}).catch(error=>{if(error.code==='ENOENT')return[];throw error;});
  const snapshots=entries.filter(entry=>entry.isDirectory()&&/^[a-f0-9-]{36}$/i.test(entry.name));
  const shared=path.join(root,'.blobs');
  if(!snapshots.length&&!await lstat(shared).catch(error=>{if(error.code==='ENOENT')return null;throw error;}))return {deduplicatedBlobs:0,savedBytes:0,removedUnreferencedBlobs:0};
  await mkdir(shared,{recursive:true,mode:0o700});
  const storeInfo=await lstat(shared);if(!storeInfo.isDirectory()||storeInfo.isSymbolicLink())throw fail('REVIEW_INPUT_PATH_INVALID','共享输入存储不是普通目录');
  let deduplicatedBlobs=0,savedBytes=0;const verified=new Set();
  for(const entry of snapshots){
    const directory=path.join(root,entry.name),manifestFile=path.join(directory,'manifest.json');
    // Capture publishes the manifest last. A partial/aborted capture owns its
    // existing bytes but must not prevent unrelated complete snapshots sharing.
    const manifestInfo=await lstat(manifestFile).catch(error=>{if(error.code==='ENOENT')return null;throw error;});
    if(!manifestInfo)continue;
    if(!manifestInfo.isFile()||manifestInfo.isSymbolicLink())throw fail('REVIEW_INPUT_MANIFEST_INVALID','检查输入清单不是普通文件');
    const manifest=JSON.parse(await readFile(manifestFile,'utf8'));
    if(manifest.schema!==1||!Array.isArray(manifest.files))throw fail('REVIEW_INPUT_MANIFEST_INVALID','检查输入快照格式无效');
    const blobDir=path.join(directory,'blobs'),dirInfo=await lstat(blobDir);
    if(!dirInfo.isDirectory()||dirInfo.isSymbolicLink())throw fail('REVIEW_INPUT_PATH_INVALID','检查输入存储不是普通目录');
    for(const sha of new Set(manifest.files.map(file=>file.sha256))){
      if(!/^[a-f0-9]{64}$/.test(sha))throw fail('REVIEW_INPUT_MANIFEST_INVALID','检查输入摘要无效');
      const file=path.join(blobDir,sha),canonical=path.join(shared,sha),original=await lstat(file);
      const existing=await lstat(canonical).catch(error=>{if(error.code==='ENOENT')return null;throw error;});
      if(existing?.isFile()&&existing.ino===original.ino&&existing.dev===original.dev)continue;
      if(!original.isFile()||original.isSymbolicLink()||await digest(file)!==sha)throw fail('REVIEW_INPUT_SNAPSHOT_CHANGED','检查输入快照已损坏');
      try{await link(file,canonical);}catch(error){if(error.code!=='EEXIST')throw error;}
      const saved=await lstat(canonical);
      if(!saved.isFile()||saved.isSymbolicLink()||(!verified.has(sha)&&await digest(canonical)!==sha))throw fail('REVIEW_INPUT_SNAPSHOT_CHANGED','共享输入快照已损坏');
      verified.add(sha);if(saved.ino===original.ino&&saved.dev===original.dev)continue;
      const temporary=file+'.'+randomUUID()+'.tmp';
      try{await link(canonical,temporary);await rename(temporary,file);}finally{await rm(temporary,{force:true});}
      deduplicatedBlobs++;if(original.nlink===1)savedBytes+=original.blocks*512;
    }
  }
  // Caller owns the idle maintenance gate. An unlinked canonical blob has no
  // snapshot owner and can be discarded without touching any recovery path.
  let removedUnreferencedBlobs=0;
  for(const entry of await readdir(shared,{withFileTypes:true})){
    if(!entry.isFile()||!/^[a-f0-9]{64}$/.test(entry.name))continue;
    const file=path.join(shared,entry.name),info=await lstat(file);
    if(info.isFile()&&!info.isSymbolicLink()&&info.nlink===1){await rm(file);removedUnreferencedBlobs++;savedBytes+=info.blocks*512;}
  }
  return {deduplicatedBlobs,savedBytes,removedUnreferencedBlobs};
}

// Keep exact, actionable paths in the brief; an omitted entry is still in the
// workspace index. Bound UTF-8 size across the batch, not once per source.
function handoffPreview(paths,label='路径示例'){
  const sample=[];let bytes=2;
  for(const file of paths){
    const cost=Buffer.byteLength(JSON.stringify(file))+(sample.length?1:0);
    if(bytes+cost>640)continue;
    sample.push(file);bytes+=cost;if(sample.length>=6)break;
  }
  return sample.length?` ${label}：${JSON.stringify(sample)}。`:'';
}

export async function materializeReviewInputs({candidatePath,receipts=[],excludePaths=[],writablePaths=[],collisionPolicy='reject'}={}) {
  const root=await realpath(candidatePath),planned=new Map(),directories=new Set(),sources=[];
  if(!['reject','investigate'].includes(collisionPolicy))throw new TypeError('unknown review input collision policy');
  const conflicts=new Map();
  const handoff=(relative,kind,manifestPaths=[])=>{
    if(collisionPolicy!=='investigate')return false;
    const prior=conflicts.get(relative);
    conflicts.set(relative,{path:relative,kind,manifestPaths:[...new Set([...(prior?.manifestPaths||[]),...manifestPaths])]});
    planned.delete(relative);return true;
  };
  // Exclusions only protect existing products from overlays; they are never read
  // as inputs. Validate containment, not eligibility for input registration.
  const excludedPaths=new Set(excludePaths.map(relativeProjectPath));
  const scopes=writablePaths.map(relativeProjectPath),promotedProducts=new Set();
  const writable=file=>writableInput(file,scopes);
  const loaded=[],incoming=new Map(),ambiguous=new Set(),explicitInputs=new Set();
  for(const receipt of receipts.filter(Boolean)){
    let manifest;
    if(receipt.manifestPath){
      manifest=JSON.parse(await readFile(receipt.manifestPath,'utf8'));
      if(manifest.schema!==1||!Array.isArray(manifest.files))throw fail('REVIEW_INPUT_MANIFEST_INVALID','检查输入快照格式无效');
      for(const value of manifest.paths||[])explicitInputs.add(relativeInput(value));
      for(const file of manifest.files){
        const relative=relativeInput(file.path);
        if(excludedPaths.has(relative))continue;
        if(!/^[a-f0-9]{64}$/.test(file.sha256))throw fail('REVIEW_INPUT_MANIFEST_INVALID','检查输入摘要无效');
        if(incoming.has(relative)&&incoming.get(relative).sha256!==file.sha256)ambiguous.add(relative);
        incoming.set(relative,{sha256:file.sha256,blob:path.join(receipt.snapshotRoot,'blobs',file.sha256)});
      }
    }
    loaded.push({receipt,manifest});
  }
  for(const file of ambiguous)incoming.delete(file);
  const generatedArtifact=mavenArtifactClassifier(root,incoming);
  for(const {receipt,manifest} of loaded){
    const source={sourceRoot:receipt.sourceRoot,paths:receipt.paths||[],registered:Boolean(receipt.registered),fileCount:receipt.fileCount||0};
    sources.push(source);
    if(!receipt.manifestPath)continue;
    // Existing schema-1 manifests already record exclusions. Surface that
    // persisted evidence to the checker, not just an in-memory receipt.
    source.excluded=Array.isArray(manifest.excluded)?manifest.excluded:[];
    source.generatedArtifacts=Array.isArray(manifest.generatedArtifacts)?[...manifest.generatedArtifacts]:[];
    source.manifestPath=receipt.manifestPath;
    for(const directory of manifest.directories||[])directories.add(relativeInput(directory));
    for(const file of manifest.files){
      const relative=relativeInput(file.path);
      if(excludedPaths.has(relative))continue;
      if(!/^[a-f0-9]{64}$/.test(file.sha256))throw fail('REVIEW_INPUT_MANIFEST_INVALID','检查输入摘要无效');
      // Reclassify old schema-1 snapshots from candidate evidence, never from
      // a vanished/mutable sourceRoot or the bytes in a stale compiler blob.
      const generated=(explicitInputs.has(relative)?null:await pythonCacheArtifact(root,relative))||await generatedArtifact(relative);
      if(generated){source.generatedArtifacts.push(generated);continue;}
      const blob=path.join(receipt.snapshotRoot,'blobs',file.sha256);
      if(await digest(blob)!==file.sha256)throw fail('REVIEW_INPUT_SNAPSHOT_CHANGED',`检查输入快照已损坏：${relative}`,{file:relative});
      if(writable(relative)){
        // A declared writer may have edited a previously imported source.
        // Preserve that actual product and its old immutable input snapshot.
        // Never grant this treatment to an unrelated data collision or link.
        try{await safePath(root,relative,{missing:true});}
        catch(error){
          if(error.code!=='REVIEW_INPUT_COLLISION'||!handoff(relative,'candidate',[receipt.manifestPath]))throw error;
          continue;
        }
        const info=await lstat(path.join(root,relative)).catch(error=>{if(error.code==='ENOENT')return null;throw error;});
        if(info?.isFile()&&await digest(path.join(root,relative))!==file.sha256){
          promotedProducts.add(relative);planned.delete(relative);continue;
        }
      }
      if(promotedProducts.has(relative))continue;
      if(conflicts.has(relative)){handoff(relative,conflicts.get(relative).kind,[receipt.manifestPath]);continue;}
      const previous=planned.get(relative);
      const ancestors=new Set(receipt.supersedes||[]),owners=new Set([receipt.manifestPath]);
      if(previous&&previous.sha256!==file.sha256){
        if(previous.ancestors.has(receipt.manifestPath))continue;
        if(![...previous.owners].every(owner=>ancestors.has(owner))){
          if(handoff(relative,'snapshots',[...previous.owners,receipt.manifestPath]))continue;
          throw fail('REVIEW_INPUT_COLLISION',`不同分支提供了不一致的检查输入：${relative}`,{file:relative});
        }
      }else if(previous){
        for(const owner of previous.owners)owners.add(owner);
        for(const ancestor of previous.ancestors)ancestors.add(ancestor);
      }
      planned.set(relative,{...file,blob,owners,ancestors});
    }
  }
  // Validate every collision before writing any overlay; a dependency cannot
  // overwrite tracked candidate code or a different branch's dependency.
  for(const [relative,file]of planned){
    try{await safePath(root,relative,{missing:true});}
    catch(error){
      if(error.code!=='REVIEW_INPUT_COLLISION')throw error;
      const classified=await classifyMissingReviewInputs(root,[relative]);
      if(!classified.artifactPaths.includes(relative)){
        if(handoff(relative,'candidate',[...file.owners]))continue;
        throw error;
      }
      planned.delete(relative);
      continue;
    }
    // safePath stops at a missing parent: use the complete validated relative
    // target, whose not-yet-created remainder contains no traversal.
    try {
      const info=await lstat(path.join(root,relative));
      if(!info.isFile()||await digest(path.join(root,relative))!==file.sha256){
        if(handoff(relative,'candidate',[...file.owners]))continue;
        throw fail('REVIEW_INPUT_COLLISION',`检查输入与候选产物冲突，未覆盖：${relative}`,{file:relative});
      }
      file.exists=true;
    }catch(error){if(error.code!=='ENOENT')throw error;}
  }
  const copiedPaths=[];
  for(const relative of directories){
    try {
      await safePath(root,relative,{missing:true});
      const info=await lstat(path.join(root,relative)).catch(error=>{if(error.code==='ENOENT')return null;throw error;});
      if(info&&!info.isDirectory())
        throw fail('REVIEW_INPUT_COLLISION',`检查输入目录与候选文件冲突，未覆盖：${relative}`,{file:relative});
      if(planned.has(relative))throw fail('REVIEW_INPUT_COLLISION',`分支输入的文件与目录冲突：${relative}`,{file:relative});
    }catch(error){
      if(error.code!=='REVIEW_INPUT_COLLISION'||!handoff(relative,'directory',loaded.map(item=>item.receipt.manifestPath).filter(Boolean)))throw error;
      directories.delete(relative);
      for(const file of planned.keys())if(file.startsWith(relative+'/')){handoff(file,'directory',loaded.map(item=>item.receipt.manifestPath).filter(Boolean));}
    }
  }
  for(const relative of directories){
    await mkdir(path.join(root,relative),{recursive:true});
  }
  for(const [relative,file]of planned){
    if(file.exists)continue;
    const target=path.join(root,relative);
    await mkdir(path.dirname(target),{recursive:true});
    await safePath(root,path.posix.dirname(relative)==='.'?relative:path.posix.dirname(relative),{missing:true});
    await copySharedFile(file.blob,target);
    await chmod(target,file.executable?0o555:0o444);
    copiedPaths.push(relative);
  }
  const excluded=new Set(sources.flatMap(source=>source.excluded||[]));
  const exclusionNotice=excluded.size?`安全排除输入共${excluded.size}个不同路径（符号链接、凭据等均未跟随或复制）。${handoffPreview(excluded)}完整来源见 ${REVIEW_INPUT_STATE} 的 parents 及其 manifest。这些项内容未验证，不能据此宣称输入完整；如目标依赖它们，应报告具体缺失及影响。`:'';
  const conflictNotice=conflicts.size?[
    `【输入版本待调查】${conflicts.size}个路径有冲突；宿主未覆盖或选择版本，不能声称输入完整。${handoffPreview(conflicts.keys())}`,
    `完整定位保存在 ${REVIEW_INPUT_STATE} 的 conflicts 和 parents；按路径查 manifest。先判断是否影响目标，必要时核对不同版本并验证，不能反复重跑同一次交接或伪造资料。`,
    '验收者只判断实际影响；若阻断目标，给出具体问题并退回原执行者处理，不能把宿主交接未覆盖当作已完成或业务产物必错。'
  ].join('\n'):'';
  const generated=new Map(),python=new Set(),maven=new Set();
  for(const {generatedArtifacts=[]} of sources)for(const {path,kind,sourcePath,pomPaths} of generatedArtifacts){
    const proof={path,kind,sourcePath,...(pomPaths?.length?{pomPaths}:{})};
    generated.set(JSON.stringify(proof),proof);
    (kind==='python-bytecode-cache'?python:maven).add(path);
  }
  const unregistered=new Set(sources.filter(source=>!source.registered).map(source=>source.sourceRoot).filter(Boolean));
  const prompt=[
    '【本轮本地输入交接】已按原相对路径恢复可用的只读输入；有冲突的项目保持原样并单独交接调查。未修改输入不要提交；任务要求修改的源码按实际产物交付，原快照仍保留。',
    sources.length?`核对了 ${sources.length} 份输入回执；本工作区可用快照文件 ${planned.size} 个（已存在的相同文件无需再复制）。${handoffPreview(planned.keys())}按需读取 ${REVIEW_INPUT_STATE} 的 parents 和各快照 manifest 获取完整路径与来源。`:'没有收到本轮本地输入登记；若确实需要额外输入，请明确指出缺失路径，不要伪称测试完成。',
    ...(unregistered.size?[`${unregistered.size} 个来源未登记本地输入。${handoffPreview(unregistered,'可定向核对的来源')}`]:[]),
    ...(exclusionNotice?[exclusionNotice]:[]),
    ...(conflictNotice?[conflictNotice]:[]),
    ...(maven.size?[`Maven 可重建编译产物 ${maven.size} 个路径，未作为只读输入复制；从现有源码重新编译。路径与来源证据见 ${REVIEW_INPUT_STATE} 的 generatedArtifacts。`]:[]),
    ...(python.size?[`Python 可重建字节码缓存共${python.size}项，未作为只读输入复制；按需运行对应源码即可。`]:[]),
    '如仍缺少输入，使用以上明确来源或登记清单定位；不要执行 find /、全盘扫描或猜测其它工作区来恢复。输入缺失应说明具体路径与受影响测试。'
  ].join('\n');
  return {prompt,copiedPaths,fileCount:planned.size,sources,exclusionNotice,conflictNotice,conflicts:[...conflicts.values()],generatedArtifacts:[...generated.values()],promotedProducts:[...promotedProducts]};
}
