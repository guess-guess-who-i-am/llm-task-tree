import {readFile,writeFile,rename} from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';

export function chatQueueKey(target){
 if(target?.kind==='node'&&typeof target.treeId==='string'&&target.treeId&&typeof target.nodeId==='string'&&target.nodeId)
  return JSON.stringify(['node',target.treeId,target.nodeId]);
 if(target?.kind==='agent'&&typeof target.runId==='string'&&/^[\w-]+$/.test(target.runId)&&typeof target.taskId==='string'&&/^[\w.-]+$/.test(target.taskId))
  return JSON.stringify(['agent',target.runId,target.taskId]);
 throw Object.assign(new Error('队列需要明确的树和节点，或运行和子 Agent 标识。'),{status:400});
}
const failure=(message,status=409)=>Object.assign(new Error(message),{status});
export function agentChatQueueState(parent,job){
 // Agent messages are mailbox deliveries, not new node executions. The
 // coordinator decides whether to guide, recover, or create a continuation.
 return {busy:false,
  stopped:['stopped','paused'].includes(job?.status)||['stopped','paused'].includes(parent?.status)};
}
function message(value){
 if(!value||typeof value.content!=='string'||(!value.content.trim()&&!value.attachments?.length))throw failure('请输入消息或添加资料。',400);
 if(value.attachments!==undefined&&(!Array.isArray(value.attachments)||value.attachments.some(id=>typeof id!=='string')))throw failure('attachments 必须为附件标识数组。',400);
 if(value.intent!==undefined&&!['execute','consult'].includes(value.intent))throw failure('无效的消息用途。',400);
 return {content:value.content.trim(),attachments:[...new Set(value.attachments||[])],intent:value.intent||'execute',useNodeMaterials:value.useNodeMaterials!==false};
}
// Domain queue: pending messages are editable durable data, not already-started
// Promises. Per-conversation FIFO; persistence and claim share one short mutex.
export async function createChatQueue({projectRoot,inspect,dispatch,intervalMs=500,onError=console.warn}){
 const file=path.join(projectRoot,'.task-tree-chat-queue.json');
 let groups=[];
 try{const saved=JSON.parse(await readFile(file,'utf8'));if(saved.schema!=='chat-queue/v1'||!Array.isArray(saved.groups))throw Error('队列文件格式无效');groups=saved.groups;}
 catch(error){if(error.code!=='ENOENT')throw error;}
 let serial=Promise.resolve(),timer,wakeup,closed=false,lastKey;
 const active=new Set(),controller=new AbortController();
 const lock=fn=>{const job=serial.then(fn);serial=job.catch(()=>{});return job;};
 const save=async()=>{const temp=file+'.tmp';await writeFile(temp,JSON.stringify({schema:'chat-queue/v1',groups}),{mode:0o600});await rename(temp,file);};
 const snapshot=g=>structuredClone(g||{items:[],paused:false});
 const find=target=>{const key=chatQueueKey(target);return groups.find(g=>g.key===key||g.cursor&&chatQueueKey(g.cursor)===key);};
 async function mutate(fn){return lock(async()=>{const before=structuredClone(groups);try{const result=await fn();await save();return result;}catch(error){groups=before;throw error;}});}
 function wake(){
  if(!timer||closed||wakeup)return;
  wakeup=setImmediate(()=>{wakeup=undefined;void tick();});
 }
 async function tick(){
  if(closed)return;
  try{
   // At most five independent conversations inspect/dispatch simultaneously.
   const keys=await lock(()=>{
    if(closed)return [];
    const eligible=groups.filter(g=>g.items.length&&!g.paused),index=eligible.findIndex(g=>g.key===lastKey);
    const ordered=[...eligible.slice(index+1),...eligible.slice(0,index+1)];
    const keys=ordered.filter(g=>!active.has(g.key)).slice(0,Math.max(0,5-active.size)).map(g=>g.key);
    for(const key of keys)active.add(key);
    if(keys.length)lastKey=keys.at(-1);
    return keys;
   });
   await Promise.all(keys.map(async key=>{let deliveredAgent=false;try{
    let g=await lock(()=>snapshot(groups.find(g=>g.key===key)));if(!g?.items?.length||g.paused)return;
    const head=g.items[0];let state;
    try{state=await inspect(g.cursor||g.target,head,g.target);}
    catch(error){await mutate(()=>{const actual=groups.find(g=>g.key===key);if(actual)actual.error=error.message;});return;}
    if(state.busy)return;
    g=await lock(()=>snapshot(groups.find(g=>g.key===key)));if(g.paused||closed)return;
    if(state.stopped&&g.resumePastStop&&head.status==='running'){
     await mutate(()=>{const actual=groups.find(g=>g.key===key);if(actual?.items[0]?.id===head.id)actual.items.shift();});return;
    }
    if(state.stopped&&!g.resumePastStop){await mutate(()=>{const actual=groups.find(g=>g.key===key);actual.paused=true;actual.error='当前执行已停止；队列已暂停，恢复后继续。';});return;}
    // After a lost acknowledgement, the dispatcher probes the durable receipt
    // with the same ID; it must not purchase a second model execution.
    if(head.status==='running'){
     await mutate(()=>{const actual=groups.find(g=>g.key===key);if(actual?.items[0]?.id===head.id){actual.items.shift();actual.error='';}});return;
    }
    const claimed=await mutate(()=>{
     const actual=groups.find(g=>g.key===key);const item=actual?.items[0];
     if(!item||item.id!==head.id||actual.paused||!['queued','dispatching'].includes(item.status))return null;
     item.status='dispatching';delete item.error;actual.error='';return {item:structuredClone(item),target:structuredClone(actual.cursor||actual.target)};
    });
    if(!claimed)return;
    try{
     const receipt={...await dispatch(claimed.target,claimed.item,g.target,controller.signal),messageId:claimed.item.id};
     await mutate(()=>{const actual=groups.find(g=>g.key===key),item=actual?.items[0];if(item?.id!==head.id)return;
      actual.lastRun=receipt;actual.resumePastStop=false;
      if(actual.target.kind==='agent'){actual.items.shift();deliveredAgent=true;}
      else {item.status='running';item.receipt=receipt;}
      if(receipt.target)actual.cursor=receipt.target;
     });
    }catch(error){await mutate(()=>{const actual=groups.find(g=>g.key===key),item=actual?.items[0];if(item?.id!==head.id)return;
      item.status=error.code==='CHAT_QUEUE_BUSY'?'queued':error.rejected===true?'attention':'dispatching';item.error=error.message;actual.error=error.message;
     });}
   }finally{active.delete(key);if(deliveredAgent)wake();}}));
  }catch(error){onError(`消息队列未推进，原消息保留：${error.message}`);}
 }
 return {
  view:target=>lock(()=>snapshot(find(target))),
  enqueue:async(target,value)=>{
   chatQueueKey(target);const body=message(value);
   if(typeof value.clientMessageId!=='string'||!value.clientMessageId.trim())throw failure('需要消息标识。',400);
   const result=await mutate(()=>{
    let g=find(target);if(!g){g={key:chatQueueKey(target),target:structuredClone(target),items:[],recent:[],paused:false};groups.push(g);}
    const previous=g.items.find(i=>i.id===value.clientMessageId)||g.recent.find(i=>i.id===value.clientMessageId);
    if(previous){const original=g.recent.find(i=>i.id===value.clientMessageId);if(original?.signature&&original.signature!==createHash('sha256').update(JSON.stringify(body)).digest('hex'))throw failure('消息标识已用于另一条消息。');return snapshot(g);}
    // A genuinely new send is explicit authorization to continue this FIFO.
    // Deduplicated HTTP retries above must not undo a subsequent user stop.
    g.paused=false;g.resumePastStop=true;g.error='';
    g.items.push({id:value.clientMessageId,...body,status:'queued',revision:1,createdAt:new Date().toISOString()});
    // Receipts keep IDs only, never another copy of submitted user content.
    g.recent.push({id:value.clientMessageId,signature:createHash('sha256').update(JSON.stringify(body)).digest('hex')});g.recent=g.recent.slice(-100);
    return snapshot(g);
   });if(target.kind==='agent')wake();return result;
  },
  beginEdit:(target,id,revision)=>mutate(()=>{
   const g=find(target),item=g?.items.find(i=>i.id===id);if(!item)throw failure('这条消息已出队，请刷新。');
   if(item.status==='editing'&&item.revision===revision+1)return snapshot(g);
   if(!['queued','attention','editing'].includes(item.status))throw failure('消息已开始执行；如需补充要求，请在聊天输入框发送新消息。');
   if(item.revision!==revision)throw failure('消息已被另一页面修改，请刷新后再编辑。');
   item.status='editing';item.revision++;return snapshot(g);
  }),
  cancelEdit:(target,id,revision)=>mutate(()=>{
   const g=find(target),item=g?.items.find(i=>i.id===id);if(!item)throw failure('这条消息已出队，请刷新。');
   if(item.status!=='editing'||item.revision!==revision)throw failure('编辑状态已变化，请刷新后核对。');
   item.status='queued';item.revision++;return snapshot(g);
  }),
  update:(target,id,value)=>mutate(()=>{
   const g=find(target),item=g?.items.find(i=>i.id===id);if(!item)throw failure('这条消息已出队，请刷新。');
   const body=message(value);
   if(item.revision===value.revision+1&&JSON.stringify(message(item))===JSON.stringify(body))return snapshot(g);
   if(!['queued','attention','editing'].includes(item.status))throw failure('这条消息已经开始发送，不能再修改。');
   if(value.revision!==item.revision)throw failure('消息已被另一页面修改，请刷新后再编辑。');
   Object.assign(item,body,{status:'queued',revision:item.revision+1});delete item.error;return snapshot(g);
  }),
  remove:(target,id)=>mutate(()=>{
   const g=find(target),item=g?.items.find(i=>i.id===id);if(!item)throw failure('这条消息已出队，请刷新。');
   if(!['queued','attention','editing'].includes(item.status))throw failure('这条消息已经开始发送，不能再删除。');
   g.items=g.items.filter(i=>i.id!==id);return snapshot(g);
  }),
  // Explicitly send an existing saved instruction. Keep the executing receipt
  // ahead of it until inspect confirms idle; never displace an uncertain claim.
  sendNow:async(target,id,revision)=>{
   const result=await mutate(()=>{
    const g=find(target),item=g?.items.find(i=>i.id===id);
    if(!item)throw failure('这条消息已出队，请刷新。');
    if(item.revision!==revision)throw failure('消息已被修改，请刷新后核对。');
    if(item.status==='editing')throw failure('请先保存或取消编辑，再立即发送。');
    if(!['queued','attention'].includes(item.status)||g.items.some(i=>i.status==='dispatching'))throw failure('消息已开始发送或状态正在确认，请稍后核对。');
    const pending=g.items.filter(i=>i.id!==id),offset=pending[0]?.status==='running'?1:0;
    pending.splice(offset,0,item);g.items=pending;
    item.status='queued';delete item.error;g.paused=false;g.resumePastStop=true;g.error='';
    return snapshot(g);
   });wake();return result;
  },
  pause:(target,paused=true)=>mutate(()=>{const g=find(target);if(g){g.paused=paused;g.resumePastStop=!paused;g.error='';}return snapshot(g);}),
  pauseAgentRun:runId=>mutate(()=>{for(const g of groups)if(g.target.kind==='agent'&&[g.target.runId,g.cursor?.runId].includes(runId))g.paused=true;}),
  pauseAll:()=>mutate(()=>{for(const g of groups){g.paused=true;g.resumePastStop=false;}}),
  isClaimed:(target,id)=>lock(()=>{const g=find(target);return g?.items[0]?.id===id&&g.items[0].status==='dispatching';}),
  tick,
  start(){if(timer||closed)return;timer=setInterval(()=>void tick(),intervalMs);timer.unref?.();void tick();},
  async close(){closed=true;clearInterval(timer);clearImmediate(wakeup);controller.abort(new DOMException('队列派发已停止，消息保留','AbortError'));while(active.size)await new Promise(r=>setTimeout(r,10));await serial;}
 };
}
