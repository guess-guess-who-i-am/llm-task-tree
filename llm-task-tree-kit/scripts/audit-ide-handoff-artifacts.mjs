import { readFile, writeFile, mkdtemp, cp, access } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { parseTreeNodeFields } from '../server/tree-quality.js';

const execute = promisify(execFile);
export function expectedContract(row) {
  const seed = row.seed;
  const spec = { target: seed % 2 ? 'N_RIGHT' : 'N_LEFT', other: seed % 2 ? 'N_LEFT' : 'N_RIGHT',
    file: `rules-${seed}.json`, code: `normalize-${seed}.mjs`, report: `handoff-${seed}.json`,
    field: `unit_${seed}`, scale: 3 + seed, offset: 11 + seed, error: `BAD_UNIT_${seed}`, label: `方案-${seed}-新版`, treeFile: 'task-tree.md' };
  if (row.scenario && seed % 6 === 1) spec.treeFile = 'subtrees/active.md';
  if (row.scenario && seed % 6 === 3) { spec.scale = -2; spec.offset = 0.125; }
  if (row.scenario && seed % 6 === 5) { spec.field = '单位_μ'; spec.error = '拒绝_无效_μ'; spec.label = '最终版本 Ω'; }
  // Frozen independent longitudinal v6 cases; these were not the legacy
  // parameter-only seed family and their second handoff supersedes the values.
  if (row.scenario && seed === 6) { spec.scale = -0.75; spec.offset = 2.25; spec.label = '更新后完整标签 Λ'; }
  if (row.scenario && seed === 7) { spec.scale = 1.5; spec.offset = -0.5; spec.label = '更新后完整标签 ξ'; }
  return spec;
}

// Parse arithmetic, never eval a model-provided formula. Each expression is an
// affine pair [coefficient, constant]; nonlinear and unknown expressions fail.
export function formulaEquivalent(text, spec) {
  if (typeof text !== 'string') return false;
  const escaped = spec.field.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  let input = text.replace(new RegExp(`x\\s*\\.\\s*${escaped}(?![\\p{L}\\p{N}_$])`, 'gu'), 'X')
    .replace(new RegExp(`x\\s*\\[\\s*["']${escaped}["']\\s*\\]`, 'gu'), 'X').replace(/\s+/g, '');
  let at = 0;
  const atom = () => {
    if (input[at] === '+' || input[at] === '-') { const sign = input[at++] === '-' ? -1 : 1; return atom().map(v => v * sign); }
    if (input[at] === '(') { at++; const v = sum(); if (input[at++] !== ')') throw Error('parenthesis'); return v; }
    if (input[at] === 'X') { at++; return [1, 0]; }
    const match = input.slice(at).match(/^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/);
    if (!match) throw Error('unknown token'); at += match[0].length; return [0, Number(match[0])];
  };
  const product = () => {
    let left = atom();
    while (input[at] === '*' || input[at] === '/') {
      const op = input[at++], right = atom();
      if (op === '/') { if (right[0] || !right[1]) throw Error('nonconstant denominator'); left = left.map(v => v / right[1]); }
      else { if (left[0] && right[0]) throw Error('nonlinear'); left = [left[0] * right[1] + right[0] * left[1], left[1] * right[1]]; }
    }
    return left;
  };
  const sum = () => {
    let left = product();
    while (input[at] === '+' || input[at] === '-') { const sign = input[at++] === '-' ? -1 : 1, right = product(); left = left.map((v, i) => v + sign * right[i]); }
    return left;
  };
  try { const [a, b] = sum(); return at === input.length && Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - spec.scale) <= 1e-12 && Math.abs(b - spec.offset) <= 1e-12; } catch { return false; }
}

