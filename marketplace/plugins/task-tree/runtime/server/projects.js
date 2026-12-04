import {createConnection} from 'node:net';
import { existsSync, readFileSync, realpathSync, statSync, readdirSync, mkdirSync, writeFileSync, renameSync } from "node:fs";
import os from 'node:os';
import path from "node:path";
import { spawn, execFile } from "node:child_process";
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { localNetworkEnvironment } from './network-environment.js';
import { runtimeRevision } from './runtime-revision.js';
import {isEphemeralWorkspace} from './candidate-service-lifetime.js';

const HOST = "127.0.0.1";
const START_TIMEOUT_MS = 20000;
const exec = promisify(execFile);
const pendingProjectStarts = new Map();

async function refreshManagedProject(root, runtime, port) {
  if (process.platform !== 'darwin' || !existsSync(path.join(runtime.kitDir, 'scripts/project-service-macos.mjs'))) return;
  const label = 'local.task-tree.project-' + createHash('sha256').update(root).digest('hex').slice(0, 16);
  // Never install a competing managed process over an unmanaged listener.
  if (!await exec('launchctl', ['print', `gui/${process.getuid()}/${label}`]).then(()=>true,()=>false)) return;
  await exec(process.execPath, [path.join(runtime.kitDir, 'scripts/project-service-macos.mjs'), 'start',
    runtime.stubDir, root, String(port), HOST,
    process.env.TASK_TREE_GLOBAL_ENV_FILE || path.resolve(runtime.kitDir, '..', '..', '.env')]);
}

// macOS exposes /var as a symlink to /private/var. Keep the path spelling that the
// caller supplied for UI/config output, but use the physical path for identity and
// stable-port calculations so the same project cannot receive two URLs.
function canonicalPath(value) {
  const resolved = path.resolve(value || "");
  try { return realpathSync.native(resolved); } catch { return resolved; }
}

function canonicalKey(value) {
  return canonicalPath(value).replace(/\\/g, "/").toLowerCase();
}

/**
 * Where the installer records every project it has touched, so one graph window can reach the
 * others instead of making people hunt for each project's launcher.
 */
export function registryFile(env = process.env) {
  const base = env.LOCALAPPDATA || env.APPDATA || env.HOME || os.homedir();
  return path.join(base, "LLMTaskTree", "projects.json");
}

/**
 * Same derivation as `stablePort()` in scripts/mcp-server.mjs and the PowerShell launcher: a
 * project always answers on the same URL, so switching to it never needs a port lookup.
 */
export function stablePortFor(projectRoot) {
  let hash = 0;
  for (const char of canonicalKey(projectRoot)) {
    hash = (hash * 31 + char.charCodeAt(0)) % 100000;
  }
  return 5178 + (hash % 800);
}

/** The registry is written by PowerShell, so it can carry a BOM and either shape. */
export function readRegistry(file) {
  if (!file) return [];
  const roots = [];
  if (existsSync(file)) try {
    const parsed = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
    const list = Array.isArray(parsed) ? parsed : parsed?.projects;
    if (Array.isArray(list)) roots.push(...list.map(entry=>String(entry?.root || entry || '')).filter(Boolean));
  } catch { /* Read per-project records even when the legacy manifest is bad. */ }
  const records = path.join(path.dirname(file),'projects');
  for (const entry of directoryEntries(records)) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    try {
      const record=JSON.parse(readFileSync(path.join(records,entry.name),'utf8'));
      if(typeof record.root === 'string' && record.root)roots.push(record.root);
    } catch { /* A stale/unreadable record does not hide other projects. */ }
  }
  return roots;
}

/** A registry entry is only useful if the folder still exists and still holds a tree. */
export function projectTreeFile(root) {
  for (const candidate of ["task-tree.md", "task-trees.json"]) {
    const full = path.join(root, candidate);
    if (existsSync(full)) return full;
  }
  return "";
}

function touchedAt(file) {
  try {
    return statSync(file).mtimeMs;
  } catch {
    return 0;
  }
}

/**
 * The switcher's list: live projects only, most recently worked on first.
 *
 * Dropping entries whose folder is gone is what quietly clears the mojibake ghosts an older
 * PowerShell console left in the registry — they point at paths that never existed.
 */
function directoryEntries(dir) {
  try { return readdirSync(dir,{withFileTypes:true}); } catch { return []; }
}

