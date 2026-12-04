// One editable document, one explicit model request; downloads only package text.
export function mountRequirementsExport({button,context,renderMarkdown,request=fetch}) {
  let dialog,editor,preview,status,generate,download,edit,controller,scope,drafts=new Map();
  const key=s=>`${s.treeId}::${s.path||''}`;
  const save=()=>{if(scope)drafts.set(key(scope),editor.value);};
  const showPreview=()=>{preview.innerHTML=renderMarkdown(editor.value);};
  const busy=value=>{generate.disabled=value;download.disabled=value||!editor.value.trim();editor.readOnly=value;};
  const cancel=()=>{controller?.abort();controller=null;busy(false);};
  const close=()=>{save();cancel();};
  const prepare=async()=>{
    if(controller)return;
    if(editor.value.trim()&&!confirm('重新整理将替换当前需求正文，继续？'))return;
    controller=new AbortController();const operation=controller,signal=controller.signal;busy(true);status.textContent='正在整理需求…';
    try{
      const response=await request('/api/requirements-export',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({...scope,action:'prepare'}),signal});
      if(!response.ok){const data=await response.json();throw Error(data.error||'整理失败');}
      const reader=response.body.getReader(),decoder=new TextDecoder();let buffer='',result;
      try{for(;;){
        const {done,value}=await reader.read();buffer+=decoder.decode(value,{stream:!done});
        const lines=buffer.split('\n');buffer=lines.pop();if(done&&buffer.trim()){lines.push(buffer);buffer='';}
        for(const line of lines){if(!line.trim())continue;const event=JSON.parse(line);
          if(event.type==='error')throw Error(event.error);
          if(event.type==='complete')result=event;
          if(event.type==='progress')status.textContent=`正在整理需求${event.characters?' · 已生成 '+event.characters+' 字':''}…`;
        }if(done)break;
      }}finally{reader.releaseLock();}
      signal.throwIfAborted();
      if(!result?.markdown?.trim())throw Error('未收到需求正文，请重试');
      editor.value=result.markdown;save();showPreview();status.textContent=result.warnings?.join('；')||'需求已整理';
    }catch(error){if(!signal.aborted)status.textContent='整理失败：'+error.message;}
    finally{if(controller===operation){controller=null;busy(false);}}
  };
  const init=()=>{
    dialog=document.createElement('dialog');dialog.className='requirementsExport';
    dialog.innerHTML=`<header><h2>需求导出</h2><button type="button" data-close aria-label="关闭需求导出">×</button></header><div class="requirementsExportTools"><button type="button" data-generate>整理需求</button><button type="button" data-edit aria-pressed="false">编辑正文</button><button type="button" data-download disabled>下载 Word</button><span role="status" aria-live="polite"></span></div><div class="requirementsExportContent"><article class="requirementsExportPreview"></article><textarea aria-label="需求正文" spellcheck="false" hidden></textarea></div>`;
    document.body.append(dialog);editor=dialog.querySelector('textarea');preview=dialog.querySelector('article');status=dialog.querySelector('[role=status]');generate=dialog.querySelector('[data-generate]');download=dialog.querySelector('[data-download]');edit=dialog.querySelector('[data-edit]');
    dialog.querySelector('[data-close]').onclick=()=>dialog.close();dialog.addEventListener('close',close);dialog.addEventListener('cancel',cancel);
    generate.onclick=prepare;
    edit.onclick=()=>{const editing=editor.hidden;editor.hidden=!editing;preview.hidden=editing;edit.textContent=editing?'预览正文':'编辑正文';edit.setAttribute('aria-pressed',String(editing));if(editing)editor.focus();else showPreview();};
    editor.oninput=()=>{save();download.disabled=!editor.value.trim();};
    download.onclick=async()=>{
      if(controller||!editor.value.trim())return;
      controller=new AbortController();const operation=controller,signal=controller.signal;busy(true);status.textContent='正在生成 Word…';
      try{
        const response=await request('/api/requirements-export',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({treeId:scope.treeId,action:'download',markdown:editor.value}),signal});
        if(!response.ok){const data=await response.json();throw Error(data.error||'导出失败');}
        const blob=await response.blob(),url=URL.createObjectURL(blob),a=document.createElement('a');
        const name=response.headers.get('content-disposition')?.match(/filename\*=UTF-8''([^;]+)/)?.[1];
        a.href=url;a.download=name?decodeURIComponent(name):'项目需求.docx';document.body.append(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),30000);status.textContent='Word 已导出';
      }catch(error){if(!signal.aborted)status.textContent='导出失败：'+error.message;}
      finally{if(controller===operation){controller=null;busy(false);}}
    };
  };
  button?.addEventListener('click',()=>{
    if(!dialog)init();if(dialog.open)return;
    scope=context();editor.value=drafts.get(key(scope))||'';editor.hidden=true;preview.hidden=false;edit.textContent='编辑正文';edit.setAttribute('aria-pressed','false');showPreview();busy(false);status.textContent='';dialog.showModal();
    if(!editor.value)void prepare();
  });
}
