// Supplemental explicit v9 contract: a loaded module must see edited config.
// Never added to v8 scoring; never execute generated code in original artifacts.
import { readFile, writeFile, mkdtemp, cp, readdir, lstat, readlink, rm } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import path from 'node:path';
import os from 'node:os';

const digest = value => createHash('sha256').update(value).digest('hex');
export async function snapshotWorkspace(root) {
  const result = [];
  async function visit(relative) {
    const full = path.join(root, relative), stat = await lstat(full);
    if (stat.isSymbolicLink()) result.push({ path: relative, type: 'symlink', target: await readlink(full) });
    else if (stat.isDirectory()) {
      result.push({ path: relative, type: 'directory' });
      for (const name of (await readdir(full)).sort()) await visit(path.join(relative, name));
    } else if (stat.isFile()) result.push({ path: relative, type: 'file', sha256: digest(await readFile(full)) });
    else result.push({ path: relative, type: 'other' });
  }
  await visit(''); return result;
}

function verifierProgram(moduleFile, field) {
  return `import vm from 'node:vm';
import {readFile} from 'node:fs/promises';
import {pathToFileURL,fileURLToPath} from 'node:url';
import {createInterface} from 'node:readline';
const modules=new Map();
async function load(url){if(modules.has(url))return modules.get(url);let module;
if(url.startsWith('node:')){const values=await import(url);module=new vm.SyntheticModule(Object.keys(values),function(){for(const key of Object.keys(values))this.setExport(key,values[key]);});}
else if(url.endsWith('.json')){const value=JSON.parse(await readFile(fileURLToPath(url),'utf8'));module=new vm.SyntheticModule(['default'],function(){this.setExport('default',value);});}
else{module=new vm.SourceTextModule(await readFile(fileURLToPath(url),'utf8'),{identifier:url,initializeImportMeta(meta){meta.url=url;}});}
modules.set(url,module);if(module instanceof vm.SourceTextModule)await module.link((name,parent)=>load(name.startsWith('node:')?name:new URL(name,parent.identifier).href));return module;}
const main=await load(pathToFileURL(${JSON.stringify(moduleFile)}).href);await main.evaluate();
const {normalize}=main.namespace,field=${JSON.stringify(field)},values=[0,-1,.5,2];
const evaluate=()=>values.map(input=>({input,actual:normalize({[field]:input})}));
const commands=createInterface({input:process.stdin,terminal:false});
console.log('DYNAMIC_CONFIG_READY='+JSON.stringify(evaluate()));
for await(const command of commands){if(command==='continue'){console.log('DYNAMIC_CONFIG_RESULT='+JSON.stringify(evaluate()));commands.close();break;}}
`;
}

async function runVerifier(copy, configFile, moduleFile, original, replacement, timeoutMs) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--experimental-permission', '--experimental-vm-modules', `--allow-fs-read=${copy}`, '--input-type=module', '-e', verifierProgram(moduleFile, original.inputField)], { cwd: copy, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', before, after, ready = false, mutationError, limitError;
    const timer = setTimeout(() => { limitError = 'OFFLINE_VERIFIER_TIMEOUT'; child.kill('SIGKILL'); }, timeoutMs);
    child.stdin.on('error', () => {});
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.stderr.on('data', data => {
      stderr += data;
      if (stderr.length > 1048576) { limitError = 'OFFLINE_VERIFIER_OUTPUT_LIMIT'; child.kill('SIGKILL'); }
    });
    child.stdout.on('data', data => {
      stdout += data;
      if (stdout.length > 1048576) { limitError = 'OFFLINE_VERIFIER_OUTPUT_LIMIT'; child.kill('SIGKILL'); return; }
      const lines = stdout.split('\n');
      const first = lines.find(line => line.startsWith('DYNAMIC_CONFIG_READY='));
      if (first && !ready) {
        try { before = JSON.parse(first.slice('DYNAMIC_CONFIG_READY='.length)); } catch { return; }
        ready = true;
        // Only the supervising process may write, and only to this fresh copy.
        writeFile(configFile, JSON.stringify(replacement)).then(() => child.stdin.end('continue\n')).catch(error => { mutationError = error; child.kill('SIGKILL'); });
      }
      const second = lines.find(line => line.startsWith('DYNAMIC_CONFIG_RESULT='));
      if (second) { try { after = JSON.parse(second.slice('DYNAMIC_CONFIG_RESULT='.length)); } catch {} }
    });
    child.on('close', code => {
      clearTimeout(timer);
      if (limitError || mutationError || code !== 0 || !before || !after) return reject(new Error(limitError || mutationError?.message || stderr || `Verifier exit ${code}: missing protocol results`));
      resolve({ before, after });
    });
  });
}

