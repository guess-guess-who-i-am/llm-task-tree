import { createHash } from 'node:crypto';
import { readFile, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';

// Shipped instructions are executable model context too; project state and secrets
// never enter this revision.
// A path-stable installation update must still invalidate a warm old process.
export async function runtimeRevision(kitDir) {
  const files = ['server.js'];
  for (const dir of ['server', 'scripts']) {
    const entries = await readdir(path.join(kitDir, dir), { withFileTypes: true });
    for (const entry of entries) if (entry.isFile() && /\.(js|mjs)$/.test(entry.name)
      && !/\.test\.|^test-/.test(entry.name)) files.push(`${dir}/${entry.name}`);
  }
  const assets=async relative=>{
    const entries=await readdir(path.join(kitDir,relative),{withFileTypes:true}).catch(error=>{if(error.code==='ENOENT')return [];throw error;});
    for(const entry of entries){
      if(entry.name.startsWith('.')||['node_modules','versions','steps','worker','isolated'].includes(entry.name)||/[.]test[.]js$|[.](?:orig|bak)$/.test(entry.name))continue;
      const name=relative+'/'+entry.name;
      if(entry.isDirectory())await assets(name);
      else if(entry.isFile()&&/\.(?:js|mjs|css|html|svg)$/.test(entry.name))files.push(name);
    }
  };
  await assets('public');
  const contextFiles=async relative=>{
    const entries=await readdir(path.join(kitDir,relative),{withFileTypes:true}).catch(error=>{if(error.code==='ENOENT')return [];throw error;});
    for(const entry of entries){
      if(entry.name.startsWith('.')||['node_modules','versions','steps','worker','isolated'].includes(entry.name)||/[.]test[.]js$|[.](?:orig|bak)$/.test(entry.name))continue;
      const name=relative+'/'+entry.name;
      if(entry.isDirectory())await contextFiles(name);
      else if(entry.isFile())files.push(name);
    }
  };
  await contextFiles('skills');
  await contextFiles('templates');
  for(const name of ['AGENTS.task-tree.md','AGENTS.node-writing.md']){
    try{await readFile(path.join(kitDir,name));files.push(name);}catch(error){if(error.code!=='ENOENT')throw error;}
  }
  const hash = createHash('sha256');
  for (const file of files.sort()) hash.update(file).update('\0').update(await readFile(path.join(kitDir, file))).update('\0');
  return hash.digest('hex');
}

// Hash the broker's executable dependency closure, including its spawned MCP
// entry. UI-only files and local experiment scripts must not create a new global
// worker, and identical installed copies must share a generation.
export async function workerRuntimeRevision(kitDir) {
  const root=path.resolve(kitDir), sources=new Map();
  const visit=async file=>{
    if(sources.has(file))return;
    const content=await readFile(path.join(root,file),'utf8');
    sources.set(file,content);
    // These authored ESM runtime sources use explicit relative module paths.
    // Follow static imports, re-exports and literal dynamic imports; cycles are
    // deduplicated before traversal. Never load modules or read user data.
    for(const match of content.matchAll(/\b(?:from\s*|import\s*\(\s*|import\s*)(['"])(\.[^'"]+)\1/g)){
      const target=path.resolve(root,path.dirname(file),match[2]);
      const relative=path.relative(root,target);
      if(relative.startsWith('..'+path.sep)||path.isAbsolute(relative)||!/[.](?:[cm]?js|json)$/.test(relative))continue;
      await visit(relative.split(path.sep).join('/'));
    }
  };
  await visit('server/shared-agent-worker.js');
  await visit('scripts/mcp-server.mjs');
  const hash=createHash('sha256');
  for(const [file,content] of [...sources].sort(([a],[b])=>a.localeCompare(b)))hash.update(file).update('\0').update(content).update('\0');
  return hash.digest('hex');
}

// Paused runs have durable checkpoints but no live model/worker execution;
// they are safe to restart and must not pin an old runtime forever.
const active = status => !['completed', 'failed', 'stopped', 'accepted', 'blocked', 'planned', 'paused'].includes(status);

// This directory also stores verification evidence and checkpoints. Only run
// records have a lifecycle: ordinary JSON evidence must not pin an idle process.
// Preserve conservative handling of partial/corrupt runs, including a missing
// status in a UUID-named run file or a record with a run ID/jobs field.
const runIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const runRecord = (filename, value) => runIdPattern.test(filename.slice(0, -5)) ||
  (value && typeof value === 'object' && (Object.hasOwn(value, 'status') ||
    Object.hasOwn(value, 'jobs') || (typeof value.id === 'string' && runIdPattern.test(value.id))));

// Older servers have no runtime stamp. Before replacing their process, establish
// project identity and inactivity; an unavailable/unknown status is not idle.
export async function projectServiceIdle(url, projectRoot, { fetchImpl = fetch } = {}) {
  try {
    // Probes must not count as client use, or an untouched project never idles.
    const probe = { 'x-task-tree-probe': '1' };
    const project = await fetchImpl(`${url}/api/project`, { headers: probe, signal: AbortSignal.timeout(1500) });
    if (!project.ok || await realpath((await project.json()).root) !== await realpath(projectRoot)) return false;
    const response = await fetchImpl(`${url}/api/codex/runs?view=status`, { headers: probe, signal: AbortSignal.timeout(1500) });
    const runs = response.ok ? (await response.json()).runs : undefined;
    if (!Array.isArray(runs) || runs.some(run => active(run.status))) return false;
    // Legacy standalone planners are not included in the direct-node endpoint.
    const dir = path.join(projectRoot, '.task-tree-runs');
    const entries = await readdir(dir, { withFileTypes: true }).catch(error => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    for (const entry of entries) if (entry.isFile() && entry.name.endsWith('.json') && entry.name !== 'context-index.json') {
      const file = path.join(dir, entry.name);
      const run = await readFile(file, 'utf8').then(JSON.parse).catch(error => {
        if (error.code === 'ENOENT') return undefined;
        throw error;
      });
      if (run === undefined) continue; // A concurrently removed file is no longer a durable run.
      if (runRecord(entry.name, run) && active(run?.status)) return false;
    }
    return true;
  } catch { return false; }
}