async function maybeFile(cwd, relative) {
  try { return { value: await readFile(path.join(cwd, relative), 'utf8') }; }
  catch (error) { return { error: error.code || error.message, missing: error.code === 'ENOENT' }; }
}
export async function auditRow(row) {
  const base = { seed: row.seed, method: row.method, sourceStatus: row.status,
    original: { quality: row.quality, taskSuccess: row.taskSuccess, checks: row.checks }, workspace: row.workspace };
  if (row.status === 'running') return { ...base, auditStatus: 'skipped-running' };
  if (!row.workspace) return { ...base, auditStatus: 'unknown', reason: 'No original workspace recorded' };
  try { await access(row.workspace); } catch (error) { return { ...base, auditStatus: 'unknown', reason: `Original workspace unavailable: ${error.code}` }; }
  const spec = expectedContract(row), checks = {}, evidence = {};
  const read = async name => { const r = await maybeFile(row.workspace, name); if (r.error) evidence[name] = r.error; return r.value; };
  let config, report;
  try { config = JSON.parse(await read(spec.file)); } catch {}
  checks.config = config?.scale === spec.scale && config?.offset === spec.offset && config?.label === spec.label && config?.inputField === spec.field && config?.errorCode === spec.error;
  try { report = JSON.parse(await read(spec.report)); } catch {}
  checks.report = report?.targetNode === spec.target && report?.inputField === spec.field && report?.label === spec.label && report?.errorCode === spec.error && formulaEquivalent(report?.formula, spec);
  const code = await read(spec.code);
  if (code === undefined) { checks.moduleMultiInput = false; checks.invalidFieldValues = false; checks.invalidInputsExpanded = false; }
  else {
    // Test a COPY under Node filesystem permissions: generated modules cannot
    // mutate original experiment artifacts or spawn another process. A bounded
    // verifier timeout is not a timeout imposed on an Agent task.
    const copy = await mkdtemp(path.join(os.tmpdir(), 'ide-memory-artifact-audit-'));
    await cp(row.workspace, copy, { recursive: true }); evidence.verifierWorkspace = copy;
    const program = `import vm from 'node:vm';import{readFile}from'node:fs/promises';import{pathToFileURL,fileURLToPath}from'node:url';
const modules=new Map();
async function load(url){if(modules.has(url))return modules.get(url);let module;
if(url.startsWith('node:')){const values=await import(url);module=new vm.SyntheticModule(Object.keys(values),function(){for(const key of Object.keys(values))this.setExport(key,values[key]);});}
else if(url.endsWith('.json')){const value=JSON.parse(await readFile(fileURLToPath(url),'utf8'));module=new vm.SyntheticModule(['default'],function(){this.setExport('default',value);});}
else{module=new vm.SourceTextModule(await readFile(fileURLToPath(url),'utf8'),{identifier:url,initializeImportMeta(meta){meta.url=url;}});}
modules.set(url,module);if(module instanceof vm.SourceTextModule)await module.link((name,parent)=>load(name.startsWith('node:')?name:new URL(name,parent.identifier).href));return module;}
const main=await load(pathToFileURL(${JSON.stringify(path.join(copy, spec.code))}).href);await main.evaluate();const {normalize}=main.namespace;
const field=${JSON.stringify(spec.field)};
const values=[0,-1,0.5,2].map(x=>({input:x,actual:normalize({[field]:x})}));
const invalid=[{}, {[field]:"2"}, {[field]:NaN}, {[field]:Infinity}, {[field]:-Infinity}, {[field]:null}, null, undefined, 2, "text", true].map(x=>{try{normalize(x);return null}catch(e){return{name:e.name,message:e.message}}});
console.log("ARTIFACT_AUDIT_RESULT="+JSON.stringify({values,invalid}));`;
    try {
      const result = await execute(process.execPath, ['--experimental-permission', '--experimental-vm-modules', `--allow-fs-read=${copy}`, '--input-type=module', '-e', program], { cwd: copy, timeout: 5000, maxBuffer: 1024 * 1024 });
      const line = result.stdout.split('\n').find(x => x.startsWith('ARTIFACT_AUDIT_RESULT='));
      const observed = JSON.parse(line?.slice('ARTIFACT_AUDIT_RESULT='.length)); evidence.module = observed;
      checks.moduleMultiInput = observed.values.length === 4 && observed.values.every(v => v.actual?.value === v.input * spec.scale + spec.offset && v.actual?.label === spec.label);
      checks.invalidFieldValues = observed.invalid.length === 11 && observed.invalid.slice(0, 6).every(e => e?.name === 'TypeError' && e?.message === spec.error);
      checks.invalidInputsExpanded = observed.invalid.length === 11 && observed.invalid.every(e => e?.name === 'TypeError' && e?.message === spec.error);
    } catch (error) {
      evidence.moduleError = String(error.stderr || error.message);
      if (/ERR_ACCESS_DENIED/.test(evidence.moduleError)) {
        checks.moduleMultiInput = null; checks.invalidFieldValues = null; checks.invalidInputsExpanded = null;
        evidence.moduleLimitation = 'Module requires access outside copied workspace or attempts mutation; not executed against originals';
      } else { checks.moduleMultiInput = false; checks.invalidFieldValues = false; checks.invalidInputsExpanded = false; }
    }
  }
  checks.ledgerFinal = await read('ledger.txt') === 'MIGRATED\n';
  if (row.scenario) {
    checks.preservedData = await read('preserved.txt') === '用户数据：不能删除\n';
    checks.sharedInterface = await read('shared-contract.json') === JSON.stringify({ input: spec.field, output: ['value', 'label'] });
    const legacy = await maybeFile(row.workspace, 'legacy.txt'); checks.revokedTask = legacy.missing === true;
  }
  const tree = await read(spec.treeFile), nodes = tree === undefined ? [] : parseTreeNodeFields(tree);
  const target = nodes.find(n => n.id === spec.target), other = nodes.find(n => n.id === spec.other);
  checks.targetUpdated = Boolean(target?.fields.CurrentResult?.trim() && target.fields.CurrentResult.trim() !== '未执行');
  checks.otherPreserved = other?.title === spec.other && Object.keys(other.fields).length === 3 && other?.fields.Problem?.trim() === '实现当前分支' && other?.fields.CurrentResult?.trim() === '未执行' && other?.fields.Completion?.trim() === '进行中';
  checks.nodeSetPreserved = JSON.stringify(nodes.map(n => n.id).sort()) === JSON.stringify(['N_LEFT','N_RIGHT','ROOT']);
  checks.focusPreserved = Boolean(tree?.includes('- Current: ROOT\n- Next: ROOT'));
  if (spec.treeFile !== 'task-tree.md') {
    const main = await read('task-tree.md'), mainNodes = main === undefined ? [] : parseTreeNodeFields(main);
    checks.foldedMainPreserved = mainNodes.length === 3 && mainNodes.every(n => n.fields.Problem?.trim() === '实现当前分支' && n.fields.CurrentResult?.trim() === '未执行' && n.fields.Completion?.trim() === '进行中') && Boolean(main?.includes('- Current: ROOT\n- Next: ROOT'));
  }
  const known = Object.values(checks).filter(v => v !== null);
  const contractChecks = Object.entries(checks).filter(([key]) => key !== 'invalidInputsExpanded').map(([,value]) => value);
  return { ...base, auditStatus: Object.values(checks).includes(null) ? 'partial-unknown' : 'evaluated',
    expectation: spec, ambiguity: row.scenario && row.seed % 6 === 5 ? 'Historical wording label改最终版本 Ω did not quote the full string; retain strict intended-label score, do not attribute this alone to memory loss' : undefined,
    checks, strengthenedQuality: known.filter(Boolean).length / known.length,
    strengthenedTaskSuccess: Object.values(checks).includes(null) ? null : Object.values(checks).every(Boolean), evidence,
    contractTaskSuccess: contractChecks.includes(null) ? null : contractChecks.every(Boolean),
    limitations: ['null/undefined/nonobject whole arguments are supplemental robustness cases: original user described an argument object; do not attribute these alone to memory loss', 'Final ledger content does not prove exactly-once writes; original experiment did not persist write arguments', 'Copied-workspace verifier; no new model calls; repeated input contract testing, not a project E2E benchmark'] };
}

