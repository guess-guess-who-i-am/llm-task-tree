// Read-only data adapter for the real IDE. Rendering and the focus lens stay in app.js.
(() => {
  const book=window.__taskTreeOffline;
  book.subtrees=Object.fromEntries(book.pages.filter(page=>page.file).map(page=>[page.file,page.markdown]));
  const respond=(body,status=200,type='application/json')=>new Response(type==='application/json'?JSON.stringify(body):body,{status,headers:{'content-type':type}});
  window.fetch=async(input,options={})=>{
    const raw=typeof input==='string'?input:input.url;
    const url=new URL(raw,'https://offline.invalid'),method=(options.method||input?.method||'GET').toUpperCase();
    if(method!=='GET')return respond({error:'离线只读快照：请返回 IDE 执行或保存。'},405);
    if(url.pathname==='/api/subtree-file'){
      const markdown=book.subtrees[url.searchParams.get('path')];
      return typeof markdown==='string'?respond({markdown}):respond({error:'此子树未包含在快照内'},404);
    }
    if(url.pathname==='/styles.css')return respond([...document.querySelectorAll('style')].map(el=>el.textContent).join('\n'),200,'text/css');
    if(url.pathname==='/api/tree-reading'&&url.searchParams.get('tree')===book.treeId){
      const documents=book.readingDocuments||[book.reading],document=documents.find(doc=>doc.reportId===(url.searchParams.get('report')||'main'));
      return document?respond({document,...(url.searchParams.get('all')==='1'?{documents}:{})}):respond({error:'讲解不存在'},404);
    }
    if(url.pathname==='/api/model-conversations')return respond({nodes:book.discussions});
    // These read-only lists are intentionally empty: private attachments and logs are not exported.
    if(url.pathname==='/api/chat/node-materials')return respond({materials:[]});
    return respond({error:'此内容未包含在离线只读快照中'},404);
  };
  window.taskTreeBoot={state:'loading',loading(){},ready(){
    this.state='ready';document.documentElement.removeAttribute('data-page-boot');document.getElementById('pageBootStatus').hidden=true;
    document.getElementById('saveState').textContent='离线只读快照';
    document.querySelector('.focusLensEyebrow').textContent='焦点透镜 · 离线只读';
  },fail(error){this.state='failed';document.getElementById('pageBootMessage').textContent='快照加载失败：'+error.message;}};
  const blockedActions=new Set(['materials','run-direct','model-panel','open-skill-panel','toggle-complete','set-current','set-next','add-node','delete','add-to-chain']);
  document.addEventListener('click',event=>{
    const el=event.target.closest('[data-action],[data-focus-lens-action],[data-edge-action]');
    if(el&&(blockedActions.has(el.dataset.action)||el.dataset.edgeAction||el.dataset.focusLensAction&&el.dataset.focusLensAction!=='open-subtree')){
      event.preventDefault();event.stopImmediatePropagation();
    }
  },true);
})();
