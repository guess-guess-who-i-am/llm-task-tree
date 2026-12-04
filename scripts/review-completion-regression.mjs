import { spawn } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
const root=path.resolve(import.meta.dirname,'..');
const out=process.argv[2]&&path.resolve(process.argv[2]);
if(!out)throw new Error('Provide an explicit evidence directory');
const names=['deepseek-run','execution-progress','dialogue-state','node-task-detail','direct-node-workspace',
  'codex-coordinator','codex-parallel-integration','parallel-pipeline','review-postflight','node-completion-review','review-lifecycle-http'];
const files=names.map(name=>`server/${name}.test.js`),start=Date.now();
const child=spawn(process.execPath,['--test','--test-concurrency=4',...files],{cwd:root,stdio:['ignore','pipe','pipe']});
let stdout='',stderr='';
child.stdout.on('data',chunk=>{stdout+=chunk;});child.stderr.on('data',chunk=>{stderr+=chunk;});
const code=await new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',resolve);});
await mkdir(out,{recursive:true});
await writeFile(path.join(out,'tests.tap'),stdout);await writeFile(path.join(out,'tests.stderr.txt'),stderr);
const summary={root,files,exitCode:code,durationMs:Date.now()-start,
  tests:Number(stdout.match(/^# tests (\d+)$/m)?.[1]||0),pass:Number(stdout.match(/^# pass (\d+)$/m)?.[1]||0),fail:Number(stdout.match(/^# fail (\d+)$/m)?.[1]||0)};
await writeFile(path.join(out,'tests.json'),JSON.stringify(summary,null,2)+'\n');
console.log(JSON.stringify(summary));
if(code!==0){for(const block of stdout.matchAll(/^not ok [\s\S]*?(?=^# Subtest:|^1\.\.|$(?![\s\S]))/gm))console.error(block[0]);if(stderr)console.error(stderr);}
process.exitCode=code||0;
