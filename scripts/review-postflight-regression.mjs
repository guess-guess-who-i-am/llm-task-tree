// Preserve the full test transcript; print only the outcome and failure details.
import { spawn } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const outputDir = process.argv[2] && path.resolve(process.argv[2]);
if (!outputDir) throw new Error('Provide an explicit test-evidence directory');
const files = ['maintenance','review-postflight','deepseek-run','node-completion-review',
  'direct-node-workspace','codex-coordinator','codex-parallel-integration','agent-runtime',
  'shared-agent-worker','rolling-read-pool'].map(name => `server/${name}.test.js`);
const started = Date.now();
const child = spawn(process.execPath, ['--test','--test-concurrency=4','--test-reporter=tap',...files], {cwd:root,stdio:['ignore','pipe','pipe']});
let stdout='',stderr='';
child.stdout.setEncoding('utf8');child.stderr.setEncoding('utf8');
child.stdout.on('data',chunk=>{stdout+=chunk;});child.stderr.on('data',chunk=>{stderr+=chunk;});
const code = await new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',resolve);});
await mkdir(outputDir,{recursive:true});
await writeFile(path.join(outputDir,'tests.tap'),stdout);
await writeFile(path.join(outputDir,'tests.stderr.txt'),stderr);
const summary={root,files,exitCode:code,durationMs:Date.now()-started,
  tests:Number(stdout.match(/^# tests (\d+)$/m)?.[1]||0),
  pass:Number(stdout.match(/^# pass (\d+)$/m)?.[1]||0),
  fail:Number(stdout.match(/^# fail (\d+)$/m)?.[1]||0)};
await writeFile(path.join(outputDir,'tests.json'),JSON.stringify(summary,null,2)+'\n');
console.log(JSON.stringify(summary));
if(code!==0){
  for(const block of stdout.matchAll(/^not ok [\s\S]*?(?=^# Subtest:|^1\.\.|$)/gm))console.error(block[0]);
  if(stderr)console.error(stderr);
}
process.exitCode=code||0;
