import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createParallelCodexCoordinator} from './codex-coordinator.js';
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));

test('real coordinator reopens supervision after the effective configuration changes, without leaking its credential',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'supervision-config-'));
 const file=path.join(root,'api-connections.json');
 const prior=Object.fromEntries(['TASK_TREE_API_CONNECTIONS_FILE','TASK_TREE_GLOBAL_ENV_FILE'].map(key=>[key,process.env[key]]));
 process.env.TASK_TREE_API_CONNECTIONS_FILE=file;process.env.TASK_TREE_GLOBAL_ENV_FILE=path.join(root,'.env');
 const release=Promise.withResolvers();let optionsA,calls=0;
 t.after(async()=>{release.resolve();for(const [key,value]of Object.entries(prior))if(value===undefined)delete process.env[key];else process.env[key]=value;await rm(root,{recursive:true,force:true});});
 await writeFile(path.join(root,'.env'),'');
 await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 原任务\n- Problem: 交付原任务\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
 const save=apiKey=>writeFile(file,JSON.stringify({execution:{baseUrl:'http://127.0.0.1:1/v1',model:'fixture-model',apiKey}}));
 await save('SYNTHETIC_CONFIG_V1');
 const workspace={async prepare(){return {integrationPath:root,snapshotCommit:'base'};},async head(){return 'base';},async createWorker(){return root;},
  async inspectChanges(){return {changedFiles:[],violations:[]};},async summarize(){return {changedFiles:[],stat:'',patchPreview:''};},async commit(){return 'base';},
  async integrate(){},async accept(){return {appliedFiles:[]};},async removeWorker(){},async cleanup(){}};
 const publish=async(options,resume)=>{await options.toolHandler('task_tree_peer_exchange',{resume});options.onNotification({method:'tool/completed',params:{toolName:'task_tree_peer_exchange',result:{ok:true}}});};
 const coordinator=createParallelCodexCoordinator({projectRoot:root,workspace,reviewTurn:null,
  supervisorTurn:async()=>++calls===1?{status:'failed',error:{code:'invalid_api_key',message:'configuration rejected'}}:{status:'completed',output:'配置恢复，继续原工作'},
  startTurn:async options=>{if(options.prompt.includes('Task id: a')){optionsA=options;await publish(options,'实际入口已保存，等待配置恢复');}await release.promise;return {status:'completed',output:'原工作已完成'};}});
 const initial=await coordinator.start([{taskId:'a',nodeId:'ROOT',instruction:'独立A',writeSet:[],dependsOn:[]},{taskId:'b',nodeId:'ROOT',instruction:'独立B',writeSet:[],dependsOn:[]}],{finalReviewOnly:true});
 try{
  for(let i=0;i<200;i++){if((await coordinator.get(initial.id)).supervision?.status==='degraded')break;await delay(2);}
  assert.equal(calls,1);await publish(optionsA,'旧配置冷却期间的业务证据');await delay(10);await save('SYNTHETIC_CONFIG_V2');await publish(optionsA,'配置更正后新增真实检查点');
  for(let i=0;i<200&&calls<2;i++)await delay(2);
  assert.equal(calls,2,'effective credential revision must reopen supervision before the old 60-second cooldown');
  assert.doesNotMatch(JSON.stringify((await coordinator.get(initial.id)).supervision),/SYNTHETIC_CONFIG/);
 }finally{release.resolve();await coordinator.wait(initial.id);await coordinator.drain();}
});
