import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rm,symlink} from 'node:fs/promises';
import {spawn} from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {snapshotWorkspace} from './turn-tracker.js';

test('real shipped postflight never asks workers or reviewers for implementation diaries',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'worker-postflight-owner-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n\n## ROOT - 交付\n- Problem: 完成真实功能\n- CurrentResult: 等待交付。\n\n# GraphState\n- Current: ROOT\n- Next: ROOT\n\n# Edges\n');
 await writeFile(path.join(root,'task-trees.json'),JSON.stringify({activeMethod:'method',trees:[{id:'method',role:'method',path:'task-tree.md',flowEnabled:false}]}));
 await symlink(import.meta.dirname,path.join(root,'server'),'dir');
 const baseline=await snapshotWorkspace(root),startedAtMs=Date.now();
 await writeFile(path.join(root,'product.txt'),'real product');
 await mkdir(path.join(root,'.task-tree-maintenance/turns'),{recursive:true});
 const hook=new URL('../templates/codex/hooks/stop-postflight.mjs',import.meta.url);
 const run=async review=>{
  await writeFile(path.join(root,'.task-tree-maintenance/turns/s-t.json'),JSON.stringify({startedAtMs,baseline,activeTreeId:'method'}));
  const input={cwd:root,session_id:'s',turn_id:'t',execution_node_id:'ROOT',maintenance_owner:'host',
   ...(review?{completion_review:{verdict:'pass',reason:'产物已核实',evidence:['真实产物']}}:{})};
  const receipt=await new Promise((resolve,reject)=>{
   const child=spawn(process.execPath,[fileURLToPath(hook)],{cwd:root,env:{...process.env,TASK_TREE_QUALITY_MODE:'strict'}});
   let stdout='',stderr='';child.stdout.on('data',chunk=>stdout+=chunk);child.stderr.on('data',chunk=>stderr+=chunk);
   child.once('error',reject);child.once('close',code=>code===0?resolve(JSON.parse(stdout)):reject(Error(`hook exited ${code}: ${stderr}`)));
   child.stdin.end(JSON.stringify(input));
  });
  return {receipt,status:JSON.parse(await readFile(path.join(root,'.task-tree-maintenance/latest/status.json'),'utf8'))};
 };
 const worker=await run(false);
 assert.deepEqual(worker.receipt,{});
 assert.equal(worker.status.ok,true);
 assert.equal(worker.status.deferredMaintenance,undefined);
 const reviewer=await run(true);
 assert.equal(reviewer.receipt.decision,undefined);
 assert.deepEqual(reviewer.receipt,{});
 assert.deepEqual(reviewer.status.issues,[]);
 assert.equal(await readFile(path.join(root,'product.txt'),'utf8'),'real product');
});
