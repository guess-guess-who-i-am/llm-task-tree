// A view onto existing runs: opening or closing it never starts/stops a Worker.
(() => {
  const dialog=document.getElementById('parallelAgentDialog');
  if(!dialog)return;
  const el=id=>document.getElementById(id);
  const list=el('parallelAgentList'), output=el('parallelAgentOutput'), input=el('parallelAgentInput');
  const send=el('parallelAgentSend'), notice=el('parallelAgentNotice');
  const intentSelect=el('parallelAgentIntent');
  const drafts=new Map(), requests=new Map(), pending=new Set(), attachments=new Map(), controlsPending=new Set(), controlRequests=new Map();
  let runId='',taskId='',run=null,detail=null,timer,epoch=0,detailEpoch=0,listSignature='',outputSignature='',historySignature='';
  let view='Progress',summaryTimer;
  const queueOrigins=new Map();
  const summaries=new Map(),summaryPending=new Set();
  function setView(next) {
    view=next;dialog.dataset.view=next;
    el('parallelAgentViewConversation').setAttribute('aria-pressed',String(view==='Conversation'));
    el('parallelAgentViewConversation').textContent=view==='Conversation'?'返回':'记录';
    el('parallelAgentOverview').hidden=view!=='Progress';
    el('parallelAgentConversation').hidden=view!=='Conversation';
    el('parallelAgentProblem').dataset.expanded=String(view==='Conversation');
    el('parallelAgentProblem').hidden=view!=='Conversation'||!el('parallelAgentError').textContent;
  }
  el('parallelAgentViewConversation').addEventListener('click',()=>setView(view==='Conversation'?'Progress':'Conversation'));
  el('parallelAgentProblemDetail').addEventListener('click',()=>setView('Conversation'));
  const labels={planned:'等待执行',queued:'等待执行',preparing:'准备中',running:'执行中',retrying:'正在续跑',paused:'已暂停',pausing:'暂停中',completed:'分支完成',delegated:'已交棒',failed:'失败',stopped:'已停止',blocked:'待补充条件或上游完成'};
  const key=()=>JSON.stringify([runId,taskId]);
  // Explicit server capabilities own the lifecycle decision. Old servers retain
  // their conservative guidance-only behavior; finished jobs are never guessed resumable.
  const editable=job=>typeof job?.controls?.canMessage==='boolean'?job.controls.canMessage:
    run&&['queued','preparing','running'].includes(run.status)&&job&&['planned','queued','preparing','running','retrying'].includes(job.status)&&job.acceptingGuidance!==false;
  // A backend that predates child controls advertises neither `controls` nor
  // `acceptingGuidance`. A newer backend with a finished branch still reports
  // `acceptingGuidance:false`, so that case keeps the ordinary ended hint.
  const staleBackend=job=>!job?.controls&&job?.acceptingGuidance===undefined;
  const visibleJobs=()=>[...(run?.jobs||[]),...(run?.repairJobs||[])];
  const selectedJob=()=>{
    const summary=visibleJobs().find(job=>job.taskId===taskId);
    return summary&&{...(detail?.job?.taskId===taskId?detail.job:{}),...summary};
  };
  const attachmentDrafts=()=>{if(!attachments.has(key()))attachments.set(key(),[]);return attachments.get(key());};
  const terminal=()=>['accepted','completed','failed','blocked','stopped'].includes(run?.status);
  const ended=job=>['completed','delegated','failed','stopped','blocked','paused'].includes(job?.status);
  const text=(tag,value,className)=>{
    const element=document.createElement(tag);element.textContent=value;
    if(className)element.className=className;
    return element;
  };
  function duration(job) {
    if(['planned','queued'].includes(job.status))return '尚未启动本次执行';
    const attempt=job.attemptStartedAt||(job.role==='repair'?job.startedAt:'');
    const start=Date.parse(attempt||job.startedAt||'');
    if(!Number.isFinite(start))return job.role==='repair'?'启动时间未记录':'尚未启动';
    const recordedEnd=Date.parse(job.finishedAt||'');
    if(!Number.isFinite(recordedEnd)&&ended(job))return '结束时间未记录';
    const end=Number.isFinite(recordedEnd)?recordedEnd:Date.now();
    const seconds=Math.max(0,Math.floor((end-start)/1000));
    const span=seconds<60?`${seconds} 秒`:seconds<3600?`${Math.floor(seconds/60)} 分 ${seconds%60} 秒`:`${Math.floor(seconds/3600)} 小时 ${Math.floor(seconds%3600/60)} 分`;
    return `${attempt?'本次已用':'距首次启动'} ${span}`;
  }
  // Symbols communicate real host state. They do not estimate percent-complete.
  const symbols={
    running:'<path d="m8 7 5 5-5 5m7 0h4"/>',
    completed:'<path d="m6 12 4 4 8-8"/>',
    failed:'<path d="m8 8 8 8m0-8-8 8"/>',
    paused:'<path d="M9 7v10m6-10v10"/>',
    waiting:'<circle cx="12" cy="12" r="8"/><path d="M12 7v5l3 2"/>',
    delegated:'<path d="M12 4v7m-6 7v-7h12v7M3 18h6m6 0h6"/>',
    integrating:'<path d="M7 4v5c0 4 10 2 10 7v4M7 20v-4c0-3 10-5 10-9V4"/>',
    reading:'<path d="M4 5h6l2 2 2-2h6v14h-6l-2 2-2-2H4zM12 7v14"/>',
    editing:'<path d="m15 4 5 5-11 11H4v-5zM12 7l5 5"/>',
    searching:'<circle cx="10" cy="10" r="6"/><path d="m15 15 5 5"/>',
    thinking:'<path d="M9 18h6m-5 3h4M8 14a6 6 0 1 1 8 0l-1 2H9z"/>',
    context:'<path d="M6 3h9l3 3v15H6zM9 10h6m-6 4h6"/>'
  };
  function graphic(kind) {
    const span=text('span','','parallelAgentSymbol');span.dataset.kind=kind;span.setAttribute('aria-hidden','true');
    span.innerHTML=`<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${symbols[kind]||symbols.waiting}</svg>`;
    return span;
  }
  function currentAction(job) {
    if(job.status==='failed')return ['failed','遇到问题'];
    if(job.status==='blocked'||job.deliveryActivity?.status==='waiting')return ['waiting','等待补充'];
    if(job.status==='stopped')return ['paused','已停止'];
    if(job.status==='paused'||job.status==='pausing')return ['paused',labels[job.status]];
    if(job.status==='delegated')return ['delegated',`子任务处理中${job.splitChildren?.length?`（${job.splitChildren.length} 项）`:''}`];
    if(job.status==='completed')return ['completed',job.role==='repair'?'本次修复已返回，整体以验收为准':'已完成'];
    if(job.workerCompleted||job.integrationPhase?.name&&job.integrationPhase.name!=='completed')return ['integrating','整合检查中'];
    if(job.capacityActivity?.status==='waiting')return ['waiting','等待 Agent 执行额度'];
    if(job.hookActivity?.status==='running')return ['waiting','准备规则与技能'];
    if(job.contextActivity&&['started','running'].includes(job.contextActivity.status))return ['context','整理上下文'];
    if(job.contextActivity?.status==='retrying')return ['context','正在重试整理上下文'];
    const tools=Object.values(job.activeTools||{});
    if(tools.length){
      const name=tools[0];
      return /task_tree_.*write|task_tree_write/.test(name)?['editing','更新任务树']:/read_file|read_text|list_directory|search_files/.test(name)?['reading','查看资料与代码']:/write_file|edit_file|apply_patch/.test(name)?['editing','修改产物']:/search|research|browse/.test(name)?['searching','检索资料']:/exec|shell|command|terminal/.test(name)?['running','执行命令或验证']:['running','使用工具'];
    }
    if(['planned','queued','preparing'].includes(job.status))return ['waiting',labels[job.status]];
    const activity=job.activity?.label||'';
    if(/思考/.test(activity))return ['thinking','分析下一步'];
    if(/重试|恢复|续接/.test(activity))return ['waiting','恢复连接中'];
    if(/输出/.test(activity))return ['running','正在输出'];
    if(job.requestActivity?.status==='generating')return ['thinking',job.streamActivity?.toolArgumentChars?'正在生成工具参数':'模型正在生成'];
    return [job.requestActivity?.status==='waiting'?'waiting':'running',job.requestActivity?.status==='waiting'?'等待模型':'执行中'];
  }
  function renderOverview(job) {
    const [kind,title]=currentAction(job),summary=job.role==='repair'?{status:'ready',summary:[job.contextResumed?'续接原 Agent 会话':'本轮返修',job.error||(ended(job)&&job.output)||job.activity?.label||job.summary].filter(Boolean).join('。')}:summaries.get(key());
    el('parallelAgentNowTitle').textContent=title+(summary?.status==='updating'?' · 总结更新中':summary?.status==='error'&&summary.summary?' · 总结暂未更新':'');
    el('parallelAgentGraphic').replaceChildren(graphic(kind));
    el('parallelAgentOverview').dataset.state=kind;
    el('parallelAgentBrief').textContent=summary?.summary|| (summary?.status==='empty'?'模型还没有说明具体做法。':summary?.status==='error'?'简短总结暂时没有生成，完整输出仍保留在记录中。':'正在整理这项工作的简短总结。');
    if(job.parentRepairTaskId)el('parallelAgentBrief').textContent+=`。上级返修：${visibleJobs().find(parent=>parent.taskId===job.parentRepairTaskId)?.title||job.parentRepairTaskId}`;
    if(job.splitChildren?.length)el('parallelAgentBrief').textContent+=`。子任务：${job.splitChildren.map(id=>visibleJobs().find(child=>child.taskId===id)?.title||id).join('、')}`;
    // The summary API already writes a semantic brief. Only locally assembled
    // repair status needs clipping; do not cut a generated conclusion in half.
    if(job.role==='repair')el('parallelAgentBrief').textContent=directRunBrief(el('parallelAgentBrief').textContent);
    el('parallelAgentSummaryRetry').hidden=summary?.status!=='error';
  }
  async function refreshSummary(token=epoch,retry=false) {
    clearTimeout(summaryTimer);
    if(!taskId||!runId||!dialog.open||selectedJob()?.role==='repair')return;
    const selected=taskId,id=runId,targetKey=key();
    if(summaryPending.has(targetKey))return;
    summaryPending.add(targetKey);
    try {
      const response=await fetch(`/api/codex/parallel/${encodeURIComponent(id)}/jobs/${encodeURIComponent(selected)}/summary${retry?'?retry=1':''}`,{signal:AbortSignal.timeout(10000)});
      const payload=await response.json();
      if(!response.ok)throw Error(payload.error||`HTTP ${response.status}`);
      if(!['empty','pending','updating','ready','error'].includes(payload.status)||typeof payload.summary!=='string')throw Error('总结接口没有返回有效内容');
      summaries.set(targetKey,payload);
      if(token===epoch&&selected===taskId&&id===runId&&dialog.open){
        renderOverview(selectedJob());
        if(['pending','updating'].includes(payload.status))summaryTimer=setTimeout(()=>refreshSummary(token),payload.refreshAfterMs||1500);
      }
    }catch(error){
      summaries.set(targetKey,{status:'error',summary:summaries.get(targetKey)?.summary||'',error:error.message});
      if(token===epoch&&selected===taskId&&id===runId&&dialog.open)renderOverview(selectedJob());
    }finally{summaryPending.delete(targetKey);}
  }
  el('parallelAgentSummaryRetry').addEventListener('click',()=>void refreshSummary(epoch,true));
  function render() {
    if(!run)return;
    const jobs=visibleJobs();
    const leaves=(run.jobs||[]).filter(job=>job.status!=='delegated'&&!job.splitChildren?.length);
    const completed=leaves.filter(job=>job.status==='completed').length;
    const failed=leaves.filter(job=>job.status==='failed').length;
    const activeRepairs=(run.repairJobs||[]).filter(job=>job.status==='running').length,blockedRepairs=(run.repairJobs||[]).filter(job=>job.status==='blocked').length;
    const branchActivity=run.branchActivity;
    const live=['running','checking','preparing','queued'].includes(run.status)&&branchActivity;
    const stages=live?[`分支模型请求 ${branchActivity.requests} 在途`,branchActivity.waitingForUpstream&&`等上游 ${branchActivity.waitingForUpstream}`,branchActivity.integrating&&`整合 ${branchActivity.integrating}`,branchActivity.preparing&&`准备 ${branchActivity.preparing}`].filter(Boolean):[];
    el('parallelAgentSummary').textContent=`${completed} 完成${failed?` · ${failed} 失败`:''}${stages.length?` · ${stages.join(' · ')}`:''}${activeRepairs?` · ${activeRepairs} 个返修执行中`:blockedRepairs?` · ${blockedRepairs} 个返修受阻`:run.status==='checking'?' · 验收中':''}`;
    let deliveryButton=el('parallelAgentDelivery');
    if(!deliveryButton){deliveryButton=document.createElement('button');deliveryButton.id='parallelAgentDelivery';deliveryButton.type='button';deliveryButton.textContent='预览成果 / 选择合入';el('parallelAgentSummary').after(deliveryButton);}
    deliveryButton.dataset.deliveryKind='parallel';deliveryButton.dataset.deliveryRun=runId;
    deliveryButton.disabled=false;
    const signature=JSON.stringify(jobs.map(job=>[job.taskId,job.title,job.status,currentAction(job)[0],job.acceptingGuidance,taskId]));
    if(signature!==listSignature) {
      const focused=document.activeElement?.dataset?.agentSelect;
      list.replaceChildren(...jobs.map(job=>{
        const button=document.createElement('button');button.type='button';button.dataset.agentSelect=job.taskId;
        button.setAttribute('aria-pressed',String(job.taskId===taskId));
        button.dataset.state=job.status;
        button.setAttribute('aria-label',`${job.title||job.taskId}，${job.deliveryActivity?.status==='waiting'?'等待补充':labels[job.status]||job.status}`);
        button.title=button.getAttribute?.('aria-label')||job.title||job.taskId;
        button.append(graphic(currentAction(job)[0]),text('strong',job.title||job.taskId));
        return button;
      }));
      if(list.dataset.selectedTask!==taskId){
        Array.from(list.children).find(button=>button.dataset.agentSelect===taskId)?.scrollIntoView?.({block:'nearest'});
        list.dataset.selectedTask=taskId;
      }
      if(focused)Array.from(list.children).find(button=>button.dataset.agentSelect===focused)?.focus({preventScroll:true});
      listSignature=signature;
    }
    const job=selectedJob();
    if(!job){send.disabled=true;return;}
    el('parallelAgentTitle').textContent=job.title||job.taskId;
    el('parallelAgentTitle').title=job.title||job.taskId;
    el('parallelAgentTask').textContent=job.instruction||job.summary||'暂无任务说明';
    el('parallelAgentActivity').textContent=[labels[job.status]||job.status,duration(job),ended(job)?'':job.integrationPhase?.label||job.activity?.label,
      ...(job.parentRepairTaskId?[`上级返修：${jobs.find(parent=>parent.taskId===job.parentRepairTaskId)?.title||job.parentRepairTaskId}`]:[]),
      ...(job.splitChildren?.length?[`子任务：${job.splitChildren.map(id=>jobs.find(child=>child.taskId===id)?.title||id).join('、')}`]:[]),
      ...(job.workerCompleted&&job.status==='running'?['执行模型已结束，当前为整合阶段']:[]),
      ...(job.requestActivity?.model ? [`${job.requestActivity.model} · ${job.requestActivity.reasoningEffort === 'auto' ? '推理强度：模型默认（未指定）' : `推理强度 ${job.requestActivity.reasoningEffort}`}`] : []),
      `已完成 ${job.completedTools||0} 次工具调用`,
      ...(job.modelUsage?[`累计模型请求 ${job.modelUsage.requests} 次 · 已回报 ${job.modelUsage.reportedRequests} 次用量 · 输入 ${job.modelUsage.inputTokens} / 输出 ${job.modelUsage.outputTokens} token（非账单，未回报用量不计）`]:[]),
      ...Object.values(job.activeTools||{}).map(name=>`正在调用 ${name}`)].filter(Boolean).join(' · ');
    const delivery=job.deliveryActivity?.status!=='resolved'?job.deliveryActivity:null;
    // During resume the server retains the previous failure to select recovery.
    // Only a current error or a still-ended failure belongs in this panel.
    const branchFailed=['failed','blocked'].includes(job.status);
    const failure=branchFailed?(job.failure?.message||run.error):job.status==='stopped'?job.failure?.message:'';
    el('parallelAgentError').textContent=[job.error||failure,delivery?.message].filter(Boolean).join('\n');
    el('parallelAgentError').hidden=!el('parallelAgentError').textContent;
    const value=job.liveOutput||job.output||(detail?'等待模型输出…':'正在读取完整对话…');
    renderOverview(job);
    el('parallelAgentProblem').hidden=view!=='Conversation'||!el('parallelAgentError').textContent;
    if(value!==outputSignature){
      const scroll=el('parallelAgentContent').scrollTop;
      output.replaceChildren(text('p',directRunBrief(value)));
      const full=document.createElement('details');full.append(text('summary','查看完整记录'));
      const content=document.createElement('div');
      if(typeof renderMarkdownLite==='function')content.innerHTML=renderMarkdownLite(value);
      else content.textContent=value;
      full.append(content);output.append(full);
      el('parallelAgentContent').scrollTop=scroll;
      outputSignature=value;
    }
    const messages=detail?.job?.taskId===taskId?detail.userMessages||[]:[];
    const peers=detail?.job?.taskId===taskId?detail.peerMessages||[]:[];
    const messagesElement=el('parallelAgentMessages');
    const messageSignature=JSON.stringify([messages,peers]);
    if(messagesElement.dataset.signature!==messageSignature) {
      messagesElement.replaceChildren(...messages.map(message=>{
        const card=document.createElement('article');
        const state=message.status==='delivered'?'已交给模型（是否落实请看回复）':editable(job)?'等待下一次模型请求送达':'本轮已结束，这条指导尚未送达';
        card.append(text('strong',`你 · ${state}`),text('p',message.content));return card;
      }),...peers.map(message=>{
        const card=document.createElement('article');
        const isNotice=message.kind==='notice';
        card.append(text('strong',`${isNotice?'分支通知':'分支通信'} · ${message.fromTaskId} → ${message.toTaskId}`),
          text('p',isNotice?message.content||'':message.question||''));
        if(message.response||message.answer)card.append(text('p',`回复：${message.response||message.answer}`));
        return card;
      }));
      messagesElement.dataset.signature=messageSignature;
    }
    window.chatQueue?.setTarget(el('parallelAgentQueue'),queueOrigins.get(key())||{kind:'agent',runId,taskId});
    input.disabled=!editable(job);
    const files=attachmentDrafts(),continuing=job.controls?.messageMode==='continue',recovering=job.controls?.messageMode==='recover';
    send.disabled=!editable(job)||(!input.value.trim()&&!files.length&&!window.chatQueue?.hasEditAttachments?.(el('parallelAgentQueue')))||(!window.chatQueue?.isEditing?.(el('parallelAgentQueue'))&&files.some(file=>file.status!=='ready'))||pending.has(key())||window.chatQueue?.isSaving?.(el('parallelAgentQueue'));
    send.textContent=window.chatQueue?.editLabel?.(el('parallelAgentQueue'))||(!ended(job)?'发送':intentSelect.value==='consult'?'咨询':recovering?'补充并继续':continuing?'续接':'发送');
    intentSelect.disabled=!editable(job)||pending.has(key());
    el('parallelAgentAttach').disabled=!editable(job)||!job.controls?.attachmentScope||pending.has(key());
    const pause=el('parallelAgentPause');
    pause.disabled=(!job.controls?.canPause&&!job.controls?.canResume)||controlsPending.has(key());
    pause.textContent=controlsPending.has(key())?'处理中':recovering?'重试':job.controls?.canResume?'恢复':'暂停';
    pause.hidden=!job.controls?.canPause&&!job.controls?.canResume;
    pause.title=recovering?'不补充新要求，继续原任务并整合':job.controls?.canResume?'恢复当前 Agent':'暂停当前 Agent';
    const fileElement=el('parallelAgentAttachments'),fileSignature=JSON.stringify(files);
    if(fileElement.dataset.signature!==fileSignature){
      fileElement.replaceChildren(...files.map(file=>{
        const card=document.createElement('div'),remove=document.createElement('button');
        card.append(text('span',`${file.name} · ${file.status==='uploading'?'上传解析中…':file.error||'已就绪'}`));
        remove.type='button';remove.dataset.agentRemoveAttachment=file.id;remove.textContent='×';remove.disabled=pending.has(key());
        remove.setAttribute('aria-label',`移除 ${file.name}`);card.append(remove);return card;
      }));fileElement.dataset.signature=fileSignature;
    }
    // An older backend advertises no child controls. Asking the user to go
    // upgrade by hand leaves the branch dead; reload the running runtime with
    // the code already on disk instead, once, and say so.
    el('parallelAgentHint').textContent=editable(job)?recovering
      ?'继续原任务并恢复整合；复用已保存成果，跳过已完成分支。填写指导后发送，也可直接点击继续。'
      :continuing
      ?'本分支已交付；发送会保留原成果并创建独立续接，只执行新要求，不重做旧任务。'
      :job.controls?.canResume?'当前 Agent 已暂停，成果和指导保留；点击恢复后继续，其他分支不受影响。':delivery?.status==='waiting'
      ?'当前分支已暂停无进展的模型请求，成果保留；发送指导或修正产物可唤醒原会话。其他分支继续运行。'
      :'指导立即交给后台，在下一次模型请求时读取，无需等待本轮结束。'
      :job.controls?.reason||(staleBackend(job)?'当前后台版本较旧，正在自动升级以支持子 Agent 控制；升级完成后重新打开本分支即可继续。':'当前分支已结束或正在整合，可查看记录；后续要求请回到节点对话发送。');
    el('parallelAgentHint').hidden=Boolean(editable(job));
  }
  async function refresh(token=epoch) {
    clearTimeout(timer);
    let readFailed=false;
    try {
      const response=await fetch(`/api/codex/parallel/${encodeURIComponent(runId)}?view=progress`,{signal:AbortSignal.timeout(10000)});
      const payload=await response.json();
      if(token!==epoch||!dialog.open)return;
      if(!response.ok)throw new Error(payload.error||`HTTP ${response.status}`);
      run=payload.run;
      if(!taskId||!visibleJobs().some(job=>job.taskId===taskId))taskId=run.repairJobs?.find(job=>job.status==='running')?.taskId||run.jobs?.[0]?.taskId||'';
      const draft=drafts.get(key())||'';
      if(!window.chatQueue?.isEditing?.(el('parallelAgentQueue'))&&document.activeElement!==input&&input.value!==draft)input.value=draft;
      render();
      await refreshDetail(token);
      if(notice.dataset.kind==='read-error'){notice.textContent='';notice.dataset.kind='';}
    } catch(error) {
      if(token!==epoch||!dialog.open)return;
      readFailed=true;
      notice.textContent=`读取进展失败，正在重连：${error.message}`;notice.dataset.kind='read-error';
    }
    // Execution may resume outside this dialog. Terminal is a saved snapshot,
    // not permission to permanently unsubscribe a still-visible observer.
    if(token===epoch&&dialog.open)timer=setTimeout(()=>refresh(token),!readFailed&&detail&&(terminal()||run?.status==='paused')?5000:1200);
  }
  async function refreshDetail(token=epoch) {
    if(!taskId)return;
    const selected=taskId,request=++detailEpoch;
    const response=await fetch(`/api/codex/parallel/${encodeURIComponent(runId)}/jobs/${encodeURIComponent(selected)}`,{signal:AbortSignal.timeout(10000)});
    const payload=await response.json();
    if(token!==epoch||request!==detailEpoch||selected!==taskId||!dialog.open)return;
    if(!response.ok)throw new Error(payload.error||`HTTP ${response.status}`);
    detail=payload;render();void refreshSummary(token);
    const history=el('parallelAgentHistory'),content=el('parallelAgentHistoryContent');
    if(history&&content){
      const signature=JSON.stringify([runId,taskId,payload.job?.agentId]);
      if(signature!==historySignature){
        history.hidden=true;
        if(payload.job?.agentId){
          const response=await fetch(`/api/agents/${encodeURIComponent(payload.job.agentId)}`,{signal:AbortSignal.timeout(10000)});
          const saved=await response.json();
          if(token!==epoch||request!==detailEpoch||selected!==taskId||!dialog.open)return;
          if(!response.ok)throw new Error(saved.error||`HTTP ${response.status}`);
          const previous=saved.agent.turns.filter(turn=>turn.runId!==runId||turn.taskId!==taskId);
          content.replaceChildren(...previous.map(turn=>{
            const section=document.createElement('article');
            const report=turn.report||turn.error||'暂无完成报告',brief=directRunBrief(report);
            section.append(text('strong',`${turn.title} · ${labels[turn.status]||turn.status}`),text('p',turn.task),text('p',brief));
            if(brief!==report){const details=document.createElement('details');details.append(text('summary','查看完整报告'),text('p',report));section.append(details);}
            return section;
          }));
          history.hidden=!previous.length;
        }
        historySignature=signature;
      }
    }
  }
  function select(id) {
    clearTimeout(summaryTimer);window.chatQueue?.leave?.(el('parallelAgentQueue'));drafts.set(key(),input.value);taskId=id;detail=null;detailEpoch++;input.value=drafts.get(key())||'';
    // Keep the view the user chose. Switching agents is navigation within the
    // same workbench; forcing everyone back to 进展 made a reader who was
    // comparing records lose their place on every click.
    outputSignature='';historySignature='';notice.textContent='';render();el('parallelAgentContent').scrollTop=0;
    // Also refresh terminal runs: they have no background polling timer.
    void refresh();
  }
  document.addEventListener('click',event=>{
    const historyButton=event.target.closest?.('[data-agent-history]');
    if(historyButton&&'agentHistory' in historyButton.dataset){void openHistory(historyButton.dataset.agentTree||selectedJob()?.controls?.attachmentScope?.treeId);return;}
    const button=event.target.closest?.('[data-agent-run]');
    if(!button)return;
    if(runId){window.chatQueue?.leave?.(el('parallelAgentQueue'));drafts.set(key(),input.value);}
    runId=button.dataset.agentRun;taskId=button.dataset.agentTask||'';run=null;detail=null;epoch++;detailEpoch++;
    setView('Progress');el('parallelAgentProblem').hidden=true;el('parallelAgentGraphic').replaceChildren(graphic('waiting'));el('parallelAgentNowTitle').textContent='读取中';el('parallelAgentBrief').textContent='';
    el('parallelAgentDelivery').disabled=true;
    listSignature='';outputSignature='';historySignature='';delete list.dataset.selectedTask;list.replaceChildren();output.textContent='正在加载 Agent…';
    input.value=drafts.get(key())||'';input.disabled=true;send.disabled=true;notice.textContent='';
    el('parallelAgentTask').textContent='';el('parallelAgentMessages').replaceChildren();el('parallelAgentMessages').dataset.signature='';
    el('parallelAgentActivity').textContent='正在读取进展…';el('parallelAgentSummary').textContent='';
    el('parallelAgentError').hidden=true;el('parallelAgentTitle').textContent='Agent';
    if(!dialog.open)dialog.showModal();
    void refresh();
  });
  async function openHistory(treeId){
    if(runId){window.chatQueue?.leave?.(el('parallelAgentQueue'));drafts.set(key(),input.value);}
    const token=++epoch;detailEpoch++;clearTimeout(timer);clearTimeout(summaryTimer);
    run=null;detail=null;runId='';taskId='';listSignature='';outputSignature='';historySignature='';
    setView('Conversation');dialog.dataset.view='History';el('parallelAgentProblem').hidden=true;el('parallelAgentBrief').textContent='';
    el('parallelAgentDelivery').disabled=true;
    list.replaceChildren();output.textContent='选择历史 Agent，查看完整任务和成果，再发送新要求继续。';
    input.value='';input.disabled=true;send.disabled=true;
    el('parallelAgentPause').disabled=true;el('parallelAgentAttach').disabled=true;
    el('parallelAgentTitle').textContent='历史 Agent';el('parallelAgentTask').textContent='';
    el('parallelAgentMessages').replaceChildren();el('parallelAgentError').hidden=true;
    const history=el('parallelAgentHistory');if(history)history.hidden=true;
    el('parallelAgentActivity').textContent='正在读取已保存的 Agent…';notice.textContent='';
    if(!dialog.open)dialog.showModal();
    try{
      const query=new URLSearchParams(treeId?{treeId}:{});
      const response=await fetch(`/api/agents?${query}`,{signal:AbortSignal.timeout(10000)}),payload=await response.json();
      if(token!==epoch||!dialog.open)return;
      if(!response.ok)throw new Error(payload.error||`HTTP ${response.status}`);
      const executions=payload.agents.flatMap(agent=>{
        const rows=new Map([[JSON.stringify([agent.runId,agent.taskId]),agent]]);
        for(const execution of agent.activeExecutions||[]){
          const key=JSON.stringify([execution.runId,execution.taskId]);
          if(!rows.has(key))rows.set(key,{...agent,...execution});
        }
        return [...rows.values()];
      });
      const activeCount=payload.agents.reduce((count,agent)=>count+(agent.activeExecutions||[]).length,0);
      el('parallelAgentSummary').textContent=`已保留 ${payload.agents.length} 个 Agent，${activeCount} 个活跃执行`;
      el('parallelAgentActivity').textContent=payload.agents.length?'已落盘保存，关闭 IDE 后仍可继续；不会因查看而启动模型。':'这棵树还没有保存过子 Agent。';
      list.replaceChildren(...executions.map(agent=>{
        const button=document.createElement('button');button.type='button';
        button.dataset.agentRun=agent.runId;button.dataset.agentTask=agent.taskId;
        button.dataset.state=agent.status;
        button.setAttribute('aria-label',`${agent.title}，${labels[agent.status]||agent.status}`);
        button.append(graphic(currentAction(agent)[0]),text('strong',agent.title));
        return button;
      }));
    }catch(error){if(token===epoch)notice.textContent=`读取历史 Agent 失败：${error.message}。记录不会删除，可再次点击重试。`;}
  }
  document.addEventListener('chat-queue-run',event=>{
    const data=event.detail,origin=queueOrigins.get(key())||{kind:'agent',runId,taskId};
    if(data?.target?.kind!=='agent'||JSON.stringify(data.target)!==JSON.stringify(origin)||!data.runId)return;
    if(data.runId===runId&&data.taskId===taskId){
      void refresh();
      if(typeof CustomEvent==='function')document.dispatchEvent(new CustomEvent('parallel-agent-recovery',{detail:{runId}}));
      return;
    }
    if(!window.chatQueue?.isEditing?.(el('parallelAgentQueue')))drafts.set(key(),input.value);runId=data.runId;taskId=data.taskId;queueOrigins.set(key(),origin);
    run=null;detail=null;detailEpoch++;listSignature='';outputSignature='';historySignature='';input.value=drafts.get(key())||'';
    void refresh();
  });
  document.addEventListener('chat-queue-compose-change',()=>render());
  list.addEventListener('click',event=>{const button=event.target.closest('[data-agent-select]');if(button)select(button.dataset.agentSelect);});
  el('parallelAgentClose').addEventListener('click',()=>dialog.close());
  dialog.addEventListener('close',()=>{window.chatQueue?.leave?.(el('parallelAgentQueue'));drafts.set(key(),input.value);epoch++;clearTimeout(timer);clearTimeout(summaryTimer);});
  input.addEventListener('input',()=>{if(!window.chatQueue?.isEditing?.(el('parallelAgentQueue')))drafts.set(key(),input.value);render();});
  intentSelect.addEventListener('change',()=>render());
  el('parallelAgentAttach').addEventListener('click',()=>el('parallelAgentFileInput').click());
  async function addAttachments(files) {
    if(window.chatQueue?.isEditing?.(el('parallelAgentQueue')))return;
    const job=selectedJob(),scope=job?.controls?.attachmentScope,targetKey=key();
    if(!editable(job)||!scope||pending.has(targetKey))return;
    const targetFiles=attachmentDrafts();
    await Promise.all(Array.from(files).map(async file=>{
      const item={id:crypto.randomUUID(),name:file.name,status:'uploading'};targetFiles.push(item);render();
      try {
        if(file.size>20*1024*1024)throw Error('超过 20 MiB，不会截断文件');
        const query=new URLSearchParams({treeId:scope.treeId,nodeId:scope.nodeId,name:file.name});
        const response=await fetch(`/api/chat/attachments?${query}`,{method:'POST',body:file});
        const payload=await response.json();
        if(!response.ok)throw Error(payload.error||`HTTP ${response.status}`);
        item.attachment=payload.attachment;item.status='ready';
      } catch(error){item.status='failed';item.error=error.message;}
      if(key()===targetKey)render();
    }));
  }
  el('parallelAgentFileInput').addEventListener('change',async()=>{
    const files=Array.from(el('parallelAgentFileInput').files);el('parallelAgentFileInput').value='';await addAttachments(files);
  });
  el('parallelAgentAttachments').addEventListener('click',event=>{
    const button=event.target.closest('[data-agent-remove-attachment]');if(!button||pending.has(key()))return;
    const files=attachmentDrafts(),index=files.findIndex(file=>file.id===button.dataset.agentRemoveAttachment);
    if(index>=0)files.splice(index,1);render();
  });
  el('parallelAgentForm').addEventListener('dragover',event=>{if(Array.from(event.dataTransfer.types).includes('Files'))event.preventDefault();});
  el('parallelAgentForm').addEventListener('drop',event=>{if(event.dataTransfer.files.length){event.preventDefault();void addAttachments(event.dataTransfer.files);}});
  input.addEventListener('paste',event=>{
    const files=Array.from(event.clipboardData?.items||[]).filter(item=>item.kind==='file').map(item=>item.getAsFile()).filter(Boolean);
    if(files.length){event.preventDefault();void addAttachments(files);}
  });
  el('parallelAgentPause').addEventListener('click',async()=>{
    const job=selectedJob(),sendKey=key(),token=epoch,sendTask=taskId,sendRun=runId;
    const action=job?.controls?.canResume?'resume':job?.controls?.canPause?'pause':'';
    if(!action||controlsPending.has(sendKey))return;
    let request=controlRequests.get(sendKey);
    if(!request||request.action!==action)request={action,clientRequestId:crypto.randomUUID()};
    controlRequests.set(sendKey,request);controlsPending.add(sendKey);render();
    try {
      const response=await fetch(`/api/codex/parallel/${encodeURIComponent(sendRun)}/jobs/${encodeURIComponent(sendTask)}/control`,{
        method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(request),signal:AbortSignal.timeout(15000)});
      const payload=await response.json();if(!response.ok)throw Error(payload.error||`HTTP ${response.status}`);
      controlRequests.delete(sendKey);
      if(epoch===token){run=payload.run;notice.textContent=action==='pause'?'当前 Agent 已请求暂停；成果保留，其他分支继续。':'续接已排队，正在准备启动 Agent。';notice.dataset.kind='control';
        if(action==='resume'&&typeof CustomEvent==='function')document.dispatchEvent(new CustomEvent('parallel-agent-recovery',{detail:{runId:sendRun}}));}
    }catch(error){if(epoch===token&&taskId===sendTask){notice.textContent=`操作未确认：${error.message}，可重试。`;notice.dataset.kind='send-error';}}
    finally{controlsPending.delete(sendKey);if(epoch===token){render();void refresh(token);}}
  });
  el('parallelAgentForm').addEventListener('submit',async event=>{
    event.preventDefault();
    const job=selectedJob(),files=attachmentDrafts();
    const content=input.value.trim(),sendKey=key(),sendRun=runId,sendTask=taskId,token=epoch;
    if(!editable(job)||(!content&&!files.length)||files.some(file=>file.status!=='ready')||pending.has(sendKey))return;
    const intent=intentSelect.value==='consult'?'consult':'execute';
    const attachmentIds=files.map(file=>file.attachment.id);
    let request=requests.get(sendKey);
    if(!request||request.content!==content||request.intent!==intent||JSON.stringify(request.attachments||[])!==JSON.stringify(attachmentIds))
      request={content,intent,clientMessageId:crypto.randomUUID(),attachments:attachmentIds};
    requests.set(sendKey,request);pending.add(sendKey);render();notice.textContent='正在保存指导…';notice.dataset.kind='send';
    // Clear the composer as soon as the instruction is handed over. Leaving the
    // text visible until the acknowledgement arrives showed the user their own
    // sent message as if it were still unsent, which invited duplicate sends.
    drafts.delete(sendKey);if(key()===sendKey&&input.value.trim()===content)input.value='';
    try {
      await window.chatQueue.enqueue(queueOrigins.get(sendKey)||{kind:'agent',runId:sendRun,taskId:sendTask},{...request});
      const sentIds=new Set(files.map(file=>file.id));attachments.set(sendKey,(attachments.get(sendKey)||[]).filter(file=>!sentIds.has(file.id)));
      requests.delete(sendKey);
      if(epoch===token&&dialog.open) {
        if(taskId===sendTask){
          input.value=drafts.get(sendKey)||'';
          notice.textContent='指导已提交后台，无需等待本轮结束。';
        }
      }
    } catch(error) {
      // A lost acknowledgement is not a lost message: the durable queue may
      // already hold it. Restore the draft only when it genuinely is not there,
      // otherwise the user is shown unsent text they would send twice.
      const origin=queueOrigins.get(sendKey)||{kind:'agent',runId:sendRun,taskId:sendTask};
      let held=false;try{held=await window.chatQueue?.holdsMessage?.(origin,request.clientMessageId)===true;}catch{}
      if(held){drafts.delete(sendKey);}
      else if(!drafts.get(sendKey)?.trim())drafts.set(sendKey,content);
      if(epoch===token&&taskId===sendTask){
        if(!held&&!input.value.trim())input.value=content;
        notice.textContent=held?'指导已在后台队列中保存，无需重复发送。'
          :`发送未确认：${error.message}。内容已保留，可重试。`;notice.dataset.kind=held?'send':'send-error';
      }
    } finally {pending.delete(sendKey);if(epoch===token){render();void refresh(token);}}
  });
})();