function temporaryProject(root) {
  const full = canonicalKey(root), temporary = canonicalKey(os.tmpdir());
  return full === temporary || full.startsWith(temporary + '/');
}

// This is the storage namespace owned by parallel-worktree.js, not a user
// project. Check both lexical and physical paths so aliases cannot expose it.
function reservedWorkspace(root) {
  return [path.resolve(root),canonicalPath(root)].some(value =>
    /(?:^|\/)备用\/IDE分支(?:\/|$)/i.test(value.replace(/\\/g,'/')));
}

// Durable benchmark fixtures are not necessarily under os.tmpdir(). Their
// explicit marker (on the project or its container) survives restarts and works
// across shared runtime copies. Do not guess from user project/folder names.
function internalProject(root) {
  for (const start of new Set([path.resolve(root),canonicalPath(root)])) {
    let dir = start;
    for (;;) {
      if (existsSync(path.join(dir,'.task-tree-internal-project'))) return true;
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return false;
}

export function registerProject(root, {file = registryFile()} = {}) {
  if (!projectTreeFile(root) || temporaryProject(root) || reservedWorkspace(root) || internalProject(root)) return;
  // Each project owns one record, so simultaneous server starts never replace
  // one another's manifest. Keep reading the old Windows installer manifest.
  const records=path.join(path.dirname(file),'projects');
  const target=path.join(records,createHash('sha256').update(canonicalKey(root)).digest('hex')+'.json');
  if(existsSync(target))return;
  mkdirSync(records,{recursive:true});
  const pending = `${target}.${process.pid}.tmp`;
  writeFileSync(pending,JSON.stringify({root:path.resolve(root)})+'\n','utf8');
  renameSync(pending,target);
}

/** Installed macOS services predate the cross-platform recent-project registry.
 * Inspect only our own service records and bounded common workspace folders;
 * never crawl project contents, Git worktrees or the whole disk. */
function discoveredProjects({homeDir,searchRoots}) {
  const roots = [];
  const services = path.join(homeDir,'Library/LaunchAgents');
  const decode = text => text.replace(/&(amp|lt|gt|quot|apos);/g,(_,key)=>({amp:'&',lt:'<',gt:'>',quot:'"',apos:"'"})[key]);
  for (const entry of directoryEntries(services)) {
    if (!entry.isFile() || !/^local\.task-tree\.project-.*\.plist$/.test(entry.name)) continue;
    try {
      const xml = readFileSync(path.join(services,entry.name),'utf8');
      const root = xml.match(/<key>WorkingDirectory<\/key>\s*<string>([^<]+)<\/string>/)?.[1];
      if (root) roots.push(decode(root));
    } catch { /* Removed service record: try the remaining records. */ }
  }
  for (const folder of searchRoots) {
    if (!folder) continue;
    if (projectTreeFile(folder)) roots.push(folder);
    for (const entry of directoryEntries(folder)) {
      if (entry.name.startsWith('.') || ['node_modules','versions','llm-task-tree-kit','marketplace'].includes(entry.name)) continue;
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const root = path.join(folder,entry.name);
      if (projectTreeFile(root)) roots.push(root);
    }
  }
  return roots.filter(root => !temporaryProject(root) || canonicalKey(root).startsWith(canonicalKey(homeDir) + '/'));
}

export function describeProjects({ file = registryFile(), currentRoot = "", homeDir = os.homedir(),
  searchRoots = [path.join(homeDir,'Desktop'),path.join(homeDir,'Documents'),...(currentRoot ? [path.dirname(currentRoot)] : [])] } = {}) {
  const seen = new Set();
  const projects = [];
  const currentKey = currentRoot ? canonicalKey(currentRoot) : '';
  const roots = [...readRegistry(file),...discoveredProjects({homeDir,searchRoots})];
  if (currentRoot) roots.unshift(currentRoot);

  for (const raw of roots) {
    let root;
    try {
      root = path.resolve(raw);
    } catch {
      continue;
    }
    const key = canonicalKey(root);
    if (seen.has(key)) continue;
    seen.add(key);
    if (!existsSync(root)) continue;
    const treeFile = projectTreeFile(root);
    if (!treeFile) continue;
    // Filter every discovery channel, including records from past versions.
    // Directly opening a retained workspace does not make it a user project.
    if (reservedWorkspace(root)) continue;
    // Apply to every source, including legacy registry records and launchd
    // discovery. An explicitly opened internal project remains usable locally.
    if (key !== currentKey && internalProject(root)) continue;
    projects.push({
      root,
      name: path.basename(root),
      port: stablePortFor(root),
      current: key === currentKey,
      touchedAt: touchedAt(treeFile)
    });
  }

  return projects.sort((a, b) => Number(b.current) - Number(a.current) || b.touchedAt - a.touchedAt);
}

/**
 * The shared release named by a project stub owns execution; embedded development
 * checkouts are used only when no shared release is configured.
 */
export function resolveRuntime(root, fallbackKitDir = "") {
  const stubDir = path.join(root, "llm-task-tree");
  const configFile = path.join(stubDir, "task-tree.config.json");
  if (existsSync(configFile)) {
    try {
      const shared = JSON.parse(readFileSync(configFile, "utf8").replace(/^\uFEFF/, "")).sharedKitDir;
      const sharedRoot = shared && path.resolve(stubDir, shared);
      if (sharedRoot && existsSync(path.join(sharedRoot, "server.js"))) {
        return { kitDir: sharedRoot, stubDir };
      }
    } catch {
      // fall through to the other candidates
    }
  }
  if (fallbackKitDir && existsSync(path.join(fallbackKitDir, "server.js"))) {
    return { kitDir: path.resolve(fallbackKitDir), stubDir: existsSync(stubDir) ? stubDir : "" };
  }
  if (existsSync(path.join(root, "server.js"))) return { kitDir: root, stubDir: existsSync(stubDir) ? stubDir : root };
  return null;
}

/** True only when something on that port is serving *this* project, not a stale neighbour. */
export async function probeProject(root, port, { fetchImpl = fetch, timeoutMs = 1200 } = {}) {
  return Boolean(await projectInfo(root, port, { fetchImpl, timeoutMs }));
}

/** Return the serving instance identity after validating its project root. */
export async function projectInfo(root, port, { fetchImpl = fetch, timeoutMs = 1200 } = {}) {
  try {
    const response = await fetchImpl(`http://${HOST}:${port}/api/project`, {
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (!response.ok) return null;
    const project = await response.json();
    return canonicalKey(project.root || "") === canonicalKey(root) ? project : null;
  } catch {
    return null;
  }
}

/** Shared by project switching and MCP. A reachable old runtime is not an
 * updated runtime; keep it usable while explicitly reporting the pending update.
 * Inspection alone must never replace a process (refresh=false). */
export async function ensureProjectRuntime(root, port, {
  runtime, serving, fetchImpl = fetch, refreshImpl = refreshManagedProject,
  refresh = true, timeoutMs = START_TIMEOUT_MS,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
} = {}) {
  const desiredRevision = runtime ? await runtimeRevision(runtime.kitDir).catch(() => '') : '';
  const isCurrent = project => Boolean(desiredRevision && project.runtimeRevision === desiredRevision);
  let current = serving || await projectInfo(root, port, {fetchImpl});
  if (!current) throw new Error(`项目服务不可达：${root}`);
  let updateError = '';
  if (!isCurrent(current) && runtime && refresh) {
    try { await refreshImpl(root, runtime, port); }
    catch (error) { updateError = error.message; }
    const deadline = Date.now() + timeoutMs;
    // A deferred/no-op refresh leaves the old listener reachable. Return that
    // fact immediately, not a misleading 20-second startup failure. Only wait
    // while a replacement is actually between listeners.
    do {
      current = await projectInfo(root, port, {fetchImpl});
      if (current) break;
      await sleep(100);
    } while (Date.now() < deadline);
    if (!current) throw new Error(`项目服务更新后没有恢复：${root}`);
  }
  const updatePending = !isCurrent(current);
  return {project:current, runtimeRevision:current.runtimeRevision || null,
    desiredRevision:desiredRevision || null, pid:current.pid || null,
    instanceId:current.instanceId || null, updatePending,
    ...(updatePending ? {updateWarning:`当前服务仍为旧版或版本无法核对；现有任务与成果保留，更新尚未生效。${updateError ? ` ${updateError}` : ''}`} : {})};
}

/**
 * Hands back a URL that is already serving `root`, starting a detached server when nobody answers.
 *
 * The child is detached on purpose: switching projects must not tie the new window's lifetime to
 * the window the user is about to navigate away from.
 */
export async function ensureProjectServer(root, {
  fallbackKitDir = "",
  spawnImpl = spawn,
  fetchImpl = fetch,
  refreshImpl = refreshManagedProject,
  timeoutMs = START_TIMEOUT_MS,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
} = {}) {
  const key = canonicalKey(root);
  const existing = pendingProjectStarts.get(key);
  if (existing) return existing;
  const operation = ensureProjectServerOnce(root, {
    fallbackKitDir, spawnImpl, fetchImpl, refreshImpl, timeoutMs, sleep
  });
  pendingProjectStarts.set(key, operation);
  try { return await operation; }
  finally { if (pendingProjectStarts.get(key) === operation) pendingProjectStarts.delete(key); }
}

// HTTP health and TCP ownership are different facts. A timed-out process may
// still hold the port while draining; never spawn a competitor on that signal.
export async function portIsListening(port) {
 return new Promise(resolve=>{
  const socket=createConnection({host:HOST,port});
  const finish=value=>{socket.destroy();resolve(value);};
  socket.once('connect',()=>finish(true));socket.once('error',()=>finish(false));
  socket.setTimeout(500,()=>finish(true));
 });
}

async function ensureProjectServerOnce(root, {
  fallbackKitDir = "",
  spawnImpl = spawn,
  fetchImpl = fetch,
  refreshImpl = refreshManagedProject,
  timeoutMs = START_TIMEOUT_MS,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
} = {}) {
  const resolved = path.resolve(root);
  if (!existsSync(resolved)) throw new Error(`项目目录不在了：${resolved}`);
  if (!projectTreeFile(resolved)) throw new Error(`这个目录里没有任务树：${resolved}`);

  const preferredPort = stablePortFor(resolved);
  let port = preferredPort;
  try {
    const marker = Number(readFileSync(path.join(resolved, '.task-tree-port'), 'utf8').trim());
    if (Number.isInteger(marker) && marker > 0 && marker <= 65535
      && await probeProject(resolved, marker, {fetchImpl})) port = marker;
  } catch { /* An absent/stale marker cannot select another project's listener. */ }
  const url = `http://${HOST}:${port}`;
  const runtime = resolveRuntime(resolved, fallbackKitDir);
  const serving = await projectInfo(resolved, port, { fetchImpl });
  if (serving) {
    const {project, ...status} = await ensureProjectRuntime(resolved, port, {
      runtime, serving, fetchImpl, refreshImpl, timeoutMs, sleep
    });
    return {url, port, started:false, ...status};
  }

  if (!runtime) throw new Error(`找不到能跑这个项目的 server.js：${resolved}`);
  if(await portIsListening(port))throw Object.assign(new Error(
    `端口 ${port} 已被占用，但任务图服务无响应；未重复启动进程。请检查该项目的服务退出状态与 .task-tree-server.log：${resolved}`),
    {code:'PROJECT_SERVICE_UNRESPONSIVE',port,projectRoot:resolved});

  const child = spawnImpl(process.execPath, [path.join(runtime.kitDir,'scripts/project-service.mjs')], {
    cwd: runtime.kitDir,
    env: {
      ...await localNetworkEnvironment(),
      HOST,
      PORT: String(port),
      TASK_TREE_STUB_DIR: runtime.stubDir,
      TASK_TREE_PROJECT_ROOT: resolved,
      TASK_TREE_SHARED_RUNTIME: runtime.kitDir,
      TASK_TREE_SERVICE_STATE_FILE: '', TASK_TREE_REMOTE_READY_FILE: '',
      TASK_TREE_SERVER_OWNER_PID:isEphemeralWorkspace(resolved)?String(process.pid):''
    },
    detached: true,
    stdio: "ignore"
  });
  child.unref?.();

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const current = await projectInfo(resolved, port, { fetchImpl, timeoutMs: 800 });
    if (current) {
      const {project, ...status} = await ensureProjectRuntime(resolved, port, {
        runtime, serving:current, refresh:false
      });
      return { url, port, started: true, kitDir: runtime.kitDir, ...status };
    }
    await sleep(400);
  }
  throw new Error(`${resolved} 的任务图服务没在 ${Math.round(timeoutMs / 1000)}s 内起来（端口 ${port}）`);
}
