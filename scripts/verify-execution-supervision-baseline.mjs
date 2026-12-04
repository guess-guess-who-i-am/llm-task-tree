import {mkdtemp,readdir,readFile,writeFile,symlink,mkdir,rm} from 'node:fs/promises';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import os from 'node:os';
import path from 'node:path';
const exec=promisify(execFile),root=path.resolve(import.meta.dirname,'..'),source=path.join(root,'llm-task-tree-kit');
const temporary=await mkdtemp(path.join(os.tmpdir(),'supervision-baseline-'));
await mkdir(path.join(temporary,'server'));await symlink(path.join(source,'package.json'),path.join(temporary,'package.json'));
try{
 let code=await readFile(path.join(source,'server/codex-coordinator.js'),'utf8');
 code=code.replace("import {createExecutionSupervisor} from './execution-supervision.js';\n",'');
 const start=code.indexOf('      // Planning is not a one-shot handoff.');
 const end=code.indexOf('\n      while (queued.size',start);
 if(start<0||end<0)throw Error('无法定位本轮执行协调补丁，不能假造基线');
 code=code.slice(0,start)+code.slice(end);
 code=code.replace('        ensureSupervisor();\n','');
 code=code.replace("          ||run.peerMessages?.some(message=>message.kind==='coordination'&&message.toTaskId===job.taskId&&message.status==='queued')",'');
 // Remaining state projections/empty maps cannot initiate coordination; keep
 // unrelated prior changes intact. This is a mechanism-off control, not HEAD.
 for(const file of await readdir(path.join(source,'server'))){
  if(file==='codex-coordinator.js')await writeFile(path.join(temporary,'server',file),code);
  else await symlink(path.join(source,'server',file),path.join(temporary,'server',file));
 }
 const testText=await readFile(path.join(source,'server/codex-coordinator.test.js'),'utf8');
 const fixture=path.join(temporary,'server','control.test.js');await writeFile(fixture,testText);
 const secondFixture=path.join(temporary,'server','control-single.test.js');await writeFile(secondFixture,await readFile(path.join(source,'server/single-final-review.test.js'),'utf8'));
 const pattern='an original repair worker can split|delivery supplementation ends|six branches integrate before one final checker';
 const jobs=[{label:'current',files:[path.join(source,'server/codex-coordinator.test.js'),path.join(source,'server/single-final-review.test.js')]},{label:'control',files:[fixture,secondFixture]}];
 const outcomes=await Promise.all(jobs.map(async job=>{
  const startedAt=Date.now();let stdout='',stderr='',exitCode=0;
  try{({stdout,stderr}=await exec(process.execPath,['--test',`--test-name-pattern=${pattern}`,...job.files],{cwd:root,maxBuffer:16*1024*1024}));}
  catch(error){stdout=error.stdout||'';stderr=error.stderr||'';exitCode=error.code;}
  await writeFile(path.join(root,`docs/goal-delivery-20261112/supervision/${job.label}-control.tap`),stdout+stderr);
  const failures=stdout.split('✖ failing tests:').at(-1).split(/\ntest at /).slice(1).map(block=>({
    name:block.match(/^✖ (.+?) \([\d.]+ms\)$/m)?.[1],
    assertion:block.match(/^\s*AssertionError \[ERR_ASSERTION\]: (.*)$/m)?.[1],
    values:[...block.matchAll(/^    (actual|expected): (.*)$/gm)].map(match=>[match[1],match[2]])
  })).sort((a,b)=>a.name.localeCompare(b.name));
  return {label:job.label,startedAt,finishedAt:Date.now(),exitCode,failures};
 }));
 const result={width:2,overlap:Math.max(...outcomes.map(item=>item.startedAt))<Math.min(...outcomes.map(item=>item.finishedAt)),outcomes,sameFailures:JSON.stringify(outcomes[0].failures)===JSON.stringify(outcomes[1].failures)};
 await writeFile(path.join(root,'docs/goal-delivery-20261112/supervision/baseline-comparison.json'),JSON.stringify(result,null,2)+'\n');console.log(JSON.stringify(result));
 if(!result.sameFailures)process.exitCode=1;
}finally{await rm(temporary,{recursive:true,force:true});}
