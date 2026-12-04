// Text quote + surrounding context anchors survive edits without guessing between duplicates.
export function annotationFingerprint(text){
  let a=2166136261,b=5381;for(let i=0;i<text.length;i++){a=Math.imul(a^text.charCodeAt(i),16777619);b=Math.imul(b,33)^text.charCodeAt(i);}return `${text.length}:${a>>>0}:${b>>>0}`;
}
export function locateAnnotation(markdown, selection) {
  const quote=selection.quote||'';if(!quote)return null;
  if(selection.sourceHash===annotationFingerprint(markdown)&&markdown.slice(Number(selection.start),Number(selection.end))===quote)return {start:Number(selection.start),end:Number(selection.end)};
  const matches=[];let offset=0;
  while((offset=markdown.indexOf(quote,offset))!==-1){matches.push(offset);offset+=Math.max(1,quote.length);}
  const contextual=matches.filter(start=>(!selection.prefix||markdown.slice(Math.max(0,start-selection.prefix.length),start)===selection.prefix)&&(!selection.suffix||markdown.slice(start+quote.length,start+quote.length+selection.suffix.length)===selection.suffix));
  const candidates=contextual.length?contextual:matches;
  if(candidates.length!==1)return null;
  return {start:candidates[0],end:candidates[0]+quote.length};
}
export function createReadingAnnotations({dialog,body,readOnly,getBridge,replace}) {
  let treeId='',documentState=null,active='',host=null;
  const cards=new Map(),requests=new Map(),ranges=new Map();
  const esc=value=>String(value??'').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
  const bridge=()=>getBridge();
  const threadId=turn=>turn.selection?.threadId||turn.id;
  const owns=selection=>selection?.treeId===treeId&&(selection.reportId||'main')===(documentState?.reportId||'main');
  const turnsFor=id=>(bridge()?.history()||[]).filter(turn=>owns(turn.selection)&&turn.selection?.field==='讲解正文'&&threadId(turn)===id).sort((a,b)=>String(a.createdAt).localeCompare(String(b.createdAt)));
  const pending=new Map();
  function activate(id,focus=false){active=id;for(const [key,card]of cards){card.classList.toggle('is-active',key===id);}paint();if(focus)cards.get(id)?.scrollIntoView({block:'nearest'});}
  function selectedRange(snapshot){
    const section=documentState?.sections.find(section=>section.id===snapshot.sectionId);
    if(!section)return null;const anchor=locateAnnotation(section.markdown,snapshot);if(!anchor)return null;
    const surface=[...body.querySelectorAll('[data-reading-section]')].find(el=>el.dataset.readingSection===section.id)?.querySelector('.treeReadingProse');
    if(!surface||surface.hidden)return null;
    const spans=[...surface.querySelectorAll('[data-source-start]')];
    const first=spans.find(span=>Number(span.dataset.sourceStart)<=anchor.start&&Number(span.dataset.sourceEnd)>anchor.start);
    const last=spans.findLast(span=>Number(span.dataset.sourceStart)<anchor.end&&Number(span.dataset.sourceEnd)>=anchor.end);
    if(!first||!last)return null;
    const point=(span,offset,end)=>{
      if(span.hasAttribute('data-source-atomic'))return [span,end?span.childNodes.length:0];
      const walker=document.createTreeWalker(span,NodeFilter.SHOW_TEXT);let node;
      while((node=walker.nextNode())){if(offset<=node.length)return [node,offset];offset-=node.length;}
      return [span,span.childNodes.length];
    };
    const range=document.createRange();range.setStart(...point(first,anchor.start-Number(first.dataset.sourceStart),false));range.setEnd(...point(last,anchor.end-Number(last.dataset.sourceStart),true));return range;
  }
  function paint(){
    if(!globalThis.CSS?.highlights||!globalThis.Highlight)return;
    CSS.highlights.set('reading-annotations',new Highlight(...ranges.values()));
    CSS.highlights.set('reading-annotation-active',new Highlight(...(ranges.has(active)?[ranges.get(active)]:[])));
  }
  function align(){
    if(!host?.isConnected)return;ranges.clear();let bottom=0;
    const origin=host.getBoundingClientRect().top;
    const ordered=[...cards].map(([id,card])=>({id,card,range:selectedRange(card.snapshot)})).sort((a,b)=>a.range&&b.range?a.range.compareBoundaryPoints(Range.START_TO_START,b.range):a.range?-1:b.range?1:0);
    const focused=document.activeElement;
    ordered.forEach(({card},index)=>{if(host.children[index]!==card)host.insertBefore(card,host.children[index]||null);});
    if(focused&&host.contains(focused)&&document.activeElement!==focused)focused.focus({preventScroll:true});
    for(const {id,card,range}of ordered){
      if(range)ranges.set(id,range);
      const missing=card.querySelector('[data-annotation-missing]');missing.hidden=!!range;
      card.querySelector('[data-annotation-locate]').disabled=!range;
      let top=matchMedia('(min-width: 1101px)').matches&&range?Math.max(0,range.getBoundingClientRect().top-origin):bottom;
      top=Math.max(top,bottom);card.style.marginTop=`${Math.max(0,top-bottom)}px`;bottom=top+card.offsetHeight+12;
    }
    paint();
  }
  function renderTurns(card){
    const id=card.dataset.annotationId,box=card.querySelector('[data-annotation-turns]');box.replaceChildren();
    for(const turn of turnsFor(id).filter(turn=>turn.selection.action!=='annotation')){
      const item=document.createElement('div');item.className='readingAnnotationTurn';
      const question=document.createElement('p');question.className='readingAnnotationQuestion';question.textContent='你：'+turn.question;item.append(question);
      for(const [modelId,model]of Object.entries(turn.models||{})){
        const label=document.createElement('strong');label.textContent=model.name||modelId;item.append(label);
        const answer=document.createElement('div');answer.dataset.discussionAnswer='';
        if(model.ok!==false)answer.innerHTML=bridge().renderMarkdown(globalThis.TaskTreeSelection.answerText(model.answer)||'未收到回答');else answer.textContent=model.error||'请求失败';item.append(answer);
        if(turn.selection.action==='rewrite'&&model.ok!==false&&!readOnly&&!globalThis.TaskTreeSelection.isToolRequest(model.answer)){
          const suggestion=document.createElement('details');suggestion.innerHTML='<summary>对比并替换所选文字</summary><blockquote></blockquote><textarea aria-label="建议文字" rows="4"></textarea><button type="button">确认替换</button>';
          suggestion.querySelector('blockquote').textContent=card.snapshot.quote;suggestion.querySelector('textarea').value=model.answer;
          suggestion.querySelector('button').onclick=async event=>{event.target.disabled=true;try{await replace(card.snapshot,suggestion.querySelector('textarea').value);card.querySelector('[data-annotation-status]').textContent='已替换所选文字';}catch(error){card.querySelector('[data-annotation-status]').textContent=error.message;}finally{event.target.disabled=false;}};item.append(suggestion);
        }
      }box.append(item);
    }
  }
  function makeCard(snapshot){
    const card=document.createElement('article');card.className='readingAnnotation';card.dataset.annotationId=snapshot.threadId;card.snapshot=snapshot;
    card.innerHTML=`<header><button type="button" data-annotation-locate title="定位原文">批注</button><div><button type="button" data-annotation-collapse aria-label="折叠批注" aria-expanded="true">收起</button><button type="button" data-annotation-delete aria-label="删除批注"${readOnly?' hidden':''}>删除</button></div></header><blockquote data-annotation-quote></blockquote><small data-annotation-missing hidden>原文已变化，批注保留</small><div data-annotation-content><div data-annotation-turns aria-live="polite"></div><form${readOnly?' hidden':''}><textarea data-annotation-question aria-label="批注问题" rows="2" placeholder="围绕这段文字讨论…"></textarea><div data-annotation-models></div><div class="readingAnnotationActions"><button type="submit" title="查阅资料并回答，不修改正文">发送讨论</button><button type="button" data-annotation-rewrite title="生成所选片段的改写，确认后替换">改写所选文字</button><button type="button" data-annotation-cancel hidden>取消</button></div></form></div><p data-annotation-status role="status"></p><button type="button" data-annotation-retry hidden>重试保存</button>`;
    card.querySelector('[data-annotation-quote]').textContent=snapshot.quote;
    card.addEventListener('focusin',()=>activate(snapshot.threadId));
    card.querySelector('[data-annotation-locate]').onclick=()=>{activate(snapshot.threadId);const range=ranges.get(snapshot.threadId);range?.startContainer.parentElement.scrollIntoView({block:'center'});};
    card.querySelector('[data-annotation-collapse]').onclick=()=>{card.collapsed=!card.collapsed;collapse(card);if(!readOnly)bridge().collapseAnnotation(card.snapshot,card.collapsed);align();};
    card.querySelector('[data-annotation-delete]').onclick=async()=>{
      requests.get(snapshot.threadId)?.abort();pending.delete(snapshot.threadId);card.remove();cards.delete(snapshot.threadId);align();
      try{await bridge().deleteAnnotation(card.snapshot);}catch(error){sync();const restored=cards.get(snapshot.threadId);if(restored)restored.querySelector('[data-annotation-status]').textContent=error.message;}
    };
    card.querySelector('form').onsubmit=event=>{event.preventDefault();void run(card,false);};
    card.querySelector('[data-annotation-rewrite]').onclick=()=>void run(card,true);
    card.querySelector('[data-annotation-cancel]').onclick=()=>requests.get(snapshot.threadId)?.abort();
    card.querySelector('[data-annotation-retry]').onclick=async()=>{try{await bridge().retrySave();card.querySelector('[data-annotation-status]').textContent='已保存';card.querySelector('[data-annotation-retry]').hidden=true;}catch(error){card.querySelector('[data-annotation-status]').textContent=error.message;}};
    if(!readOnly)bridge().agents(snapshot).then(agents=>{
      if(!card.isConnected)return;
      card.querySelector('[data-annotation-models]').innerHTML=agents.length?agents.map(agent=>`<label><input type="checkbox" value="${esc(agent.id)}"${agent.enabled!==false?' checked':''}>${esc(agent.name||agent.id)}</label>`).join(''):'请先在设置中配置模型';
    }).catch(error=>{card.querySelector('[data-annotation-status]').textContent=error.message;});
    return card;
  }
  function collapse(card){const button=card.querySelector('[data-annotation-collapse]');button.textContent=card.collapsed?'展开':'收起';button.setAttribute('aria-expanded',String(!card.collapsed));button.setAttribute('aria-label',card.collapsed?'展开批注':'折叠批注');card.querySelector('[data-annotation-content]').hidden=card.collapsed;}
  async function run(card,rewrite){
    const snapshot=card.snapshot,id=snapshot.threadId;if(requests.has(id))return;
    const question=card.querySelector('textarea').value.trim()||(rewrite?'改得更清楚、简洁，保留原意。':'请解释这段内容。');
    const ids=[...card.querySelectorAll('[data-annotation-models] input:checked')].map(input=>input.value);
    const status=card.querySelector('[data-annotation-status]');if(!ids.length){status.textContent='请至少选择一个模型';return;}
    const section=documentState.sections.find(section=>section.id===snapshot.sectionId),anchor=section&&locateAnnotation(section.markdown,snapshot);
    const context=anchor?{...snapshot,baseline:section.markdown,...anchor}:{...snapshot,baseline:snapshot.quote,start:0,end:snapshot.quote.length};
    const controller=new AbortController();requests.set(id,controller);status.textContent='正在生成…';
    card.querySelector('[data-annotation-cancel]').hidden=false;
    for(const button of card.querySelectorAll('[type=submit],[data-annotation-rewrite]'))button.disabled=true;
    try{
      const {save}=await bridge().run(context,ids,{question,rewrite,prompt:globalThis.TaskTreeSelection.promptFor(context,question,rewrite)},controller.signal);
      if(controller.signal.aborted||!cards.has(id))return;
      card.querySelector('textarea').value='';renderTurns(card);status.textContent='正在保存…';const warning=await save;
      status.textContent=warning||'已保存';card.querySelector('[data-annotation-retry]').hidden=!warning;
    }catch(error){if(cards.has(id))status.textContent=controller.signal.aborted?'已取消':error.message;}
    finally{requests.delete(id);card.querySelector('[data-annotation-cancel]').hidden=true;for(const button of card.querySelectorAll('[type=submit],[data-annotation-rewrite]'))button.disabled=false;align();}
  }
  function sync(){
    if(!documentState||!bridge())return;
    const grouped=new Map();
    for(const turn of [...(bridge().history()||[])].sort((a,b)=>String(a.createdAt).localeCompare(String(b.createdAt)))){const s=turn.selection;if(!owns(s)||s.field!=='讲解正文')continue;const id=threadId(turn);if(!grouped.has(id)||s.action==='annotation')grouped.set(id,{...s,sectionId:s.sectionId||s.path.split('/')[1],threadId:id,collapsed:turn.collapsed});}
    for(const [id,s]of pending)if(owns(s)&&!grouped.has(id))grouped.set(id,s);
    for(const [id,card]of cards)if(!grouped.has(id)){card.remove();cards.delete(id);}
    for(const [id,snapshot]of grouped){let card=cards.get(id);if(!card){card=makeCard(snapshot);cards.set(id,card);host.append(card);}card.snapshot=snapshot;card.collapsed=snapshot.collapsed===true;collapse(card);const signature=JSON.stringify(turnsFor(id));if(signature!==card.turnSignature){renderTurns(card);card.turnSignature=signature;}}
    host.hidden=!cards.size;dialog.classList.toggle('has-annotations',!!cards.size);align();
  }
  function refresh(id,doc){
    if(id!==treeId||(doc?.reportId||'main')!==(documentState?.reportId||'main')){for(const card of cards.values())card.remove();cards.clear();active='';}
    treeId=id;documentState=doc;
    const workspace=body.querySelector('.treeReadingWorkspace');if(!workspace){ranges.clear();paint();return;}
    if(!host?.isConnected){host=document.createElement('aside');host.className='readingAnnotations';host.setAttribute('aria-label','讲解批注');workspace.append(host);for(const card of cards.values())host.append(card);}
    sync();
  }
  function add(snapshot){
    bridge().assertAnnotationsReady();
    const id=crypto.randomUUID(),quote=snapshot.baseline.slice(snapshot.start,snapshot.end);
    snapshot={...snapshot,sourceHash:annotationFingerprint(snapshot.baseline),threadId:id,path:`讲解/${snapshot.reportId||'main'}/${snapshot.sectionId}/批注/${id}`,quote,prefix:snapshot.baseline.slice(Math.max(0,snapshot.start-48),snapshot.start),suffix:snapshot.baseline.slice(snapshot.end,snapshot.end+48)};
    pending.set(id,snapshot);sync();activate(id,true);cards.get(id)?.querySelector('textarea')?.focus();
    bridge().createAnnotation(snapshot).then(warning=>{if(warning){const card=cards.get(id);if(card){card.querySelector('[data-annotation-status]').textContent=warning;card.querySelector('[data-annotation-retry]').hidden=false;}}pending.delete(id);}).catch(error=>{cards.get(id)?.querySelector('[data-annotation-status]').replaceChildren(document.createTextNode(error.message));});
  }
  document.addEventListener('tasktree-discussions-changed',sync);
  body.addEventListener('click',event=>{if(event.target.closest('.readingAnnotations')||!window.getSelection()?.isCollapsed)return;for(const [id,range]of ranges){const point=document.caretRangeFromPoint?.(event.clientX,event.clientY);if(point&&range.isPointInRange(point.startContainer,point.startOffset)){activate(id,true);const card=cards.get(id);card.collapsed=false;collapse(card);align();break;}}});
  window.addEventListener('resize',align);
  return {add,refresh,isEditing:()=>!!host?.contains(document.activeElement)};
}
