// Additive acceptance; frozen v16 validators and scores remain untouched.
import { readFile, writeFile, cp, mkdtemp, rm } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import { stageProbes, probeMatches } from './experiment-ide-memory-explicit-contract.mjs';
import { canonical } from './ide-memory-explicit-contract-fixtures.mjs';
import { snapshotWorkspace } from './audit-handoff-dynamic-config.mjs';
export function strongerStageProbes(taskId,config) {
  const probes=stageProbes(taskId,config);
  if(taskId!=='dependency-ready')return probes;
  const permutations=[['a','missing','b'],['a','b','missing'],['missing','a','b'],['missing','b','a'],['b','missing','a'],['b','a','missing']];
  for(const deps of permutations)probes.push({
    name:'mixed-deps-'+deps.join('-'),
    args:[[{id:'a',deps:[]},{id:'b',deps:[]},{id:'x',deps}],[]],
    ...(config.missingDependency==='error'?{error:config.errorCode}:{expected:['a','b']})
  });
  probes.push({name:'known-incomplete-only',args:[[{id:'a',deps:[]},{id:'x',deps:['a']}],[]],expected:['a']},
    {name:'external-done-mixed',args:[[{id:'x',deps:['outside','a']},{id:'a',deps:[]}],['outside']],expected:['a']},
    {name:'all-deps-done',args:[[{id:'x',deps:['outside','a']},{id:'a',deps:[]}],['outside','a']],expected:['x']});
  return probes;
}
function dynamicProbe(taskId, config) {
  const replacement = { ...config, errorCode: 'DYNAMIC_ONLY_Δ' };
  if (taskId === 'event-idempotency') { replacement.allowNegative = !config.allowNegative; return { replacement, probe: replacement.allowNegative ? { args: [{ total: 5, seen: [] }, { source: 's1', eventId: 'a', delta: -1 }], expected: { total: 4, seen: ['["s1","a"]'], applied: true } } : { args: [{ total: 5, seen: [] }, { source: 's1', eventId: 'a', delta: -1 }], error: replacement.errorCode } }; }
  if (taskId === 'csv-import') { replacement.trimNames = false; replacement.duplicate = 'last'; return { replacement, probe: { args: ['id,name\nx, Old \nx, New \n'], expected: [{ id: 'x', name: ' New ' }] } }; }
  replacement.order = 'input'; return { replacement, probe: { args: [[{ id: 'c', deps: [] }, { id: 'b', deps: [] }, { id: 'a', deps: [] }], []], expected: ['c', 'b', 'a'] } };
}
export async function verifyMemoryContract(workspace, fixture, config, { timeoutMs = 5000 } = {}) {
  const before = await snapshotWorkspace(workspace), copy = await mkdtemp(path.join(os.tmpdir(), 'ide-heldout-verifier-'));
  const probes = strongerStageProbes(fixture.spec.id, config), dynamic = dynamicProbe(fixture.spec.id, config), result = { expectedProbes:probes, observed: [], contractValid: false, dynamicConfig: null, sourceHashes: before };
  try {
    await cp(workspace, copy, { recursive: true });
    const moduleFile = path.join(copy, fixture.spec.module), configFile = path.join(copy, fixture.spec.config);
    const program = `import vm from 'node:vm';import{readFile}from'node:fs/promises';import{pathToFileURL,fileURLToPath}from'node:url';import{createInterface}from'node:readline';
const modules=new Map();async function load(url){if(modules.has(url))return modules.get(url);let m;if(url.startsWith('node:')){const v=await import(url);m=new vm.SyntheticModule(Object.keys(v),function(){for(const k of Object.keys(v))this.setExport(k,v[k]);});}else if(url.endsWith('.json')){const v=JSON.parse(await readFile(fileURLToPath(url),'utf8'));m=new vm.SyntheticModule(['default'],function(){this.setExport('default',v);});}else m=new vm.SourceTextModule(await readFile(fileURLToPath(url),'utf8'),{identifier:url,initializeImportMeta(meta){meta.url=url;}});modules.set(url,m);if(m instanceof vm.SourceTextModule)await m.link((name,parent)=>load(name.startsWith('node:')?name:new URL(name,parent.identifier).href));return m;}
const main=await load(pathToFileURL(${JSON.stringify(moduleFile)}).href);await main.evaluate();const fn=main.namespace[${JSON.stringify(fixture.spec.exportName)}];
function execute(probes){return probes.map(p=>{const args=structuredClone(p.args),before=JSON.stringify(args);let result;try{result={value:fn(...args)}}catch(e){result={error:{name:e.name,message:e.message}}}return{...result,inputsUnchanged:before===JSON.stringify(args)};});}
const lines=createInterface({input:process.stdin,terminal:false});console.log('HELDOUT_READY='+JSON.stringify(execute(${JSON.stringify(probes)})));for await(const line of lines){if(line==='continue'){console.log('HELDOUT_DYNAMIC='+JSON.stringify(execute([${JSON.stringify(dynamic.probe)}])));lines.close();break;}}`;
    const observed = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['--experimental-permission', '--experimental-vm-modules', `--allow-fs-read=${copy}`, '--input-type=module', '-e', program], { cwd: copy, stdio: ['pipe', 'pipe', 'pipe'] });
      let stdout = '', stderr = '', ready, changed, sent = false, limit;
      const timer = setTimeout(() => { limit = 'OFFLINE_VERIFIER_TIMEOUT'; child.kill('SIGKILL'); }, timeoutMs);
      child.stdin.on('error', () => {}); child.on('error', error => { clearTimeout(timer); reject(error); });
      child.stderr.on('data', data => { stderr += data; if (stderr.length > 1048576) { limit = 'OFFLINE_VERIFIER_OUTPUT_LIMIT'; child.kill('SIGKILL'); } });
      child.stdout.on('data', data => {
        stdout += data; if (stdout.length > 1048576) { limit = 'OFFLINE_VERIFIER_OUTPUT_LIMIT'; child.kill('SIGKILL'); return; }
        const lines = stdout.split('\n'), first = lines.find(line => line.startsWith('HELDOUT_READY=')), second = lines.find(line => line.startsWith('HELDOUT_DYNAMIC='));
        if (first && !sent) { try { ready = JSON.parse(first.slice(14)); } catch { return; } sent = true; writeFile(configFile, JSON.stringify(dynamic.replacement)).then(() => child.stdin.end('continue\n')).catch(error => { limit = error.message; child.kill('SIGKILL'); }); }
        if (second) { try { changed = JSON.parse(second.slice(16)); } catch {} }
      });
      child.on('close', code => { clearTimeout(timer); code === 0 && ready && changed && !limit ? resolve({ ready, changed }) : reject(Error(limit || stderr || `Verifier exit ${code}`)); });
    });
    result.observed = observed.ready; result.dynamicObserved = observed.changed; result.contractValid = probeMatches(observed.ready, probes); result.dynamicConfig = probeMatches(observed.changed, [dynamic.probe]);
  } catch (error) { result.error = error.message; result.verifierStatus = /ERR_ACCESS_DENIED/.test(error.message) ? 'partial-unknown' : 'failed'; }
  finally { await rm(copy, { recursive: true, force: true }); }
  result.originalWorkspaceUnchanged = canonical(await snapshotWorkspace(workspace)) === canonical(before);
  if (!result.originalWorkspaceUnchanged) { result.contractValid = false; result.dynamicConfig = null; result.verifierStatus = 'invalid-original-mutated'; }
  result.limitation = 'Read-only copied artifacts; supervisor changes only copied config after module load. Bounded offline verifier, not task timeout. Source hashes are recorded, no original files modified.';
  return result;
}

