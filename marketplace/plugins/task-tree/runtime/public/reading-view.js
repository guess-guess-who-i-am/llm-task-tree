import {createReadingAnnotations,locateAnnotation} from './reading-annotations.js';
// A tree-owned document: opening and polling only read; model work is explicit.
export function createReadingView({renderMarkdown,readOnly=false}) {
  const escape=value=>String(value??'').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;').replaceAll("'",'&#39;');
  const dialog=document.createElement('dialog');
  dialog.className='treeReading';dialog.setAttribute('aria-labelledby','treeReadingTitle');
  dialog.innerHTML=`<header class="treeReadingHeader"><div><span class="treeReadingEyebrow">整体思路</span><h1 id="treeReadingTitle">整页讲解</h1></div><div class="treeReadingActions"><button type="button" data-reading-refresh>检查变化</button><button type="button" data-reading-generate>整理讲解</button><button type="button" data-reading-cancel hidden>取消整理</button><button type="button" data-reading-close aria-label="关闭整页讲解">×</button></div></header><div class="treeReadingReportBar"><select aria-label="选择讲解" data-reading-reports></select><div><button type="button" data-reading-settings>主题与节点</button><button type="button" data-reading-create>新建讲解</button><button type="button" data-reading-delete>删除此篇</button></div></div><p class="treeReadingStatus" role="status" aria-live="polite"></p><div class="treeReadingLayout"><nav class="treeReadingContents" aria-label="讲解目录"></nav><main class="treeReadingBody"></main></div>`;
  document.body.append(dialog);
  const body=dialog.querySelector('main'),toc=dialog.querySelector('nav'),status=dialog.querySelector('[role=status]'),generate=dialog.querySelector('[data-reading-generate]'),cancel=dialog.querySelector('[data-reading-cancel]');
  let treeId='',reportId='main',documentState=null,busy=false,editing='',controller=null,timer=null,generation=0,generationError='',selectionOpen=false;
  const annotations=createReadingAnnotations({dialog,body,readOnly,getBridge:()=>globalThis.TaskTreeSelection.bridge,
    async replace(snapshot,replacement){
      if(editing||busy)throw Error('请先完成本节编辑或整理');
      if(snapshot.treeId!==treeId||(snapshot.reportId||'main')!==reportId)throw Error('请返回批注所属讲解后改写');
      const section=documentState.sections.find(section=>section.id===snapshot.sectionId);
      const anchor=section&&locateAnnotation(section.markdown,snapshot);
      if(!anchor)throw Error('原文已变化，请重新划选需要修改的文字');
      busy=true;buttons();
      try{documentState=await request({method:'PATCH',headers:{'content-type':'application/json'},body:JSON.stringify({revision:documentState.revision,sectionId:section.id,title:section.title,markdown:section.markdown.slice(0,anchor.start)+replacement+section.markdown.slice(anchor.end),sourceRefs:section.sourceRefs})});render();freshness();}
      finally{busy=false;buttons();}
    }
  });
  const url=()=>'/api/tree-reading?tree='+encodeURIComponent(treeId)+'&report='+encodeURIComponent(reportId);
  const notice=(message,error=false)=>{status.textContent=message;status.classList.toggle('is-error',error);};
  function buttons(){
    for(const button of dialog.querySelectorAll('[data-reading-generate],[data-reading-refresh],[data-reading-edit],[data-reading-update],[data-reading-add],[data-reading-settings],[data-reading-create],[data-reading-delete]'))button.hidden=readOnly;
    generate.disabled=busy||!!editing||!documentState||(documentState.sections.length>0&&!documentState.needsFrameworkUpdate&&!documentState.needsScopeUpdate&&!documentState.sections.some(section=>section.stale));
    generate.textContent=documentState?.needsScopeUpdate?'按所选节点更新讲解':documentState?.needsFrameworkUpdate?'按六部分框架整理':documentState?.sections.length?'更新变化章节':'整理整页讲解';
    cancel.hidden=!busy;
    const reports=dialog.querySelector('[data-reading-reports]');reports.disabled=busy||!!editing||!documentState;
    for(const button of dialog.querySelectorAll('[data-reading-settings],[data-reading-create],[data-reading-delete]'))button.disabled=busy||!!editing||!documentState;
    dialog.querySelector('[data-reading-delete]').hidden=readOnly||reportId==='main';
    dialog.querySelector('[data-reading-refresh]').disabled=busy;
    for(const button of body.querySelectorAll('[data-reading-edit],[data-reading-update],[data-reading-add],[data-reading-settings],[data-reading-create],[data-reading-delete]'))button.disabled=busy||!!editing||button.hasAttribute('data-reading-update')&&documentState?.needsScopeUpdate;
  }
  function sourceUrl(source){
    const link=new URL(location.href);link.searchParams.set('tree',treeId);link.searchParams.set('node',source.nodeId);
    if(source.file==='task-tree.md'||readOnly&&source.file===window.__taskTreeOffline.pages[0].file||!source.file.startsWith('subtrees/'))link.searchParams.delete('subtree');else link.searchParams.set('subtree',source.file);
    link.hash='';return link.href;
  }
  function sourcePicker(){
    return `<details class="treeReadingSourcePicker"><summary>选择参与讲解的节点</summary>${documentState.sources.filter(source=>!documentState.sourceScope||documentState.sourceScope.includes(source.key)).map(source=>`<label><input type="checkbox" value="${escape(source.key)}" checked> ${escape(source.title||source.nodeId)}</label>`).join('')}</details>`;
  }
  function sourceLink(source){
    const title=escape(source.title||source.nodeId);
    if(readOnly&&!window.__taskTreeOffline.pages.some(page=>(page.file||'task-tree.md')===source.file))return `<span>${title}（未包含在此次导出中）</span>`;
    return `<a href="${escape(sourceUrl(source))}" target="_blank" rel="noopener">${title}</a>`;
  }
  function render(){
    if(editing)return; // Never replace a live editor with a poll response.
    const scroll=body.scrollTop;
    dialog.querySelector('[data-reading-reports]').innerHTML=(documentState.reports||[{id:reportId,title:documentState.title}]).map(report=>`<option value="${escape(report.id)}"${report.id===reportId?' selected':''}>${escape(report.title||'整页讲解')}</option>`).join('');
    document.querySelector('#treeReadingTitle').textContent=documentState.title||'整页讲解';
    if(!documentState.sections.length){
      toc.innerHTML=readOnly?'<p>暂无章节</p>':'<p>整理后显示章节目录</p>';
      body.innerHTML=readOnly?'<section class="treeReadingEmpty"><h2>导出时暂无讲解</h2><p>在 IDE 中整理讲解后重新导出，即可离线阅读。</p></section>':`<section class="treeReadingEmpty"><h2>把分散的节点，串成一篇讲得通的文章</h2><p>按问题定义、目标、关键概念、逐步推导、复杂度与注意事项、使用场景六部分讲解，配小例子说明每一步为什么成立。按需选择相关节点，首次点击整理才调用本树配置的模型。</p><p>之后只更新变化章节，也可以直接编辑某一节。</p>${sourcePicker()}</section>`;
    }else{
      toc.innerHTML=documentState.sections.map((section,index)=>`<a href="#reading-${escape(section.id)}">${index+1}. ${escape(section.title)}${section.stale?'<span class="treeReadingChange" aria-label="待更新"> ·</span>':''}</a>`).join('');
      body.innerHTML=`<div class="treeReadingWorkspace"><article class="treeReadingArticle">${documentState.sections.map((section,index)=>`<section id="reading-${escape(section.id)}" data-reading-section="${escape(section.id)}"><header><h2>${index+1}. ${escape(section.title)}</h2><div><span data-reading-stale${section.stale?'':' hidden'}>来源或前文已变化</span><button type="button" data-reading-edit="${escape(section.id)}">编辑</button><button type="button" data-reading-update="${escape(section.id)}">更新本节</button></div></header><div class="treeReadingProse">${renderMarkdown(section.markdown,{sourceMap:true})}</div><details class="treeReadingSources"><summary>来源节点 · ${section.sourceRefs.length}</summary>${section.sourceRefs.map(key=>{const source=documentState.sources.find(source=>source.key===key);return source?sourceLink(source):`<span>来源已移除：${escape(key)}</span>`;}).join('')}</details></section>`).join('')}<footer class="treeReadingFooter">${documentState.uncoveredSources.length?`<details><summary>${documentState.uncoveredSources.length} 个范围内节点尚未引用</summary><button type="button" data-reading-settings>选择节点补充本篇</button>${documentState.uncoveredSources.map(source=>`<div class="treeReadingUncited">${sourceLink(source)}<button type="button" data-reading-include="${escape(source.key)}"${readOnly?' hidden':''}>加入本篇</button></div>`).join('')}</details>`:''}</footer></article></div>`;
    }
    if(documentState.sections.length){const add=document.createElement('button');add.type='button';add.dataset.readingAdd='';add.textContent='添加章节';body.querySelector('.treeReadingFooter').append(add);}
    for(const element of body.querySelectorAll('.treeReadingProse'))registerSelection(element);
    body.scrollTop=scroll;buttons();annotations.refresh(treeId,documentState);
  }
  function freshness(){
    if(readOnly){notice(documentState.sections.length?'离线只读 · 导出时已保存的讲解；继续编辑请返回 IDE。':'离线只读 · 导出时暂无讲解。');buttons();return;}
    const stale=documentState.sections.filter(section=>section.stale).length;
    if(generationError)notice(generationError,true);
    else notice(documentState.needsScopeUpdate?'主题或资料范围已保存，点击更新后纳入本篇。':documentState.warnings.length?documentState.warnings.join('；'):documentState.needsFrameworkUpdate?'现有讲解可继续阅读；点击“按六部分框架整理”后才重组，之后按变化章节更新。':stale?`${stale} 个章节的来源或前文已变化，点击后才更新。`:documentState.sections.length?'讲解已保存；检查变化不会调用模型。':'首次整理会调用本树配置的模型；原任务树不受影响。');
    for(const element of body.querySelectorAll('[data-reading-section]')){
      const section=documentState.sections.find(section=>section.id===element.dataset.readingSection);
      const badge=element.querySelector('[data-reading-stale]');if(badge)badge.hidden=!section?.stale;
    }
    buttons();
  }
  async function request(options={},onProgress){
    if(readOnly&&options.method&&options.method!=='GET')throw Error('离线讲解只供阅读，请返回 IDE 编辑。');
    const response=await fetch(url(),options);
    if(options.method!=='POST'||!response.ok){
      const data=await response.json();
      if(!response.ok)throw new Error(data.error||`读取讲解失败（${response.status}）`);
      return data.document;
    }
    const reader=response.body.getReader(),decoder=new TextDecoder();let buffer='',result,completed=false;
    function consume(line){
      if(!line.trim())return;const event=JSON.parse(line);
      if(event.type==='progress')onProgress?.(event);
      else if(event.type==='error')throw new Error(event.error);
      else if(event.type==='complete'){result=event.document;completed=true;}
    }
    try{
      while(!completed){
        const {value,done}=await reader.read();buffer+=decoder.decode(value,{stream:!done});
        let newline;while((newline=buffer.indexOf('\n'))>=0){const line=buffer.slice(0,newline);buffer=buffer.slice(newline+1);consume(line);}
        if(done){if(buffer.trim())consume(buffer);break;}
      }
      if(!completed)throw new Error('讲解连接已中断，未收到完成结果；原文保留，请重新整理。');
      return result;
    }finally{await reader.cancel().catch(()=>{});reader.releaseLock();}
  }
  async function load({poll=false}={}){
    if(busy||editing||selectionOpen||annotations.isEditing()||window.getSelection()?.anchorNode&&dialog.contains(window.getSelection().anchorNode)&&!window.getSelection().isCollapsed)return;
    if(!poll)generationError='';
    const owner=generation;
    try {
      const fresh=await request();
      if(owner!==generation||!dialog.open||busy||editing||selectionOpen)return;
      const changed=!documentState||documentState.revision!==fresh.revision;
      documentState=fresh;
      if(changed||!poll)render();
      freshness();
    }catch(error){if(owner===generation&&!editing)notice(error.message,true);}
  }
  async function update(sectionId){
    if(busy||editing||!documentState)return;
    const sourceKeys=!documentState.sections.length?[...body.querySelectorAll('.treeReadingSourcePicker input:checked')].map(input=>input.value):undefined;
    if(sourceKeys&&!sourceKeys.length){notice('请至少选择一个来源节点。',true);return;}
    generationError='';busy=true;controller=new AbortController();buttons();notice('正在按逻辑整理讲解，已有正文保持可读…');
    try {
      const result=await request({method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({revision:documentState.revision,...(sectionId?{sectionId}:{}),...(sourceKeys?{sourceKeys}:{})}),signal:controller.signal},progress=>{
        const seconds=Math.floor(progress.elapsedMs/1000),elapsed=seconds<60?`${seconds} 秒`:`${Math.floor(seconds/60)} 分 ${seconds%60} 秒`;
        const action=progress.phase==='repairing'?'正在修复返回格式或分节整理':progress.phase==='saving'?'正文已生成，正在校验并保存':progress.characters?`已生成 ${progress.characters} 字，正在整理正文`:progress.phase==='thinking'?'模型正在组织讲解':'请求已收到，等待模型开始生成';
        notice(`${action} · 已用时 ${elapsed}；完成后自动显示，随时可取消。`);
      });
      documentState=result;render();freshness();
    }catch(error){generationError=controller.signal.aborted?'已取消整理，已有讲解保留。':error.message;notice(generationError,true);}
    finally{busy=false;controller=null;buttons();}
  }
  // Resolve rendered leaf spans back to the exact Markdown range, including repeated text.
  function registerSelection(element){
    if(readOnly)return;
    TaskTreeSelection.register(element,{capture({start,end,range}){
      if(busy)return null;
      const sectionId=element.closest('[data-reading-section]')?.dataset.readingSection;
      const section=documentState?.sections.find(s=>s.id===sectionId);if(!section)return null;
      const baseline=element.matches('textarea')?element.value:section.markdown;
      if(range){
        const spans=[...element.querySelectorAll('[data-source-start]')].filter(span=>{
          if(!range.intersectsNode(span))return false;
          const r=document.createRange();r.selectNodeContents(span);
          return range.compareBoundaryPoints(Range.END_TO_START,r)<0&&range.compareBoundaryPoints(Range.START_TO_END,r)>0;
        });
        if(!spans.length)return null;
        const first=spans[0],last=spans.at(-1);
        const boundary=(span,node,offset,finish)=>{
          if(span.hasAttribute('data-source-atomic'))return Number(span.dataset[finish?'sourceEnd':'sourceStart']);
          if(!span.contains(node))return Number(span.dataset[finish?'sourceEnd':'sourceStart']);
          const prefix=document.createRange();prefix.selectNodeContents(span);prefix.setEnd(node,offset);
          return Number(span.dataset.sourceStart)+prefix.toString().length;
        };
        start=boundary(first,range.startContainer,range.startOffset,false);end=boundary(last,range.endContainer,range.endOffset,true);
      }
      if(end<=start)return null;
      const revision=documentState.revision,owner=generation;
      const nodeId=documentState.sources.find(source=>section.sourceRefs.includes(source.key))?.nodeId;
      if(!nodeId)return null;
      return {treeId,nodeId,sectionId,reportId,kind:'reading',path:`讲解/${reportId}/${sectionId}`,field:'讲解正文',title:section.title,baseline,start,end,
        annotate(snapshot){try{annotations.add(snapshot);}catch(error){notice(error.message,true);}},
        onOpen(){selectionOpen=true;},onClose(){selectionOpen=false;},
        async replace(replacement){
          if(owner!==generation||documentState.revision!==revision)throw Error('讲解已变化，请重新选择原文；改写建议仍保留。');
          const markdown=baseline.slice(0,start)+replacement+baseline.slice(end);
          if(element.matches('textarea')){
            if(!element.isConnected||element.value!==baseline)throw Error('编辑框内容已变化，请重新选择原文。');
            element.value=markdown;element.dispatchEvent(new Event('input',{bubbles:true}));return '已替换到编辑框，请点击“保存本节”保存。';
          }
          if(editing||busy)throw Error('请先完成本节编辑或整理，再重新选择原文。');
          busy=true;buttons();
          try{documentState=await request({method:'PATCH',headers:{'content-type':'application/json'},body:JSON.stringify({revision,sectionId,title:section.title,markdown,sourceRefs:section.sourceRefs})});render();freshness();}
          finally{busy=false;buttons();}
        }
      };
    }});
  }
  function edit(sectionId){
    if(busy||editing)return;
    generationError='';
    const adding=!sectionId;
    const section=adding?{title:'',markdown:'',sourceRefs:[]}:documentState.sections.find(section=>section.id===sectionId);if(!section)return;
    editing=sectionId||'new';let element=[...body.querySelectorAll('[data-reading-section]')].find(element=>element.dataset.readingSection===sectionId);
    if(adding){element=document.createElement('section');element.className='treeReadingNew';body.querySelector('article').append(element);}
    const editor=document.createElement('form');editor.className='treeReadingEditor';
    editor.innerHTML=`<label>章节标题<input name="title" value="${escape(section.title)}" required maxlength="160"></label><label>正文（Markdown，可写公式）<textarea name="markdown" rows="15" required>${escape(section.markdown)}</textarea></label><div><button type="submit">保存本节</button><button type="button" data-reading-discard>取消编辑</button></div>`;
    const references=document.createElement('details');references.className='treeReadingSourcePicker';
    references.innerHTML=`<summary>关联来源节点</summary>${documentState.sources.filter(source=>!documentState.sourceScope||documentState.sourceScope.includes(source.key)||section.sourceRefs.includes(source.key)).map(source=>`<label><input type="checkbox" name="sourceRefs" value="${escape(source.key)}"${section.sourceRefs.includes(source.key)?' checked':''}> ${escape(source.title||source.nodeId)}</label>`).join('')}`;
    editor.insertBefore(references,editor.lastElementChild);
    if(!adding)registerSelection(editor.querySelector('textarea'));
    const prose=element.querySelector('.treeReadingProse');if(prose)prose.hidden=true;element.append(editor);buttons();editor.querySelector('input').focus();
    editor.querySelector('[data-reading-discard]').onclick=()=>{editing='';render();freshness();};
    editor.onsubmit=async event=>{
      event.preventDefault();const submit=editor.querySelector('[type=submit]');submit.disabled=true;busy=true;buttons();
      try{
        const form=new FormData(editor);documentState=await request({method:'PATCH',headers:{'content-type':'application/json'},body:JSON.stringify({revision:documentState.revision,...(adding?{newSection:true}:{sectionId}),title:form.get('title'),markdown:form.get('markdown'),sourceRefs:[...new Set([...form.getAll('sourceRefs'),...section.sourceRefs.filter(key=>!documentState.sources.some(source=>source.key===key))])]})});
        editing='';render();freshness();
      }catch(error){notice(error.message,true);}
      finally{busy=false;submit.disabled=false;buttons();}
    };
  }
  function reportSettings({creating=false,include}={}){
    if(busy||editing||readOnly||!documentState)return;
    editing='report-settings';buttons();
    const cited=new Set(documentState.sections.flatMap(s=>s.sourceRefs));
    const chosen=new Set(creating?[]:documentState.sourceScope||[...cited]);
    if(!documentState.sections.length&&!creating&&!documentState.sourceScope)for(const source of documentState.sources)chosen.add(source.key);
    if(include)chosen.add(include);
    const panel=document.createElement('form');panel.className='treeReadingReportEditor';
    panel.innerHTML=`<h2>${creating?'新建讲解':'主题与节点'}</h2><div class="treeReadingReportFields"><label>讲解标题<input name="reportTitle" maxlength="160" required value="${escape(creating?'':documentState.title)}"></label><label>讲解重点<textarea name="focus" rows="2" maxlength="2000">${escape(creating?'':documentState.focus||'')}</textarea></label></div><div class="treeReadingPickerTools"><input type="search" aria-label="搜索来源节点" placeholder="搜索节点"><span data-source-count></span><button type="button" data-source-all>全选</button><button type="button" data-source-none>清空</button><button type="button" data-source-cited>已引用</button></div><div class="treeReadingNodeOptions">${documentState.sources.map(source=>`<label data-source-row><input type="checkbox" name="sourceKeys" value="${escape(source.key)}"${chosen.has(source.key)?' checked':''}><span>${escape(source.title||source.nodeId)}<small>${escape(source.nodeId)} · ${cited.has(source.key)?'已引用':'尚未引用'}</small></span></label>`).join('')}</div><div class="treeReadingSettingsActions"><button type="submit">${creating?'创建讲解':'保存范围'}</button><button type="button" data-settings-cancel>取消</button></div>`;
    body.prepend(panel);panel.scrollIntoView({block:'start'});panel.querySelector('input').focus();
    const checks=()=>[...panel.querySelectorAll('[name=sourceKeys]')];
    const count=()=>{panel.querySelector('[data-source-count]').textContent=`已选 ${checks().filter(input=>input.checked).length} / ${checks().length}`;};count();
    panel.onchange=count;
    panel.querySelector('[type=search]').oninput=event=>{const query=event.target.value.trim().toLocaleLowerCase();for(const row of panel.querySelectorAll('[data-source-row]'))row.hidden=!row.textContent.toLocaleLowerCase().includes(query);};
    panel.querySelector('[data-source-all]').onclick=()=>{for(const input of checks())if(!input.closest('[data-source-row]').hidden)input.checked=true;count();};
    panel.querySelector('[data-source-none]').onclick=()=>{for(const input of checks())input.checked=false;count();};
    panel.querySelector('[data-source-cited]').onclick=()=>{for(const input of checks())input.checked=cited.has(input.value);count();};
    panel.querySelector('[data-settings-cancel]').onclick=()=>{editing='';panel.remove();buttons();freshness();};
    panel.onsubmit=async event=>{
      event.preventDefault();const keys=checks().filter(input=>input.checked).map(input=>input.value);if(!keys.length){notice('请至少选择一个来源节点。',true);return;}
      busy=true;buttons();for(const control of panel.elements)control.disabled=true;
      try{
        documentState=await request({method:'PATCH',headers:{'content-type':'application/json'},body:JSON.stringify({action:creating?'create':'configure',revision:documentState.revision,title:panel.querySelector('[name=reportTitle]').value,focus:panel.querySelector('[name=focus]').value,sourceKeys:keys})});
        reportId=documentState.reportId;generation++;editing='';render();freshness();
      }catch(error){notice(error.message,true);for(const control of panel.elements)control.disabled=false;}
      finally{busy=false;buttons();}
    };
  }
  async function switchReport(id){
    if(busy||editing||selectionOpen||annotations.isEditing()){notice('请先完成当前编辑。',true);return;}
    reportId=id;generation++;documentState=null;body.innerHTML='';toc.innerHTML='';buttons();await load();
  }
  function close(){
    if(editing){notice('请先保存本节或取消编辑，避免丢失输入。',true);return;}
    controller?.abort();generation++;clearInterval(timer);timer=null;dialog.close();
  }
  dialog.addEventListener('cancel',event=>{event.preventDefault();close();});
  dialog.querySelector('[data-reading-close]').onclick=close;
  dialog.querySelector('[data-reading-refresh]').onclick=()=>load();
  dialog.querySelector('[data-reading-reports]').onchange=event=>void switchReport(event.target.value);
  dialog.querySelector('[data-reading-settings]').onclick=()=>reportSettings();
  dialog.querySelector('[data-reading-create]').onclick=()=>reportSettings({creating:true});
  dialog.querySelector('[data-reading-delete]').onclick=async()=>{
    if(busy||editing||!confirm('删除这份讲解？'))return;
    busy=true;buttons();try{await request({method:'DELETE',headers:{'content-type':'application/json'},body:JSON.stringify({revision:documentState.revision})});busy=false;await switchReport('main');}
    catch(error){notice(error.message,true);}finally{busy=false;buttons();}
  };
  generate.onclick=()=>update();cancel.onclick=()=>controller?.abort();
  body.addEventListener('click',event=>{
    const editButton=event.target.closest('[data-reading-edit]'),updateButton=event.target.closest('[data-reading-update]');
    if(event.target.closest('[data-reading-settings]'))reportSettings();
    else if(event.target.closest('[data-reading-include]'))reportSettings({include:event.target.closest('[data-reading-include]').dataset.readingInclude});
    else if(editButton)edit(editButton.dataset.readingEdit);else if(updateButton)void update(updateButton.dataset.readingUpdate);else if(event.target.closest('[data-reading-add]'))edit();
  });
  toc.addEventListener('click',event=>{
    const link=event.target.closest('a');if(!link)return;event.preventDefault();
    dialog.querySelector(link.getAttribute('href'))?.scrollIntoView({block:'start'});
  });
  return {async open(options){
    if(editing||busy){if(!dialog.open)dialog.showModal();return;}
    const sameTree=treeId===options.treeId;treeId=options.treeId;reportId=options.reportId||(sameTree?reportId:'main');generationError='';generation++;documentState=null;body.innerHTML='';toc.innerHTML='';notice('正在读取讲解…');buttons();
    if(!dialog.open)dialog.showModal();await load();
    if(!readOnly)globalThis.TaskTreeSelection.bridge.reloadHistory().then(()=>annotations.refresh(treeId,documentState)).catch(error=>notice(error.message,true));
    clearInterval(timer);if(!readOnly)timer=setInterval(()=>void load({poll:true}),15000);
  }};
}
