import {readFile,writeFile,mkdir,rename} from 'node:fs/promises';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import {dialogueMessages,nodeConversationId,serializeDialogueState} from '../server/dialogue-state.js';

// Offline recovery only: stop the project's server first so its in-memory
// snapshot cannot overwrite the recovered file. Never restore project files
// or splice unrelated/edited threads as a side effect of restoring a chat.
const [project,commit,treeId,nodeId,port,confirmation]=process.argv.slice(2);
if(!project||!treeId||!nodeId||!/^\d+$/.test(port||'')||!/^[a-f0-9]{7,40}$/.test(commit||''))throw new Error('需要项目路径、Git快照、treeId、nodeId、服务端口及 --restore-snapshot');
if(confirmation!=='--restore-snapshot')throw new Error('恢复将替换指定节点的当前会话，需要明确 --restore-snapshot；旧会话会备份');
const live=await fetch(`http://127.0.0.1:${port}/api/project`,{signal:AbortSignal.timeout(1000)}).then(()=>true,()=>false);
if(live)throw new Error('服务仍在运行；请确认空闲并正常停止该项目服务后再恢复');
const root=path.resolve(project),file=path.join(root,'.task-tree-direct-state.json');
const original=await readFile(file,'utf8');
const before=JSON.parse(original);
const {stdout}=await promisify(execFile)('git',['show',`${commit}:.task-tree-direct-state.json`],{cwd:root,maxBuffer:64*1024*1024});
const source=serializeDialogueState(JSON.parse(stdout));
const recovered=source.conversations.find(c=>c.treeId===treeId&&c.nodeId===nodeId);
if(!recovered?.messages?.length)throw new Error('指定快照没有该节点的对话；未修改原文件');
const messages=dialogueMessages(recovered.messages),id=nodeConversationId(treeId,nodeId);
const target=before.conversations.find(c=>c.treeId===treeId&&c.nodeId===nodeId);
const oldMessages=target?.messages.length||0;
if(before.runs.some(r=>r.treeId===treeId&&r.nodeId===nodeId&&['starting','running','stopping'].includes(r.status)))throw new Error('该节点仍标记活动；请先处理执行状态，不自动改变任务运行状态');
const backupDir=path.join(root,'.task-tree-dialogue-backups');await mkdir(backupDir,{recursive:true,mode:0o700});
const backup=path.join(backupDir,`${Date.now()}-${randomUUID()}-before-snapshot-recovery.json`);
await writeFile(backup,original,{flag:'wx',mode:0o600});
const restored={...recovered,id,messages,activeRunId:''};
if(target)before.conversations[before.conversations.indexOf(target)]=restored;else before.conversations.push(restored);
const run=before.runs.find(r=>r.treeId===treeId&&r.nodeId===nodeId);
if(!run)throw new Error('该节点无执行索引，未替换状态文件；完整备份已保留');
Object.assign(run,{conversationId:id,messages,output:'',threadId:restored.threadId,updatedAt:new Date().toISOString()});
const temporary=`${file}.${process.pid}.tmp`;
await writeFile(temporary,JSON.stringify(before),{mode:0o600,flag:'wx'});await rename(temporary,file);
console.log(JSON.stringify({treeId,nodeId,before:oldMessages,after:messages.length,sourceCommit:commit,backup,runStatus:run.status}));
