// Pending messages are edited in the existing composer. The server holds their
// FIFO slot until save/cancel; executing receipts remain internal to the queue.
(() => {
 const targets=new WeakMap(),views=new Map(),key=value=>JSON.stringify(value);
 const el=(tag,text='')=>{const node=document.createElement(tag);node.textContent=text;return node;};
 function button(label,action,id){const node=el('button',label);node.type='button';node.dataset.queueAction=action;if(id)node.dataset.id=id;return node;}
 async function request(method,body){
  const response=await fetch('/api/chat/queue'+(method==='GET'?'?'+new URLSearchParams({target:key(body.target)}):''),{method,
   ...(method==='GET'?{}:{headers:{'content-type':'application/json'},body:JSON.stringify(body)})});
  const raw=await response.text();let result;try{result=JSON.parse(raw);}catch{throw Error(`后台尚未提供消息队列（HTTP ${response.status}），请在任务空闲更新后重试`);}
  if(!response.ok)throw Error(result.error||`HTTP ${response.status}`);return result.queue;
 }
 function composer(container){const node=container.id==='directRunQueue';return {
  form:document.getElementById(node?'directRunComposer':'parallelAgentForm'),
  input:document.getElementById(node?'directRunMessageInput':'parallelAgentInput'),
  tools:node?['.directRunComposerTools']:['#parallelAgentAttach','#parallelAgentIntent'],
 };}
 const notify=()=>document.dispatchEvent(new CustomEvent('chat-queue-compose-change'));
 function showError(container,error){const state=view(container);state.error=error.message;state.signature='';render(container,state);}
 // A view only renders a real queue. A failed request hands back no queue at all,
 // and an older in-flight poll can publish after a newer target was bound; both
 // used to throw inside render and leave the composer showing stale text.
 function publish(target,queue){if(!queue||!Array.isArray(queue.items))return;
  for(const [container,state] of views)if(key(targets.get(container))===key(target)){state.queue=queue;render(container,state);}}
 function endEdit(container,{release=true,notifyChange=true}={}){
  const state=view(container),edit=state.editor;if(!edit)return;
  state.editor=null;const {form,input}=composer(container);input.value=edit.previousText;
  for(const [node,inert] of edit.tools)node.inert=inert;
  form.classList.remove('hasQueueEdit');form.querySelector('[data-queue-editor]')?.remove();
  state.signature='';render(container,state);if(notifyChange)notify();
  if(release&&!edit.saving)void request('PATCH',{target:edit.target,action:'cancel-edit',id:edit.item.id,revision:edit.item.revision})
   .then(queue=>publish(edit.target,queue)).catch(error=>showError(container,error));
 }
 async function beginEdit(container,item){
  const state=view(container);if(state.editor?.item.id===item.id){composer(container).input.focus();return;}
  if(state.editor)endEdit(container);
  const target=targets.get(container);
  const queue=await request('PATCH',{target,id:item.id,revision:item.revision,action:'edit'});publish(target,queue);item=queue.items.find(i=>i.id===item.id);
  if(key(targets.get(container))!==key(target)){
   await request('PATCH',{target,id:item.id,revision:item.revision,action:'cancel-edit'});return;
  }
  document.dispatchEvent(new CustomEvent('chat-queue-before-edit',{detail:{target}}));
  const {form,input,tools}=composer(container);
  state.editor={item,target,previousText:input.value,tools:tools.flatMap(selector=>[...form.querySelectorAll(selector)]).map(node=>[node,node.inert])};
  for(const [node] of state.editor.tools)node.inert=true;
  input.value=item.content;form.classList.add('hasQueueEdit');
  const banner=el('div');banner.className='queueComposerEdit';banner.dataset.queueEditor='';
  const explanation=el('span',`编辑待发消息 · 保存后保留原顺序${item.attachments.length?' · 原附件保留':''}`);
  explanation.setAttribute('role','status');const cancel=el('button','取消编辑');cancel.type='button';cancel.dataset.queueCancelEditor='';
  cancel.addEventListener('click',()=>endEdit(container));banner.append(explanation,cancel);form.prepend(banner);
  state.expanded=false;state.error='';state.signature='';render(container,state);notify();input.focus();input.setSelectionRange(input.value.length,input.value.length);
 }
 async function saveEdit(container){
  const state=view(container),edit=state.editor;if(!edit||edit.saving)return;
  const content=composer(container).input.value.trim();if(!content&&!edit.item.attachments.length){showError(container,Error('请输入消息或保留附件。'));return;}
  edit.saving=true;notify();
  try{
   const body={content,attachments:edit.item.attachments,intent:edit.item.intent,useNodeMaterials:edit.item.useNodeMaterials};
   const queue=await request('PATCH',{target:edit.target,...body,id:edit.item.id,revision:edit.item.revision});
   state.error='';publish(edit.target,queue);if(state.editor===edit)endEdit(container,{release:false});
  }catch(error){showError(container,error);}
  finally{edit.saving=false;notify();}
 }
 function view(container){if(!views.has(container)){
  const state={signature:'',queue:null,expanded:false,error:'',pollError:''};views.set(container,state);
  composer(container).form?.addEventListener('submit',event=>{
   if(!state.editor)return;event.preventDefault();event.stopImmediatePropagation();void saveEdit(container);
  },true);
  container.addEventListener('click',async event=>{
   const control=event.target.closest('[data-queue-action]');if(!control||state.editor?.saving||state.beginning)return;
   const action=control.dataset.queueAction,target=targets.get(container),item=state.queue?.items.find(i=>i.id===control.dataset.id);
   if(action==='toggle'){state.expanded=!state.expanded;state.signature='';render(container,state);container.querySelector('[data-queue-action="toggle"]')?.focus();return;}
   control.disabled=true;
   try{
    if(action==='send-now'&&state.editor)throw Error('请先保存或取消正在编辑的消息。');
    if(action==='edit'){state.beginning=true;try{await beginEdit(container,item);}finally{state.beginning=false;}return;}
    const queue=action==='delete'?await request('DELETE',{target,id:item.id}):await request('PATCH',{target,action,...(action==='send-now'?{id:item.id,revision:item.revision}:{})});
    state.error='';publish(target,queue);if(action==='delete'&&state.editor?.item.id===item.id)endEdit(container,{release:false});
   }catch(error){showError(container,error);}
   finally{control.disabled=false;}
  });
 }return views.get(container);}
 function render(container,state){
  const q=state.queue||{},signature=key([targets.get(container),q,state.expanded,state.error,state.pollError,state.editor?.item.id]);if(signature===state.signature)return;state.signature=signature;
  const agent=targets.get(container)?.kind==='agent';
  const items=(q.items||[]).filter(i=>i.status!=='running'),primary=items[0];
  container.replaceChildren();container.hidden=!items.length&&!q.paused&&!state.editor&&!state.error&&!state.pollError;if(container.hidden)return;
  const bar=el('div');bar.className='chatQueueBar';
  const toggle=button('', 'toggle');toggle.className='chatQueueToggle';toggle.setAttribute('aria-label',state.expanded?'收起消息队列':'展开消息队列');toggle.setAttribute('aria-expanded',String(state.expanded));
  const badge=el('span',q.paused?'队列已暂停':items.length?`${items.length} 条${agent?'待送达':'待发'}`:'待发消息');badge.className='chatQueueBadge';
  const preview=el('span',primary?.content||'后续消息将按顺序执行');preview.className='chatQueuePreview';
  const chevron=el('span',state.expanded?'⌃':'⌄');chevron.className='chatQueueChevron';chevron.setAttribute('aria-hidden','true');toggle.append(badge,preview,chevron);bar.append(toggle);
  if(primary&&primary.status!=='dispatching')bar.append(button('编辑','edit',primary.id));
  if(q.paused){if(primary&&['queued','attention'].includes(primary.status))bar.append(button('立即发送','send-now',primary.id));bar.append(button('继续队列','resume'));}
  container.append(bar);
  const problem=state.error||state.pollError||q.error;if(problem){const error=el('div',problem);error.className='chatQueueError';error.setAttribute('role','status');container.append(error);}
  const body=el('div');body.className='chatQueueBody';body.hidden=!state.expanded;
  const toolbar=el('div');toolbar.className='chatQueueToolbar';toolbar.append(el('small',q.paused?'可立即发送指定消息，或继续整个队列':agent?'立即投递，无需等待本轮结束':'上轮完成后依次发送'));if(!q.paused)toolbar.append(button('暂停队列','pause'));body.append(toolbar);
  for(const [index,item] of items.entries()){
   const card=el('article');card.dataset.queueId=item.id;card.dataset.queueState=item.status;
   const attachments=Array.isArray(item.attachments)?item.attachments:[];
   const number=el('span',String(index+1));number.className='chatQueueNumber';
   const text=el('div');text.className='chatQueueText';
   text.append(el('small',item.status==='editing'?'编辑中 · 暂不发送':item.status==='dispatching'?'正在确认发送':item.status==='attention'?'发送未完成':'等待发送'),el('p',item.content||'（附件消息）'));
   if(attachments.length)text.append(el('small',`${attachments.length} 个附件`));
   const actions=el('div');actions.className='chatQueueActions';
   if(q.paused&&['queued','attention'].includes(item.status))actions.append(button('立即发送','send-now',item.id));
   if(['queued','attention','editing'].includes(item.status))actions.append(button(item.status==='editing'?'继续编辑':'编辑','edit',item.id),button('删除','delete',item.id));
   card.append(number,text,actions);body.append(card);
  }
  container.append(body);
 }
 async function refresh(container){
  const target=targets.get(container);if(!target)return;const state=view(container);if(state.loading)return;state.loading=true;
  try{const queue=await request('GET',{target});if(key(targets.get(container))!==key(target))return;state.queue=queue;state.pollError='';render(container,state);
   const receiptKey=key(queue.lastRun);if(queue.lastRun&&state.lastRunKey!==receiptKey){state.lastRunKey=receiptKey;document.dispatchEvent(new CustomEvent('chat-queue-run',{detail:{...queue.lastRun,target}}));}
  }catch(error){if(key(targets.get(container))===key(target)){
   // A poll is retried automatically. Do not persist the browser's transient
   // transport error as a queue failure or replace a previously loaded queue.
   const state=view(container);state.pollError=error instanceof TypeError?'':error.message;render(container,state);
  }}
  finally{state.loading=false;}
 }
 window.chatQueue={
  setTarget(container,target){if(!container||key(targets.get(container))===key(target))return;const state=view(container);endEdit(container,{notifyChange:false});
   targets.set(container,target);state.queue=null;state.signature='';state.error='';state.pollError='';state.expanded=false;state.lastRunKey='';render(container,state);if(target)void refresh(container);},
  async enqueue(target,body){const queue=await request('POST',{target,...body});publish(target,queue);return queue;},
  // A caller that handed a message over needs to know whether the durable queue
  // already holds it. After a lost acknowledgement the POST failed but the
  // message was saved, so restoring the composer draft would invite a duplicate.
  async holdsMessage(target,id){
   if(typeof id!=='string'||!id)return false;
   const local=group=>Boolean(group?.items?.some(item=>item.id===id));
   const group=find(target);
   const cached=[...views.values()].map(value=>value.queue).find(queue=>queue&&key(queue)===key(group));
   if(local(group)||local(cached))return true;
   // The acknowledgement can be lost after the server already saved the message.
   // Ask the durable queue instead of trusting a cache that never arrived.
   try{const queue=await request('GET',{target});return Boolean(queue?.items?.some(item=>item.id===id));}
   catch{return false;}
  },
  isEditing:container=>!!views.get(container)?.editor,
  isSaving:container=>!!views.get(container)?.editor?.saving,
  hasEditAttachments:container=>!!views.get(container)?.editor?.item.attachments.length,
  editLabel:container=>{const edit=views.get(container)?.editor;return edit?(edit.saving?'保存中…':'保存修改'):'';},
  leave:container=>{if(container&&views.has(container))endEdit(container);},refresh
 };
 setInterval(()=>{for(const [container] of views)if(container.isConnected&&!container.closest('dialog:not([open])')&&targets.get(container))void refresh(container);},800);
})();