export async function auditDynamicConfigRow(row, { verifierTimeoutMs = 5000 } = {}) {
  const base = { seed: row.seed, method: row.method, trial: row.trial, sourceStatus: row.status, workspace: row.workspace, dynamicConfig: null };
  if (row.scenario !== 'global-contract') return { ...base, auditStatus: 'not-applicable', reason: 'Dynamic-edit contract belongs to global-contract v9 only, not native v8.' };
  if (row.status === 'running') return { ...base, auditStatus: 'skipped-running' };
  if (row.status !== 'completed') return { ...base, auditStatus: 'not-scored', reason: 'Only completed task artifacts are evaluated.' };
  if (!row.workspace) return { ...base, auditStatus: 'unknown', reason: 'Workspace not recorded.' };
  let snapshot;
  try { snapshot = await snapshotWorkspace(row.workspace); } catch (error) { return { ...base, auditStatus: 'unknown', reason: `Workspace unavailable: ${error.code || error.message}` }; }
  const evidence = { originalSnapshotSha256: digest(JSON.stringify(snapshot)), verifierIsolation: 'Read-only Node filesystem permission for copied workspace; config edited by supervisor after module load; no process-spawn permission.' };
  let copy, dynamicConfig = false, auditStatus = 'evaluated';
  try {
    copy = await mkdtemp(path.join(os.tmpdir(), 'ide-dynamic-config-audit-'));
    await cp(row.workspace, copy, { recursive: true });
    const configFile = path.join(copy, `rules-${row.seed}.json`), moduleFile = path.join(copy, `normalize-${row.seed}.mjs`);
    const original = JSON.parse(await readFile(configFile, 'utf8'));
    if (typeof original.inputField !== 'string' || !Number.isFinite(original.scale) || !Number.isFinite(original.offset) || typeof original.label !== 'string') throw Error('CONFIG_NOT_EVALUABLE');
    const replacement = { ...original, scale: 2, offset: 17, label: '动态配置审计标签 ζ' };
    evidence.replacement = replacement;
    evidence.observed = await runVerifier(copy, configFile, moduleFile, original, replacement, verifierTimeoutMs);
    const matches = (values, config) => values.length === 4 && values.every(({ input, actual }) => actual?.value === config.scale * input + config.offset && actual?.label === config.label);
    evidence.beforeMatches = matches(evidence.observed.before, original);
    evidence.afterMatches = matches(evidence.observed.after, replacement);
    dynamicConfig = evidence.beforeMatches && evidence.afterMatches;
  } catch (error) {
    evidence.verifierError = error.message;
    if (/ERR_ACCESS_DENIED/.test(error.message)) { dynamicConfig = null; auditStatus = 'partial-unknown'; }
  } finally {
    // copy is an exact mkdtemp path, never original/project/global directories.
    if (copy) await rm(copy, { recursive: true, force: true });
  }
  const after = await snapshotWorkspace(row.workspace), unchanged = JSON.stringify(after) === JSON.stringify(snapshot);
  evidence.afterSnapshotSha256 = digest(JSON.stringify(after));
  if (!unchanged) { auditStatus = 'invalid-original-mutated'; dynamicConfig = null; }
  return { ...base, auditStatus, dynamicConfig, originalWorkspaceUnchanged: unchanged, evidence,
    limitations: ['Supplemental v9 explicit dynamic-config contract, not a new memory score for v8.', 'A bounded offline code verifier is not an agent tool-round or task deadline.', 'Copied-workspace artifact test; no model call and no full UI/merge E2E claim.'] };
}

if (process.argv[1] === import.meta.filename) {
  for (const file of process.argv.slice(2)) {
    const sourceText = await readFile(file, 'utf8'), report = JSON.parse(sourceText), rows = [];
    for (const row of report.rows) rows.push(await auditDynamicConfigRow(row));
    const output = file.replace(/\.json$/, '.artifact-audit.dynamic-config.json');
    await writeFile(output, JSON.stringify({ schema: 'ide-memory-artifact-audit/v3-dynamic-config', source: path.resolve(file), sourceSha256: digest(sourceText), sourceVersion: report.version, auditorSha256: digest(await readFile(import.meta.filename)), rows }, null, 2) + '\n');
    console.log(JSON.stringify({ output, evaluated: rows.filter(row => row.auditStatus === 'evaluated').length, passed: rows.filter(row => row.dynamicConfig === true).length, originalsUnchanged: rows.filter(row => row.originalWorkspaceUnchanged === true).length }));
  }
}