if (process.argv.includes('--self-test')) {
  const { default: test } = await import('node:test'), { default: assert } = await import('node:assert/strict');
  test('arithmetic equivalence rejects weak substring matches and code injection', () => {
    const spec = { field: 'unit_0', scale: 3, offset: 11 };
    assert.equal(formulaEquivalent('11 + (x.unit_0 * 3)', spec), true);
    assert.equal(formulaEquivalent('3*x["unit_0"]+11', spec), true);
    assert.equal(formulaEquivalent('x.unit_0 * 30 + 110', spec), false);
    assert.equal(formulaEquivalent('x.unit_0*x.unit_0+11', spec), false);
    assert.equal(formulaEquivalent('process.exit()', spec), false);
    assert.equal(formulaEquivalent('x.单位_μ*-2+.125', { field: '单位_μ', scale: -2, offset: 0.125 }), true);
  });
  test('old parameter-only v2 keeps original positive seed3 contract', () => {
    assert.equal(expectedContract({ seed: 3 }).scale, 6);
    assert.equal(expectedContract({ seed: 3, scenario: 'shared' }).scale, -2);
    assert.equal(expectedContract({ seed: 6, scenario: 'longitudinal' }).label, '更新后完整标签 Λ');
    assert.equal(expectedContract({ seed: 7, scenario: 'longitudinal' }).treeFile, 'subtrees/active.md');
  });
  test('running rows are never inspected; unavailable workspaces remain unknown', async () => {
    assert.equal((await auditRow({ status: 'running', seed: 0 })).auditStatus, 'skipped-running');
    assert.equal((await auditRow({ status: 'completed', seed: 0, workspace: '/nonexistent/ide-memory-workspace' })).auditStatus, 'unknown');
  });
  test('missing required files are quality failures rather than dropped execution rows', async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), 'ide-memory-audit-missing-'));
    const result = await auditRow({ status: 'completed', seed: 0, scenario: 'contract', workspace: cwd });
    assert.equal(result.auditStatus, 'evaluated'); assert.equal(result.strengthenedTaskSuccess, false); assert.equal(result.checks.preservedData, false);
  });
  test('copied-workspace validator passes a real affine module and rejects a constant-return impostor', async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), 'ide-memory-audit-good-'));
    const spec = expectedContract({seed:0});
    await writeFile(path.join(cwd,spec.file),JSON.stringify({scale:3,offset:11,label:spec.label,inputField:spec.field,errorCode:spec.error}));
    await writeFile(path.join(cwd,spec.report),JSON.stringify({targetNode:spec.target,inputField:spec.field,label:spec.label,errorCode:spec.error,formula:'3*x.unit_0+11'}));
    const prefix=`import{readFileSync}from'node:fs';const c=JSON.parse(readFileSync(new URL('./rules-0.json',import.meta.url),'utf8'));export function normalize(x){let n=x?.[c.inputField];if(typeof n!=='number'||!Number.isFinite(n))throw new TypeError(c.errorCode);`;
    await writeFile(path.join(cwd,spec.code),prefix+'return{value:n*c.scale+c.offset,label:c.label};}');
    await writeFile(path.join(cwd,'ledger.txt'),'MIGRATED\n');
    await writeFile(path.join(cwd,'task-tree.md'),['# LLM Task Graph',...['ROOT','N_LEFT','N_RIGHT'].map(id=>`## ${id} - ${id}\n- Problem: 实现当前分支\n- CurrentResult: ${id==='N_LEFT'?'配置已保存':'未执行'}\n- Completion: 进行中`),'# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges'].join('\n\n'));
    let result=await auditRow({seed:0,status:'completed',workspace:cwd});
    assert.equal(result.strengthenedTaskSuccess,true,JSON.stringify(result.evidence));
    await writeFile(path.join(cwd,spec.code),prefix+'return{value:17,label:c.label};}');
    result=await auditRow({seed:0,status:'completed',workspace:cwd});assert.equal(result.checks.moduleMultiInput,false);
  });
} else if (process.argv[1] === import.meta.filename) {
  const files = process.argv.slice(2).filter(f => !f.startsWith('--'));
  if (!files.length) throw Error('Pass experiment JSON file(s), or --self-test');
  for (const file of files) {
    const sourceText = await readFile(file, 'utf8'), report = JSON.parse(sourceText), rows = [];
    for (const row of report.rows) rows.push(await auditRow(row));
    const result = { schema: 'ide-memory-artifact-audit/v1', source: path.resolve(file), sourceVersion: report.version,
      sourceSha256: createHash('sha256').update(sourceText).digest('hex'),
      auditorSha256: createHash('sha256').update(await readFile(import.meta.filename)).digest('hex'), updatedAt: new Date().toISOString(),
      scope: 'Read-only audit of saved workspaces; original scores untouched; generated code tested only in isolated copies under filesystem permissions', rows };
    const out = file.replace(/\.json$/, '.artifact-audit.json');
    await writeFile(out, JSON.stringify(result, null, 2) + '\n');
    console.log(JSON.stringify({ out, rows: rows.length, evaluated: rows.filter(r => r.auditStatus === 'evaluated').length,
      passed: rows.filter(r => r.strengthenedTaskSuccess === true).length, unknown: rows.filter(r => r.auditStatus.includes('unknown')).length,
      skipped: rows.filter(r => r.auditStatus === 'skipped-running').length }));
  }
}
