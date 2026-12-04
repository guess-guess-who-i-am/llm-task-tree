import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {readFile,writeFile} from 'node:fs/promises';
import path from 'node:path';

const root=path.resolve(import.meta.dirname,'..');
const names=['execution-reassessment','deepseek-context','deepseek-run','agent-runtime','adaptive-node-execution',
  'codex-coordinator','adaptive-expansion','review-input-materials','direct-node-workspace',
  'parallel-worktree-runtime','agent-activity','peer-mailbox','agent-progress-ui','parallel-branch-state',
  'single-final-review','single-final-review-http','planner-global-context','shared-agent-worker','runtime-revision'];
const files=names.map(name=>`server/${name}.test.js`);
const started=Date.now();
const child=spawn(process.execPath,['--test','--test-reporter=tap',...files],{cwd:root,stdio:['ignore','pipe','pipe']});
let stdout='',stderr='';
child.stdout.on('data',value=>{stdout+=value;});child.stderr.on('data',value=>{stderr+=value;});
const exitCode=await new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',resolve);});
const count=name=>Number(stdout.match(new RegExp(`^# ${name} (\\d+)$`,'m'))?.[1]||0);
const hashes=Object.fromEntries(await Promise.all(files.map(async file=>[file,createHash('sha256').update(await readFile(path.join(root,file))).digest('hex')])));
const report={createdAt:new Date().toISOString(),durationMs:Date.now()-started,exitCode,files,hashes,
  tests:count('tests'),pass:count('pass'),fail:count('fail'),cancelled:count('cancelled'),skipped:count('skipped'),
  failedTests:stdout.split('\n').filter(line=>line.startsWith('not ok '))};
await writeFile(path.join(root,'docs/parallel-critical-path-verification-20261019.tap'),stdout+stderr);
await writeFile(path.join(root,'docs/parallel-critical-path-verification-20261019.json'),JSON.stringify(report,null,2)+'\n');
console.log(JSON.stringify(report));
process.exitCode=exitCode||(!report.tests?1:0);
