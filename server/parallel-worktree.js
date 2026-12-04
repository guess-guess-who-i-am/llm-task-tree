import { createHash, randomUUID } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { appendFile, lstat, mkdir, open, readFile, readdir, readlink, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { createWriteStream } from "node:fs";
import { finished } from "node:stream/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { promisify } from "node:util";
import { isDeepStrictEqual } from 'node:util';
import { AsyncLocalStorage } from 'node:async_hooks';
import {setTimeout as pause} from 'node:timers/promises';
import fs from 'node:fs/promises';
import {stageExactPaths} from './git-stage-paths.js';
import {copyGitIndex} from './git-index-copy.js';
import { mergeIndependentTreeFields } from './tree-field-merge.js';
import { assertRenderableTree,assertWorkspaceTreeFiles } from './tree-write-safety.js';
import { diffTreeMarkdown } from './tree-diff.js';
import { parseTreeNodeFields } from './tree-quality.js';
import {restoreLinkedTreeNode} from './tree-node-location.js';
import {buildRepositorySourceInventory} from './repository-source-inventory.js';
import {captureReviewInputs,materializeReviewInputs,registerReviewInputs,changedWritableReviewInputs,mavenArtifactClassifier,REVIEW_INPUT_REGISTRY,REVIEW_INPUT_STATE} from './review-input-materials.js';
import {createWorkspaceStorage} from './workspace-storage.js';
import {createWorkspaceUsage} from './workspace-usage.js';
import {prepareSharedCheckout,pruneCheckoutTemplates,templateKeysInUse} from './workspace-checkout-sharing.js';
import {isPythonEnvironmentDirectory,pythonEnvironmentRoots,pythonEnvironmentRootsInTree,outsidePythonEnvironments} from './python-environments.js';
const REVIEW_INPUT_STORAGE='.task-tree-runs/review-inputs';
const REVIEW_INPUT_EXCLUDE=`:(top,exclude)${REVIEW_INPUT_STORAGE}`;
const localProductsRef=root=>`refs/task-tree/local-products/${createHash('sha256').update(path.resolve(root)).digest('hex')}`;
const BRANCH_RESERVE = '备用/IDE分支';
const BRANCH_RESERVE_EXCLUDE = `:(top,exclude,literal)${BRANCH_RESERVE}`;
// Machine-local installs and release caches are reusable execution resources,
// not authored project products. Explicit inputs use the review-input channel.
const MACHINE_LOCAL_ROOT = '.local';
const MACHINE_LOCAL_EXCLUDE = `:(top,exclude,literal)${MACHINE_LOCAL_ROOT}`;
// Skill-local packaging scratch is host work, not a portable skill resource.
// Keep authored resources and exports; only omit the reserved scratch subtree.
const SKILL_RUNTIME_EXCLUDES=['.agents','.codex'].map(root=>`:(top,exclude,glob)${root}/skills/*/.runtime/**`);
const EPHEMERAL_DIRECTORIES=['node_modules','.venv','venv','__pycache__','.pytest_cache','.mypy_cache','.ruff_cache'];
const EPHEMERAL_DIRECTORY_EXCLUDES=EPHEMERAL_DIRECTORIES.map(directory=>`:(top,exclude,glob)**/${directory}/**`);
// Compiler module caches are reproducible host scratch. Limit this policy to
// explicitly named runtime directories: a report PDF or authored source in
// the same runtime folder, and business folders named module-cache, survive.
const RUNTIME_COMPILER_CACHES=['module-cache','ModuleCache.noindex'];
const RUNTIME_COMPILER_CACHE_EXCLUDES=['.runtime','.runtime-*'].flatMap(runtime=>RUNTIME_COMPILER_CACHES
  .map(cache=>`:(top,exclude,glob)**/${runtime}/**/${cache}/**`));
const RUNTIME_BROWSER_PROFILES=['chrome','chromium'];
const RUNTIME_BROWSER_PROFILE_EXCLUDES=RUNTIME_BROWSER_PROFILES.map(name=>`:(top,exclude,glob)**/.runtime/${name}/**`);
function isRuntimeCompilerCache(file){
  const parts=file.split('/'),runtime=parts.findIndex(part=>part==='.runtime'||part.startsWith('.runtime-'));
  if(runtime<0)return false;
  const directories=parts.slice(runtime+1,-1);
  return directories.some(part=>RUNTIME_COMPILER_CACHES.includes(part))
    // Cache directories can be named by the caller (swiftc -module-cache-path).
    // Recognize compiled modules in those scratch caches, retaining PDFs,
    // source files and prebuilt modules outside runtime cache directories.
    ||directories.some(part=>/cache/i.test(part))&&/\.(?:pcm|swiftmodule|swiftdoc|swiftsourceinfo)$/i.test(parts.at(-1));
}

// Live databases inside .runtime* are host scratch, not deliverable products.
const RUNTIME_DATABASE_FILES=/\.(?:mv\.db|db|db-wal|db-shm|sqlite|sqlite3|sqlite-wal|sqlite-shm)$/i;
function isRuntimeScratchDatabase(file){
  const parts=file.split('/');
  if(!parts.some(part=>part==='.runtime'||part.startsWith('.runtime-')))return false;
  return RUNTIME_DATABASE_FILES.test(parts.at(-1));
}
const execFileAsync = promisify(execFile);
const MAX_GIT_OUTPUT = 64 * 1024 * 1024;
const MAX_GIT_DIAGNOSTIC = 8 * 1024;
const MAX_REVIEW_FILE_BYTES = 48 * 1024;
const MAX_REVIEW_PATCH_BYTES = 128 * 1024;
const REVIEW_BASELINE_BATCH = 64;
// Project changes are intentionally broad: a Worker may update the task tree,
// durable task metadata, versions, or any other project file,
// even when the planner did not predict it in writeSet. Only files that are
// process-local/ephemeral or secret-bearing stay out of the Git merge stream.
// server.js owns the rolling current copies and timestamp_reason.md backups.
// Each workspace rotates its own backups; merging them can turn rotation into
// rename/delete conflicts. Live trees and hand-written history remain products;
// recovery snapshots stay with their owner and in the original Git checkpoints.
const AUTOMATIC_TREE_BACKUP = /^versions\/(?:trees\/[^/]+\/|subtrees\/(?:[^/]+\/)+)?(?:_current\.md|\d{8}-\d{6}_[^/]+\.md)$/;
// Flow history rotates independently in every checkout, just like tree history.
// Keep current scripts and hand-written evidence; never merge timestamped
// automatic snapshots (including retained epoch-named snapshots).
const AUTOMATIC_FLOW_BACKUP = /^scripts\/versions\/(?:project|run)\/(?:\d{13}|\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z)_[^/]+\.json$/;
const TRANSIENT_RUNTIME_PATHS = [
  '.task-tree-server.pid', '.task-tree-server.log', '.task-tree-server.log.1', '.task-tree-port', '.task-tree-ports',
  // These files belong to the live server, not the branch's artifact snapshot.
  // A startup/migration in an isolated copy must not roll back newer messages.
  '.task-tree-chat-queue.json', '.task-tree-chat-queue.json.tmp', '.task-tree-direct-state.json', '.task-tree-dialogue-drafts.json', '.task-tree-direct-timing.json',
  // Persisted by the live host, but still a derived list cache, not a Worker
  // deliverable. Its automatic fetchedAt refresh otherwise conflicts at every
  // branch application and invalidates concurrently resolving candidates.
  '.task-tree-threads.json', '.task-tree-manual-deliveries.json'
];
const integrationQueues = new Map();
const worktreeAdminQueues = new Map();
// Recursive coordinators use distinct managers for the same live project.
// Share only the disposable native index, never a frozen project commit.
const projectSnapshotIndexes = new Map();
// Materialization is independent per worktree, but admission must account for
// other checkouts on the same filesystem, including other manager instances.
const checkoutReservations = new Map();

// A checkout refresh is one directory transaction. Ordinary Git reads overlap,
// but no command may start in the gap between moving out and activating in.
// Shared across managers in this host: a recursive coordinator may read the
// same integration path through another manager instance.
const workspaceTransitions = new Map();
const workspaceReaders = new Map();
const workspaceDirectoryOwners = new AsyncLocalStorage();
async function workspaceDirectoryKey(cwd){
  const absolute=path.resolve(cwd),parent=await fs.realpath(path.dirname(absolute)).catch(error=>{if(error.code==='ENOENT')return path.dirname(absolute);throw error;});
  return path.join(parent,path.basename(absolute));
}
async function withStableDirectory(cwd, operation) {
  const key=await workspaceDirectoryKey(cwd);
  if(workspaceDirectoryOwners.getStore()?.has(key))return operation();
  while(workspaceTransitions.has(key))await workspaceTransitions.get(key);
  let release;const reading=new Promise(resolve=>{release=resolve;});
  let readers=workspaceReaders.get(key);
  if(!readers){readers=new Set();workspaceReaders.set(key,readers);}
  readers.add(reading);
  try{return await workspaceDirectoryOwners.run(new Set([...(workspaceDirectoryOwners.getStore()||[]),key]),operation);}
  finally{readers.delete(reading);release();if(!readers.size&&workspaceReaders.get(key)===readers)workspaceReaders.delete(key);}
}
async function withDirectoryReplacement(cwd, operation, onReady) {
  const queuedAt=Date.now();
  const key=await workspaceDirectoryKey(cwd),previous=workspaceTransitions.get(key)||Promise.resolve();
  if(workspaceDirectoryOwners.getStore()?.has(key))return operation();
  const current=previous.then(async()=>{await Promise.all(workspaceReaders.get(key)||[]);onReady?.(queuedAt);
    return workspaceDirectoryOwners.run(new Set([...(workspaceDirectoryOwners.getStore()||[]),key]),operation);});
  const settled=current.catch(()=>{}).finally(()=>{if(workspaceTransitions.get(key)===settled)workspaceTransitions.delete(key);});
  workspaceTransitions.set(key,settled);
  return current;
}

function serializeWorktreeAdmin(projectRoot, operation) {
  const key = path.resolve(projectRoot).toLowerCase();
  const previous = worktreeAdminQueues.get(key) || Promise.resolve();
  const current = previous.catch(() => {}).then(operation);
  const settled = current.catch(() => {}).finally(() => {
    if (worktreeAdminQueues.get(key) === settled) worktreeAdminQueues.delete(key);
  });
  worktreeAdminQueues.set(key, settled);
  return current;
}

async function fileEntry(file, gitlink) {
  let info;
  try { info = await lstat(file); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  if (info.isSymbolicLink()) return { mode: '120000', content: Buffer.from(await readlink(file)) };
  // A gitlink is a directory in a checkout, but its product is a commit OID,
  // never a blob read from that directory. Only Git metadata may assign it.
  if (info.isDirectory() && gitlink?.mode === '160000') return { mode: '160000', content: Buffer.from(gitlink.oid) };
  if (!info.isFile()) throw Object.assign(new Error(`成果文件条目不是普通文件或符号链接：${file}`),
    {code:'WORKSPACE_PRODUCT_TYPE_INVALID',file,stage:'product-read'});
  return { mode: info.mode & 0o111 ? '100755' : '100644', content: await readFile(file) };
}

function serializeLiveIntegration(projectRoot, operation) {
  const key = path.resolve(projectRoot).toLowerCase();
  const previous = integrationQueues.get(key) || Promise.resolve();
  const current = previous.catch(() => {}).then(operation);
  const settled = current.catch(() => {}).finally(() => {
    if (integrationQueues.get(key) === settled) integrationQueues.delete(key);
  });
  integrationQueues.set(key, settled);
  return current;
}

const PERSISTENT_IGNORED_PREFIXES = [
  '.task-tree-runs/', '.task-tree-scopes/', '.task-tree-context/',
  // Research PDFs are deliverables even when a project-wide `evidence/`
  // ignore rule hides them from Git's normal untracked-file inventory.
  'docs/evidence/'
];
const PERSISTENT_IGNORED_FILES = new Set([
  '.task-tree-thread'
]);
// These records are continuously regenerated by the owning coordinator. They
// are not branch deliverables. Keep durable handoffs and other run artifacts
// eligible; excluding the whole directory would lose real recovery evidence.
const HOST_PARALLEL_STATE = /^\.task-tree-runs\/(?:context-index\.json|coordination-evidence\.json|coordination-execution-archive\.json|review-candidate-evidence\.json|review-execution-archive\.json|review-concurrent-inputs\.json|review-repair-diff\.json|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?:\.json|\.coordination-checkpoint\.json|\/execution-tree\.json))(?:\.[^/]+\.tmp)?$/i;
// Restrict Git's traversal, not just its returned list. Scanning '.' first can
// enumerate millions of ignored database/cache files and exceed maxBuffer
// before isPersistentIgnored ever sees a path. Top/literal also keeps these
// scopes exact when cwd or repository filenames contain Git pathspec syntax.
const PERSISTENT_IGNORED_PATHS = [
  ...PERSISTENT_IGNORED_PREFIXES, ...PERSISTENT_IGNORED_FILES, 'subtrees/'
].map(relative => `:(top,literal)${relative}`);

const ignoredInventoryArgs = () => [
  'ls-files', '--others', '--ignored', '--exclude-standard', '-z', '--',
  ...PERSISTENT_IGNORED_PATHS, REVIEW_INPUT_EXCLUDE, BRANCH_RESERVE_EXCLUDE
];

function isPersistentIgnored(relative) {
  return PERSISTENT_IGNORED_FILES.has(relative)
    // Folded nodes reference durable files, even in projects whose original
    // template ignored subtrees/. Carry those files through every Git boundary.
    || /^subtrees\/(?:[^/]+\/)*[^/]+\.(?:md|task\.json)$/.test(relative)
    || PERSISTENT_IGNORED_PREFIXES.some(prefix => relative.startsWith(prefix));
}

export const projectChanges = files => files.filter(relative => {
  if(relative===MACHINE_LOCAL_ROOT||relative.startsWith(MACHINE_LOCAL_ROOT+'/'))return false;
  if(AUTOMATIC_TREE_BACKUP.test(relative)||AUTOMATIC_FLOW_BACKUP.test(relative))return false;
  if(/^(?:\.agents|\.codex)\/skills\/[^/]+\/\.runtime(?:\/|$)/.test(relative))return false;
  if(relative.split('/').some(part=>EPHEMERAL_DIRECTORIES.includes(part)))return false;
  if(isRuntimeCompilerCache(relative))return false;
  // A live database inside a runtime scratch directory is rewritten on every
  // write. Including it made every snapshot a different commit, so every run
  // rebuilt a 15 GB checkout template instead of reusing one. A mid-write
  // database cannot be a stable product anyway.
  if(isRuntimeScratchDatabase(relative))return false;
  if(relative.split('/').some((part,index,parts)=>part==='.runtime'&&RUNTIME_BROWSER_PROFILES.includes(parts[index+1])))return false;
  if(/^\.task-tree-(?:manual-deliveries\.json(?:\..+\.tmp)?|delivery-.+\.index(?:\.lock)?)$/.test(relative))return false;
  if (relative === BRANCH_RESERVE || relative.startsWith(`${BRANCH_RESERVE}/`)) return false;
  if(relative.startsWith('.task-tree-diagnostics/'))return false;
  if(relative.startsWith('.task-tree-dialogue-backups/')||relative.startsWith('.task-tree-maintenance/'))return false;
  const name = path.posix.basename(relative);
  // Finder writes these independently of the task. Old frozen deliveries may
  // already contain them; filter at every product boundary, including accept.
  if(name==='.DS_Store')return false;
  if (HOST_PARALLEL_STATE.test(relative)) return false;
  if(relative.startsWith('.task-tree-runs/review-concurrent-inputs/'))return false;
  if(relative.startsWith('.task-tree-runs/delivery-inventories/'))return false;
  if(name===REVIEW_INPUT_REGISTRY||name.startsWith(`${REVIEW_INPUT_REGISTRY}.`))return false;
  if(name===REVIEW_INPUT_STATE||name.startsWith(`${REVIEW_INPUT_STATE}.`))return false;
  if(relative===REVIEW_INPUT_STORAGE||relative.startsWith(`${REVIEW_INPUT_STORAGE}/`))return false;
  if (/^\.task-tree-(?:direct-(?:state|timing)|dialogue-drafts)\.json\..+\.tmp$/.test(name)) return false;
  if (/^\.env(?:\..*)?$/.test(name) && name !== '.env.example') return false;
  return !TRANSIENT_RUNTIME_PATHS.some(reserved => relative === reserved);
});

// Codex owns temporary clones and command-shim locks under its configured
// home. They are not project deliverables; use the source-relative boundary
// inside isolated workers as well, without excluding business .tmp directories.
function codexTemporaryPaths(projectRoot){
 const home=path.resolve(process.env.CODEX_HOME||path.join(os.homedir(),'.codex'));
 return ['.tmp','tmp'].map(name=>path.relative(path.resolve(projectRoot),path.join(home,name)))
  .filter(relative=>relative&&relative!=='..'&&!relative.startsWith('..'+path.sep)&&!path.isAbsolute(relative))
  .map(relative=>relative.split(path.sep).join('/'));
}
function codexTemporaryExcludes(projectRoot){
 return codexTemporaryPaths(projectRoot).map(relative=>`:(top,exclude,literal)${relative}`);
}
async function productChanges(cwd,files,{git,ref,projectRoot=cwd,inputProducts=new Set(),signal}={}){
 signal?.throwIfAborted();
 const temporary=codexTemporaryPaths(projectRoot);
 // Registered sources travel through the read-only input snapshot channel.
 // Git reports an untracked nested repository as `directory/`, which add -A
 // would silently store as a gitlink instead of transferable source files.
 const declaration=await registerReviewInputs(cwd,{action:'list'});
 const inputs=declaration.paths.map(file=>file.replace(/\/+$/,''));
 const registered=file=>inputs.some(dir=>file===dir||file.startsWith(dir+'/'));
 const candidates=projectChanges(files);
 // Input registration describes non-Git sources. It cannot demote an existing
 // tracked product or hide its authorized edit/deletion from publication.
 const tracked=new Set();
 for(const batch of pathspecBatches(candidates.filter(file=>registered(file.replace(/\/+$/,''))))) {
  if(!batch.length)continue;
  const read=git||gitCommand;
  for(const file of splitZero(await read(cwd,['ls-files','--cached','-z','--',...batch.map(file=>`:(literal)${file}`)],{signal})))tracked.add(file);
 }
 const selected=candidates.filter(file=>{
  const normalized=file.replace(/\/+$/,'');
  return !temporary.some(dir=>normalized===dir||normalized.startsWith(dir+'/'))&&(!registered(normalized)||tracked.has(file)||inputProducts.has(file));
 });
 if(!selected.length)return selected;
 const roots=await pythonEnvironmentRoots(cwd,selected,{signal});
 if(ref){
  const treeFiles=splitZero(await git(cwd,['ls-tree','-r','--name-only','-z',ref,'--']));
  roots.push(...await pythonEnvironmentRootsInTree(treeFiles,file=>git(cwd,['show',`${ref}:${file}`])));
 }
 return outsidePythonEnvironments(selected,roots);
}

// Object key order/whitespace is not a registry change. Arrays, paths, unknown
// fields and file mode are still meaningful; never normalize away real data.
function sameRegistryEntry(file, candidate, live) {
  if (file !== 'task-trees.json' || !candidate || !live
    || candidate.mode !== live.mode || candidate.mode === '120000') return false;
  try {
    const a = JSON.parse(candidate.content.toString('utf8'));
    const b = JSON.parse(live.content.toString('utf8'));
    return a && b && !Array.isArray(a) && !Array.isArray(b)
      && typeof a === 'object' && typeof b === 'object' && isDeepStrictEqual(a, b);
  } catch { return false; }
}

function preserveUserTreeRegistrations(before, after, authorizedRemoval) {
  if (before?.schema!=='task-tree-registry/v1'||after?.schema!==before.schema
    || !Array.isArray(before.trees)||!Array.isArray(after.trees)) return null;
  const ids=rows=>rows.map(tree=>typeof tree?.id==='string'&&tree.id);
  const beforeIds=ids(before.trees),afterIds=ids(after.trees);
  if ([beforeIds,afterIds].some(values=>values.includes(false)||values.includes('')||new Set(values).size!==values.length))return null;
  const trees=after.trees.slice();
  let count=0;
  for (let i=0;i<before.trees.length;i++) {
    const tree=before.trees[i];
    if(tree.userRequested!==true||typeof tree.path!=='string'||authorizedRemoval(tree.path))continue;
    const next=trees.findIndex(row=>row.id===tree.id);
    if(next>=0){
      if(trees[next].path===tree.path&&trees[next].userRequested!==true){
        trees[next]={...trees[next],userRequested:true};
        count++;
      }
      continue;
    }
    const index=trees.findIndex(row=>beforeIds.indexOf(row.id)>i);
    trees.splice(index<0?trees.length:index,0,tree);
    count++;
  }
  return count?{registry:{...after,trees},count}:null;
}

const slash = (value) => String(value || "").replace(/\\/g, "/").replace(/^\.\//, "");

function diagnosticText(value) {
  const text = String(value ?? '').trim();
  if (text.length <= MAX_GIT_DIAGNOSTIC) return text;
  const half=Math.floor(MAX_GIT_DIAGNOSTIC/2);
  return `${text.slice(0,half)}\n… (${text.length} chars; middle omitted) …\n${text.slice(-half)}`;
}

function classifyGitSpawnFailure(wrapped, error, cwd) {
  if (error.code !== 'ENOENT') return;
  if (!existsSync(cwd)) {
    wrapped.code = 'WORKSPACE_DIRECTORY_MISSING';
    wrapped.stage = 'workspace-access';
    wrapped.message = `工作区目录不存在，Git 尚未启动：${cwd}\n${wrapped.message}`;
    return;
  }
  wrapped.code = 'GIT_EXECUTABLE_MISSING';
  wrapped.stage = 'git-start';
  wrapped.message = `工作区存在，但启动 Git 失败；请检查 IDE 服务进程的 PATH：${cwd}\n${wrapped.message}`;
}

function interruptedGitIo(error) {
  // Exit 128 is shared by missing objects, bad revisions and IO failures.
  // Only the actual errno/diagnostic establishes interruption, never argv or
  // stdout (which can contain arbitrary user file/commit text).
  return !error.killed && !error.signal && error.code !== 'ABORT_ERR'
    && (error.code === 'EINTR'
      || /^(?:error|fatal):[^\n]*: Interrupted system call\r?$/m.test(String(error.stderr || '')));
}

function replayableIndexRead(args) {
  // A fixed tree replaces the index atomically; it cannot replay a commit or
  // change working files. Do not generalize to read-tree -u/-m, mutable refs,
  // cherry-pick, hooks, or streamed/append output.
  const oid=value=>typeof value==='string'&&/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(value);
  return args[0]==='read-tree' && (
    (args.length===2&&(oid(args[1])||args[1]==='--empty'))
    || (args.length===3&&args[1]==='--reset'&&oid(args[2])));
}

function classifyGitIoFailure(wrapped, error) {
  if (!interruptedGitIo(error)) return;
  wrapped.gitExitCode=error.code;
  wrapped.code='EINTR';
  wrapped.stage='git-io';
}

function treeEntries(output) {
  return new Map(splitZero(output).flatMap(entry => {
    const separator = entry.indexOf('\t');
    if (separator < 0) return [];
    const [mode, type, oid, bytes] = entry.slice(0, separator).trim().split(/\s+/);
    return [[entry.slice(separator + 1), {mode, type, oid, bytes: Number(bytes)}]];
  }));
}

function matchesBlob(entry, content) {
  if (entry?.mode === '160000') return content?.toString() === entry.oid;
  if (!entry || entry.type !== 'blob' || !content) return false;
  // Compare exactly the same raw bytes as git show, without a subprocess for
  // each file. Respect the repository's SHA-1 or SHA-256 object format.
  return createHash(entry.oid.length === 64 ? 'sha256' : 'sha1')
    .update(`blob ${content.length}\0`).update(content).digest('hex') === entry.oid;
}

// Git can exit before consuming a large path list (bad repo, unsupported
// option, hook failure). Observe stdin errors independently so EPIPE cannot
// crash the host; the command's exit diagnostics remain the primary error.
export function writeGitInput(child, input) {
  return new Promise(resolve => {
    const hasPayload=input!=null&&input.length!==0;
    const settled=error=>resolve(hasPayload?error||null:null);
    const closed=()=>Object.assign(new Error('Git stdin 已关闭，实际输入未送达'),{code:'ERR_STREAM_DESTROYED'});
    if (!child.stdin) return settled(closed());
    child.stdin.once('error', settled);
    // execFile can finish and destroy this pipe before an empty end callback.
    // There is no unsent data in that case; actual path-list loss still fails.
    if(child.stdin.destroyed||child.stdin.writableEnded)return settled(closed());
    child.stdin.end(input, settled);
  });
}

export async function gitCommand(cwd, args, options = {}) {
  return withStableDirectory(cwd,()=>runGitCommand(cwd,args,options));
}
async function runGitCommand(cwd, args, options) {
  const observer = options.onTiming || null;
  const startedAt = observer ? Date.now() : 0;
  let failed = false;
  let attempts = 0;
  try {
    for (;;) {
      attempts++;
      try {
        const operation = execFileAsync("git", args, {
          cwd,
          windowsHide: true,
          maxBuffer: MAX_GIT_OUTPUT,
          encoding: options.encoding || "utf8",
          signal: options.signal,
          // Host recovery classifies Git diagnostics. Keep their language stable
          // across desktop/SSH locales without changing filenames or parent env.
          env: { ...process.env, ...(options.env || {}), LC_ALL: 'C', LANGUAGE: 'C' }
        });
        const inputResult = writeGitInput(operation.child, options.input);
        const result = await operation;
        const inputError = await inputResult;
        if (inputError) throw inputError;
        return result.stdout;
      } catch (error) {
        if (!interruptedGitIo(error) || !replayableIndexRead(args) || attempts>=3) throw error;
        // Keep the directory lease across retries. Git owns index.lock and
        // releases it on exit; never remove another writer's lock to retry.
        await pause(50*attempts,undefined,{signal:options.signal});
      }
    }
  } catch (error) {
    failed = true;
    const stderr = diagnosticText(error.stderr);
    const stdout = diagnosticText(error.stdout);
    const exit = error.code !== undefined ? `exit=${error.code}` : error.signal ? `signal=${error.signal}` : 'exit=unknown';
    const diagnostics = [
      stderr ? `stderr: ${stderr}` : '',
      stdout ? `stdout: ${stdout}` : '',
      error.message ? `process: ${error.message}` : ''
    ].filter(Boolean);
    const detail = diagnostics.length ? diagnostics.join('\n') : `Git 进程未返回诊断文本（cwd=${cwd}; args=${JSON.stringify(args)}）`;
    const wrapped = new Error(`git ${args[0] || '(unknown)'} 失败（cwd=${cwd}; args=${JSON.stringify(args)}; ${exit}）：\n${detail}`);
    wrapped.cause = error;
    for (const key of ['code', 'signal', 'killed', 'cmd']) {
      if (error[key] !== undefined) wrapped[key] = error[key];
    }
    classifyGitIoFailure(wrapped,error);
    if(/ENOSPC|no space left on device|设备上没有空间/i.test(`${error.stderr||''}\n${error.message||''}`)){
      wrapped.gitExitCode=error.code;wrapped.code='ENOSPC';wrapped.stage='workspace-checkout';
    }
    classifyGitSpawnFailure(wrapped,error,cwd);
    wrapped.cwd = cwd;
    wrapped.args = args.map((item) => String(item));
    wrapped.attempts = attempts;
    throw wrapped;
  } finally {
    if (observer) {
      try {
        observer({ command: String(args[0] || "unknown"), args: args.map((item) => String(item)), durationMs: Date.now() - startedAt, failed, attempts });
      } catch {
        // Diagnostic observers must never change the outcome of a Git operation.
      }
    }
  }
}

// Binary diffs can be much larger than the text-oriented Git command buffer.
// Stream them to the caller's patch file so a large PDF/image cannot abort the
// process at execFile's maxBuffer boundary.
export async function gitCommandToFile(cwd, args, targetPath, options = {}) {
  return withStableDirectory(cwd,()=>runGitCommandToFile(cwd,args,targetPath,options));
}
async function runGitCommandToFile(cwd, args, targetPath, options) {
  const observer = options.onTiming || null;
  const startedAt = observer ? Date.now() : 0;
  let failed = false;
  let child;
  try {
    child = spawn("git", args, {
      cwd,
      windowsHide: true,
      env: { ...process.env, ...(options.env || {}), LC_ALL: 'C', LANGUAGE: 'C' }
    });
    const output = createWriteStream(targetPath, { flags: options.append ? 'a' : 'w' });
    const stderrChunks = [];
    let stderrBytes = 0;
    child.stderr?.on('data', chunk => {
      const remaining = 1024 * 1024 - stderrBytes;
      if (remaining <= 0) return;
      const retained = Buffer.from(chunk).subarray(0, remaining);
      stderrChunks.push(retained);
      stderrBytes += retained.length;
    });
    const inputResult = writeGitInput(child, options.input);
    if (child.stdout) {
      output.once('error', () => child.kill());
      child.stdout.pipe(output);
    } else output.end();
    const result = await new Promise((resolve, reject) => {
      let spawnError = null;
      child.once('error', error => { spawnError = error; });
      child.once('close', (code, signal) => resolve({ code, signal, spawnError }));
    });
    await finished(output);
    if (result.spawnError || result.code !== 0 || result.signal) {
      const error = result.spawnError || Object.assign(new Error(`git exited with code ${result.code ?? 'unknown'}`), {
        code: result.code, signal: result.signal,
        stderr: Buffer.concat(stderrChunks)
      });
      throw error;
    }
    const inputError = await inputResult;
    if (inputError) throw inputError;
    return { bytes: (await lstat(targetPath)).size };
  } catch (error) {
    failed = true;
    const stderr = diagnosticText(error.stderr);
    const stdout = diagnosticText(error.stdout);
    const exit = error.code !== undefined ? `exit=${error.code}` : error.signal ? `signal=${error.signal}` : 'exit=unknown';
    const diagnostics = [
      stderr ? `stderr: ${stderr}` : '',
      stdout ? `stdout: ${stdout}` : '',
      error.message ? `process: ${error.message}` : ''
    ].filter(Boolean);
    const detail = diagnostics.length ? diagnostics.join('\n') : `Git 进程未返回诊断文本（cwd=${cwd}; args=${JSON.stringify(args)}）`;
    const wrapped = new Error(`git ${args[0] || '(unknown)'} 失败（cwd=${cwd}; args=${JSON.stringify(args)}; ${exit}）：\n${detail}`);
    wrapped.cause = error;
    for (const key of ['code', 'signal', 'killed', 'cmd']) {
      if (error[key] !== undefined) wrapped[key] = error[key];
    }
    classifyGitIoFailure(wrapped,error);
    classifyGitSpawnFailure(wrapped,error,cwd);
    wrapped.cwd = cwd;
    wrapped.args = args.map((item) => String(item));
    throw wrapped;
  } finally {
    if (observer) {
      try { observer({ command: String(args[0] || "unknown"), args: args.map((item) => String(item)), durationMs: Date.now() - startedAt, failed }); } catch {}
    }
  }
}

function splitZero(value) {
  return String(value || "").split("\0").map(slash).filter(Boolean);
}

function pathListInput(paths) {
  const values = [...paths].map(value => String(value));
  return values.length ? Buffer.from(`${values.join("\0")}\0`) : Buffer.alloc(0);
}

function literalPathListInput(paths) {
  return pathListInput([...paths].map(file => `:(top,literal)${file}`));
}

function pathspecBatches(paths, maxBytes = 64 * 1024) {
  const batches = [[]];
  let bytes = 0;
  for (const file of paths) {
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

function pathspecFileArgs(args) {
  return [...args, "--pathspec-from-file=-", "--pathspec-file-nul"];
}

// Restore changed paths from the raw object delta, with exact index records.
// A pathspec reset re-matches every path while traversing the full tree; a large
// delivery can spend minutes there even though no worktree refresh is needed.
export async function restoreIndexPaths(git,cwd,current,baseline,files,env,options={}){
  const wanted=new Set(files),records=[];
  const raw=splitZero(await git(cwd,['diff-tree','--no-commit-id','--raw','--no-abbrev','--no-renames','-r','-z',current,baseline,'--'],{...options,env}));
  for(let i=0;i<raw.length;i+=2){
    const metadata=raw[i].split(' '),file=raw[i+1];
    if(!wanted.delete(file))continue;
    if(metadata.length!==5||!/^:[0-7]{6}$/.test(metadata[0])||!/^([0-9a-f]{40}|[0-9a-f]{64})$/.test(metadata[3]))throw Error('Invalid raw Git index delta');
    records.push({file,mode:metadata[1],oid:metadata[3]});
  }
  if(wanted.size)throw Error('Cannot restore unchanged paths from a delivery delta');
  if(!records.length)return;
  const removals=records.map(({file,oid})=>`0 ${'0'.repeat(oid.length)}\t${file}`);
  const additions=records.filter(entry=>entry.mode!=='000000').map(({file,mode,oid})=>`${mode} ${oid}\t${file}`);
  await git(cwd,['update-index','-z','--index-info'],{...options,env,input:pathListInput([...removals,...additions])});
}

async function writeDeliveryTree(git, cwd, files, entries, env) {
  await git(cwd, ['read-tree', '--empty'], { env });
  const records = files.flatMap(file => {
    const entry = entries.get(file);
    return entry ? [`${entry.mode} ${entry.oid}\t${file}`] : [];
  });
  if (records.length) await git(cwd, ['update-index', '-z', '--index-info'],
    { env, input: pathListInput(records) });
  return String(await git(cwd, ['write-tree'], { env })).trim();
}

// A frozen delivery without a checker needs Git objects, not another full
// checkout. Native three-way index merging resolves unchanged/disjoint paths;
// an unmerged entry still needs the normal workspace and conflict resolver.
async function mergeDeliveryObjects(git, projectRoot, current, baseCommit, commit) {
  const delta=splitZero(await git(projectRoot,['diff','--no-renames','--name-only','-z',baseCommit,commit,'--']));
  const included=await productChanges(projectRoot,delta,{git,ref:commit,projectRoot});
  if(included.length!==delta.length)return '';
  const indexPath=path.join(current.runDir,`merge-${randomUUID()}.index`);
  const env={GIT_INDEX_FILE:indexPath};
  try {
    await git(projectRoot,['read-tree','-i','-m','--aggressive',baseCommit,current.snapshotCommit,commit],{env});
    if(String(await git(projectRoot,['ls-files','--unmerged','-z'],{env})))return '';
    return String(await git(projectRoot,['write-tree'],{env})).trim();
  } finally {
    await rm(indexPath,{force:true});await rm(`${indexPath}.lock`,{force:true});
  }
}

function safeSegment(value) {
  return String(value || "run").replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "run";
}

async function localProductInventory(projectRoot,git){
  const commit=await git(projectRoot,['rev-parse','--verify','--quiet',localProductsRef(projectRoot)])
    .then(value=>String(value).trim()).catch(error=>{if(error.code===1)return '';throw error;});
  if(!commit)return {commit:'',paths:[]};
  const value=JSON.parse(await git(projectRoot,['show',`${commit}:paths.json`]));
  if(value.schema!==1||!Array.isArray(value.paths)||value.paths.some(file=>typeof file!=='string'||!file
    ||path.isAbsolute(file)||file.includes('\\')||file.includes('\0')||file.split('/').some(part=>!part||part==='.'||part==='..')))
    throw Object.assign(new Error('本地产物交接清单无效，保留原文件与候选'),{code:'LOCAL_PRODUCT_INVENTORY_INVALID'});
  const gitlinks=new Map(Object.entries(value.gitlinks||{}));
  const oidPattern=/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
  for(const [file,entry] of gitlinks)if(!value.paths.includes(file)||entry?.mode!=='160000'
    ||!oidPattern.test(entry.oid)||(entry.checkoutOid&&!oidPattern.test(entry.checkoutOid)))
    throw Object.assign(new Error('本地产物子仓库引用无效，保留原文件与候选'),{code:'LOCAL_PRODUCT_INVENTORY_INVALID'});
  return {commit,paths:value.paths,gitlinks};
}

async function snapshotPaths(projectRoot, onTiming = null, signal) {
  // These paths are unconditionally nonproducts at productChanges as well.
  // Prune them before Git stats tracked files, rather than after the scan.
  // Each call still inventories live state; no frozen snapshot is reused.
  const scopes=['.',REVIEW_INPUT_EXCLUDE,BRANCH_RESERVE_EXCLUDE,MACHINE_LOCAL_EXCLUDE,...SKILL_RUNTIME_EXCLUDES,...EPHEMERAL_DIRECTORY_EXCLUDES,...RUNTIME_COMPILER_CACHE_EXCLUDES,...RUNTIME_BROWSER_PROFILE_EXCLUDES,...codexTemporaryExcludes(projectRoot)];
  // These inventories consume live Git state but never mutate its index.
  // Join the entire read wave, including failures, before its caller proceeds
  // to snapshot mutations or cleanup. Do not serialize independent scans.
  const inventories=await Promise.allSettled([
    gitCommand(projectRoot,["diff-index","--no-renames","--name-only","-z","HEAD","--",...scopes],{signal,onTiming,env:{GIT_OPTIONAL_LOCKS:"0"}}),
    gitCommand(projectRoot,["ls-files","--others","--exclude-standard","-z","--",...scopes],{signal,onTiming,env:{GIT_OPTIONAL_LOCKS:"0"}}),
    gitCommand(projectRoot,ignoredInventoryArgs(),{signal,onTiming,env:{GIT_OPTIONAL_LOCKS:"0"}}),
    localProductInventory(projectRoot,(cwd,args,options)=>gitCommand(cwd,args,{...options,signal,onTiming,env:{...options?.env,GIT_OPTIONAL_LOCKS:"0"}}))
  ]);
  const failure=inventories.find(row=>row.status==='rejected');if(failure)throw failure.reason;
  const [trackedRaw,untrackedRaw,ignoredRaw,published]=inventories.map(row=>row.value);
  const tracked=splitZero(trackedRaw),untracked=splitZero(untrackedRaw),ignored=splitZero(ignoredRaw).filter(isPersistentIgnored);
  // Only previously delivered local products belong in a new root snapshot.
  // Do not turn unrelated ignored source data into implicit task inputs.
  const present=[];
  for(const file of await productChanges(projectRoot,published.paths,{signal})){
    signal?.throwIfAborted();
    try {const info=await lstat(path.join(projectRoot,file));if(info.isFile()||info.isSymbolicLink()||(info.isDirectory()&&published.gitlinks?.has(file)))present.push(file);}
    catch(error){if(error.code!=='ENOENT')throw error;}
  }
  return [...new Set(await productChanges(projectRoot,[...tracked, ...untracked, ...ignored, ...present],{signal}))];
}

async function ignoredMavenSnapshotPaths(cwd,files,git){
  const modules=new Map();
  const outputs=new Map();
  for(const file of files){
    const target=/^(.*\/)?target\/.+$/.exec(file);
    if(!target)continue;
    const module=target[1]||'';
    if(!modules.has(module))modules.set(module,[]);
    modules.get(module).push(file);
  }
  if(!modules.size)return new Set();
  const canonical=await fs.realpath(cwd);
  // A name alone is not enough: require a Maven module and require both its
  // output directory and the exact file to be ignored by the live repository.
  // Use the live index so intentionally tracked artifacts stay eligible.
  for(const [module,paths] of modules){
    const target=path.join(canonical,module,'target');
    const directory=await fs.realpath(target).catch(error=>{
      if(error.code==='ENOENT'||error.code==='ENOTDIR'||error.code==='ELOOP')return '';
      throw error;
    });
    if(directory!==target)continue;
    const pom=await lstat(path.join(cwd,module,'pom.xml')).catch(error=>{
      if(error.code==='ENOENT'||error.code==='ENOTDIR')return null;
      throw error;
    });
    if(pom?.isFile())outputs.set(`${module}target/`,paths);
  }
  if(!outputs.size)return new Set();
  // Git treats a directory with any tracked descendant as tracked. Check the
  // directory rule independently. Let Git enumerate only ignored, untracked
  // leaves in these exact directories, without following symlinks or gitlinks.
  const directories=splitZero(await git(cwd,['check-ignore','--no-index','--stdin','-z'],
    {input:pathListInput([...outputs.keys()])}).catch(error=>{if(error.code===1)return '';throw error;}));
  const candidates=new Set(directories.flatMap(directory=>outputs.get(directory)||[]));
  const excluded=new Set();
  for(const batch of pathspecBatches(directories)){
    const leaves=splitZero(await git(cwd,['ls-files','--others','--ignored','--exclude-standard','-z','--',
      ...batch.map(directory=>`:(top,literal)${directory}`)]));
    for(const file of leaves)if(candidates.has(file))excluded.add(file);
  }
  return excluded;
}

const productCaches=['node_modules','.venv','venv','__pycache__','.pytest_cache','.mypy_cache','.ruff_cache','.cache'];
const privateNames=['.env*','auth.json','credentials*','id_rsa*','id_ed25519*','*.pem','*.key','*.p12','*.pfx',
  'api-connections.json','model-agents.json','model-agent-history.json','knowledge-config.json','web-search-config.json'];
const privateProductName=new RegExp(`^(?:${privateNames.map(name=>name.replace(/[.+?^${}()|[\]\\]/g,'\\$&').replaceAll('*','.*')).join('|')})$`);
async function ignoredWorkerProducts(cwd,git,{overlays=[],parents=[],projectRoot=cwd,signal}={}){
  signal?.throwIfAborted();
  const declaration=await registerReviewInputs(cwd,{action:'list'});
  const inherited=new Set(parents.flatMap(receipt=>receipt.paths||[]));
  const overlaySet=new Set(overlays);
  const exclusions=[...declaration.paths.filter(file=>!inherited.has(file)),
    REVIEW_INPUT_STORAGE,BRANCH_RESERVE,'.task-tree-diagnostics','.task-tree-dialogue-backups','.task-tree-maintenance',
    '.task-tree-runs/delivery-inventories',
    'model-agents','knowledge-indices','knowledge-index.json','subtrees'];
  const excluded=[...exclusions,...codexTemporaryPaths(projectRoot)].map(file=>file.replace(/\/+$/,''));
  const omitted=(file,directory=false)=>excluded.some(root=>file===root||file.startsWith(root+'/'))
    ||file.split('/').some(name=>productCaches.includes(name)||privateProductName.test(name))
    ||!projectChanges([file+(directory?'/':'')]).length;
  // Exclusion pathspecs still make Git visit every ignored cache descendant.
  // Collapse whole ignored directories first, without pathspecs. All children
  // of such a directory are ignored by Git; expand only authored directories,
  // pruning host resources before readdir and never following symlinks.
  const discovered=[];
  async function collect(file,directory){
    signal?.throwIfAborted();
    if(omitted(file,directory))return;
    if(!directory){if(!overlaySet.has(file))discovered.push(file);return;}
    const absolute=path.join(cwd,file);
    const info=await lstat(absolute).catch(error=>{if(error.code==='ENOENT')return null;throw error;});
    if(!info)return;
    if(!info.isDirectory()||info.isSymbolicLink()){if(!overlaySet.has(file))discovered.push(file);return;}
    // Preserve Git's nested-repository boundary for the existing handoff and
    // storage logic, rather than turning its contents into ordinary files.
    if(await lstat(path.join(absolute,'.git')).catch(error=>{if(error.code==='ENOENT')return null;throw error;})){
      if(!overlaySet.has(file+'/'))discovered.push(file+'/');return;
    }
    if(await isPythonEnvironmentDirectory(absolute))return;
    const entries=await readdir(absolute,{withFileTypes:true}).catch(error=>{if(error.code==='ENOENT')return [];throw error;});
    for(const entry of entries)await collect(file+'/'+entry.name,entry.isDirectory());
  }
  for(const entry of splitZero(await git(cwd,
    ['ls-files','--others','--ignored','--exclude-standard','--directory','-z'],{signal}))){
    await collect(entry.replace(/\/$/,''),entry.endsWith('/'));
  }
  const generatedArtifact=mavenArtifactClassifier(cwd),authored=[];
  for(const file of discovered)if(!await generatedArtifact(file))authored.push(file);
  // A directory registration owns the captured inventory, not every future
  // child. New authored outputs beneath inherited input folders are products.
  return productChanges(cwd,authored,{projectRoot,inputProducts:new Set(authored),signal});
}

// Fixed identity for every snapshot commit: identical content must produce an
// identical commit id so its checkout template can be reused verbatim.
// Retention for checkout templates. A template is a full tree on disk, so the
// bounds are expressed in both count and bytes; the byte budget is what stops
// a large repository from hoarding several copies of itself.
// A template is a full byte copy of the project, so keeping several of them
// is the largest runtime disk cost. One newest template is enough to serve
// every worker of the current commit; content changes rebuild it from the
// previous one by copy-on-write, and the byte budget is a hard ceiling.
const TEMPLATE_MIN_KEEP=1;
const TEMPLATE_MAX_AGE_MS=2*86400000;
const TEMPLATE_MAX_BYTES=6*1024**3;

const SNAPSHOT_COMMIT_DATES={GIT_AUTHOR_DATE:'2000-01-01T00:00:00+0000',GIT_COMMITTER_DATE:'2000-01-01T00:00:00+0000'};

async function addProjectChanges(git, cwd, paths, env, gitlinks = new Map()) {
  // These exact paths have already passed the product inventory. Private Git
  // checkpoints must carry ignored outputs too; never stage the user's index
  // or change their .gitignore/public branch to make artifacts transferable.
  const ordinary=[],unpopulated=[];
  for(const file of paths){
    if(gitlinks.has(file)){
      const info=await lstat(path.join(cwd,file)).catch(error=>{if(error.code==='ENOENT')return null;throw error;});
      const metadata=await lstat(path.join(cwd,file,'.git')).catch(error=>{if(error.code==='ENOENT'||error.code==='ENOTDIR')return null;throw error;});
      if(info?.isDirectory()){
        const entry=gitlinks.get(file);
        // The superproject's intended pointer and an initialized checkout's
        // current HEAD are distinct, just as in native Git. Preserve the
        // accepted pointer until the checkout actually moves again.
        const observed=metadata?String(await git(path.join(cwd,file),['rev-parse','--verify','HEAD'])).trim():'';
        if(!metadata||observed===entry.checkoutOid){unpopulated.push(file);continue;}
      }
    }
    ordinary.push(file);
  }
  if(ordinary.length)await stageExactPaths(git,cwd,ordinary,env);
  if(unpopulated.length)await git(cwd,['update-index','-z','--index-info'],{env,
    input:unpopulated.map(file=>`160000 ${gitlinks.get(file).oid}\t${file}\0`).join('')});
}

export function createGitWorkspaceManager({ projectRoot, tempRoot } = {}) {
  if (!projectRoot) throw new Error("projectRoot is required");
  const rootKey = createHash("sha256").update(path.resolve(projectRoot).toLowerCase()).digest("hex").slice(0, 12);
  let storageRoot=projectRoot,reserveDir = path.join(storageRoot, BRANCH_RESERVE);
  // Failed/stopped runs often never reach cleanup. Their original workspace
  // must already be durable, not merely scheduled for a later temp-dir backup.
  let baseDir = tempRoot ? path.join(tempRoot, "llm-task-tree-worktrees", rootKey)
    : path.join(reserveDir, '工作区');
  // Unlike disposable Git worktrees, input receipts are persisted in run JSON
  // and must remain valid across reboot or operating-system temporary cleanup.
  const reviewInputDir=path.join(projectRoot,REVIEW_INPUT_STORAGE);
  let contextDir = path.join(baseDir, "contexts");
  // One materialized tree per snapshot commit; workers clone it with the
  // filesystem's copy-on-write instead of re-running a per-file checkout.
  // One durable private index per base commit; Git re-validates it itself.
  const snapshotIndexPath=baseCommit=>path.join(baseDir,'.task-tree-snapshot-index',`${baseCommit}.index`);
  const checkoutTemplateRoot=()=>path.join(baseDir,'.task-tree-checkout-templates');
  const legacyContextDir = path.join(os.tmpdir(), 'llm-task-tree-worktrees', rootKey, 'contexts');
  const managedStorageRoots = () => [...new Set([baseDir,path.join(reserveDir,'工作区'),path.join(reserveDir,'归档'),path.join(os.tmpdir(),'llm-task-tree-worktrees')].map(file=>path.resolve(file)))];
  let contextLockDir = path.join(baseDir, "context-locks");
  let storageReady;
  const checkoutSizes=new Map(),reflinkCache=new Map();
  // Reuse only a private index: Git retains its native stat/racy-file checks.
  const snapshotKey=path.resolve(projectRoot);
  let snapshotIndexState=projectSnapshotIndexes.get(snapshotKey);
  if(!snapshotIndexState){snapshotIndexState={};projectSnapshotIndexes.set(snapshotKey,snapshotIndexState);}
  // A repair candidate is an execution root, not a storage owner. Keep its
  // children beside other retained workspaces so refreshing the parent cannot
  // move them. Verify repository identity before using the containing reserve.
  async function ensureStorage(){
    if(!storageReady)storageReady=(async()=>{
      const absolute=path.resolve(projectRoot),marker=`${path.sep}${BRANCH_RESERVE.split('/').join(path.sep)}${path.sep}`;
      const offset=absolute.indexOf(marker);
      const common=async root=>fs.realpath(path.resolve(root,String(await gitCommand(root,['rev-parse','--git-common-dir'])).trim()));
      let owner;
      if(offset>=0)owner=absolute.slice(0,offset)||path.parse(absolute).root;
      else if(absolute.includes(`${path.sep}llm-task-tree-worktrees${path.sep}`)){
        const rows=String(await gitCommand(projectRoot,['worktree','list','--porcelain','-z'])).split('\0');
        owner=rows.find(row=>row.startsWith('worktree '))?.slice(9);
        if(!owner||await fs.realpath(owner)===await fs.realpath(projectRoot))return;
        const temp=os.tmpdir(),realTemp=await fs.realpath(temp);
        if(absolute.startsWith(temp+path.sep)&&owner.startsWith(realTemp+path.sep))owner=path.join(temp,path.relative(realTemp,owner));
      }else return;
      if(await common(owner)!==await common(projectRoot))throw Object.assign(new Error('候选工作区与备用区的 Git 仓库不一致，拒绝混用存储'),{code:'WORKSPACE_STORAGE_OWNER_MISMATCH'});
      storageRoot=owner;reserveDir=path.join(owner,BRANCH_RESERVE);
      if(!tempRoot)baseDir=path.join(reserveDir,'工作区',`scope-${rootKey}`);
      contextDir=path.join(baseDir,'contexts');contextLockDir=path.join(baseDir,'context-locks');
    })().catch(error=>{storageReady=null;throw error;});
    return storageReady;
  }
  async function repairMovedWorkspace(absolute,sourcePath){
    const marker=path.sep+'备用'+path.sep+'IDE分支'+path.sep,offset=sourcePath.indexOf(marker);
    if(offset<0||path.join(storageRoot,sourcePath.slice(offset+1))!==absolute)throw Object.assign(new Error('搬家工作区相对位置不一致'),{code:'WORKSPACE_RECOVERY_PATH_INVALID'});
    const oldRoot=sourcePath.slice(0,offset),oldCanonical=path.join(await fs.realpath(path.dirname(oldRoot)),path.basename(oldRoot));
    const gitFile=path.join(absolute,'.git'),s=await lstat(gitFile);
    if(!s.isFile()||s.isSymbolicLink())throw Object.assign(new Error('搬家工作区Git入口不是普通文件'),{code:'WORKSPACE_RECOVERY_PATH_INVALID'});
    const target=(await readFile(gitFile,'utf8')).trim().replace(/^gitdir: /,'');
    const repository=await fs.realpath(path.resolve(projectRoot,String(await git(projectRoot,['rev-parse','--git-common-dir'])).trim()));
    if(!target.startsWith(repository+path.sep)){
      const prefix=[oldRoot,oldCanonical].map(base=>path.join(base,'.git','worktrees')+path.sep).find(base=>target.startsWith(base));
      const name=prefix&&target.slice(prefix.length);
      if(!name||path.basename(name)!==name)throw Object.assign(new Error('无法核对原Git管理目录'),{code:'WORKSPACE_STORAGE_OWNER_MISMATCH'});
      const backlink=(await readFile(path.join(repository,'worktrees',name,'gitdir'),'utf8')).trim();
      if(![sourcePath,path.join(oldCanonical,path.relative(oldRoot,sourcePath))].some(file=>backlink===path.join(file,'.git')))
        throw Object.assign(new Error('原Git双向路径不匹配，拒绝修复'),{code:'WORKSPACE_STORAGE_OWNER_MISMATCH'});
      await git(projectRoot,['worktree','repair',absolute]);
    }
  }
  async function acquireCheckoutEntries(commit){
    let entry=checkoutSizes.get(commit);
    if(!entry){
      entry={refs:0};
      // Publish the in-flight read before awaiting it. A checkout wave shares
      // one parsed inventory; the last owner drops it, including on failure.
      entry.promise=gitCommand(projectRoot,['ls-tree','-rlz',commit]).then(output=>String(output).split('\0').filter(Boolean).map(row=>{
        const split=row.indexOf('\t'),[mode,type,oid,bytes]=row.slice(0,split).trim().split(/\s+/);
        return {file:row.slice(split+1),mode,type,oid,size:Number(bytes)||0};
      }));
      checkoutSizes.set(commit,entry);
    }
    entry.refs++;let released=false;
    const release=()=>{
      if(released)return;released=true;
      if(--entry.refs===0&&checkoutSizes.get(commit)===entry)checkoutSizes.delete(commit);
    };
    try{return {entries:await entry.promise,release};}
    catch(error){release();throw error;}
  }
  async function reserveCheckoutSpace(args,plan,entries){
    const [info,storageInfo]=await Promise.all([fs.statfs(storageRoot),fs.stat(storageRoot)]);
    const block=Number(info.bsize),available=Number(info.bavail)*block;
    // Checkout data, directory entries and the new private index consume disk
    // even though Git objects are shared. Reserve before registering and hold
    // until checkout finishes; parallel admission must not promise the same
    // remaining capacity to several workers.
    const required=4*1024*1024+entries.reduce((sum,row)=>sum+(plan.shared.has(row.file)?0:Math.ceil(row.size/block)*block)+2*block,0);
    const key=storageInfo.dev,reserved=checkoutReservations.get(key)||{bytes:0,inodes:0},inodes=entries.length+32;
    if(available-reserved.bytes<required||(Number.isFinite(info.ffree)&&info.ffree-reserved.inodes<inodes))throw Object.assign(
      new Error(`工作区创建前磁盘空间不足：可用 ${available-reserved.bytes} 字节，本次检出至少预留 ${required} 字节；已有候选保留，释放空间后可复用续接。`),
      {code:'ENOSPC',stage:'workspace-checkout',availableBytes:available-reserved.bytes,requiredBytes:required,workspacePath:args.at(-2)});
    reserved.bytes+=required;reserved.inodes+=inodes;checkoutReservations.set(key,reserved);
    return ()=>{reserved.bytes-=required;reserved.inodes-=inodes;if(!reserved.bytes)checkoutReservations.delete(key);};
  }
  const activeContextLocks = new Map();
  const reviewInputOverlays = new Map();
  const reviewInputParents = new Map();
  const reviewInputProducts = new Map();
  const reviewInputWriters = new Map();
  let gitTimingObserver = null;
  let bootstrap = null;
  function phaseTiming(phase,workspacePath,startedAt,failed=false,inclusive=true) {
    const endedAt=Date.now();
    try {gitTimingObserver?.({kind:'workspace-phase',phase,workspacePath,startedAt,endedAt,
      durationMs:endedAt-startedAt,failed,inclusive,args:[]});}catch{}
  }
  async function measurePhase(phase,workspacePath,operation) {
    const startedAt=Date.now();let failed=false;
    try{return await operation();}catch(error){failed=true;throw error;}
    finally{phaseTiming(phase,workspacePath,startedAt,failed);}
  }
  function queueWorktreeAdmin(operation,workspacePath=projectRoot) {
    const queuedAt=Date.now();
    return serializeWorktreeAdmin(storageRoot,()=>{
      phaseTiming('worktree-admin-wait',workspacePath,queuedAt,false,false);
      return operation();
    });
  }
  const activateWorkspace=(cwd,operation)=>withDirectoryReplacement(cwd,
    ()=>measurePhase('workspace-activation',cwd,operation),
    startedAt=>phaseTiming('workspace-reader-wait',cwd,startedAt,false,false));
  async function recoverInputState(workerPath) {
    if(reviewInputParents.has(workerPath)&&reviewInputOverlays.has(workerPath))return;
    let state;
    try {
      const file=path.join(workerPath,REVIEW_INPUT_STATE);
      if((await lstat(file)).isSymbolicLink())throw Object.assign(new Error('检查输入宿主状态不能是符号链接'),{code:'REVIEW_INPUT_SYMLINK'});
      state=JSON.parse(await readFile(file,'utf8'));
    }catch(error){if(error.code==='ENOENT')return;throw error;}
    if(state.schema!==1||!Array.isArray(state.parents)||!Array.isArray(state.overlayPaths))
      throw Object.assign(new Error('检查输入宿主状态格式错误'),{code:'REVIEW_INPUT_MANIFEST_INVALID'});
    reviewInputParents.set(workerPath,state.parents);
    reviewInputOverlays.set(workerPath,new Set(state.overlayPaths));
    reviewInputProducts.set(workerPath,new Set(state.productPaths||[]));
    reviewInputWriters.set(workerPath,state.writablePaths||[]);
  }
  async function authoredInputProducts(workerPath){
    const products=reviewInputProducts.get(workerPath)||new Set();
    for(const file of await changedWritableReviewInputs({candidatePath:workerPath,
      receipts:reviewInputParents.get(workerPath)||[],overlayPaths:[...(reviewInputOverlays.get(workerPath)||[])],
      writablePaths:reviewInputWriters.get(workerPath)||[]}))products.add(file);
    const parents=reviewInputParents.get(workerPath)||[];
    if(parents.some(receipt=>receipt.paths?.length))for(const file of await ignoredWorkerProducts(workerPath,git,
      {projectRoot,overlays:[...(reviewInputOverlays.get(workerPath)||[])],parents}))products.add(file);
    reviewInputProducts.set(workerPath,products);
    return products;
  }
  const git = async (cwd, args, options = {}) => {
    await ensureStorage();
    const command=(at,argv,extra={})=>gitCommand(at,argv,{...options,...extra,onTiming:gitTimingObserver});
    if(args[0]==='worktree'&&args[1]==='add'&&!args.includes('--no-checkout')){
      const target=args.at(-2),temporaryLock=!args.includes('--lock');
      let release,registered=false,failure,plan,inventory;
      try{
        inventory=await acquireCheckoutEntries(args.at(-1));
        options.signal?.throwIfAborted();
        plan=await measurePhase('worktree-clone-stage',target,async()=>prepareSharedCheckout({projectRoot,target,commit:args.at(-1),
          entries:inventory.entries,git:command,signal:options.signal,templateRoot:checkoutTemplateRoot()}));
        await queueWorktreeAdmin(async()=>{
          options.signal?.throwIfAborted();
          release=await measurePhase('checkout-space-check',target,()=>reserveCheckoutSpace(args,plan,inventory.entries));
          await measurePhase('worktree-registration',target,()=>command(cwd,[...args.slice(0,2),'--no-checkout',
            ...(temporaryLock?['--lock','--reason','task-tree-checkout']:[]),...args.slice(2)]));
          registered=true;
        },target);
        // Metadata is complete now; each checkout has its own index and HEAD.
        // A caller-owned lock remains intact; our temporary lock only protects
        // registration/materialization against worktree pruning.
        return await measurePhase('worktree-checkout',target,async()=>{
          await plan.install(command);
          // A template clone already materialized the exact tree; forcing Git
          // to rewrite 149k paths again was the second half of preparation.
          // The private index read-tree above is the authority for edits.
          const result=plan.template?'' : await command(target,['reset','--hard',args.at(-1)]);
          const sharing=await plan.receipt();
          try{gitTimingObserver?.({kind:'workspace-storage',workspacePath:target,args:[],...sharing});}catch{}
          return result;
        });
      }catch(error){failure=error;throw error;}
      finally{
        try{
          if(registered&&temporaryLock)await queueWorktreeAdmin(()=>command(cwd,['worktree','unlock',target],{signal:undefined}),target);
        }catch(error){if(failure)failure.unlockError=error.message;else throw error;}
        finally{try{release?.();await plan?.dispose();}finally{inventory?.release();}}
      }
    }
    const operation=()=>args[0]==='worktree'&&args[1]==='remove'
      ?createWorkspaceUsage(storageRoot).remove(args.at(-1),()=>command(cwd,args)):command(cwd,args);
    // Git scans shared worktree records before another add has necessarily
    // finished writing commondir. Serialize only registry mutations, not
    // snapshots, worker execution, candidate reviews, or independent commits.
    return args[0] === 'worktree' && ['add', 'remove', 'prune', 'move', 'lock', 'unlock', 'repair'].includes(args[1])
      ? queueWorktreeAdmin(operation,args[1]==='add'?args.at(-2):cwd) : operation();
  };
  const identity = {
    GIT_AUTHOR_NAME: 'Task Tree', GIT_AUTHOR_EMAIL: 'task-tree@local',
    GIT_COMMITTER_NAME: 'Task Tree', GIT_COMMITTER_EMAIL: 'task-tree@local'
  };

  async function ensureReserveDirectory(relative = '') {
    await ensureStorage();
    // Execution storage must remain inside its owning project, never a
    // same-named file or a user-created symlink.
    let directory = path.resolve(storageRoot);
    for (const segment of [...BRANCH_RESERVE.split('/'), ...relative.split('/').filter(Boolean)]) {
      directory = path.join(directory, segment);
      await mkdir(directory, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
      const info = await lstat(directory);
      if (!info.isDirectory() || info.isSymbolicLink()) throw Object.assign(new Error(`备用路径不是普通目录：${directory}`), { code: 'BRANCH_RESERVE_PATH_INVALID' });
    }
    await writeFile(path.join(reserveDir, '使用说明.md'),
      '# IDE 执行工作区\n\n工作区保存执行中、失败或停止的候选，供原任务继续使用。正常收尾会删除一次性工作区，不再生成完整归档。持久上下文按会话复用；失败候选不会自动合入主项目。\n',
      { flag: 'wx', mode: 0o600 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
    return directory;
  }

  async function discardWorkspace(sourcePath, { worktree = true } = {}) {
    return measurePhase('workspace-cleanup',sourcePath,async()=>{
    await ensureStorage();
    let info;
    try { info = await lstat(sourcePath); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
    const absolute = path.resolve(sourcePath);
    const managed = managedStorageRoots()
      .some(base => {
        const relative = path.relative(base, absolute);
        return relative && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
      });
    if (!managed || !info.isDirectory() || info.isSymbolicLink()) throw Object.assign(
      new Error(`拒绝清理非托管工作区：${sourcePath}`), { code: 'WORKSPACE_CLEANUP_PATH_INVALID', workspacePath: sourcePath });
    // One force permits dirty checkout cleanup but never overrides a lock.
    // Git must enforce this again at removal: another process can acquire a
    // reader lock after our preflight. Never fall back to recursive rm.
    if (worktree) {
      // A resumed Worker may now own a private clone. Automatic worktree
      // cleanup cannot delete its repository or repair its registry by force;
      // keep that original candidate available after successful publication.
      if(!await sharesRepository(sourcePath)){
        await assertRelatedClone(sourcePath);
        return {retained:true};
      }
      if((await workspaceLock(sourcePath))?.startsWith('task-tree-active '))throw Object.assign(
        new Error(`工作区正在执行或验收，不能清理：${sourcePath}`),{code:'WORKSPACE_IN_USE',workspacePath:sourcePath});
      await git(projectRoot, ['worktree', 'remove', '--force', sourcePath]);
    }
    else await rm(sourcePath, { recursive: true, force: true });
    });
  }

  function ensureRepository() {
    if (!bootstrap) bootstrap = (async () => {
      try { await git(projectRoot, ['rev-parse', '--git-dir']); }
      catch { await git(projectRoot, ['init', '-q']); }
      // Repository-local exclusion, not a product .gitignore change. Even
      // ordinary `git add .` must not stage backups or nested worktrees.
      await queueWorktreeAdmin(async () => {
        const excludePath = path.resolve(projectRoot, String(await git(projectRoot, ['rev-parse', '--git-path', 'info/exclude'])).trim());
        const info = await lstat(excludePath).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
        if (info && (!info.isFile() || info.isSymbolicLink())) throw new Error('Git 私有排除文件不是普通文件，拒绝覆盖');
        const existing = info ? await readFile(excludePath, 'utf8') : '';
        const rule = `/${BRANCH_RESERVE}/`;
        if (!existing.split(/\r?\n/).includes(rule)) {
          await mkdir(path.dirname(excludePath), { recursive: true });
          await appendFile(excludePath, `${existing.endsWith('\n') || !existing ? '' : '\n'}${rule}\n`, { mode: 0o600 });
        }
      });
      try { await git(projectRoot, ['rev-parse', '--verify', 'HEAD']); }
      catch {
        // Create only an empty anchor commit. Actual project content is captured
        // by the separate snapshot index; never stage or commit the user's index.
        const emptyTree = String(await git(projectRoot, ['hash-object', '-t', 'tree', '--stdin', '-w'])).trim();
        const commit = String(await git(projectRoot, ['commit-tree', emptyTree, '-m', 'Initialize parallel workspace'], { env: identity })).trim();
        await git(projectRoot, ['update-ref', 'HEAD', commit, '']);
      }
    })().catch(error => { bootstrap = null; throw error; });
    return bootstrap;
  }

  const runDir = (runId) => path.join(baseDir, safeSegment(runId));
  const contextPath = (contextKey) => path.join(contextDir, safeSegment(contextKey));
  const contextLockPath = (contextKey) => path.join(contextLockDir, `${safeSegment(contextKey)}.lock`);
  // One movable ref per checkout protects its latest saved product from GC.
  // References share Git objects; they do not duplicate a project directory.
  const checkpointRef = cwd => `refs/task-tree/workspaces/${createHash('sha256').update(path.resolve(cwd)).digest('hex')}`;
  const hasCommit = async (cwd,commit,options={}) => {
    try {await git(cwd,['cat-file','-e',`${commit}^{commit}`],options);return true;}
    catch(error){if(error.code===1||error.code===128)return false;throw error;}
  };
  async function importCommit(target,source,commit,{signal,preserveSource=false}={}) {
    // Linked worktrees (and objects imported earlier) need no transfer. A
    // private clone has a separate object database even when paths look related.
    if(await hasCommit(target,commit,{signal}))return;
    const ref=checkpointRef(source);
    try {
      signal?.throwIfAborted();
      // A workspace directory without a readable repository cannot receive
      // objects. Say so instead of surfacing Git's "not a git repository" as a
      // transfer failure; the caller rebuilds such a directory.
      const targetRepository=await isRepository(target,{signal});
      if(!targetRepository)throw Object.assign(new Error(`目标工作区不是可用的 Git 仓库，无法接收成果：${target}`),{
        code:'WORKSPACE_REPOSITORY_MISSING',stage:'git-object-transfer'
      });
      // commit-tree creates a dangling object. Pin it in its owning database
      // before transport so a failed fetch or process exit cannot lose it to GC.
      if(preserveSource)await git(source,['update-ref',ref,commit],{signal});
      try {await fetchCommit(target,source,commit,{signal});}
      catch(fetchError) {
        signal?.throwIfAborted();
        // A local transport may refuse a bare unadvertised object. Fetching the
        // pinned checkpoint ref transfers the same objects through a name the
        // source does advertise, without copying any working tree.
        await git(source,['update-ref',ref,commit],{signal});
        await fetchCommit(target,source,ref,{signal});
        fetchError.workedAround=true;
      }
      if(!await hasCommit(target,commit,{signal}))throw new Error('Git 对象传输后仍无法读取目标提交');
    } catch(cause) {
      const detail=String(cause.message||'').trim();
      throw Object.assign(new Error(`Git 成果对象交接失败（${detail}），原候选已保留：${source}`,{cause}),{
        code:cause.code==='WORKSPACE_REPOSITORY_MISSING'?cause.code:'GIT_OBJECT_TRANSFER_FAILED',
        stage:'git-object-transfer',commit,
        workspacePath:source,targetWorkspacePath:target,
        retainedWorkspaces:[{workspacePath:source,role:'original-candidate',commit,ref}]
      });
    }
  }
  // A local repository can be an object donor without any protocol handshake:
  // pack the commit's reachable objects on the source side, then index them in
  // the target's object database. No working tree, ref or index is touched.
  const fetchCommit=(target,source,revision,{signal}={})=>git(target,
    ['fetch','--no-tags','--no-write-fetch-head','--no-recurse-submodules','--',path.resolve(source),revision],{signal});
  // A directory may exist without a usable repository: an interrupted checkout
  // or a pruned worktree leaves files but no readable Git directory.
  async function isRepository(cwd,{signal}={}){
    try {
      const root=String(await git(cwd,['rev-parse','--git-dir'],{signal})).trim();
      return root.length>0;
    }catch(error){
      if(error.code===1||error.code===128||error.code==='ENOENT'||error.exitCode===128)return false;
      throw error;
    }
  }
  const pinCheckpoint = async (cwd,commit,{signal}={}) => {
    await importCommit(projectRoot,cwd,commit,{signal,preserveSource:true});
    await git(projectRoot,['update-ref',checkpointRef(cwd),commit],{signal});
    return {commit,ref:checkpointRef(cwd),workspacePath:cwd};
  };
  async function sharesRepository(cwd) {
    const common=async root=>fs.realpath(path.resolve(root,String(await git(root,['rev-parse','--git-common-dir'])).trim()));
    return await common(cwd)===await common(projectRoot);
  }
  async function assertRelatedClone(cwd) {
    const candidateHead=String(await git(cwd,['rev-parse','HEAD'])).trim();
    const commonWith=async commit=>{
      try {return !!String(await git(cwd,['merge-base',commit,candidateHead])).trim();}
      catch(error){if(error.code===1)return false;throw error;}
    };
    // A host-pinned private candidate can legitimately have independent history
    // (for example after recovery). Prove ownership against its exact path's
    // saved history before considering the current project branch. Merely
    // placing a foreign repo at this path or copying refs is not sufficient:
    // its existing HEAD must share that previously saved ancestry. Do not
    // import the anchor to manufacture evidence in a replacement repository.
    const anchor=String(await git(projectRoot,['rev-parse','--verify','--quiet',`${checkpointRef(cwd)}^{commit}`])
      .catch(error=>{if(error.code===1)return '';throw error;})).trim();
    if(anchor&&await hasCommit(cwd,anchor)&&await commonWith(anchor))return;
    const projectHead=String(await git(projectRoot,['rev-parse','HEAD'])).trim();
    // Shared history proves this is a clone of the project, rather than an
    // unrelated repository occupying a managed-looking path. Import only the
    // project's anchor history into the candidate; never reset its HEAD/files.
    await importCommit(cwd,projectRoot,projectHead);
    if(!await commonWith(projectHead))throw Object.assign(new Error('原工作区既不匹配路径检查点历史，也不匹配项目历史，保留原候选并拒绝替换'),{
      code:'WORKSPACE_STORAGE_OWNER_MISMATCH',workspacePath:cwd});
  }

  async function linkedEntriesFor(cwd) {
    const common=await fs.realpath(path.resolve(projectRoot,String(await git(projectRoot,['rev-parse','--git-common-dir'])).trim()));
    const directory=path.join(common,'worktrees');
    const entries=await readdir(directory,{withFileTypes:true}).catch(error=>{if(error.code==='ENOENT')return [];throw error;});
    const physical=async file=>path.join(await fs.realpath(path.dirname(file)),path.basename(file));
    const expected=await physical(path.join(cwd,'.git')),matches=[];
    for(const entry of entries){
      if(!entry.isDirectory()||entry.isSymbolicLink())continue;
      const target=path.join(directory,entry.name),backlink=path.join(target,'gitdir');
      const info=await lstat(backlink).catch(error=>{if(error.code==='ENOENT')return null;throw error;});
      if(!info?.isFile()||info.isSymbolicLink())continue;
      const file=String(await readFile(backlink,'utf8')).trim();
      if(path.isAbsolute(file)&&await physical(file).catch(error=>{if(error.code==='ENOENT')return '';throw error;})===expected)matches.push(target);
    }
    return matches;
  }

  async function recoverMissingGitEntry(cwd,{checkpointCommit}={}) {
    // An intact native registration already owns the exact HEAD and index.
    // Reconnect its backlink before requiring a separate checkpoint ref.
    const existing=await linkedEntriesFor(cwd);
    if(existing.length>1)throw Object.assign(new Error('原候选存在多份Git管理记录，保留现场且不切换暂存区'),{code:'WORKSPACE_STORAGE_OWNER_MISMATCH'});
    if(existing.length){
      const target=existing[0];
      await git(projectRoot,['--git-dir',target,'rev-parse','--verify','HEAD^{commit}']);
      const entry=path.join(cwd,'.git.'+randomUUID()+'.tmp');
      try{
        await writeFile(entry,'gitdir: '+target+'\n',{flag:'wx',mode:0o600});
        await fs.link(entry,path.join(cwd,'.git'));
      }finally{await rm(entry,{force:true});}
      return;
    }
    // Only the project's exact path-owned checkpoint authorizes reconstruction.
    // Create Git metadata without checking out a second copy of business files.
    // A project that is not a Git repository has no such checkpoint; that is an
    // ordinary answer here, not a crash, so the caller can report the absence.
    const commit=String(await git(projectRoot,['rev-parse','--verify','--quiet',`${checkpointRef(cwd)}^{commit}`]).catch(error=>{
      if(error.code===1||error.code===128)return '';throw error;
    })).trim();
    if(!commit)throw Object.assign(new Error('原候选缺少路径专属Git恢复点，保留现有文件'),{code:'WORKSPACE_CHECKPOINT_UNAVAILABLE',workspacePath:cwd});
    const stored=await createWorkspaceStorage({projectRoot:storageRoot,managedRoots:managedStorageRoots(),git}).read(cwd);
    if(stored&&![stored.productCommit,stored.storageCommit].includes(commit))throw Object.assign(new Error('冷存储与路径检查点不一致'),{code:'WORKSPACE_STORAGE_OWNER_MISMATCH'});
    if(checkpointCommit&&checkpointCommit!==commit){
      const trees=String(await git(projectRoot,['rev-parse',`${checkpointCommit}^{tree}`,`${stored?.productCommit||commit}^{tree}`])).trim().split('\n');
      if(trees.length!==2||trees[0]!==trees[1])throw Object.assign(new Error('指定恢复点与原候选路径内容不一致'),{code:'WORKSPACE_STORAGE_OWNER_MISMATCH'});
    }
    // A cold receipt preserves staging separately from the product checkpoint.
    // Reconnect metadata only; existing files may contain newer user edits.
    const headCommit=stored?.originalHead||commit,indexCommit=stored?.indexCommit||commit;
    const temporary=await fs.mkdtemp(path.join(path.dirname(cwd),'.entry-recovery-'));
    let published=false,added=false;
    try{
      await git(projectRoot,['worktree','add','--detach','--no-checkout','--lock','--reason','task-tree-entry-recovery',temporary,headCommit]);added=true;
      await git(temporary,['read-tree',indexCommit]);
      const target=path.resolve(temporary,String(await git(temporary,['rev-parse','--git-dir'])).trim());
      await writeFile(path.join(target,'task-tree-entry-recovery.json'),JSON.stringify({workspacePath:path.resolve(cwd),temporary,commit})+'\n',{flag:'wx',mode:0o600});
      // Exclusive publication refuses a concurrently created entry, including a
      // symlink. A real process exit after this point is repaired on next resume.
      await fs.link(path.join(temporary,'.git'),path.join(cwd,'.git'));published=true;
      await finishGitEntryRecovery(cwd,target);
    }finally{
      if(!published&&added){
        await git(projectRoot,['worktree','unlock',temporary]);
        await git(projectRoot,['worktree','remove','--force',temporary]);
      }
      if(!published)await rm(temporary,{recursive:true,force:true});
    }
  }

  async function finishGitEntryRecovery(cwd,target) {
    const marker=path.join(target,'task-tree-entry-recovery.json');
    const raw=await readFile(marker,'utf8').catch(error=>{if(error.code==='ENOENT')return '';throw error;});
    if(!raw)return;
    const record=JSON.parse(raw);
    if(record.workspacePath!==path.resolve(cwd)||path.dirname(record.temporary)!==path.dirname(cwd)
      ||!path.basename(record.temporary).startsWith('.entry-recovery-')||!await sharesRepository(cwd))
      throw Object.assign(new Error('Git入口恢复记录与原工作区不一致'),{code:'WORKSPACE_STORAGE_OWNER_MISMATCH'});
    // repair may otherwise choose an older registration for the same path and
    // silently replace staging published since an interruption.
    const existing=await linkedEntriesFor(cwd),physicalTarget=await fs.realpath(target);
    if((await Promise.all(existing.map(file=>fs.realpath(file)))).some(file=>file!==physicalTarget))
      throw Object.assign(new Error('出现竞争Git管理记录，保留当前索引且不切换'),{code:'WORKSPACE_STORAGE_OWNER_MISMATCH'});
    await git(projectRoot,['worktree','repair',cwd]);
    const back=String(await readFile(path.join(target,'gitdir'),'utf8')).trim();
    if(await fs.realpath(back)!==await fs.realpath(path.join(cwd,'.git')))
      throw Object.assign(new Error('Git入口双向连接未建立，保留恢复租约'),{code:'WORKSPACE_STORAGE_OWNER_MISMATCH'});
    await git(cwd,['rev-parse','--verify','HEAD^{commit}']);
    // The staging directory contains metadata only, never model products.
    const names=await readdir(record.temporary).catch(error=>{if(error.code==='ENOENT')return [];throw error;});
    if(names.every(name=>name==='.git'))await rm(record.temporary,{recursive:true,force:true});
    if(await workspaceLock(cwd)==='task-tree-entry-recovery')await git(projectRoot,['worktree','unlock',cwd]);
    await rm(marker);
  }

  async function recoverGitEntry(cwd,options) {
    const file=path.join(cwd,'.git'),entry=await lstat(file).catch(error=>{if(error.code==='ENOENT')return null;throw error;});
    if(!entry){await recoverMissingGitEntry(cwd,options);return;}
    if(!entry.isFile()||entry.isSymbolicLink())return;
    const raw=await readFile(file,'utf8'),match=/^gitdir: ([^\r\n]+)\r?\n?$/.exec(raw);
    if(!match)return; // Native Git reports malformed entries; never reinterpret them.
    const target=path.resolve(cwd,match[1]);
    if(await lstat(target).catch(error=>{if(error.code==='ENOENT')return null;throw error;}))return;
    const common=await fs.realpath(path.resolve(projectRoot,String(await git(projectRoot,['rev-parse','--git-common-dir'])).trim()));
    // Only a vanished record in this exact repository may be replaced. Foreign
    // pointers and symbolic links remain evidence, even with a path checkpoint.
    const parent=await fs.realpath(path.dirname(target)).catch(error=>{if(error.code==='ENOENT')return path.dirname(target);throw error;});
    if(parent!==path.join(common,'worktrees'))throw Object.assign(new Error('失效Git入口不属于当前项目'),{code:'WORKSPACE_STORAGE_OWNER_MISMATCH'});
    const retained=file+'.'+randomUUID()+'.retained';
    await rename(file,retained);
    try{await recoverMissingGitEntry(cwd,options);await rm(retained);}
    catch(error){
      try{await fs.link(retained,file);await rm(retained);}catch(restore){if(restore.code!=='EEXIST')error.restoreError=restore.message;}
      throw error;
    }
  }

  async function recoverUnbornWorkspace(cwd,{checkpointCommit}={}) {
    const metadata=path.join(cwd,'.git'),journal=path.join(metadata,'task-tree-head-recovery.json');
    const optionalFile=async file=>{
      const info=await lstat(file).catch(error=>{if(['ENOENT','ENOTDIR'].includes(error.code))return null;throw error;});
      if(!info)return null;
      if(!info.isFile()||info.isSymbolicLink())throw Object.assign(new Error('Git恢复记录不是普通文件'),{code:'WORKSPACE_RECOVERY_PATH_INVALID'});
      return readFile(file,'utf8');
    };
    const head=()=>git(cwd,['rev-parse','--verify','--quiet','HEAD^{commit}']).then(text=>String(text).trim()).catch(error=>{
      if(error.code===1)return '';throw error;
    });
    const metadataInfo=await lstat(metadata);
    if(metadataInfo.isSymbolicLink())throw Object.assign(new Error('候选Git入口不能是符号链接'),{code:'WORKSPACE_RECOVERY_PATH_INVALID'});
    if(metadataInfo.isFile()){
      if(await head()){
        const target=path.resolve(cwd,String(await git(cwd,['rev-parse','--git-dir'])).trim());
        await finishGitEntryRecovery(cwd,target);
        return;
      }
      throw Object.assign(new Error('原链接工作区缺少可读取的提交，保留候选'),{code:'WORKSPACE_CHECKPOINT_UNAVAILABLE',workspacePath:cwd});
    }
    if(!await optionalFile(journal)&&await head())return;
    const info=await lstat(metadata);
    if(!info.isDirectory()||info.isSymbolicLink())throw Object.assign(new Error('无法从未提交的Git入口恢复原候选'),{code:'WORKSPACE_RECOVERY_PATH_INVALID'});
    // Publish complete records with an exclusive hard link. Exiting between
    // open() and write() must never leave an empty authoritative lock/journal.
    const publishRecord=async(file,value)=>{
      const temporary=file+'.'+randomUUID()+'.tmp';
      try{await writeFile(temporary,JSON.stringify(value)+'\n',{flag:'wx',mode:0o600});await fs.link(temporary,file);}
      finally{await rm(temporary,{force:true});}
    };
    const lockPath=journal+'.lock';let lock=false;
    for(let attempt=0;attempt<2;attempt++){
      try{await publishRecord(lockPath,{pid:process.pid});lock=true;break;}
      catch(error){
        if(error.code!=='EEXIST')throw error;
        const previous=JSON.parse(await optionalFile(lockPath));
        if(!Number.isInteger(previous?.pid)||previous.pid<=0)throw Object.assign(new Error('候选Git恢复锁内容无效，保留元数据'),{code:'WORKSPACE_RECOVERY_PATH_INVALID'});
        if(await processIsAlive(previous.pid))throw Object.assign(new Error('候选Git状态正在恢复'),{code:'WORKSPACE_RECOVERY_BUSY'});
        await rm(lockPath);
      }
    }
    if(!lock)throw Object.assign(new Error('无法取得候选Git恢复锁'),{code:'WORKSPACE_RECOVERY_BUSY'});
    try{
      const indexIdentity=async()=>{
        const file=path.join(metadata,'index');
        const stat=await lstat(file).catch(error=>{if(error.code==='ENOENT')return null;throw error;});
        if(!stat)return null;
        if(!stat.isFile()||stat.isSymbolicLink())throw Object.assign(new Error('候选Git索引不是普通文件'),{code:'WORKSPACE_RECOVERY_PATH_INVALID'});
        return [stat.dev,stat.ino,stat.size,stat.mtimeMs,stat.ctimeMs,createHash('sha256').update(await readFile(file)).digest('hex')].join(':');
      };
      // A path-owned ref, not project HEAD or a caller's arbitrary commit,
      // identifies the original run. Re-read it while holding the lease.
      const commit=String(await git(projectRoot,['rev-parse','--verify','--quiet',`${checkpointRef(cwd)}^{commit}`]).catch(error=>{
        if(error.code===1)return '';throw error;
      })).trim();
      if(!commit)throw Object.assign(new Error('原候选缺少路径专属Git恢复点，保留文件且不借用主分支'),{code:'WORKSPACE_CHECKPOINT_UNAVAILABLE',workspacePath:cwd});
      if(checkpointCommit&&checkpointCommit!==commit)throw Object.assign(new Error('指定恢复点与原候选路径记录不一致'),{code:'WORKSPACE_STORAGE_OWNER_MISMATCH'});
      const currentHead=await head(),raw=await optionalFile(journal),pending=raw?JSON.parse(raw):null;
      const reject=()=>{throw Object.assign(new Error('原候选Git状态已变化，保留现有HEAD和暂存内容'),{code:'WORKSPACE_STORAGE_OWNER_MISMATCH',workspacePath:cwd});};
      if(pending&&(pending.schema!==1||pending.workspacePath!==path.resolve(cwd)||pending.commit!==commit
        ||!Object.hasOwn(pending,'originalIndex')||(pending.originalIndex!==null&&typeof pending.originalIndex!=='string')))reject();
      if(currentHead&&(!pending||currentHead!==commit))reject();
      if(!currentHead){
        const branch=String(await git(cwd,['symbolic-ref','--quiet','HEAD'])).trim();
        if(!branch.startsWith('refs/heads/'))reject();
        // An unborn branch with other refs may be an intentional orphan.
        // A broken ref is not an unborn branch and must not be overwritten.
        const refs=await git(cwd,['show-ref','--head']).catch(error=>{if(error.code===1)return '';throw error;});
        if(String(refs).trim())reject();
        const refFile=path.join(metadata,...branch.split('/'));
        if(await lstat(refFile).catch(error=>{if(error.code==='ENOENT')return null;throw error;}))reject();
      }
      const staged=String(await git(cwd,['ls-files','--stage','-z']));
      const originalIndex=await indexIdentity();
      if(staged&&!pending)reject();
      if(pending&&originalIndex!==pending.originalIndex){
        // write-tree can refresh cache-tree bytes in the user's index even
        // when validation rejects it. Compare read-only inventories instead.
        const expected=String(await git(projectRoot,['ls-tree','-r','-z',commit])).split('\0').filter(Boolean)
          .map(entry=>entry.replace(/^(\d+) \S+ ([a-f0-9]+)\t/,'$1 $2 0\t')).sort();
        if(!isDeepStrictEqual(staged.split('\0').filter(Boolean).sort(),expected))reject();
      }
      if(!pending)await publishRecord(journal,{schema:1,workspacePath:path.resolve(cwd),commit,originalIndex});
      // Native read-tree locks and atomically installs the index; without -u
      // it never checks out, overwrites or resurrects a working-tree file.
      // The intent survives either operation, so a process exit is resumable.
      await importCommit(cwd,projectRoot,commit);
      await git(cwd,['read-tree',commit]);
      await git(cwd,['update-ref','--no-deref','HEAD',commit,currentHead||'']);
      if(await head()!==commit)reject();
      await rm(journal);
    }finally{await rm(lockPath,{force:true});}
  }

  async function processIsAlive(pid) {
    const value = Number(pid);
    if (!Number.isInteger(value) || value <= 0) return false;
    try {
      process.kill(value, 0);
      return true;
    } catch(error) {
      // EPERM means the process exists but cannot be probed. Only ESRCH is a
      // proof that an owner has exited; a slow/permission-limited reviewer is
      // never a stale lease.
      if(error.code==='EPERM')return true;
      if(error.code==='ESRCH')return false;
      throw error;
    }
  }

  async function workspaceLock(cwd) {
    let file;
    try {
      file=path.resolve(cwd,String(await git(cwd,['rev-parse','--git-path','locked'])).trim());
    } catch(error) {
      if(error.code!=='WORKSPACE_DIRECTORY_MISSING'&&error.code!=='ENOENT')throw error;
      // A review may disappear after the checker failed. Read the lock from
      // the main repository metadata instead of running Git with a dead cwd.
      const rows=String(await git(projectRoot,['worktree','list','--porcelain','-z'])).split('\0\0');
      const wanted=path.resolve(await fs.realpath(projectRoot),path.relative(projectRoot,cwd));
      const row=rows.find(value=>path.resolve(value.split('\0')[0].replace(/^worktree /,''))===wanted);
      if(!row)return '';
      const locked=row.split('\0').find(value=>value==='locked'||value.startsWith('locked '));
      return locked?(locked.slice(7)||'git-worktree-lock'):'';
    }
    const reason=await readFile(file,'utf8').then(text=>text.trim()||'git-worktree-lock').catch(error=>{if(error.code==='ENOENT')return '';throw error;});
    // Older checkout materialization locks had no PID. Only a reboot proves
    // their JS owner cannot still be installing files held in memory.
    if(reason==='task-tree-checkout'){
      const info=await lstat(file).catch(error=>{if(error.code==='ENOENT')return null;throw error;});
      if(info?.isFile()&&!info.isSymbolicLink()&&Math.max(info.birthtimeMs,info.ctimeMs,info.mtimeMs)<Date.now()-os.uptime()*1000){
        const latest=await lstat(file).catch(error=>{if(error.code==='ENOENT')return null;throw error;});
        if(latest&&info.ino===latest.ino&&info.ctimeMs===latest.ctimeMs&&(await readFile(file,'utf8')).trim()===reason){
          await git(projectRoot,['worktree','unlock',cwd]);return '';
        }
      }
    }
    const owner=reason.match(/^task-tree-active (\d+) /);
    // A crashed owner has no live reader. Never expire a slow but live review.
    if(owner&&!await processIsAlive(owner[1])) {
      if((await readFile(file,'utf8')).trim()===reason)await git(projectRoot,['worktree','unlock',cwd]);
      return '';
    }
    return reason;
  }

  function workspaceProtection(cwd,reason) {
    let released=false;
    return {release:async()=>{
      if(released)return;
      if(await workspaceLock(cwd)===reason)await git(projectRoot,['worktree','unlock',cwd]);
      released=true;
    }};
  }

  async function acquireContextLock(contextKey) {
    return measurePhase('context-lock',contextPath(contextKey),async()=>{
    const legacyLockPath = path.join(path.dirname(legacyContextDir), 'context-locks', `${safeSegment(contextKey)}.lock`);
    if (path.resolve(legacyLockPath) !== path.resolve(contextLockPath(contextKey))) {
      const previous = await readFile(legacyLockPath, 'utf8').catch(error => { if (error.code === 'ENOENT') return ''; throw error; });
      if (previous && await processIsAlive(JSON.parse(previous).pid))
        throw Object.assign(new Error(`升级前的分支上下文仍在使用：${contextKey}`), { code: 'CONTEXT_BUSY' });
    }
    await mkdir(contextLockDir, { recursive: true });
    const lockPath = contextLockPath(contextKey);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const handle = await open(lockPath, "wx");
        await handle.writeFile(`${JSON.stringify({ pid: process.pid, contextKey, at: new Date().toISOString() })}\n`, "utf8");
        return { handle, lockPath };
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
        let stale = false;
        try {
          const info = JSON.parse(await readFile(lockPath, "utf8"));
          stale = !(await processIsAlive(info.pid));
        } catch {
          stale = true;
        }
        if (!stale) {
          const busy = new Error(`分支上下文正在被另一个任务使用：${contextKey}`);
          busy.code = "CONTEXT_BUSY";
          throw busy;
        }
        await rm(lockPath, { force: true });
      }
    }
    throw new Error(`无法锁定分支上下文：${contextKey}`);
    });
  }

  async function releaseContextLock(workerPath) {
    const lock = activeContextLocks.get(workerPath);
    if (!lock) return;
    activeContextLocks.delete(workerPath);
    await lock.handle.close().catch(() => {});
    await rm(lock.lockPath, { force: true }).catch(() => {});
  }

  const integrationRefreshFile = async cwd => path.join(
    String(await git(cwd,['rev-parse','--absolute-git-dir'])).trim(),'task-tree-integration-refresh.json');

  async function waitForIntegrationOwner(cwd,{signal}={}) {
      const file=path.resolve(cwd,String(await git(cwd,['rev-parse','--git-path','locked'],{signal})).trim());
      for(;;){
        signal?.throwIfAborted();
        const owner=await readFile(file,'utf8').then(text=>text.trim()||'git-worktree-lock').catch(error=>{if(error.code==='ENOENT')return '';throw error;});
        if(!owner)return;
        // Only host execution leases are transient. A user's native Git lock
        // is an explicit reservation, never permission to wait then overwrite.
        if(!/^task-tree-active \d+ /.test(owner))throw Object.assign(new Error(`工作区被手动锁定，不能刷新：${cwd}`),
          {code:'WORKSPACE_IN_USE',workspacePath:cwd,lockReason:owner});
        if(!await processIsAlive(owner.split(' ')[1])){await workspaceLock(cwd);continue;}
        // Waiting reads one tiny lease record, not a fresh Git subprocess on
        // every poll. PID liveness is checked without expiring a live owner.
        await pause(100,undefined,{signal});
      }
  }

  async function withIntegrationLease(cwd,operation,{signal}={}) {
    const retry=Symbol('lease-raced');
    for(;;){
      await measurePhase('integration-lease-wait',cwd,()=>waitForIntegrationOwner(cwd,{signal}));
      // Acquire the native lease inside the directory transaction, but never
      // wait there: the current reader needs ordinary Git access to release.
      const result=await activateWorkspace(cwd,async()=>{
        signal?.throwIfAborted();
        if(await workspaceLock(cwd))return retry;
        const reason=`task-tree-active ${process.pid} ${randomUUID()}`;
        try{await git(projectRoot,['worktree','lock','--reason',reason,cwd]);}
        catch(error){if(await workspaceLock(cwd))return retry;throw error;}
        try{return await operation();}
        finally{if(await workspaceLock(cwd)===reason)await git(projectRoot,['worktree','unlock',cwd]);}
      });
      if(result!==retry)return result;
    }
  }

  async function activatePersistentWorker(cwd, shared, operation, {signal}={}) {
    const retry=Symbol('replacement-lease-raced');
    for(;;){
      signal?.throwIfAborted();
      if(shared)await measurePhase('integration-lease-wait',cwd,()=>waitForIntegrationOwner(cwd,{signal}));
      const result=await activateWorkspace(cwd,()=>queueWorktreeAdmin(async()=>{
        signal?.throwIfAborted();
        // Checkout may take minutes. A lease can arrive after the initial
        // check, including from another service sharing this repository.
        if(shared&&await workspaceLock(cwd))return retry;
        return operation(retry);
      },cwd));
      // Never wait for the owner while holding the directory or Git admin
      // queue: releasing the owner's lock needs those same resources.
      if(result!==retry)return result;
    }
  }

  async function recoverIntegrationRefresh(cwd,{signal}={}) {
    const file=await integrationRefreshFile(cwd);
    const raw=await readFile(file,'utf8').catch(error=>{if(error.code==='ENOENT')return null;throw error;});
    if(raw===null)return false;
    return withIntegrationLease(cwd,async()=>{
      const currentJournal=await readFile(file,'utf8').catch(error=>{if(error.code==='ENOENT')return null;throw error;});
      if(currentJournal===null)return false; // Original owner completed while we waited.
      const pending=JSON.parse(currentJournal);
      if(pending.schema!==1||pending.workspacePath!==await workspaceDirectoryKey(cwd)
        ||![pending.previousCommit,pending.targetCommit].every(value=>/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value)))
        throw Object.assign(new Error('整合更新恢复记录与工作区不匹配'),{code:'WORKSPACE_REFRESH_INVALID',workspacePath:cwd});
      const command=args=>runGitCommand(cwd,args,{onTiming:gitTimingObserver});
      const current=String(await command(['rev-parse','HEAD'])).trim();
      if(current!==pending.previousCommit&&current!==pending.targetCommit)throw Object.assign(
        new Error('整合工作区已产生其他提交，保留现场而不覆盖'),{code:'WORKSPACE_REFRESH_DIVERGED',workspacePath:cwd});
      // reset updates HEAD last. A target HEAD is a finished native checkout;
      // otherwise restore the pinned, previously clean checkout. No model's
      // dirty candidate ever enters this transaction.
      if(current!==pending.targetCommit){
        await command(['read-tree','--reset',pending.targetCommit]);
        await command(['reset','--hard','--no-recurse-submodules',pending.previousCommit]);
      }
      await pinCheckpoint(cwd,current===pending.targetCommit?pending.targetCommit:pending.previousCommit);
      await rm(file);
      return true;
    },{signal});
  }

  async function refreshCleanIntegration(cwd,fromCommit,{signal}={}) {
    if(!existsSync(cwd))return false;
    const entry=await lstat(cwd);
    if(!entry.isDirectory()||entry.isSymbolicLink()||!existsSync(path.join(cwd,'.git'))
      ||existsSync(path.join(cwd,REVIEW_INPUT_STATE))||!await sharesRepository(cwd))return false;
    await recoverIntegrationRefresh(cwd,{signal});
    // Dirty candidates can stage their replacement while existing readers run;
    // don't acquire an exclusive directory transition just to reject this path.
    if(String(await git(cwd,['status','--porcelain','--untracked-files=normal','--ignored=matching'])).trim())return false;
    // Git's two-tree checkout keeps unchanged files and their stat cache. A
    // full replacement is still required for dirty/overlaid worker candidates.
    return withIntegrationLease(cwd,async()=>{
      const command=args=>runGitCommand(cwd,args,{onTiming:gitTimingObserver});
      if(String(await command(['status','--porcelain','--untracked-files=normal','--ignored=matching'])).trim())return false;
      const branch=await command(['symbolic-ref','-q','HEAD']).catch(error=>{if(error.code===1)return '';throw error;});
      if(String(branch).trim())return false;
      const target=String(await command(['rev-parse','--verify',`${fromCommit}^{commit}`])).trim();
      const previous=String(await command(['rev-parse','HEAD'])).trim();
      if(previous===target){await pinCheckpoint(cwd,target);return true;}
      const file=await integrationRefreshFile(cwd),temporary=file+'.'+randomUUID();
      try {
        await pinCheckpoint(cwd,previous);
        const handle=await open(temporary,'wx',0o600);
        try{
          await handle.writeFile(JSON.stringify({schema:1,workspacePath:await workspaceDirectoryKey(cwd),previousCommit:previous,targetCommit:target,pid:process.pid})+'\n');
          await handle.sync();
        }finally{await handle.close();}
        await rename(temporary,file);
        try {
          await measurePhase('integration-incremental-checkout',cwd,()=>command(['reset','--keep','--no-recurse-submodules',target]));
          await pinCheckpoint(cwd,target);
          await rm(file);
        }catch(error){
          // Recovery runs in this same exclusive directory/admin transaction.
          // Keep its journal and pinned bytes if the disk still cannot recover.
          try {
            const current=String(await command(['rev-parse','HEAD'])).trim();
            if(current===previous){
              await command(['read-tree','--reset',target]);
              await command(['reset','--hard','--no-recurse-submodules',previous]);
            }
            else if(current!==target)throw new Error('整合更新期间出现其他提交');
            await pinCheckpoint(cwd,current===target?target:previous);
            await rm(file);
          }catch(recovery){error.rollbackError=recovery.message;}
          error.workspacePath=cwd;
          error.retainedWorkspaces=[...(error.retainedWorkspaces||[]),{workspacePath:cwd,role:'integration-candidate',commit:previous}];
          throw error;
        }
        return true;
      }finally{
        await rm(temporary,{force:true});
      }
    },{signal});
  }

  async function preparePersistentWorker(workerPath, fromCommit,{signal}={}) {
    signal?.throwIfAborted();
    await ensureStorage();
    await mkdir(path.dirname(workerPath), { recursive: true });
    if (existsSync(workerPath)) {
      // Child integration often changes commit ancestry without changing any
      // files. Do not materialize gigabytes of identical inputs again. Limit
      // this path to a clean checkout with no input overlay to invalidate;
      // dirty or genuinely different trees retain transactional replacement.
      const entry=await lstat(workerPath);
      const hasGitEntry=entry.isDirectory()&&!entry.isSymbolicLink()&&existsSync(path.join(workerPath,'.git'));
      // A pruned worktree or an interrupted checkout leaves files plus a .git
      // pointer that resolves nowhere. Treat it as an empty slot and keep the
      // bytes aside instead of failing every later checkpoint on it.
      const hasRepository=hasGitEntry&&await isRepository(workerPath,{signal});
      if(hasGitEntry&&!hasRepository){
        const broken=`${workerPath}.broken-${randomUUID()}`;
        await rename(workerPath,broken).catch(error=>{if(!['ENOENT','ENOTDIR'].includes(error.code))throw error;});
        // Keep the bytes as evidence, and present an empty slot so the normal
        // replacement transaction below installs a fresh checkout.
        await mkdir(workerPath,{recursive:true}).catch(error=>{if(error.code!=='EEXIST')throw error;});
      }
      const shared=hasRepository&&await sharesRepository(workerPath);
      if(hasRepository&&!shared){
        await assertRelatedClone(workerPath);
        await importCommit(workerPath,projectRoot,fromCommit);
      }
      const initialTrees=hasRepository
        ?String(await git(workerPath,['rev-parse','HEAD^{tree}',`${fromCommit}^{tree}`],{signal})).trim().split('\n'):[];
      const reused=initialTrees.length===2&&initialTrees[0]===initialTrees[1]&&await activatePersistentWorker(workerPath,shared,async()=>{
        signal?.throwIfAborted();
        const info=await lstat(workerPath);
        if(!info.isDirectory()||info.isSymbolicLink()||!existsSync(path.join(workerPath,'.git'))
          ||existsSync(path.join(workerPath,REVIEW_INPUT_STATE)))return false;
        const command=(args)=>runGitCommand(workerPath,args,{onTiming:gitTimingObserver,signal});
        const trees=String(await command(['rev-parse','HEAD^{tree}',`${fromCommit}^{tree}`])).trim().split('\n');
        if(trees[0]!==trees[1]||String(await command(['status','--porcelain','--untracked-files=normal'])).trim())return false;
        await command(['update-ref','--no-deref','HEAD',fromCommit]);
        await pinCheckpoint(workerPath,fromCommit,{signal});
        return true;
      },{signal});
      if(reused)return;
      signal?.throwIfAborted();
      // Complete checkout before moving the original. Failed checkout (notably
      // ENOSPC) must leave the caller's exact path and dirty evidence usable.
      const replacement = `${workerPath}.replacement-${randomUUID()}`;
      const previous = `${workerPath}.previous-${randomUUID()}`;
      const wasWorktree = shared;
      let movedOriginal = false;
      const retain=error=>{
        const original = existsSync(previous) ? previous : workerPath;
        error.workspacePath = existsSync(original) ? original : existsSync(replacement) ? replacement : error.workspacePath;
        error.retainedWorkspaces = [...(error.retainedWorkspaces || []),
          ...(existsSync(replacement) ? [{ workspacePath: replacement, role: 'replacement-candidate' }] : []),
          ...(existsSync(original) ? [{ workspacePath: original, role: 'original-candidate' }] : [])];
        return error;
      };
      try {
        // Build outside the transition: readers keep using the original while
        // checkout runs. Only activation/rollback requires exclusive access.
        await git(projectRoot, ['worktree', 'add', '--detach', replacement, fromCommit],{signal});
        await activatePersistentWorker(workerPath,shared,async retry=>{
          // One admin slot for both moves, including rollback. Individual
          // queued moves allowed unrelated checkouts to stretch this gap.
          const move=args=>gitCommand(projectRoot,['worktree','move',...args],{onTiming:gitTimingObserver});
          try {
            signal?.throwIfAborted();
            const info = await lstat(workerPath);
            if (!info.isDirectory() || info.isSymbolicLink()) throw new Error(`拒绝替换非普通工作区：${workerPath}`);
            if (wasWorktree) {
              try {await move(['--force',workerPath,previous]);}
              catch(error){
                // Cross-process leases can also land after our last read.
                // Git's own refusal is the final guard; retry only before
                // either directory has moved, without overriding the lock.
                if(/cannot move a locked working tree/i.test(String(error.cause?.stderr||'')))return retry;
                throw error;
              }
            }
            else await rename(workerPath, previous);
            movedOriginal = true;
            await move([replacement,workerPath]);
          } catch (error) {
            if (movedOriginal && !existsSync(workerPath)) {
              try {
                if (wasWorktree) await move(['--force',previous,workerPath]);
                else await rename(previous,workerPath);
              } catch (rollback) { error.rollbackError = rollback.message; }
            }
            throw error;
          }
        },{signal});
      } catch (error) {throw retain(error);}
      // The replacement is now installed. The old checkout was only a rollback
      // location for this transaction, not a permanent full-project backup.
      try { await discardWorkspace(previous, { worktree: wasWorktree }); }
      catch (error) {
        error.workspacePath = workerPath;
        error.retainedWorkspaces = [...(error.retainedWorkspaces || []),
          { workspacePath: previous, role: 'original-candidate' },
          { workspacePath: workerPath, role: 'replacement-candidate' }];
        throw error;
      }
      reviewInputParents.delete(workerPath);
      reviewInputOverlays.delete(workerPath);reviewInputProducts.delete(workerPath);reviewInputWriters.delete(workerPath);
      return;
    }
    // A failed checkout can still contain useful evidence. Leave it in place
    // instead of recursively deleting it or pruning other branch records.
    await git(projectRoot, ["worktree", "add", "--detach", workerPath, fromCommit],{signal});
  }

  const manager = {
    setTimingObserver(observer) {
      gitTimingObserver = typeof observer === "function" ? observer : null;
    },

    async sourceInventory(cwd,{ref,signal}={}) {
      // Standalone planning inventories the source before prepare creates its
      // first workspace. Reuse the same repository bootstrap at that boundary.
      if(path.resolve(cwd)===path.resolve(projectRoot))await ensureRepository();
      const paths=String(await git(cwd,ref?['ls-tree','-r','--name-only','--full-tree','-z',ref,'--']
        :['ls-files','--cached','--others','--exclude-standard','-z'],{signal})).split('\0').filter(Boolean);
      return buildRepositorySourceInventory(paths);
    },

    async captureReviewInputs(workerPath,{paths,signal}={}) {
      signal?.throwIfAborted();
      await recoverInputState(workerPath);
      const authored=await authoredInputProducts(workerPath);
      // This channel also captures ordinary non-repository source folders.
      // Only that exact Git diagnostic means there is no product owner;
      // permissions, corrupt metadata and unavailable Git remain real errors.
      const index=await git(workerPath,['ls-files','--cached','-z'],{signal}).catch(error=>{
        if(error.code===128&&/not a git repository/i.test(error.cause?.stderr||''))return null;
        throw error;
      });
      const head=index===null?'':await git(workerPath,['ls-tree','-r','--name-only','-z','HEAD'],{signal}).catch(error=>{
        if(error.code===128&&/Not a valid object name HEAD/i.test(error.cause?.stderr||''))return '';
        throw error;
      });
      const tracked=[...new Set([index||'',head].flatMap(text=>String(text).split('\0').filter(Boolean)))];
      const receipt=await captureReviewInputs({sourceRoot:workerPath,snapshotRoot:reviewInputDir,signal,
        excludePaths:[...tracked,...authored],...(paths===undefined?{}:{paths})});
      const supersedes=[...new Set((reviewInputParents.get(workerPath)||[])
        .flatMap(parent=>[parent.manifestPath,...(parent.supersedes||[])]).filter(Boolean))];
      return supersedes.length?{...receipt,supersedes}:receipt;
    },
    async materializeReviewInputs(candidatePath,receipts,{register=false,excludePaths=[],writablePaths=[]}={}) {
      await recoverInputState(candidatePath);
      const scopes=[...new Set([...(reviewInputWriters.get(candidatePath)||[]),...writablePaths])];
      reviewInputWriters.set(candidatePath,scopes);
      const authored=await authoredInputProducts(candidatePath);
      // Git owns product versions, including local edits and staged deletions.
      // Input snapshots only transport non-Git materials; a stale registration
      // of a source directory must never overwrite or block current code.
      const [index,head]=await Promise.all([
        git(candidatePath,['ls-files','--cached','-z']),
        git(candidatePath,['ls-tree','-r','--name-only','-z','HEAD'])
      ]);
      const productPaths=[...new Set([index,head].flatMap(text=>String(text).split('\0').filter(Boolean)))];
      const result=await materializeReviewInputs({candidatePath,receipts,excludePaths:[...excludePaths,...productPaths,...authored],writablePaths:scopes,collisionPolicy:'investigate'});
      for(const file of result.promotedProducts)authored.add(file);
      result.promotedProducts=[...authored];
      const files=reviewInputOverlays.get(candidatePath)||new Set();
      for(const file of result.copiedPaths)files.add(file);
      reviewInputOverlays.set(candidatePath,files);
      reviewInputParents.set(candidatePath,receipts.filter(Boolean));
      const target=path.join(candidatePath,REVIEW_INPUT_STATE),temporary=`${target}.${randomUUID()}.tmp`;
      try{
        // A model can page or search this same recovery record by path. Don't
        // make the only index a giant line that read_file cannot return in parts.
        await writeFile(temporary,JSON.stringify({schema:1,parents:receipts.filter(Boolean),overlayPaths:[...files],productPaths:[...authored],writablePaths:scopes,conflicts:result.conflicts,generatedArtifacts:result.generatedArtifacts},null,2)+'\n',{flag:'wx',mode:0o600});
        await rename(temporary,target);
      }finally{await rm(temporary,{force:true}).catch(()=>{});}
      if(register){
        const excluded=new Set([...productPaths,...authored,...result.sources.flatMap(source=>(source.generatedArtifacts||[]).map(file=>file.path))]);
        const paths=[...new Set(receipts.flatMap(receipt=>receipt?.paths||[]))].filter(file=>!excluded.has(file)
          &&!result.conflicts.some(conflict=>file===conflict.path||file.startsWith(conflict.path+'/')));
        if(paths.length)await registerReviewInputs(candidatePath,{action:'register',paths});
      }
      return result;
    },
    async releaseReviewInputs(receipts=[]) {
      const owned=path.resolve(reviewInputDir);
      for(const receipt of receipts.filter(Boolean)){
        if(!receipt.snapshotRoot)continue;
        const target=path.resolve(receipt.snapshotRoot);
        if(path.dirname(target)!==owned||!/^[a-f0-9-]{36}$/i.test(path.basename(target)))
          throw Object.assign(new Error('拒绝清理不属于本项目的检查输入快照'),{code:'REVIEW_INPUT_PATH_INVALID'});
        await rm(target,{recursive:true,force:true});
      }
    },

    async prepare(runId,{captureInputs=false,protect=false,materialize=true,signal}={}) {
      signal?.throwIfAborted();
      const prepareGit=(cwd,args,options={})=>git(cwd,args,{...options,signal});
      if(!materialize&&protect)throw new Error('没有检出目录的快照不能申请工作区保护');
      await ensureRepository();
      await ensureReserveDirectory();
      const directory = runDir(runId);
      const integrationPath = path.join(directory, "integration");
      const indexPath = path.join(directory, `snapshot-${randomUUID()}.index`);
      await mkdir(directory, { recursive: true });
      const baseCommit = String(await prepareGit(projectRoot, ["rev-parse", "HEAD"])).trim();
      let paths = await measurePhase('snapshot-inventory',projectRoot,()=>snapshotPaths(projectRoot, gitTimingObserver, signal));
      const identity = {
        GIT_AUTHOR_NAME: "Task Tree",
        GIT_AUTHOR_EMAIL: "task-tree@local",
        GIT_COMMITTER_NAME: "Task Tree",
        GIT_COMMITTER_EMAIL: "task-tree@local"
      };
      const snapshotEnv = { ...identity, GIT_INDEX_FILE: indexPath };
      let indexReady=false;
      try {
        // A warm private index carries Git's own stat data, so an unchanged
        // file is never re-read or re-hashed. It used to live only in memory,
        // which meant the first snapshot of every process re-read all 152 000
        // paths. Keep it on disk per base commit and reuse it across runs.
        const cached=snapshotIndexState.current
          || await lstat(snapshotIndexPath(baseCommit)).then(info=>info.isFile()?{baseCommit,indexPath:snapshotIndexPath(baseCommit)}:null,()=>null);
        let reused=false;
        if(cached?.baseCommit===baseCommit){
          try {await copyGitIndex(cached.indexPath,indexPath);reused=true;}
          catch(error){if(error.code!=='ENOENT')throw error;}
        }
        if(!reused)await prepareGit(projectRoot, ["read-tree", baseCommit], { env: snapshotEnv });
        else {
          // Include the previous delta: restored tracked files and deleted
          // untracked products may no longer occur in the live inventory.
          const previous=splitZero(await prepareGit(projectRoot,['diff','--cached','--no-renames','--name-only','-z',baseCommit,'--'],{env:snapshotEnv}));
          paths=await productChanges(projectRoot,[...new Set([...paths,...previous])],{signal});
        }
        // Filtering the inventory alone is insufficient when an older commit
        // already tracked host state. Remove it from the private snapshot index
        // as well; never alter the user's index or working files.
        const indexed=splitZero(await prepareGit(projectRoot,['ls-files','-z'],{env:snapshotEnv}));
        const included=new Set(await productChanges(projectRoot,indexed,{signal}));
        // Historic handoffs and cached private indexes predate current ignore
        // rules. Drop these build outputs only from the new private snapshot.
        const ignoredOutputs=await ignoredMavenSnapshotPaths(projectRoot,new Set([...paths,...indexed]),prepareGit);
        paths=paths.filter(file=>!ignoredOutputs.has(file));
        const excluded=indexed.filter(file=>!included.has(file)||ignoredOutputs.has(file));
        if(excluded.length)await prepareGit(projectRoot,['update-index','--force-remove','-z','--stdin'],{env:snapshotEnv,input:pathListInput(excluded)});
        if (paths.length) {
          const published=await localProductInventory(projectRoot,prepareGit);
          await addProjectChanges(prepareGit, projectRoot, paths, snapshotEnv,published.gitlinks);
        }
        const tree = String(await prepareGit(projectRoot, ["write-tree"], { env: snapshotEnv })).trim();
        // The snapshot commit must be a pure function of its tree. It used to
        // embed the run id and the current time, so two runs over an unchanged
        // project produced two different commits; every one of them then built
        // a fresh 15 GB checkout template and copied it, which is where both
        // the five-minute preparation and the runaway reserve grew from.
        const snapshotCommit = tree!==String(await prepareGit(projectRoot,['rev-parse',`${baseCommit}^{tree}`])).trim()
          ? String(await prepareGit(projectRoot, ["commit-tree", tree, "-p", baseCommit, "-m", 'task-tree snapshot'],
            { env: {...snapshotEnv,...SNAPSHOT_COMMIT_DATES} })).trim()
          : baseCommit;
        indexReady=true;
        const reviewInputs=captureInputs?[await this.captureReviewInputs(projectRoot,{signal})]:[];
        // Commit-only consumers (e.g. rebasing an existing integration after a
        // child was accepted) need current live bytes, not a second checkout.
        // Keep the same inventory and private-index snapshot semantics.
        if(!materialize){
          await pinCheckpoint(integrationPath,snapshotCommit,{signal});
          return {baseCommit,snapshotCommit,integrationPath,runDir:directory,snapshotPaths:paths.length,
            ...(captureInputs?{reviewInputs}:{})};
        }
        // Git installs the lock as part of creation: maintenance must never
        // observe an unleased apply candidate, even before prepare returns.
        const reason=protect?`task-tree-active ${process.pid} ${randomUUID()}`:null;
        await prepareGit(projectRoot, ["worktree", "add", "--detach", ...(reason?['--lock','--reason',reason]:[]), integrationPath, snapshotCommit]);
        const protection=reason?workspaceProtection(integrationPath,reason):null;
        try { await pinCheckpoint(integrationPath,snapshotCommit,{signal}); }
        catch(error){await protection?.release();throw error;}
        return { baseCommit, snapshotCommit, integrationPath, runDir: directory, snapshotPaths: paths.length,
          ...(protection?{protection}:{}),
          ...(captureInputs?{reviewInputs}:{}) };
      } finally {
        if(indexReady){
          // The latest index outlives an individual run's cleanup. Keep it
          // beside run directories, never inside a retained user candidate.
          const cachedIndex=snapshotIndexPath(baseCommit);
          await mkdir(path.dirname(cachedIndex),{recursive:true,mode:0o700});
          // Concurrent prepares of the same content share one durable index.
          // A process-wide temporary name let the first rename move the file
          // out from under the second, so every writer stages privately and a
          // lost race simply means an equivalent index is already installed.
          const temporary=`${cachedIndex}.${process.pid}.${randomUUID()}.tmp`;
          try{
            await fs.copyFile(indexPath,temporary).catch(async()=>{await rename(indexPath,temporary);});
            await rename(temporary,cachedIndex);
          }catch(error){
            await rm(temporary,{force:true}).catch(()=>{});
            if(error.code!=='ENOENT')throw error;
          }
          snapshotIndexState.current={baseCommit,indexPath:cachedIndex};
        }else await rm(indexPath,{force:true}).catch(()=>{});
        await rm(`${indexPath}.lock`, { force: true }).catch(() => {});
      }
    },

    async head(cwd) {
      return String(await git(cwd, ["rev-parse", "HEAD"])).trim();
    },
    async acquireWorkspaceAccess(cwd,{signal}={}) {
      // Candidate storage is Git coordination: worktrees, checkpoint refs and a
      // shared object database. A project that is not a Git repository has none
      // of that to coordinate, so there is nothing to lease and no checkpoint to
      // recover. Treat it as ordinary directory work instead of failing the
      // runtime that merely happens to sit under a candidate-looking path.
      const repository=async root=>{
        try{return Boolean(String(await gitCommand(root,['rev-parse','--git-dir'])).trim());}
        catch(error){if(error.exitCode===128||error.code===128)return false;throw error;}
      };
      if(!await repository(projectRoot))return {release:async()=>{}};
      await ensureStorage();
      // Validate the candidate boundary even when its files are currently cold.
      await this.storedWorkspace(cwd);
      return createWorkspaceUsage(storageRoot).acquire(cwd,()=>this.restoreWorkspace(cwd),{signal});
    },
    async protectWorkspace(cwd) {
      const existing=await workspaceLock(cwd);
      if(existing){
        if(existing.startsWith('task-tree-active '))throw Object.assign(new Error(`工作区仍由另一个执行者使用：${cwd}`),{code:'WORKSPACE_IN_USE',workspacePath:cwd});
        return {release:async()=>{}}; // Preserve a user-owned Git lock.
      }
      const reason=`task-tree-active ${process.pid} ${randomUUID()}`;
      await git(projectRoot,['worktree','lock','--reason',reason,cwd]);
      return workspaceProtection(cwd,reason);
    },
    async seedWorkerBaseline(cwd, sourceCommit, files, {owner,signal}={}) {
      // Host-created execution reports are inputs, not worker output. Establish
      // only these exact files as the common ancestor; a resumed worker can
      // contain unrelated dirty products and a user-owned index.
      const paths=[...new Set(files)];
      if(!paths.length||!owner)throw new Error('执行输入基线需要输入文件和所属分支');
      for(const file of paths)if(!file||path.isAbsolute(file)||file.split(/[\\/]/).includes('..'))
        throw new Error('执行输入基线路径必须属于工作区');
      const indexPath=path.join(baseDir,`seed-${randomUUID()}.index`);
      await mkdir(path.dirname(indexPath),{recursive:true});
      const env={...identity,GIT_INDEX_FILE:indexPath};
      try {
        const command=(root,args,options={})=>git(root,args,{...options,signal});
        await command(cwd,['read-tree',sourceCommit],{env});
        await addProjectChanges(command,cwd,paths,env);
        const tree=String(await command(cwd,['write-tree'],{env})).trim();
        const commit=String(await command(cwd,['commit-tree',tree,'-p',sourceCommit,'-m','Seed execution inputs'],{env})).trim();
        // Product checkpoints move independently and can have HEAD, rather
        // than this synthetic input commit, as their parent.
        const ownerRef=`refs/task-tree/runs/${createHash('sha256').update(owner).digest('hex')}`;
        await importCommit(projectRoot,cwd,commit,{signal,preserveSource:true});
        await command(projectRoot,['update-ref',ownerRef,commit]);
        return {commit,ownerRef};
      } finally {await rm(indexPath,{force:true});}
    },

    async checkpointWorkspace(cwd,{owner,signal}={}) {
      signal?.throwIfAborted();
      // A completed cold-storage transaction has no checkout to inspect. Its
      // verified product reference is the checkpoint; absence is not a delta.
      const stored=!existsSync(cwd)?await this.storedWorkspace(cwd):null;
      if(!stored&&!existsSync(path.join(cwd,'.git')))throw Object.assign(new Error(`原工作区 Git 入口缺失，保留现有文件，不能用上层仓库或旧保存记录代替：${cwd}`),{
        code:'WORKSPACE_GIT_ENTRY_MISSING',workspacePath:cwd});
      const head=stored?null:await this.head(cwd);
      const commit=stored?.productCommit||await this.commit(cwd,'Latest recoverable workspace',head,{signal});
      signal?.throwIfAborted();
      const receipt=await pinCheckpoint(cwd,commit,{signal});
      if(owner){
        receipt.ownerRef=`refs/task-tree/runs/${createHash('sha256').update(owner).digest('hex')}`;
        await git(projectRoot,['update-ref',receipt.ownerRef,commit]);
      }
      return receipt;
    },
    async checkpointVersion(cwd) {
      const commit=String(await git(projectRoot,['rev-parse','--verify',`${checkpointRef(path.resolve(cwd))}^{commit}`]).catch(error=>{
        if(error.exitCode===1||error.exitCode===128||error.code===1||error.code===128)return '';
        throw error;
      })).trim();
      if(!commit){
        const stored=await this.storedWorkspace(cwd).catch(()=>null);
        if(stored?.storageCommit)return stored.storageCommit;
        throw Object.assign(new Error(`原工作区已移除且缺少可验证的 Git 恢复点：${cwd}`),{code:'WORKSPACE_CHECKPOINT_UNAVAILABLE'});
      }
      return commit;
    },
    async storedWorkspace(cwd) {
      await ensureStorage();
      return createWorkspaceStorage({projectRoot:storageRoot,managedRoots:managedStorageRoots(),git}).read(cwd);
    },
    async managedWorkspaces() {
      await ensureStorage();
      const listing=await git(projectRoot,['worktree','list','--porcelain','-z']).catch(error=>{
        if(/not a git repository/.test(String(error.stderr||error.message)))return '';
        throw error;
      });
      const rows=String(listing).split('\0');
      // Git reports canonical paths (e.g. /private/var on macOS). Map back to
      // the configured spelling so leases, recovery records and receipts keep
      // the same identity. Only the owner may enumerate all managed locations.
      const roots=path.resolve(projectRoot)===path.resolve(storageRoot)?managedStorageRoots():[path.resolve(baseDir)];
      const anchors=[];
      for(const root of roots){
        const real=await fs.realpath(root).catch(error=>{if(error.code==='ENOENT')return null;throw error;});
        if(real)anchors.push({root,real});
      }
      const workspaces=[];
      for(const row of rows.filter(row=>row.startsWith('worktree '))){
        const file=row.slice(9),anchor=anchors.find(({real})=>file.startsWith(real+path.sep));
        if(anchor){
          const actual=path.join(anchor.root,path.relative(anchor.real,file));
          if(existsSync(actual))workspaces.push(actual);
        }else if(path.resolve(projectRoot)===path.resolve(storageRoot)){
          const marker=path.sep+'备用'+path.sep+'IDE分支'+path.sep,offset=file.indexOf(marker);
          if(offset<0)continue;
          const actual=path.join(storageRoot,file.slice(offset+1));
          if(!existsSync(actual))continue;
          // Reuse the same ownership checks as explicit candidate recovery.
          await repairMovedWorkspace(actual,file);
          workspaces.push(actual);
        }
      }
      return [...new Set(workspaces)].sort((a,b)=>b.split(path.sep).length-a.split(path.sep).length);
    },
    // Storage that outlives its run is the usual source of a full disk: refs
    // that pin dead checkpoints stop Git from pruning, and context checkouts
    // carry a full materialized tree after the run is over. Both are rebuilt
    // from the object store, so reclaiming them never drops tracked product.
    async storageReport({signal}={}) {
      await ensureStorage();
      signal?.throwIfAborted();
      const count=async ref=>String(await git(projectRoot,['for-each-ref','--format=%(refname)',ref]).catch(()=>'')).split('\n').filter(Boolean).length;
      return {workspaceRefs:await count('refs/task-tree/workspaces'),runRefs:await count('refs/task-tree/runs'),
        worktrees:(await this.managedWorkspaces().catch(()=>[])).length};
    },
    async collectGarbage({signal,refMaxAgeMs=14*86400000,runGc=false,now=Date.now()}={}) {
      await ensureStorage();
      const result={removedWorkspaceRefs:0,removedStorageRefs:0,prunedWorktrees:0,removedTempPackFiles:0,removedTempPackBytes:0,gcRan:false,errors:[]};
      // A ref whose workspace still exists is the recovery handle for that
      // exact checkout. A run ref is a durable retry handle. Protect both.
      const live=new Set([path.resolve(projectRoot)]);
      for(const file of await this.managedWorkspaces().catch(()=>[]))live.add(path.resolve(file));
      const liveRefs=new Set([...live].map(file=>checkpointRef(file)));
      const currentState=await readFile(path.join(projectRoot,'.task-tree-direct-state.json'),'utf8').catch(error=>{
        if(error.code==='ENOENT')return '';
        throw error;
      });
      const protectedCommits=new Set(currentState.match(/\b(?:[a-f0-9]{64}|[a-f0-9]{40})\b/g)||[]);
      const published=new Map();
      const isPublished=async commit=>{
        if(!published.has(commit))published.set(commit,String(await git(projectRoot,
          ['for-each-ref',`--contains=${commit}`,'--format=%(refname)','refs/heads','refs/remotes'],{signal})).trim().length>0);
        return published.get(commit);
      };
      const rows=String(await git(projectRoot,['for-each-ref','--format=%(refname) %(objectname) %(committerdate:unix)','refs/task-tree/workspaces']).catch(error=>{
        result.errors.push({code:error.code||'WORKSPACE_REF_READ_FAILED',message:error.message});return '';
      })).split('\n').filter(Boolean);
      for(const row of rows){
        signal?.throwIfAborted();
        const [ref,commit,date]=row.split(' ');
        if(!ref||!commit||liveRefs.has(ref)||protectedCommits.has(commit))continue;
        // Published history already reaches this commit; only an orphaned
        // checkpoint is deleted, and only once it is past the retention window.
        if(!Number.isFinite(Number(date))||Number(date)*1000>now-refMaxAgeMs||!await isPublished(commit))continue;
        try{await git(projectRoot,['update-ref','-d',ref],{signal});result.removedWorkspaceRefs++;}
        catch(error){result.errors.push({code:error.code||'REF_DELETE_FAILED',message:error.message});}
      }
      // Archived-workspace and run handles are the other two long-lived ref
      // namespaces. They are retry/recovery handles, so keep them much longer
      // than a live checkout ref; old ones still pin history Git cannot prune.
      const expired=async(prefix,maxAgeMs)=>{
        const rows=String(await git(projectRoot,['for-each-ref','--format=%(refname) %(objectname) %(committerdate:unix)',prefix]).catch(error=>{
          result.errors.push({code:error.code||'REF_READ_FAILED',message:error.message});return '';
        })).split('\n').filter(Boolean);
        for(const row of rows){
          signal?.throwIfAborted();
          const [ref,commit,date]=row.split(' ');
          if(!ref||!commit||Number(date)*1000>now-maxAgeMs)continue;
          if(protectedCommits.has(commit)||!await isPublished(commit))continue;
          try{await git(projectRoot,['update-ref','-d',ref],{signal});result.removedStorageRefs=(result.removedStorageRefs||0)+1;}
          catch(error){result.errors.push({code:error.code||'REF_DELETE_FAILED',message:error.message});}
        }
      };
      await expired('refs/task-tree/storage',30*86400000);
      await expired('refs/task-tree/runs',45*86400000);
      // Records for checkouts removed by an earlier crash keep Git scanning
      // dead paths on every worktree command.
      try{await git(projectRoot,['worktree','prune','--expire=now']);result.prunedWorktrees=1;}
      catch(error){result.errors.push({code:error.code||'WORKTREE_PRUNE_FAILED',message:error.message});}
      // An interrupted pack write is unreachable garbage; Git reports it as
      // tmp_pack_* and never removes it itself.
      try{
        const packDir=String(await git(projectRoot,['rev-parse','--path-format=absolute','--git-path','objects/pack'])).trim();
        // A finished or killed `git gc` leaves its temporary pack behind and
        // `git` never removes it. Only a live gc.pid may own those files.
        const gcPidPath=String(await git(projectRoot,['rev-parse','--path-format=absolute','--git-path','gc.pid'])).trim();
        const gcPid=Number((await readFile(gcPidPath,'utf8').catch(()=>'' )).trim().split(/\s+/)[0]);
        let gcLive=false;
        if(Number.isSafeInteger(gcPid)&&gcPid>0){try{process.kill(gcPid,0);gcLive=true;}catch(error){gcLive=error.code==='EPERM';}}
        const idleSince=now-10*60000;
        for(const entry of await readdir(packDir,{withFileTypes:true}).catch(error=>{if(error.code==='ENOENT')return[];throw error;})){
          if(!entry.isFile()||!/^(?:tmp_pack_|tmp_idx_)[A-Za-z0-9]+$/.test(entry.name))continue;
          const file=path.join(packDir,entry.name),info=await lstat(file).catch(()=>null);
          if(!info?.isFile()||info.isSymbolicLink())continue;
          if(gcLive||Math.max(info.birthtimeMs,info.ctimeMs,info.mtimeMs)>=idleSince)continue;
          await rm(file,{force:true});result.removedTempPackFiles++;result.removedTempPackBytes+=info.size;
        }
      }catch(error){result.errors.push({code:error.code||'PACK_GARBAGE_FAILED',message:error.message});}
      if(runGc){
        // Keep the default two-week prune window. Linked worktrees share refs but
        // their own indexes are not protected by `git prune`; a staged-only blob
        // in a sibling checkout could otherwise be reclaimed out from under it.
        try{await git(projectRoot,['gc','--prune=2.weeks.ago','--quiet'],{signal});result.gcRan=true;}
        catch(error){result.errors.push({code:error.code||'GIT_GC_FAILED',message:error.message});}
      }
      return result;
    },
    // Dependency/context checkouts are caches, not product. Drop ones whose
    // run is gone, whose path is not referenced by a saved receipt, and that
    // are past the retention window. A live lease or lock always wins.
    async pruneStaleContexts({signal,maxAgeMs=14*86400000,referenced=new Set(),now=Date.now()}={}) {
      await ensureStorage();
      const result={removedContexts:0,removedEmptyDirs:0,skipped:[]};
      const cutoff=now-maxAgeMs;
      const reserveRoot=path.join(storageRoot,BRANCH_RESERVE);
      const workRoot=path.join(reserveRoot,'工作区');
      // Only context checkouts are caches. A run directory may still be the
      // only copy of an unreviewed branch, so it is never age-pruned here.
      const contextDirs=[];
      async function findContexts(dir){
        for(const entry of await readdir(dir,{withFileTypes:true}).catch(error=>{if(error.code==='ENOENT')return[];throw error;})){
          signal?.throwIfAborted();
          if(!entry.isDirectory()||entry.isSymbolicLink())continue;
          const file=path.join(dir,entry.name);
          if(entry.name==='contexts'){contextDirs.push(file);continue;}
          if(/^scope-[a-f0-9]{12}$/.test(entry.name))await findContexts(file);
        }
      }
      await findContexts(workRoot);
      for(const contexts of contextDirs){
        for(const entry of await readdir(contexts,{withFileTypes:true}).catch(error=>{if(error.code==='ENOENT')return[];throw error;})){
          signal?.throwIfAborted();
          if(!entry.isDirectory()||entry.isSymbolicLink())continue;
          // Orphaned clone staging is reclaimed by its own boot-scoped sweep;
          // it is not a Git workspace and must not be removed here.
          if(/^\.task-tree-checkout-/.test(entry.name))continue;
          const file=path.join(contexts,entry.name);
          if(activeContextLocks.has(file)||referenced.has(path.resolve(file))){result.skipped.push({path:file,reason:'referenced'});continue;}
          const info=await lstat(file).catch(()=>null);
          if(!info?.isDirectory()||info.isSymbolicLink())continue;
          if(Math.max(info.birthtimeMs,info.ctimeMs,info.mtimeMs)>cutoff){result.skipped.push({path:file,reason:'recent'});continue;}
          if(await workspaceLock(file)){result.skipped.push({path:file,reason:'locked'});continue;}
          try{
            const saved=await this.compactWorkspace(file,{signal});
            if(saved.removed)result.removedContexts++;
            else result.skipped.push({path:file,reason:saved.reason||'not-removed'});
          }
          catch(error){result.skipped.push({path:file,reason:error.code||'remove-failed'});}
        }
      }
      // Empty shells are not checkouts; remove them without touching content.
      const sweepEmpty=async dir=>{
        for(const entry of await readdir(dir,{withFileTypes:true}).catch(()=>[])){
          if(!entry.isDirectory()||entry.isSymbolicLink())continue;
          const file=path.join(dir,entry.name);
          if(/^contexts$/.test(entry.name)||/^scope-[a-f0-9]{12}$/.test(entry.name)){await sweepEmpty(file);continue;}
          const children=await readdir(file).catch(()=>null);
          if(children&&!children.length){await rmdir(file).catch(()=>{});result.removedEmptyDirs++;}
        }
      };
      await sweepEmpty(workRoot);
      // The owner calls this sweep only when idle. Keeping exactly one template
      // made every content change rebuild it, and made two interleaved snapshots
      // delete each other's work. The policy is a small LRU under a byte budget:
      // recent snapshots stay warm, old ones are reclaimed, and a template that
      // is currently building or in use is never touched.
      const templates=await (async()=>{
        const root=checkoutTemplateRoot();
        const inUse=new Set(templateKeysInUse());
        return pruneCheckoutTemplates(root,{now,signal,keep:inUse,
          maxAgeMs:TEMPLATE_MAX_AGE_MS,minKeep:TEMPLATE_MIN_KEEP,maxBytes:TEMPLATE_MAX_BYTES});
      })().catch(error=>{if(signal?.aborted)throw error;return {templates:0};});
      result.removedCheckoutTemplates=templates.templates||0;
      return result;
    },
    async deduplicateWorkspace(cwd,{signal,limit}={}) {
      signal?.throwIfAborted();await ensureStorage();
      if(!['darwin','linux'].includes(process.platform))return {removed:false,reason:'reflink-unsupported'};
      if(activeContextLocks.has(cwd))return {removed:false,reason:'active-context'};
      let lease,protection;
      try {
        if(path.basename(path.dirname(cwd))==='contexts'){
          if(path.resolve(path.dirname(cwd))!==path.resolve(contextDir))return {removed:false,reason:'other-context-owner'};
          try {lease=await acquireContextLock(path.basename(cwd));}
          catch(error){if(error.code==='CONTEXT_BUSY')return {removed:false,reason:'live-context-lease'};throw error;}
        }
        if(await workspaceLock(cwd))return {removed:false,reason:'locked-workspace'};
        protection=await this.protectWorkspace(cwd);
        const storage=createWorkspaceStorage({projectRoot:storageRoot,managedRoots:managedStorageRoots(),git});
        return await storage.shareFiles(cwd,{signal,cache:reflinkCache,...(limit===undefined?{}:{limit})});
      } finally {
        try {await protection?.release();}
        finally {if(lease){await lease.handle.close();await rm(lease.lockPath,{force:true});}}
      }
    },
    async compactWorkspace(cwd,{signal}={}) {
      signal?.throwIfAborted();
      await ensureStorage();
      if(activeContextLocks.has(cwd))return {removed:false,reason:'active-context'};
      if(await createWorkspaceUsage(storageRoot).hasLive(cwd))return {removed:false,reason:'active-runtime'};
      // A missing pointer makes Git walk into the main project. Restore this
      // checkout's registered ownership before reading its index or lock.
      if(existsSync(cwd)&&!existsSync(path.join(cwd,'.git'))){
        await recoverGitEntry(cwd);
      }
      if(existsSync(cwd)&&await workspaceLock(cwd))return {removed:false,reason:'locked-workspace'};
      if(path.basename(path.dirname(cwd))==='contexts'){
        const lease=path.join(path.dirname(path.dirname(cwd)),'context-locks',path.basename(cwd)+'.lock');
        const value=await readFile(lease,'utf8').then(JSON.parse).catch(error=>{if(error.code==='ENOENT')return null;throw error;});
        if(value&&await processIsAlive(value.pid))return {removed:false,reason:'live-context-lease'};
      }
      let protection;
      const storage=createWorkspaceStorage({projectRoot:storageRoot,managedRoots:managedStorageRoots(),git:async(root,args,options={})=>{
        signal?.throwIfAborted();
        // Once deletion begins, finish it atomically with respect to callers.
        // The durable receipt is already written; do not interrupt midway and
        // leave a partial checkout masquerading as an intact workspace.
        const removing=args[0]==='worktree'&&args[1]==='remove';
        // Keep the cross-process lease through saving and opaque-input moves.
        // Release only at Git's destructive boundary: one --force still
        // refuses any new reader's lock, and storage rolls opaque moves back.
        if(removing)await protection?.release();
        return git(root,args,{...options,...(removing?{}:{signal})});
      }});
      const stored=await storage.read(cwd); // Validate ownership before acquiring any Git lease.
      if(!existsSync(cwd))return {...stored,removed:false};
      let receipt;
      try {
        const reason=`task-tree-active ${process.pid} ${randomUUID()}`;
        await git(projectRoot,['worktree','lock','--reason',reason,cwd],{signal});
        protection=workspaceProtection(cwd,reason);
        receipt=await storage.compact(cwd,{signal,productCommit:async({excludedPaths})=>{
        const commit=await this.commit(cwd,'Latest recoverable workspace',await this.head(cwd),{signal,excludedPaths});
        await pinCheckpoint(cwd,commit,{signal});return commit;
      }});}
      catch(error){signal?.throwIfAborted();if(error.code==='WORKSPACE_IN_USE')return {removed:false,reason:'active-runtime'};throw error;}
      finally{await protection?.release();}
      reviewInputOverlays.delete(cwd);reviewInputProducts.delete(cwd);reviewInputWriters.delete(cwd);reviewInputParents.delete(cwd);
      return receipt;
    },
    async releaseCheckpoint(receipt) {
      if(!receipt?.ownerRef||!/^refs\/task-tree\/runs\/[a-f0-9]{64}$/.test(receipt.ownerRef))return;
      const current=String(await git(projectRoot,['rev-parse','--verify',receipt.ownerRef]).catch(error=>{
        if(error.code===1||error.code===128)return '';throw error;
      })).trim();
      if(current===receipt.commit)await git(projectRoot,['update-ref','-d',receipt.ownerRef,receipt.commit]);
    },
    async restoreWorkspace(cwd,{checkpointCommit,sourcePath}={}) {
      await ensureStorage();
      const absolute=path.resolve(cwd);
      const managed=managedStorageRoots().some(base=>{
        const relative=path.relative(base,absolute);
        return relative&&!relative.startsWith(`..${path.sep}`)&&relative!=='..'&&!path.isAbsolute(relative);
      });
      if(!managed)throw Object.assign(new Error(`恢复路径不属于本项目工作区：${cwd}`),{code:'WORKSPACE_RECOVERY_PATH_INVALID'});
      // Inspect each existing component, including the checkout itself. A
      // missing path permits restoration; a symlink/foreign directory does not.
      let current=absolute.startsWith(path.resolve(storageRoot)+path.sep)?path.resolve(storageRoot):os.tmpdir();
      for(const part of path.relative(current,absolute).split(path.sep)){
        current=path.join(current,part);
        const stat=await lstat(current).catch(error=>{if(error.code==='ENOENT')return null;throw error;});
        if(stat&&(!stat.isDirectory()||stat.isSymbolicLink()))throw Object.assign(new Error(`恢复路径不是普通目录：${current}`),{code:'WORKSPACE_RECOVERY_PATH_INVALID'});
      }
      if(existsSync(absolute)){
        const entry=await lstat(path.join(absolute,'.git')).catch(error=>{if(error.code==='ENOENT')return null;throw error;});
        if(entry&&sourcePath&&sourcePath!==absolute){
          await repairMovedWorkspace(absolute,sourcePath);
        }
        await recoverGitEntry(absolute,{checkpointCommit});
        await recoverUnbornWorkspace(absolute,{checkpointCommit});
        if(!await sharesRepository(absolute))await assertRelatedClone(absolute);
        await recoverIntegrationRefresh(absolute);
        await createWorkspaceStorage({projectRoot:storageRoot,managedRoots:managedStorageRoots(),git}).restorePrivate(absolute);
        return {restored:false,commit:await this.head(absolute),workspacePath:absolute};
      }
      const stored=await createWorkspaceStorage({projectRoot:storageRoot,managedRoots:managedStorageRoots(),git}).restore(absolute,{checkpointCommit,sourcePath});
      if(stored){await pinCheckpoint(absolute,stored.storageCommit||stored.commit);return stored;}
      // Explicit exact checkpoints win. Otherwise use the latest path-owned
      // checkpoint. Never substitute project HEAD or an older worker directory.
      let commit=checkpointCommit;
      if(!commit)commit=String(await git(projectRoot,['rev-parse','--verify',`${checkpointRef(sourcePath||absolute)}^{commit}`]).catch(error=>{
        if(error.exitCode===1||error.exitCode===128||error.code===1||error.code===128)return '';
        throw error;
      })).trim();
      if(!commit)throw Object.assign(new Error(`缺少可验证的Git恢复点，不能用空分支冒充原成果：${cwd}`),{code:'WORKSPACE_CHECKPOINT_UNAVAILABLE',workspacePath:cwd});
      commit=String(await git(projectRoot,['rev-parse','--verify',`${commit}^{commit}`])).trim();
      await mkdir(path.dirname(absolute),{recursive:true});
      // --force replaces only this missing checkout's stale registry record;
      // it does not globally prune records belonging to concurrent workers.
      await git(projectRoot,['worktree','add','--force','--detach',absolute,commit]);
      await pinCheckpoint(absolute,commit);
      return {restored:true,commit,workspacePath:absolute};
    },
    async restoreIntegration(state,{hasIntegratedChanges=false}={}) {
      if(existsSync(state.integrationPath))return this.restoreWorkspace(state.integrationPath);
      // The ref is written before run JSON. A crash between those writes must
      // recover the newer integration rather than roll it back to stale JSON.
      try{return await this.restoreWorkspace(state.integrationPath);}
      catch(error){
        if(error.code!=='WORKSPACE_CHECKPOINT_UNAVAILABLE')throw error;
        if(!state.integrationCommit&&hasIntegratedChanges)throw error;
        return this.restoreWorkspace(state.integrationPath,{checkpointCommit:state.integrationCommit||state.snapshotCommit});
      }
    },
    async syncIntegration(integrationPath, snapshotCommit,{signal}={}) {
      signal?.throwIfAborted();
      // Inspect only after a reader releases its checkout. A live reader may
      // have dirty files or an input overlay; neither permits bypassing its
      // lease through the replacement path instead of incremental refresh.
      if(existsSync(path.join(integrationPath,'.git')))
        await measurePhase('integration-lease-wait',integrationPath,()=>waitForIntegrationOwner(integrationPath,{signal}));
      if(await refreshCleanIntegration(integrationPath,snapshotCommit,{signal}))return {conflicts:[]};
      signal?.throwIfAborted();
      await preparePersistentWorker(integrationPath, snapshotCommit,{signal});
      return { conflicts: [] };
    },

    async refresh(state) {
      const current = await this.prepare(`refresh-${randomUUID()}`,{materialize:false});
      try {
        // Called only after delegation, before the parent starts editing files.
        // Fold branch additions and accepted child results into the parent's base.
        await preparePersistentWorker(state.workerPath, current.snapshotCommit);
        if(existsSync(state.integrationPath))await preparePersistentWorker(state.integrationPath, current.snapshotCommit);
        state.snapshotCommit = current.snapshotCommit;
      } finally { await this.cleanup({ ...current, runId: path.basename(current.runDir) }); }
    },

    async createWorker(runId, taskId, fromCommit, options = {}) {
      options.signal?.throwIfAborted();
      await ensureStorage();
      if (options.persistentContext || options.contextKey) {
        const contextKey = safeSegment(options.contextKey || `${runId}-${taskId}`);
        const workerPath = contextPath(contextKey);
        const lock = await acquireContextLock(contextKey);
        activeContextLocks.set(workerPath, { ...lock, contextKey });
        try {
          const legacyPath = path.join(legacyContextDir, contextKey);
          await preparePersistentWorker(workerPath, fromCommit,{signal:options.signal});
          if (path.resolve(legacyPath) !== path.resolve(workerPath) && existsSync(legacyPath))
            await discardWorkspace(legacyPath);
          return workerPath;
        } catch (error) {
          await releaseContextLock(workerPath);
          throw error;
        }
      }
      const workerPath = path.join(runDir(runId), `worker-${safeSegment(taskId)}`);
      // A repeated nonpersistent ID may still belong to a live worker. Refuse
      // it without moving its path or deleting its files.
      if (existsSync(workerPath)) throw Object.assign(new Error(`分支目录已存在，原成果保留：${workerPath}`), { code: 'WORKER_WORKSPACE_EXISTS', workspacePath: workerPath });
      await git(projectRoot, ['worktree', 'add', '--detach', workerPath, fromCommit],{signal:options.signal});
      return workerPath;
    },

    async resumeWorker(workerPath, {contextKey,checkpointCommit} = {}) {
      // Recover ownership without reset/clean: dirty files are the checkpoint.
      if(!existsSync(workerPath))await this.restoreWorkspace(workerPath,{checkpointCommit});
      if(contextKey && !activeContextLocks.has(workerPath)) {
        const allowed = [contextPath(safeSegment(contextKey)), path.join(legacyContextDir, safeSegment(contextKey))];
        if(!allowed.some(candidate => path.resolve(workerPath) === path.resolve(candidate)))throw new Error('分支恢复目录与原上下文不匹配');
        const lock=await acquireContextLock(safeSegment(contextKey));
        activeContextLocks.set(workerPath,{...lock,contextKey:safeSegment(contextKey)});
      }
      try{
        await recoverGitEntry(workerPath,{checkpointCommit});
        await git(workerPath,['rev-parse','--git-dir']);
        await recoverUnbornWorkspace(workerPath,{checkpointCommit});
      }catch(error){if(contextKey)await releaseContextLock(workerPath);throw error;}
      return workerPath;
    },

    async refreshWorkerInputs(workerPath, fromCommit, {previousCommit,checkpointOwner} = {}) {
      // The delivered product is already in integration. Carry only edits made
      // since that product onto the latest dependency snapshot, never replay
      // the consumer's old copy of its upstream files.
      const previousCheckpoint=await this.checkpointWorkspace(workerPath,{owner:checkpointOwner});
      const delta=await this.commit(workerPath,'Retain edits while refreshing dependencies',previousCommit);
      const candidatePath=`${workerPath}.dependency-${randomUUID()}`;
      let refreshError;
      try {
        await git(projectRoot,['worktree','add','--detach',candidatePath,fromCommit]);
        await this.integrate(candidatePath,delta,previousCommit);
        await preparePersistentWorker(workerPath,await this.head(candidatePath));
        reviewInputOverlays.delete(workerPath);reviewInputProducts.delete(workerPath);reviewInputWriters.delete(workerPath);reviewInputParents.delete(workerPath);
        return {previousCheckpoint,sourceCommit:fromCommit};
      } catch(error) {
        refreshError=error;
        if(!error.workspacePath||error.workspacePath===candidatePath)error.workspacePath=workerPath;
        error.retainedWorkspaces=[...(error.retainedWorkspaces||[]),
          {workspacePath:workerPath,role:'original-candidate',checkpoint:previousCheckpoint}];
        throw error;
      } finally {
        // This checkout only computes a merge of saved inputs; no model is
        // dispatched into it. Preserve the original draft once, not another
        // full tree of deterministic conflict markers after every retry.
        try {
          const cleanup=await discardWorkspace(candidatePath);
          if(cleanup?.retained)throw Object.assign(new Error('依赖更新临时目录已有独立所有者，暂不能删除'),{code:'WORKSPACE_IN_USE'});
        } catch(cleanupError) {
          if(!refreshError)throw cleanupError;
          refreshError.cleanupErrors=[...(refreshError.cleanupErrors||[]),{code:cleanupError.code,message:cleanupError.message}];
          refreshError.retainedWorkspaces.push({workspacePath:candidatePath,role:'dependency-refresh-candidate'});
        }
      }
    },

    async resumePersistentWorker(contextKey,{checkpointCommit}={}) {
      await ensureStorage();
      const currentPath = contextPath(safeSegment(contextKey));
      // Old run receipts may still point at the pre-upgrade temp workspace.
      // Resume in place without moving a potentially active legacy session.
      const legacyPath = path.join(legacyContextDir, safeSegment(contextKey));
      const workerPath = existsSync(currentPath) ? currentPath : existsSync(legacyPath) ? legacyPath : currentPath;
      try {
        await this.resumeWorker(workerPath,{contextKey,checkpointCommit});
        return workerPath;
      } catch (error) {
        if (!existsSync(workerPath)) {
          try {await this.restoreWorkspace(workerPath,{checkpointCommit});return workerPath;}
          catch(recovery){if(recovery.code==='WORKSPACE_CHECKPOINT_UNAVAILABLE')return '';throw recovery;}
        }
        throw Object.assign(new Error(`原分支工作区存在但无法读取，拒绝覆盖已有成果：${workerPath}（${error.message}）`,{cause:error}),{code:error.code,workspacePath:workerPath});
      }
    },

    async compactContext(contextKey,expectedCommit) {
      await ensureStorage();
      const workerPath=contextPath(safeSegment(contextKey));
      if(!existsSync(workerPath)||activeContextLocks.has(workerPath))return {removed:false};
      let lock;
      try {lock=await acquireContextLock(safeSegment(contextKey));}
      catch(error){if(error.code==='CONTEXT_BUSY')return {removed:false};throw error;}
      try {
        const current=String(await git(projectRoot,['rev-parse','--verify',checkpointRef(workerPath)])).trim();
        if(current!==expectedCommit)return {removed:false};
        // A newer task or user may have edited after this run finished. The
        // accepted run may release only the exact product it checkpointed.
        const latest=await this.checkpointWorkspace(workerPath);
        const trees=String(await git(projectRoot,['rev-parse',`${expectedCommit}^{tree}`,`${latest.commit}^{tree}`])).trim().split('\n');
        if(trees[0]!==trees[1])return {removed:false};
        const discarded=await discardWorkspace(workerPath);
        if(discarded?.retained)return {removed:false,reason:'independent-candidate',commit:latest.commit};
        reviewInputOverlays.delete(workerPath);reviewInputProducts.delete(workerPath);reviewInputWriters.delete(workerPath);reviewInputParents.delete(workerPath);
        return {removed:true,commit:latest.commit};
      }finally{
        await lock.handle.close();await rm(lock.lockPath,{force:true});
      }
    },

    async inspectChanges(workerPath, baseCommit, writeSet, {signal}={}) {
      signal?.throwIfAborted();
      const command=(cwd,args,options={})=>git(cwd,args,{...options,signal});
      if(typeof baseCommit!=='string'||!baseCommit.trim()||['undefined','null'].includes(baseCommit.trim()))
        throw Object.assign(new Error('分支比较基线缺失；保留原成果，不执行Git差异检查，也不使用当前HEAD冒充原基线'),{
          code:'WORKER_BASELINE_MISSING',workspacePath:workerPath
        });
      await recoverInputState(workerPath);
      // A private candidate may share project history while lacking this
      // run's hidden snapshot object. Transport that exact baseline before
      // diff; never substitute the candidate's HEAD or a newer project HEAD.
      if(!await hasCommit(workerPath,baseCommit,{signal})){
        if(!await sharesRepository(workerPath))await assertRelatedClone(workerPath);
        if(!await hasCommit(projectRoot,baseCommit,{signal}))
          throw Object.assign(new Error(`成果仍保留，但原分支比较基线 ${baseCommit} 已不可读取；不能用当前 HEAD 代替：${workerPath}`),{
            code:'WORKER_BASELINE_MISSING',stage:'worker-delivery',workspacePath:workerPath,commit:baseCommit
          });
        await importCommit(workerPath,projectRoot,baseCommit,{signal});
      }
      // These three inventories are independent reads of the same checkout;
      // running them as one wave removes two serial round trips per call.
      // The base is the caller's baseline, not HEAD: a worker may have made its
      // own commits, and those still belong to this branch's delta.
      const scopes=['.',REVIEW_INPUT_EXCLUDE,BRANCH_RESERVE_EXCLUDE,MACHINE_LOCAL_EXCLUDE,...SKILL_RUNTIME_EXCLUDES,...codexTemporaryExcludes(projectRoot)];
      const [trackedRaw,untrackedRaw,ignoredRaw]=await Promise.all([
        command(workerPath,['diff','--no-renames','--name-only','-z',baseCommit,'--']),
        command(workerPath,['ls-files','--others','--exclude-standard','-z','--',...scopes]),
        command(workerPath, ignoredInventoryArgs())
      ]);
      const tracked=splitZero(trackedRaw),untracked=splitZero(untrackedRaw);
      const ignored = splitZero(ignoredRaw).filter(isPersistentIgnored);
      const overlay=reviewInputOverlays.get(workerPath);
      const inputProducts=await authoredInputProducts(workerPath);
      const products=await ignoredWorkerProducts(workerPath,command,{signal,projectRoot,overlays:[...(overlay||[])],parents:reviewInputParents.get(workerPath)||[]});
      for(const file of products)inputProducts.add(file);
      const changedFiles = [...new Set(await productChanges(workerPath,[...tracked, ...untracked, ...ignored, ...products,...inputProducts],{projectRoot,inputProducts,signal}))].filter(file=>!overlay?.has(file)||inputProducts.has(file)).sort();
      signal?.throwIfAborted();
      return { changedFiles, violations: [] };
    },

    async captureWorkerDelivery(cwd, message, baseCommit, {owner,signal}={}) {
      const commit=await this.commit(cwd,message,baseCommit,{signal});
      const changedFiles=splitZero(await git(projectRoot,
        ['diff','--no-renames','--name-only','-z',baseCommit,commit,'--'],{signal})).sort();
      // Workspace cleanup may move its checkpoint ref to later draft bytes.
      const ownerRef=`refs/task-tree/runs/${createHash('sha256').update(owner).digest('hex')}`;
      await git(projectRoot,['update-ref',ownerRef,commit],{signal});
      return {baseCommit,commit,changedFiles,ownerRef,workspacePath:cwd};
    },

    async scopeWorkerDelivery(delivery, deliverables, {owner,signal}={}) {
      const {baseCommit,commit}=delivery;
      if(baseCommit===commit)return delivery;
      const command=(args,options={})=>git(projectRoot,args,{...options,signal});
      const allowed=(deliverables||[]).filter(item=>item.mode==='delete')
        .map(item=>item.path.replace(/\/+$/,'')).filter(Boolean);
      const deleted=splitZero(await command(['diff','--no-renames','--diff-filter=D','--name-only','-z',baseCommit,commit,'--']));
      const mayDelete=file=>allowed.some(dir=>file===dir||file.startsWith(dir+'/'));
      const retained=deleted.filter(file=>!mayDelete(file));
      const registryFile='task-trees.json';
      let registryFix,registryMode,baseRegistryEntry;
      if(delivery.changedFiles.includes(registryFile)&&!deleted.includes(registryFile)){
        const entry=async ref=>treeEntries(await command(['ls-tree','-l','-z',ref,'--',registryFile])).get(registryFile);
        const [before,after]=await Promise.all([entry(baseCommit),entry(commit)]);
        if([before,after].every(item=>['100644','100755'].includes(item?.mode))){
          const [baseText,candidateText]=await Promise.all([before,after].map(item=>command(['cat-file','blob',item.oid])));
          const parse=text=>{try{return JSON.parse(String(text).replace(/^\uFEFF/,''));}catch{return null;}};
          const baseRegistry=parse(baseText);
          // Omitting a user-created tree from the registry would hide it even
          // when the tree file itself survived the branch's deletion filter.
          registryFix=preserveUserTreeRegistrations(baseRegistry,parse(candidateText),file=>mayDelete(file)&&deleted.includes(file));
          if(registryFix&&isDeepStrictEqual(registryFix.registry,baseRegistry)&&before.mode===after.mode)baseRegistryEntry=before;
          registryMode=after.mode;
        }
      }
      if(!retained.length&&!registryFix)return delivery;
      // A missing file (even in a previously frozen commit) is not proof a
      // parallel branch owns its deletion. Restore the exact baseline entries
      // in a private index. Keep the raw candidate pinned for inspection.
      const temporary=path.join(baseDir,`delivery-scope-${randomUUID()}.index`);
      await mkdir(path.dirname(temporary),{recursive:true});
      const env={...identity,GIT_INDEX_FILE:temporary};
      try {
        await command(['read-tree',commit],{env});
        if(retained.length)await restoreIndexPaths(git,projectRoot,commit,baseCommit,retained,env,{signal});
        if(registryFix){
          const oid=baseRegistryEntry?.oid||String(await command(['hash-object','-w','--stdin'],{
            input:JSON.stringify(registryFix.registry,null,2)+'\n'
          })).trim();
          await command(['update-index','--add','--cacheinfo',`${registryMode},${oid},${registryFile}`],{env});
        }
        const tree=String(await command(['write-tree'],{env})).trim();
        const filtered=tree===String(await command(['rev-parse',`${baseCommit}^{tree}`])).trim()
          ?baseCommit:String(await command(['commit-tree',tree,'-p',baseCommit,'-m','Scoped parallel delivery'],{env})).trim();
        const changedFiles=splitZero(await command(['diff','--no-renames','--name-only','-z',baseCommit,filtered,'--'])).sort();
        const ownerRef=`refs/task-tree/runs/${createHash('sha256').update(`${owner}/scoped/${commit}`).digest('hex')}`;
        await command(['update-ref',ownerRef,filtered]);
        return {...delivery,commit:filtered,changedFiles,ownerRef,originalCommit:commit,
          retainedDeletionCount:retained.length,...(registryFix?{retainedTreeRegistrationCount:registryFix.count}:{})};
      } finally {
        await rm(temporary,{force:true});
      }
    },

    async commit(cwd, message, baseCommit = "", {signal,excludedPaths=[]}={}) {
      signal?.throwIfAborted();
      const command=(root,args,options={})=>git(root,args,{...options,signal});
      const base = baseCommit || await this.head(cwd);
      const inspected = await this.inspectChanges(cwd, base,undefined,{signal});
      const excluded=new Set(excludedPaths),changedFiles=inspected.changedFiles.filter(file=>!excluded.has(file));
      if (!changedFiles.length) {await pinCheckpoint(cwd,base,{signal});return base;}
      // A reviewer/Worker can stage runtime files itself. Build the product
      // commit with a private index, never their index or the user's index.
      const indexPath = path.join(baseDir, `product-${randomUUID()}.index`);
      // Resuming an existing worker can checkpoint before prepare() has ever
      // created this manager's reserve. The index writer owns its parent dir.
      await mkdir(path.dirname(indexPath), { recursive: true });
      const env = { GIT_INDEX_FILE: indexPath };
      let tree;
      try {
        await command(cwd, ['read-tree', base], { env });
        await addProjectChanges(command, cwd, changedFiles, env);
        tree = String(await command(cwd, ['write-tree'], { env })).trim();
      } finally {
        await rm(indexPath, { force: true });
      }
      if (tree === String(await git(cwd, ["rev-parse", `${base}^{tree}`])).trim()) {await pinCheckpoint(cwd,base,{signal});return base;}
      const identity = {
        GIT_AUTHOR_NAME: "Task Tree Worker",
        GIT_AUTHOR_EMAIL: "task-tree@local",
        GIT_COMMITTER_NAME: "Task Tree Worker",
        GIT_COMMITTER_EMAIL: "task-tree@local"
      };
      // Include all worker changes, including commits it made itself, as one delta.
      const commit=String(await command(cwd, ["commit-tree", tree, "-p", base, "-m", message], { env: identity })).trim();
      await pinCheckpoint(cwd,commit,{signal});
      return commit;
    },

    async integrate(integrationPath, commit, sourceCommit = "") {
      if (!commit || commit === sourceCommit) return { conflicts: [] };
      await importCommit(integrationPath,projectRoot,commit);
      // Older workers may have committed host state before inventory filtering
      // existed. Remove only that delta using a private index. Do not touch the
      // original commit, worker files, user index or live coordinator records.
      const parent = sourceCommit || String(await git(integrationPath, ['rev-parse', `${commit}^`])).trim();
      const delta = splitZero(await git(integrationPath, ['diff', '--no-renames', '--name-only', '-z', parent, commit, '--']));
      const included = new Set(await productChanges(integrationPath,delta,{git,ref:commit,projectRoot}));
      const excluded = delta.filter(file => !included.has(file));
      if (excluded.length) {
        const indexPath = path.join(baseDir, `integration-${randomUUID()}.index`);
        await mkdir(path.dirname(indexPath), { recursive: true });
        const env = { ...identity, GIT_INDEX_FILE: indexPath };
        try {
          await git(integrationPath, ['read-tree', commit], { env });
          // This index only constructs a tree from existing objects. Refreshing
          // its empty stat cache would rehash the entire unrelated worktree.
          await restoreIndexPaths(git,integrationPath,commit,parent,excluded,env);
          const tree = String(await git(integrationPath, ['write-tree'], { env })).trim();
          if (tree === String(await git(integrationPath, ['rev-parse', `${parent}^{tree}`])).trim()) return { conflicts: [] };
          commit = String(await git(integrationPath, ['commit-tree', tree, '-p', parent, '-m', 'Recover branch product changes without host state'], { env })).trim();
        } finally {
          await rm(indexPath, { force: true });
        }
      }
      try {
        await git(integrationPath, ["cherry-pick", commit], { env: identity });
        return { conflicts: [] };
      } catch (error) {
        const conflicts = splitZero(await git(integrationPath, ["diff", "--name-only", "--diff-filter=U", "-z"]).catch(() => ""));
        if (conflicts.length) {
          for (const file of conflicts) {
            if (file !== 'task-tree.md' && !/^subtrees\/[^/]+\.md$/.test(file) && !/^trees\/[^/]+\.md$/.test(file)) continue;
            try {
              const stages=splitZero(await git(integrationPath,['ls-files','--stage','-z','--',`:(literal)${file}`]));
              const hasBase=stages.some(entry=>entry.split('\t')[0].endsWith(' 1'));
              const base = hasBase?await git(integrationPath,['show',`:1:${file}`]):null;
              const ours = await git(integrationPath, ['show', `:2:${file}`]);
              const theirs = await git(integrationPath, ['show', `:3:${file}`]);
              const merged = mergeIndependentTreeFields(base, ours, theirs, {file});
              if (merged === null) continue;
              assertRenderableTree(merged);
              await writeFile(path.join(integrationPath, file), merged, 'utf8');
              await git(integrationPath, ['add', '--', file]);
            } catch {
              // Missing/structural/competing values remain for the conflict Agent.
            }
          }
          const remaining = splitZero(await git(integrationPath, ["diff", "--name-only", "--diff-filter=U", "-z"]));
          if (!remaining.length) {
            await this.continueIntegration(integrationPath);
            return { conflicts: [] };
          }
          error.code = "CHERRY_PICK_CONFLICT";
          error.files = remaining;
          throw error;
        }
        if (existsSync(path.join(String(await git(integrationPath, ["rev-parse", "--absolute-git-dir"])).trim(), "CHERRY_PICK_HEAD"))
          && !String(await git(integrationPath, ["status", "--porcelain"])).trim()) {
          await git(integrationPath, ["cherry-pick", "--skip"]);
          return { conflicts: [] };
        }
        await git(integrationPath, ["cherry-pick", "--abort"]).catch(() => {});
        throw error;
      }
    },

    async continueIntegration(integrationPath) {
      const conflicts = splitZero(await git(integrationPath, ["diff", "--name-only", "--diff-filter=U", "-z"]));
      if (conflicts.length) throw new Error(`仍有未解决的合并冲突：${conflicts.join(", ")}`);
      await git(integrationPath, ["add", "-A"]);
      if (!String(await git(integrationPath, ["diff", "--cached", "--name-only"])).trim()) {
        await git(integrationPath, ["cherry-pick", "--skip"]);
        return;
      }
      const identity = {
        GIT_AUTHOR_NAME: "Task Tree Conflict Resolver",
        GIT_AUTHOR_EMAIL: "task-tree@local",
        GIT_COMMITTER_NAME: "Task Tree Conflict Resolver",
        GIT_COMMITTER_EMAIL: "task-tree@local"
      };
      await git(integrationPath, ["cherry-pick", "--continue"], { env: identity });
    },

    async commitCandidateRepairs(candidatePath,{signal}={}) {
      signal?.throwIfAborted();
      const before = await this.head(candidatePath);
      const next = await this.commit(candidatePath, 'Repair integrated candidate', before,{signal});
      if (next === before) return false;
      await git(candidatePath, ['update-ref', 'HEAD', next, before]);
      // commit() deliberately uses a private index. Advance the candidate's
      // ordinary index only for the product paths just committed, otherwise
      // cherry-picking a child sees reverse staged edits against the new HEAD.
      // The path form of reset never writes working files; excluded host state
      // and any unrelated staging remain in this checkout's original index.
      const committed = splitZero(await git(candidatePath, ['diff', '--no-renames', '--name-only', '-z', before, next, '--']));
      await git(candidatePath, pathspecFileArgs(['reset', '-q', next]), { input: literalPathListInput(committed) });
      return true;
    },

    async abortIntegration(integrationPath) {
      await git(integrationPath, ["cherry-pick", "--abort"]).catch(() => {});
    },

    async removeWorker(workerPath, options = {}) {
      if (!workerPath) return;
      if (activeContextLocks.has(workerPath) || options.preserveContext) {
        try{return await this.checkpointWorkspace(workerPath,{owner:options.checkpointOwner});}
        finally{await releaseContextLock(workerPath);}
      }
      reviewInputOverlays.delete(workerPath);reviewInputProducts.delete(workerPath);reviewInputWriters.delete(workerPath);
      reviewInputParents.delete(workerPath);
      const discarded=await discardWorkspace(workerPath);
      if(discarded?.retained)return this.checkpointWorkspace(workerPath,{owner:options.checkpointOwner});
      await git(projectRoot,['update-ref','-d',checkpointRef(workerPath)]);
    },

    async summarize(integrationPath, snapshotCommit, { forReview = false, deferFiles = [] } = {}) {
      const changedFiles = splitZero(await git(integrationPath, ["diff", "--no-renames", "--name-only", "-z", snapshotCommit, "HEAD", "--"]));
      const stat = String(await git(integrationPath, ["diff", "--no-renames", "--stat", snapshotCommit, "HEAD", "--"])).trim();
      // Archives and host run traces remain available in the immutable Git
      // versions, but aren't business-source diffs. Inlining run.events makes
      // review input grow with every model delta and with Worker count.
      const executionCopies=new Set(deferFiles);
      const deferredFiles=changedFiles.filter(file=>(forReview && executionCopies.has(file))||/^(?:\.task-tree-runs\/|versions\/|scripts\/versions\/|scripts\/steps\/[^/]+\/runs\/|scripts\/steps\/[^/]+\/latest\/prompts\/)/.test(file)
        || /\.(?:pdf|docx?|pptx?|xlsx?|png|jpe?g|gif|webp|heic|tiff?)$/i.test(file));
      let patch = '';
      let deferredEvidence;
      {
        const deferred = new Set(deferredFiles);
        const inlinePatches = [];
        let inlineBytes = 0;
        let previewFull = false;
        const defer = file => { if (!deferred.has(file)) { deferred.add(file); deferredFiles.push(file); } };
        // `ls-tree` has no pathspec-file mode. Keep each argv batch bounded;
        // this also keeps a repository with a very large tree under maxBuffer.
        const baselineSizes = new Map(), baselineRead = new Set();
        for (const [index, file] of changedFiles.entries()) {
          if (deferred.has(file)) continue;
          // The preview is only an addressable subset, not the acceptance
          // boundary. Once full, don't spawn thousands of doomed git diffs.
          if (previewFull) { defer(file); continue; }
          let candidateBytes = 0;
          try {
            const info = await lstat(path.join(integrationPath, file));
            if (info.isFile() || info.isSymbolicLink()) candidateBytes = info.size;
          } catch (error) { if (error.code !== 'ENOENT') throw error; }
          if (!candidateBytes || candidateBytes > MAX_REVIEW_FILE_BYTES) {
            defer(file);
            continue;
          }
          // Read baseline sizes only as the preview frontier advances. A full
          // preview must not first enumerate every deferred baseline path.
          if (!baselineRead.has(file)) {
            const pending = changedFiles.slice(index, index + REVIEW_BASELINE_BATCH).filter(name => !deferred.has(name) && !baselineRead.has(name));
            for (const files of pathspecBatches(pending)) {
              const entries = treeEntries(await git(integrationPath,
                ['--literal-pathspecs', 'ls-tree', '-r', '-l', '-z', snapshotCommit, '--', ...files]));
              for (const name of files) { baselineRead.add(name); baselineSizes.set(name, entries.get(name)?.bytes || 0); }
            }
          }
          if ((baselineSizes.get(file) || 0) > MAX_REVIEW_FILE_BYTES) { defer(file); continue; }
          const item = String(await git(integrationPath, ["--literal-pathspecs", "diff", "--no-ext-diff", "--unified=2", snapshotCommit, "HEAD", "--", file]));
          const itemBytes = Buffer.byteLength(item);
          if (inlineBytes + itemBytes > MAX_REVIEW_PATCH_BYTES) {
            previewFull = true;
            defer(file);
            continue;
          }
          inlinePatches.push(item);
          inlineBytes += itemBytes;
        }
        patch = inlinePatches.join('\n');
        if (deferredFiles.length) deferredEvidence = { files: deferredFiles, baseCommit: snapshotCommit, candidateCommit: await this.head(integrationPath) };
      }
      return { changedFiles, stat, patchPreview: patch, patchTruncated: deferredFiles.length > 0,
        ...(deferredEvidence?{deferredEvidence}:{}) };
    },
    async restoreSourceTree(cwd,sourceCommit,treeFile,nodeId) {
      const files=new Set(String(await git(cwd,['ls-tree','-r','--name-only','-z',sourceCommit])).split('\0').filter(Boolean));
      return restoreLinkedTreeNode({projectRoot:cwd,treeFile,
        readMissing:async file=>files.has(file)?String(await git(cwd,['show',`${sourceCommit}:${file}`])):undefined},nodeId);
    },
    async readVersion(cwd, commit, file) { return String(await git(cwd,['show',`${commit}:${file}`])); },
    async sameVersion(cwd,left,right) { return String(await git(cwd,['rev-parse',`${left}^{tree}`])).trim()===String(await git(cwd,['rev-parse',`${right}^{tree}`])).trim(); },

    async accept({ integrationPath, deliveryCommit, snapshotCommit, changedFiles = [], resolveConflict, validateCandidate, onInvalidated, signal } = {}) {
      if (!changedFiles.length) return { appliedFiles: [] };
      if (deliveryCommit) {
        // Frozen worker deliveries are already pinned in the shared object
        // store. Only accept the exact single-parent delta; never treat an
        // unrelated commit's parent as the branch publication baseline.
        const parents = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(deliveryCommit)
          ? String(await git(projectRoot,
            ['rev-list','--parents','-n','1',deliveryCommit,'--'],{signal})).trim().split(' ')
          : [];
        if (parents.length !== 2 || parents[0] !== deliveryCommit || parents[1] !== snapshotCommit) {
          throw Object.assign(new Error('冻结交付的 Git 父提交与发布基线不一致'),{code:'WORKER_BASELINE_MISMATCH'});
        }
      }
      let attempt = 0;
      let replay, retryRef;
      try {
      for (;;) {
      signal?.throwIfAborted();
      const applyId = `apply-${randomUUID()}`;
      const objectEligible=Boolean(deliveryCommit&&!validateCandidate);
      const current = await this.prepare(applyId,objectEligible?{materialize:false}:{protect:true});
      let preserveFailedReview = false;
      let candidateReviewStarted = false;
      let deferredRelease = false;
      let primaryError;
      try {
        let commit = replay?.commit || deliveryCommit;
        let hasResolvedConflict = Boolean(replay);
        if (!commit) {
          const tree = String(await git(integrationPath, ["rev-parse", "HEAD^{tree}"])).trim();
          commit = String(await git(integrationPath, ["commit-tree", tree, "-p", snapshotCommit, "-m", "parallel result"], {
            env: { GIT_AUTHOR_NAME: "Task Tree", GIT_AUTHOR_EMAIL: "task-tree@local", GIT_COMMITTER_NAME: "Task Tree", GIT_COMMITTER_EMAIL: "task-tree@local" }
          })).trim();
          await pinCheckpoint(integrationPath,commit,{signal});
        }
        const objectTree=objectEligible?await mergeDeliveryObjects(git,projectRoot,current,replay?.baseCommit||snapshotCommit,commit):'';
        let candidatePath=current.integrationPath,candidateRef='HEAD';
        if(objectTree){
          candidatePath=projectRoot;
          candidateRef=String(await git(projectRoot,['commit-tree',objectTree,'-p',current.snapshotCommit,'-m','Merge frozen delivery'],{env:identity})).trim();
          await pinCheckpoint(current.integrationPath,candidateRef,{signal});
        }else{
        if(objectEligible)Object.assign(current,await this.prepare(applyId,{protect:true}));
        try {
          await this.integrate(current.integrationPath, commit, replay?.baseCommit || snapshotCommit);
        } catch (error) {
          if (error.code !== "CHERRY_PICK_CONFLICT" || !resolveConflict) throw error;
          await resolveConflict(current.integrationPath, error.files);
          hasResolvedConflict = true;
        }
        // The candidate now includes every live edit made since this run's
        // snapshot. Review this version, not the stale branch-only result.
        if (validateCandidate) {
          candidateReviewStarted = true;
          await validateCandidate(current.integrationPath, current.snapshotCommit, { attempt, candidateId: applyId, workspaceProtected:true });
          // Durable files written by the checker or its hooks are part of the
          // reviewed candidate even when they were not staged by that agent.
          // Capture them before deriving the patch from HEAD, otherwise they
          // disappear at the final worktree boundary.
          await this.commitCandidateRepairs(current.integrationPath,{signal});
        }
        }
        // A rename has TWO affected paths. Git --name-only with rename
        // detection returns only its destination, leaving the old file live.
        const appliedFiles = await productChanges(candidatePath,splitZero(await git(candidatePath, ["diff", "--no-renames", "--name-only", "-z", current.snapshotCommit, candidateRef, "--"])),objectTree?{git,ref:candidateRef,projectRoot}:{projectRoot});
        if (!appliedFiles.length) return { appliedFiles: [] };
        // The commit inventory above already includes checker/hook-created
        // files. Validate that exact delta once, rather than diffing and
        // enumerating the whole worktree again inside each review/repair.
        if(validateCandidate)await assertWorkspaceTreeFiles(current.integrationPath,appliedFiles);
        const baseline = new Map();
        const candidateEntries = new Map();
        for (const batch of pathspecBatches(appliedFiles)) {
          for (const [revision, entries] of [[current.snapshotCommit, baseline], [candidateRef, candidateEntries]]) {
            for (const [file, entry] of treeEntries(await git(candidatePath,
              ['--literal-pathspecs','ls-tree','-r','-l','-z',revision,'--',...batch]))) entries.set(file, entry);
          }
        }
        // Only the final base check and atomic apply share the project queue.
        // Model review and conflict resolution above run in independent candidates.
        const queuedAt=Date.now();
        const accepted = await serializeLiveIntegration(projectRoot, async () => {
          phaseTiming('live-integration-wait',projectRoot,queuedAt,false,false);
          return measurePhase('live-apply',projectRoot,async()=>{
          signal?.throwIfAborted();
          const treeMerges = new Map();
          const redundantFiles = new Set();
          const published=await localProductInventory(projectRoot,git);
          const liveLinks=new Map(published.gitlinks||[]);
          for(const batch of pathspecBatches(appliedFiles))for(const entry of splitZero(await git(projectRoot,
            ['--literal-pathspecs','ls-files','--stage','-z','--',...batch]))) {
            const tab=entry.indexOf('\t'),[mode,oid,stage]=entry.slice(0,tab).split(' ');
            if(mode==='160000'&&stage==='0'&&!liveLinks.has(entry.slice(tab+1)))liveLinks.set(entry.slice(tab+1),{mode,oid});
          }
          const readCandidate=async file=>{
            const entry=candidateEntries.get(file);
            if(!objectTree)return fileEntry(path.join(current.integrationPath,file),entry);
            if(!entry)return null;
            if(entry.mode==='160000')return {mode:entry.mode,content:Buffer.from(entry.oid)};
            if(entry.bytes<MAX_GIT_OUTPUT)return {mode:entry.mode,
              content:await git(projectRoot,['cat-file','blob',entry.oid],{encoding:'buffer'})};
            const temporary=path.join(current.runDir,`blob-${randomUUID()}`);
            try{
              await gitCommandToFile(projectRoot,['cat-file','blob',entry.oid],temporary,{signal,onTiming:gitTimingObserver});
              return {mode:entry.mode,content:await readFile(temporary)};
            }finally{await rm(temporary,{force:true});}
          };
          const readLive=async file=>{
            let entry=liveLinks.get(file);
            if(entry){
              const metadata=await lstat(path.join(projectRoot,file,'.git')).catch(error=>{if(error.code==='ENOENT'||error.code==='ENOTDIR')return null;throw error;});
              if(metadata){
                const observed=String(await git(path.join(projectRoot,file),['rev-parse','--verify','HEAD'])).trim();
                if(observed!==entry.checkoutOid)entry={mode:'160000',oid:observed};
              }
            }
            // Git trees record leaf entries, not container directories. When
            // a delivery replaces a directory/file prefix, compare the leaves;
            // read-tree -u still refuses to remove untracked user contents.
            if(!entry&&!baseline.has(file)){
              const info=await lstat(path.join(projectRoot,file)).catch(error=>{
                if(error.code==='ENOENT'||error.code==='ENOTDIR')return null;throw error;
              });
              if(!info||info.isDirectory())return null;
            }
            return fileEntry(path.join(projectRoot,file),entry);
          };
          for (const file of appliedFiles) {
            const originalEntry = baseline.get(file);
            const baseEntry = originalEntry?.mode || '';
            const liveEntry = await readLive(file);
            const live = liveEntry?.content || null;
            if ((!originalEntry && live === null) || (liveEntry && baseEntry === liveEntry.mode && matchesBlob(originalEntry, live))) continue;
            const reviewedEntry = candidateEntries.get(file);
            if ((!reviewedEntry && !liveEntry) || (liveEntry && reviewedEntry?.mode === liveEntry.mode && matchesBlob(reviewedEntry, live))) {
              redundantFiles.add(file);
              continue;
            }
            // Only a real concurrent change needs the original bytes for the
            // semantic merge/review checks below. Ordinary files need no show.
            const before = baseEntry === '160000' ? Buffer.from(originalEntry.oid) : baseEntry ? await git(candidatePath, ['show', `${current.snapshotCommit}:${file}`], { encoding: 'buffer' }) : null;
            // Another branch may have applied exactly this reviewed result,
            // e.g. initializing the same tree registry. This is not a new
            // candidate: omit its redundant patch, retaining the checked
            // independent files without another model review.
            const candidateEntry = await readCandidate(file);
            if (sameRegistryEntry(file, candidateEntry, liveEntry)) {
              redundantFiles.add(file);
              continue;
            }
            // The reviewed registry edit is still valid when the concurrent
            // edit only reserialized its base. Rebuild the patch on live bytes;
            // git apply cannot safely use a byte-different JSON context.
            if (before && sameRegistryEntry(file, { mode: baseEntry, content: before }, liveEntry)
              && (!candidateEntry || (candidateEntry.mode === baseEntry && candidateEntry.mode !== '120000'))) {
              treeMerges.set(file, { latest: live.toString('utf8'), merged: candidateEntry?.content.toString('utf8') ?? null });
              continue;
            }
            // Distinct semantic tree fields can commute, even though Git sees
            // one shared Markdown file. Competing fields/structure need re-review.
            if (before && live && candidateEntry && baseEntry === liveEntry.mode && baseEntry !== '120000' && baseEntry !== '160000' && (file === 'task-tree.md' || /^(subtrees|trees)\/[^/]+\.md$/.test(file))) {
              const candidate = candidateEntry.content.toString('utf8');
              const original = before.toString('utf8'), latest = live.toString('utf8');
              const structure = value => JSON.stringify({ nodes: parseTreeNodeFields(value).map(n => [n.id, n.title]), edges: value.match(/^# Edges\b[\s\S]*/m)?.[0] || '' });
              const ours = diffTreeMarkdown(original, candidate), concurrent = diffTreeMarkdown(original, latest);
              const keys = new Set(ours.map(change => `${change.nodeId}:${change.field}`));
              if (structure(original) === structure(candidate) && structure(original) === structure(latest)
                && !concurrent.some(change => keys.has(`${change.nodeId}:${change.field}`))) {
                const merged = mergeIndependentTreeFields(original, latest, candidate, {file});
                if (merged !== null) {
                  assertRenderableTree(merged);
                  treeMerges.set(file, { latest, merged });
                  continue;
                }
              }
            }
            return { invalidated: true, file, reason: '相关产物在检查期间发生变化' };
          }
          const pendingFiles = appliedFiles.filter(file => !redundantFiles.has(file));
          if (!pendingFiles.length) return { appliedFiles: [] };
          const hashBlob = async (mode, input) => ({ mode, oid: String(await git(projectRoot,
            ['hash-object','-w','--stdin'], { input })).trim() });
          for (const [file, { latest, merged }] of treeMerges) {
            baseline.set(file, await hashBlob(baseline.get(file).mode, latest));
            if (merged !== null) candidateEntries.set(file, await hashBlob(candidateEntries.get(file).mode, merged));
          }
          // Keep both trees scoped to pending paths. Git compares the live
          // worktree to the reviewed base before checkout; neither the user's
          // index nor the candidate's index participates. No patch encoding,
          // temporary patch file, or single-patch size limit.
          const env = { GIT_INDEX_FILE: path.join(current.runDir, 'delivery.index') };
          try {
          const productTree = await writeDeliveryTree(git, projectRoot, pendingFiles, candidateEntries, env);
          const baseTree = await writeDeliveryTree(git, projectRoot, pendingFiles, baseline, env);
          // Index entries built from object IDs have no working-tree stat
          // information. Refresh verifies those bytes and fills in the cache;
          // never use read-tree --reset -u, which would discard local edits.
          await git(projectRoot, ['update-index','--refresh','--ignore-submodules'], { env });
          const treeBefore = new Map();
          for (const file of pendingFiles) {
            if (!/\.md$/i.test(file) || /(^|\/)versions\//.test(file)) continue;
            const live = await readLive(file);
            const candidate = await readCandidate(file);
            const isTree = entry => entry && entry.mode !== '120000' && entry.mode !== '160000'
              && /^# (?:LLM Task Graph|Subtree Work Site)\b/m.test(entry.content.toString('utf8'));
            if (isTree(live) || isTree(candidate)) treeBefore.set(file, live?.content.toString('utf8') || '');
          }
          // Pin the complete local product inventory before applying/deleting
          // worktrees. Future tasks read live bytes at these paths, not stale
          // candidate content, so an interrupted apply cannot invent results.
          const previousProducts=await localProductInventory(projectRoot,git);
          const paths=new Set(await productChanges(projectRoot,previousProducts.paths));
          const gitlinks=new Map(previousProducts.gitlinks||[]);
          for(const file of pendingFiles){
            const entry=candidateEntries.get(file);
            if(entry)paths.add(file);else paths.delete(file);
            gitlinks.delete(file);
            if(entry?.mode==='160000'){
              const metadata=await lstat(path.join(projectRoot,file,'.git')).catch(error=>{if(error.code==='ENOENT'||error.code==='ENOTDIR')return null;throw error;});
              const checkoutOid=metadata?String(await git(path.join(projectRoot,file),['rev-parse','--verify','HEAD'])).trim():'';
              gitlinks.set(file,{mode:'160000',oid:entry.oid,checkoutOid});
            }
          }
          const productCommit=String(await git(candidatePath,
            ['commit-tree',productTree,'-p',current.snapshotCommit,'-m','IDE local product inventory'],{env:identity})).trim();
          // The inventory is a union under the same apply queue. Two disjoint
          // candidates may have reviewed concurrently against the same base;
          // publishing the second candidate's tree alone would forget the
          // first one's ignored outputs. Parents retain original file bytes.
          const blob=String(await git(projectRoot,['hash-object','-w','--stdin'],{
            input:JSON.stringify({schema:1,paths:[...paths].sort(),gitlinks:Object.fromEntries([...gitlinks].filter(([file])=>paths.has(file)))})+'\n'})).trim();
          const inventoryTree=String(await git(projectRoot,['mktree','-z'],{input:`100644 blob ${blob}\tpaths.json\0`})).trim();
          const inventoryCommit=String(await git(projectRoot,['commit-tree',inventoryTree,'-p',productCommit,
            ...(previousProducts.commit?['-p',previousProducts.commit]:[]),'-m','IDE local product handoff'],{env:identity})).trim();
          await git(projectRoot,['update-ref',localProductsRef(projectRoot),inventoryCommit]);
          await git(projectRoot, ['read-tree','-m','-u','--no-sparse-checkout','--no-recurse-submodules',baseTree,productTree], { env });
          const treeChanges = [];
          // Read back inside the apply queue. Comparing the worker snapshot
          // would wrongly attribute concurrent workers' edits to this receipt.
          for (const [treePath, before] of treeBefore) {
            const after = await fileEntry(path.join(projectRoot, treePath));
            const changes = diffTreeMarkdown(before, after?.content.toString('utf8') || '');
            if (changes.length) treeChanges.push({ treePath, changes });
          }
          return { appliedFiles: pendingFiles, treeChanges };
          } finally {
            await rm(env.GIT_INDEX_FILE,{force:true});
            await rm(env.GIT_INDEX_FILE+'.lock',{force:true});
          }
          });
        });
        if (!accepted.invalidated) return accepted;
        if (deliveryCommit && !validateCandidate && hasResolvedConflict) {
          // A different file changed during the merge. Replay the already
          // resolved delta against the next live snapshot. A fresh Git merge
          // still detects changes to the resolved files and asks only about
          // actual new conflicts. Reviewed candidates follow their own gate.
          const tree=String(await git(candidatePath,['rev-parse',`${candidateRef}^{tree}`],{signal})).trim();
          const baseCommit=current.snapshotCommit;
          const commit=String(await git(projectRoot,['commit-tree',tree,'-p',baseCommit,'-m','Resolved frozen delivery'],{env:identity,signal})).trim();
          retryRef ||= `refs/task-tree/merge-retries/${applyId}`;
          await git(projectRoot,['update-ref',retryRef,commit],{signal});
          replay={commit,baseCommit};
        }
        onInvalidated?.({ attempt, candidateId: applyId, file: accepted.file, reason: accepted.reason });
        attempt++;
      } catch (error) {
        primaryError=error;
        if(error.code==='REVIEW_INPUT_CHANGED'){
          preserveFailedReview=true;
          onInvalidated?.({file:error.file,reason:error.message,attempt,candidateId:applyId,phase:'during-review'});
          deferredRelease=true;
          void Promise.resolve(error.reviewPending).catch(()=>{}).finally(async()=>{
            try { await current.protection.release(); }
            finally { await this.cleanup({...current,runId:applyId}); }
          }).catch(()=>{});
          attempt++;
          continue;
        }
        // Cancellation and checker/tool failures are just as recoverable as a
        // negative verdict. Keep the exact latest candidate and return its
        // location; a Worker checkpoint alone cannot describe later changes.
        if (candidateReviewStarted || error.code === 'COMPLETION_REVIEW_FAILED') {
          preserveFailedReview = true;
          error.workspacePath ||= current.integrationPath;
          error.retainedWorkspaces = [...(error.retainedWorkspaces || []), {
            workspacePath:current.integrationPath,sourcePath:current.integrationPath,
            role:'review-candidate',candidateId:applyId
          }];
        }
        throw error;
      } finally {
        if(!deferredRelease){
          try{await current.protection?.release();}
          catch(error){
            if(!primaryError)throw error;
            preserveFailedReview=true;
            primaryError.workspacePath ||= current.integrationPath;
            primaryError.cleanupErrors=[...(primaryError.cleanupErrors||[]),{stage:'workspace-release',code:error.code,message:error.message}];
          }
        }
        if (!preserveFailedReview) await this.cleanup({ ...current, runId: applyId });
      }
      // A relevant live edit arrived during review. Rebuild against that edit,
      // resolve any real conflict and review the new merged candidate.
      }
      } finally {
        if(replay)await git(projectRoot,['update-ref','-d',retryRef,replay.commit]).catch(()=>{});
      }
    },

    async cleanup({ integrationPath, runId, preserveWorkspaces = [] } = {}) {
      const preserved = new Set(preserveWorkspaces.filter(Boolean).map(value=>path.resolve(value)).filter(existsSync));
      if (integrationPath) {
        if(!preserved.has(path.resolve(integrationPath)))await this.removeWorker(integrationPath);
        if (existsSync(integrationPath)) preserved.add(path.resolve(integrationPath));
      }
      if (!runId) return;
      const directory = runDir(runId);
      const entries = await readdir(directory, { withFileTypes: true }).catch(error => {
        if (error.code === 'ENOENT') return [];
        throw error;
      });
      for (const entry of entries) {
        const child = path.join(directory, entry.name);
        if (preserved.has(path.resolve(child))) continue;
        if (entry.isDirectory() && existsSync(path.join(child, '.git'))) {
          await this.removeWorker(child);
          if (existsSync(child)) preserved.add(path.resolve(child));
        }
      }
      // A context intentionally kept by removeWorker must not be erased by
      // the enclosing run-directory cleanup (or by a second removal above).
      if ([...preserved].some(candidate => candidate.startsWith(path.resolve(directory) + path.sep))) return;
      // Never recursively delete the enclosing directory: a concurrent
      // checkout may have appeared after readdir, or contain a partial draft
      // without its .git marker yet. Only remove an actually empty container.
      await rmdir(directory).catch(error=>{
        if(!['ENOENT','ENOTEMPTY','EEXIST'].includes(error.code))throw error;
      });
    }
  };
  // Checkpoint inventory and cold removal must cover the whole directory
  // transaction, not only each individual Git command. Otherwise a second
  // manager can commit the remover's half-missing files as authored deletions.
  const checkpointWorkspace=manager.checkpointWorkspace;
  manager.checkpointWorkspace=function(cwd,...args){return withStableDirectory(cwd,()=>checkpointWorkspace.call(this,cwd,...args));};
  const compactWorkspace=manager.compactWorkspace;
  manager.compactWorkspace=function(cwd,...args){return activateWorkspace(cwd,()=>compactWorkspace.call(this,cwd,...args));};
  // These are inclusive intervals, potentially nested or parallel. Consumers
  // retain each phase separately; they must never add them to Git elapsed time.
  for(const [method,phase] of Object.entries({materializeReviewInputs:'input-overlay',integrate:'integration',
    syncIntegration:'integration-sync',prepare:'project-snapshot',createWorker:'worker-prepare',accept:'delivery'})) {
    const operation=manager[method];
    manager[method]=function(...args){
      const cwd=method==='accept'?(args[0]?.integrationPath||projectRoot):typeof args[0]==='string'&&['integrate','syncIntegration','materializeReviewInputs'].includes(method)?args[0]:projectRoot;
      return measurePhase(phase,cwd,()=>operation.apply(this,args));
    };
  }
  return manager;
}
