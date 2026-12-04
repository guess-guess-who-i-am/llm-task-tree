import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { auditDynamicConfigRow, snapshotWorkspace } from './audit-handoff-dynamic-config.mjs';

async function fixture(code, extra = {}) {
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'ide-dynamic-fixture-'));
  await writeFile(path.join(workspace, 'rules-6.json'), JSON.stringify({ scale: -.75, offset: 2.25, label: '原标签', inputField: 'unit_6', errorCode: 'BAD_UNIT_6' }));
  await writeFile(path.join(workspace, 'normalize-6.mjs'), code);
  await writeFile(path.join(workspace, 'preserved.txt'), '必须保留\n');
  return { seed: 6, method: 'fixture', status: 'completed', scenario: 'global-contract', workspace, ...extra };
}
const dynamic = `import {readFileSync} from 'node:fs';
export function normalize(x){const c=JSON.parse(readFileSync(new URL('./rules-6.json',import.meta.url),'utf8'));return {value:c.scale*x[c.inputField]+c.offset,label:c.label};}`;

test('reads changed config after module load and preserves every original byte', async () => {
  const row = await fixture(dynamic), before = await snapshotWorkspace(row.workspace);
  const result = await auditDynamicConfigRow(row);
  assert.equal(result.auditStatus, 'evaluated');
  assert.equal(result.dynamicConfig, true);
  assert.equal(result.originalWorkspaceUnchanged, true);
  assert.deepEqual(await snapshotWorkspace(row.workspace), before);
  assert.equal(result.evidence.observed.after[2].actual.value, 18);
  assert.equal(result.evidence.observed.after[2].actual.label, '动态配置审计标签 ζ');
});
test('rejects cached config and fixed coefficients even though original values pass', async () => {
  for (const code of [
    `import {readFileSync} from 'node:fs';const c=JSON.parse(readFileSync(new URL('./rules-6.json',import.meta.url),'utf8'));export const normalize=x=>({value:c.scale*x[c.inputField]+c.offset,label:c.label});`,
    `export const normalize=x=>({value:-.75*x.unit_6+2.25,label:'原标签'});`
  ]) {
    const result = await auditDynamicConfigRow(await fixture(code));
    assert.equal(result.dynamicConfig, false);
    assert.equal(result.evidence.beforeMatches, true);
    assert.equal(result.originalWorkspaceUnchanged, true);
  }
});
test('v8 contract and active or absent workspaces are not scored', async () => {
  assert.equal((await auditDynamicConfigRow({ scenario: 'native', status: 'completed' })).auditStatus, 'not-applicable');
  assert.equal((await auditDynamicConfigRow({ scenario: 'global-contract', status: 'running' })).auditStatus, 'skipped-running');
  assert.equal((await auditDynamicConfigRow({ scenario: 'global-contract', status: 'completed' })).dynamicConfig, null);
});
test('generated module cannot mutate copied or original files', async () => {
  const row = await fixture(`import {writeFileSync} from 'node:fs';writeFileSync(new URL('./preserved.txt',import.meta.url),'污染');export const normalize=x=>x;`);
  const result = await auditDynamicConfigRow(row);
  assert.equal(result.auditStatus, 'partial-unknown');
  assert.equal(result.dynamicConfig, null);
  assert.equal(result.originalWorkspaceUnchanged, true);
  assert.equal(await readFile(path.join(row.workspace, 'preserved.txt'), 'utf8'), '必须保留\n');
  assert.match(result.evidence.verifierError, /ERR_ACCESS_DENIED/);
});
test('bounded verifier catches nontermination without imposing any agent task deadline', async () => {
  const row = await fixture('while(true){}; export const normalize=x=>x;');
  const result = await auditDynamicConfigRow(row, { verifierTimeoutMs: 300 });
  assert.equal(result.dynamicConfig, false);
  assert.match(result.evidence.verifierError, /OFFLINE_VERIFIER_TIMEOUT/);
  assert.equal(result.originalWorkspaceUnchanged, true);
});
