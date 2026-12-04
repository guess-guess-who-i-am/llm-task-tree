/* Native Selection/Range entry; no model requests until an explicit action. */
(() => {
  function displayRange(source, display, start, end) {
    const normalize = text => {
      let value='', positions=[];
      for(let i=0;i<text.length;i++) {
        if (/\s/.test(text[i])) {if(value && !value.endsWith(' ')){value+=' ';positions.push(i);} }
        else {value+=text[i];positions.push(i);}
      }
      if(value.endsWith(' ')){value=value.slice(0,-1);positions.pop();}
      return {value,positions};
    };
    const a=normalize(source), b=normalize(display);
    const prefix=b.value.endsWith('…') ? b.value.slice(0,-1) : b.value;
    if (!a.value.startsWith(prefix) || start<0 || end<=start || end>display.length) return null;
    const from=b.positions.findIndex(p=>p>=start);
    let to=b.positions.findIndex(p=>p>=end);if(to<0)to=b.positions.length;
    if(from<0 || to<=from || to>prefix.length)return null;
    return {start:a.positions[from],end:to===a.positions.length?source.length:a.positions[to]};
  }
  function isToolRequest(text){
    const raw=String(text||'').trim().replace(/^```(?:json)?\s*/,'').replace(/\s*```$/,'');
    try{return typeof JSON.parse(raw)?.tool==='string';}catch{return /^\{\s*"tool"\s*:/.test(raw);}
  }
  const answerText=text=>isToolRequest(text)?'这轮未形成回答，可继续提问。':text;
  function promptFor(snapshot, question, rewrite) {
    return `${rewrite?'请按要求改写所选原文。只输出可直接替换所选片段的正文，不要解释、引号或代码围栏，不修改其它部分。':'请围绕所选原文讨论，解释依据和可改进之处；不要声称已修改任务树。'}\n用户要求：${question}\n字段上下文：\n${snapshot.baseline}\n所选原文（仅此片段）：\n${snapshot.baseline.slice(snapshot.start,snapshot.end)}`;
  }
  const surfaces=new WeakMap();
  function register(element,adapter){surfaces.set(element,adapter);element.dataset.selectionSurface='';}
  function mount(bridge) {
    globalThis.TaskTreeSelection.bridge=bridge;
    const esc = value => String(value ?? '').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
    const fieldLabels={Title:"标题",Problem:"问题",Approach:"思路",CurrentResult:"结果",Notes:"备注",Metrics:"评价标准",Input:"输入",Output:"输出",NextIdea:"下一步",RootCauseAnalysis:"根因",CaseStudy:"案例",CodeLoc:"代码与证据",讲解正文:"讲解正文"};
    let pending=null, session=null, historyTree='', historySaveWarning='';
    const operations=new Set();
    const button=document.createElement('button'); button.type='button';button.className='selectionAskButton';button.textContent='✦ 讨论 / 改写';button.hidden=true;
    document.body.append(button);
    const dialog=document.createElement('dialog');dialog.className='selectionDiscussion';dialog.setAttribute('aria-label','选中文字讨论与改写');document.body.append(dialog);
    const historyDialog=document.createElement('dialog');historyDialog.className='selectionDiscussion selectionHistoryDialog';historyDialog.setAttribute('aria-label','讨论历史');document.body.append(historyDialog);
    // Prompts are model input. Only the human question belongs in the conversation UI.
    const humanQuestion=turn=>String(turn.question||'').replace(/^[\s\S]*?\n用户要求：/,'').split('\n字段上下文：')[0];
    function renderTurn(turn) {
      const article=document.createElement('article');article.className='selectionTurn';
      const meta=document.createElement('small');meta.className='selectionTurnMeta';
      meta.textContent=[turn.selection?.title,fieldLabels[turn.selection?.field]||turn.selection?.field,turn.selection?.path?.startsWith('讲解/')?'整页讲解':turn.selection?.path||turn.selection?.treeId,new Date(turn.createdAt).toLocaleString()].filter(Boolean).join(' · ');article.append(meta);
      if(turn.selection?.quote){const quote=document.createElement('details');const summary=document.createElement('summary');summary.textContent='所选原文';const text=document.createElement('blockquote');text.textContent=turn.selection.quote;quote.append(summary,text);article.append(quote);}
      const question=document.createElement('div');question.className='selectionTurnQuestion';question.textContent='你：'+humanQuestion(turn);article.append(question);
      if(turn.operationState){
        const progress=document.createElement('p');progress.setAttribute('role','status');progress.textContent=turn.operationState;article.append(progress);
        if(turn.operationState==='正在生成…'){
          const cancel=document.createElement('button');cancel.type='button';cancel.textContent='取消请求';cancel.onclick=()=>turn.controller.abort();article.append(cancel);
        }
      }
      for(const [id,model] of Object.entries(turn.models||{})){
        const reply=document.createElement('section');reply.className='selectionTurnAnswer';
        const label=document.createElement('strong');label.textContent=(model.name||id)+(turn.selection?.action==='rewrite'?' · 文字建议':' · 回答');reply.append(label);
        const answer=document.createElement('div');answer.dataset.discussionAnswer='';
        if(model.ok!==false && model.answer)answer.innerHTML=bridge.renderMarkdown(answerText(model.answer));
        else answer.textContent=model.error||'没有收到模型回答，可重新提问。';
        reply.append(answer);article.append(reply);
      }
      return article;
    }
    function renderHistory(container,turns) {
      container.replaceChildren();
      if(!turns.length){const p=document.createElement('p');p.textContent=bridge.readOnly()?'导出时暂无讨论记录。':'暂无讨论记录。拖选节点或讲解文字，即可开始讨论。';container.append(p);}
      else for(const turn of turns)container.append(renderTurn(turn));
    }
    function historyTurns(snapshot){
      const treeId=snapshot?.treeId||bridge.currentTree();
      const active=[...operations].filter(turn=>turn.selection.treeId===treeId && (!snapshot || (turn.selection.path===snapshot.path&&turn.selection.nodeId===snapshot.nodeId)));
      return [...bridge.history(snapshot),...active].filter(turn=>snapshot||turn.selection?.field!=='讲解正文').sort((a,b)=>String(b.createdAt).localeCompare(String(a.createdAt)));
    }
    function refreshHistory(){
      if(historyDialog.open&&historyTree===bridge.currentTree()){
        renderHistory(historyDialog.querySelector('[data-discussion-history-turns]'),historyTurns());
        historyDialog.querySelector('[data-discussion-history-status]').textContent=historySaveWarning;
        historyDialog.querySelector('[data-discussion-history-retry]').hidden=!historySaveWarning;
      }
      if(dialog.open&&session)renderHistory(dialog.querySelector('[data-selection-history]'),historyTurns(session.snapshot));
    }
    async function openHistory(){
      if(historyDialog.open)return;
      historyDialog.innerHTML='<header><div><strong>讨论历史</strong><small>当前树的提问、回答与文字建议；查看不会修改正文</small></div><button type="button" data-discussion-history-close aria-label="关闭讨论历史">×</button></header><section class="selectionDiscussionBody"><p data-discussion-history-status role="status"></p><button type="button" data-discussion-history-retry hidden>重试保存历史</button><div data-discussion-history-turns></div></section>';
      historyDialog.querySelector('[data-discussion-history-close]').onclick=()=>historyDialog.close();
      historyDialog.querySelector('[data-discussion-history-retry]').onclick=async()=>{
        try{await bridge.retrySave();historySaveWarning='';}catch(error){historySaveWarning=error.message;}refreshHistory();
      };
      const tree=historyTree=bridge.currentTree();historyDialog.showModal();refreshHistory();
      try{await bridge.reloadHistory();if(tree===bridge.currentTree())refreshHistory();}
      catch(error){if(historyDialog.open&&tree===bridge.currentTree())historyDialog.querySelector('[data-discussion-history-status]').textContent=error.message;}
    }
    globalThis.TaskTreeSelection.openHistory=openHistory;
    document.querySelector('#selectionHistoryBtn')?.addEventListener('click',openHistory);
    function hide(){button.hidden=true;pending=null;}
    function capture() {
      if(dialog.open || historyDialog.open || bridge.readOnly()){hide();return;}
      const input=document.activeElement;
      let fieldEl, text, start, end, rect;
      if(input?.matches('textarea[data-field], textarea[data-focus-lens-next-idea], textarea[data-selection-surface]')){
        if(input.selectionStart===input.selectionEnd){hide();return;}
        fieldEl=input;text=input.value;start=input.selectionStart;end=input.selectionEnd;rect=input.getBoundingClientRect();
      }else{
        const selection=window.getSelection();if(!selection?.rangeCount || selection.isCollapsed){hide();return;}
        const range=selection.getRangeAt(0),element=node=>node.nodeType===1?node:node.parentElement;
        fieldEl=element(range.startContainer)?.closest('[data-node-text-field], [data-selection-surface]');
        if(!fieldEl || !fieldEl.contains(range.endContainer)){hide();return;}
        const prefix=range.cloneRange();prefix.selectNodeContents(fieldEl);prefix.setEnd(range.startContainer,range.startOffset);
        text=fieldEl.textContent;start=prefix.toString().length;end=start+range.toString().length;rect=range.getBoundingClientRect();
      }
      const adapter=surfaces.get(fieldEl);
      const custom=adapter?.capture({start,end,range:fieldEl.matches('textarea')?null:window.getSelection().getRangeAt(0)});
      const nodeId=fieldEl.closest('[data-node-id]')?.dataset.nodeId || fieldEl.closest('[data-node-editor-id]')?.dataset.nodeEditorId;
      const field=fieldEl.dataset.nodeTextField || fieldEl.dataset.field || 'nextIdea';
      const context=custom || (!adapter && bridge.context(nodeId,field,text));if(!context){hide();return;}
      const mapped=custom ? {start:custom.start,end:custom.end} : fieldEl.matches('textarea') && context.baseline===text ? {start,end} : displayRange(context.baseline,text,start,end);if(!mapped){hide();return;}
      pending={...context,...mapped};button.textContent=context.kind==='reading'?'＋ 批注':'✦ 讨论 / 改写';
      const host=fieldEl.closest('dialog[open]')||document.body;if(button.parentElement!==host)host.append(button);button.hidden=false;
      button.style.left=`${Math.max(8,Math.min(rect.left,innerWidth-180))}px`;
      button.style.top=`${Math.max(8,Math.min(rect.bottom+6,innerHeight-46))}px`;
    }
    document.addEventListener('pointerup',()=>setTimeout(capture,0));
    document.addEventListener('keyup',event=>{if(event.key==='Escape')hide();else if(event.key.startsWith('Arrow')||event.shiftKey)capture();});
    document.addEventListener('selectionchange',()=>{if(!dialog.open && !window.getSelection()?.toString() && !document.activeElement?.matches('textarea'))hide();});
    document.addEventListener('scroll',event=>{if(!dialog.contains(event.target))hide();},true);
    window.addEventListener('resize',hide);
    button.addEventListener('pointerdown',event=>event.preventDefault());
    button.addEventListener('click',async()=>{
      if(!pending)return;
      if(pending.kind==='reading'&&pending.annotate){const snapshot={...pending};hide();window.getSelection()?.removeAllRanges();snapshot.annotate(snapshot);return;}
      session={snapshot:{...pending},results:[],agents:[],busy:false};hide();
      dialog.innerHTML=`<header><div><strong>讨论所选文字</strong><small data-selection-location></small></div><button type="button" data-selection-close aria-label="关闭">×</button></header>
        <section class="selectionDiscussionBody"><p class="selectionSafety" data-selection-safety>讨论与文字建议会保留在历史中，确认后才替换所选原文。</p><blockquote data-selection-quote></blockquote><label>你想问什么，或怎样修改？<textarea data-selection-question rows="3" placeholder="例如：解释这句话，或改成更容易理解的说法"></textarea></label>
        <div data-selection-models>正在读取模型…</div><div class="selectionDiscussionActions"><button type="button" data-selection-discuss title="查阅资料并回答，不修改正文">发送讨论</button><button type="button" data-selection-rewrite title="生成所选片段的改写，确认后替换">改写所选文字</button><button type="button" data-selection-cancel hidden>取消请求</button></div>
        <p data-selection-status role="status"></p><button type="button" data-selection-retry hidden>重试保存历史</button><div data-selection-results aria-live="polite"></div><details><summary>本节点历史讨论</summary><div data-selection-history></div></details></section>`;
      dialog.querySelector('[data-selection-quote]').textContent=session.snapshot.baseline.slice(session.snapshot.start,session.snapshot.end);
      dialog.querySelector('[data-selection-location]').textContent=`${session.snapshot.title} · ${({Title:"标题",Problem:"问题",Approach:"思路",CurrentResult:"结果",Notes:"备注",Metrics:"评价标准",Input:"输入",Output:"输出",NextIdea:"下一步",RootCauseAnalysis:"根因",CaseStudy:"案例",CodeLoc:"代码与证据"})[session.snapshot.field]||session.snapshot.field} · ${session.snapshot.kind==='reading'?'整页讲解':session.snapshot.path || session.snapshot.treeId}`;
      renderHistory(dialog.querySelector('[data-selection-history]'),historyTurns(session.snapshot));
      dialog.showModal();session.snapshot.onOpen?.();dialog.querySelector('[data-selection-question]').focus();
      dialog.querySelector('[data-selection-close]').onclick=()=>dialog.close();
      dialog.querySelector('[data-selection-cancel]').onclick=()=>session?.controller?.abort();
      dialog.querySelector('[data-selection-retry]').onclick=async()=>{
        try{await bridge.retrySave();historySaveWarning='';refreshHistory();status('讨论历史已保存到服务器。');dialog.querySelector('[data-selection-retry]').hidden=true;}
        catch(error){status(error.message);}
      };
      dialog.querySelector('[data-selection-discuss]').onclick=()=>run(false);
      dialog.querySelector('[data-selection-rewrite]').onclick=()=>run(true);
      const current=session;
      try{const agents=await bridge.agents(current.snapshot);if(session!==current||!dialog.open)return;current.agents=agents;
        dialog.querySelector('[data-selection-models]').innerHTML=agents.length?agents.map(a=>`<label class="selectionModel"><input type="checkbox" value="${esc(a.id)}" ${a.enabled!==false?'checked':''}>${esc(a.name||a.id)}</label>`).join(''):'尚未配置模型，请在设置中配置模型 API。';
      }catch(error){if(session===current)status(error.message);}
    });
    // A dialog is a view, not the lifetime owner of a model request.
    dialog.addEventListener('close',()=>{session?.snapshot.onClose?.();session=null;});
    const status=message=>{dialog.querySelector('[data-selection-status]').textContent=message;};
    async function run(rewrite){
      const current=session;if(!current||current.busy)return;
      const ids=Array.from(dialog.querySelectorAll('[data-selection-models] input:checked'),i=>i.value);
      const question=dialog.querySelector('[data-selection-question]').value.trim() || (rewrite?'改得更清楚、简洁，保留原意。':'请解释这段内容，并讨论可以改进的地方。');
      if(!ids.length){status('请至少选择一个模型。');return;}
      current.busy=true;const abort=current.controller=new AbortController();
      const operation={question,createdAt:new Date().toISOString(),selection:{...current.snapshot,quote:current.snapshot.baseline.slice(current.snapshot.start,current.snapshot.end),action:rewrite?'rewrite':'discussion'},operationState:'正在生成…',controller:abort};
      operations.add(operation);refreshHistory();
      for(const b of dialog.querySelectorAll('[data-selection-discuss],[data-selection-rewrite]'))b.disabled=true;
      dialog.querySelector('[data-selection-cancel]').hidden=false;status('正在生成，可关闭后从“讨论历史”查看。');
      const prompt=promptFor(current.snapshot,question,rewrite);
      try{
        const {results,save}=await bridge.run(current.snapshot,ids,{question,prompt,rewrite},abort.signal);
        operations.delete(operation);refreshHistory();
        current.results.push(...results);
        if(session===current&&dialog.open){
        for(const result of results){
          const article=document.createElement('article');article.className='selectionResult';
          article.innerHTML=`<div class="selectionTurnQuestion">你：${esc(question)}</div><strong>${esc(result.name||result.id)} · ${rewrite?'文字建议':'回答'}</strong>`;
          if(!result.ok){const p=document.createElement('p');p.textContent=result.error||'请求失败，可重试';article.append(p);}
          else if(rewrite&&!isToolRequest(result.answer)){
            const original=document.createElement('pre');original.dataset.selectionOriginal='';original.textContent=current.snapshot.baseline.slice(current.snapshot.start,current.snapshot.end);
            const caption=document.createElement('strong');caption.textContent='原文';article.append(caption,original);
            const label=document.createElement('label');label.textContent='建议文字（可编辑；尚未保存）';const area=document.createElement('textarea');area.rows=5;area.value=result.answer;label.append(area);article.append(label);
            const apply=document.createElement('button');apply.type='button';apply.textContent='确认，仅替换所选文字';apply.onclick=async()=>{
              apply.disabled=true;
              try{const message=await (current.snapshot.replace ? current.snapshot.replace(area.value) : bridge.apply(current.snapshot,area.value));if(session===current){status(message||'已替换并保存所选文字。');for(const b of dialog.querySelectorAll('.selectionResult button'))b.disabled=true;current.applied=true;}}
              catch(error){if(session===current){status(error.message);apply.disabled=false;}}
            };if(current.applied)apply.disabled=true;article.append(apply);
          }else{const p=document.createElement('div');p.className='selectionAnswer';p.dataset.discussionAnswer='';p.innerHTML=bridge.renderMarkdown(answerText(result.answer)||'未收到模型回答，请重试。');article.append(p);}
          dialog.querySelector('[data-selection-results]').append(article);
          article.scrollIntoView({block:'start'});
        }
        status('回答已返回，正在保存讨论历史…');
        }
        const saveWarning=await save;
        historySaveWarning=saveWarning||'';refreshHistory();
        if(session!==current||!dialog.open)return;
        dialog.querySelector('[data-selection-retry]').hidden=!saveWarning;
        status(saveWarning || (results.some(r=>r.ok)?(rewrite?'文字建议已生成；请对比原文，确认后才替换所选文字。':'回答已保存，可从“讨论历史”回看。'):'本次未获得回答，原文未改变，可重试。'));
      }catch(error){operation.operationState=abort.signal.aborted?'已取消':error.message;refreshHistory();if(session===current&&dialog.open)status(abort.signal.aborted?'已取消，已有回答与原文保留。':error.message);}
      finally{current.busy=false;if(session===current&&dialog.open){for(const b of dialog.querySelectorAll('[data-selection-discuss],[data-selection-rewrite]'))b.disabled=false;dialog.querySelector('[data-selection-cancel]').hidden=true;}}
    }
  }
  globalThis.TaskTreeSelection={displayRange,promptFor,mount,register,isToolRequest,answerText};
})();
