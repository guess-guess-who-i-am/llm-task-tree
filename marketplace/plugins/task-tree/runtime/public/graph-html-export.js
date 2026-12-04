// A self-contained snapshot: exported pages never contact the IDE or start an Agent.
// Download duration grows with snapshot size and SSH throughput. Only a lack
// of bytes, not the total request age, establishes a stalled export.
export async function readExportJson(url,label,{signal,onProgress}={}) {
  const idle=new AbortController();
  const requestSignal=signal?AbortSignal.any([signal,idle.signal]):idle.signal;
  let timer,reader,bytes=0;
  const reset=()=>{
    clearTimeout(timer);
    timer=setTimeout(()=>idle.abort(Object.assign(new Error(`${label}连续30秒未收到数据，请检查连接后重试`),{name:'TimeoutError'})),30000);
  };
  reset();
  try {
    const response=await fetch(url,{signal:requestSignal});
    reset();
    if(!response.body)throw Error(`${label}没有返回内容`);
    reader=response.body.getReader();
    const decoder=new TextDecoder(),parts=[];
    for(;;){
      const {done,value}=await reader.read();
      if(done)break;
      if(value.byteLength){reset();bytes+=value.byteLength;parts.push(decoder.decode(value,{stream:true}));onProgress?.(bytes);}
    }
    parts.push(decoder.decode());
    let data;
    try{data=JSON.parse(parts.join(''));}
    catch{throw Error(response.ok?`${label}返回的数据不完整或格式错误`:`读取${label}失败（HTTP ${response.status}）`);}
    if(!response.ok)throw Error(data.error||`读取${label}失败（HTTP ${response.status}）`);
    return data;
  } catch(error) {
    if(idle.signal.aborted)throw idle.signal.reason;
    if(signal?.aborted)throw signal.reason;
    throw error;
  } finally {
    clearTimeout(timer);
    reader?.releaseLock();
  }
}

export async function collectExportBook(graph,loadSubtree,{title='任务图',rootPath=''}={}) {
  const main=structuredClone(graph),pages=[{key:'main',title,graph:main,...(rootPath?{file:rootPath,rootId:main.nodes?.find(node=>node.subtreeFile===rootPath)?.id||main.nodes?.[0]?.id}: {})}],byFile=new Map();
  if(rootPath)byFile.set(rootPath,'main');
  for(let cursor=0;cursor<pages.length;){
    const batch=pages.slice(cursor,cursor+4);cursor+=batch.length;
    const needed=[];
    for(const page of batch){
      const ids=new Set();
      for(const node of page.graph.nodes||[]){
        if(ids.has(node.id))throw Error(`导出节点 ID 重复：${node.id}`);
        ids.add(node.id);
        if(!node.subtreeFile)continue;
        if(!byFile.has(node.subtreeFile)){
          const key=`page-${byFile.size+1}`;byFile.set(node.subtreeFile,key);
          const next={key,file:node.subtreeFile,title:node.title||node.id,rootId:node.id};
          pages.push(next);needed.push({next,node});
        }
      }
      for(const edge of page.graph.edges||[])if((edge.endpoints||[]).some(id=>!ids.has(id)))throw Error('导出连线引用了不存在的节点');
    }
    // One bounded wave; no credentials, filesystem copies or runtime metadata.
    for(let offset=0;offset<needed.length;offset+=4)await Promise.all(needed.slice(offset,offset+4).map(async({next,node})=>{
      next.graph=structuredClone(await loadSubtree(node));
      if(!next.graph.nodes?.some(item=>item.id===node.id))throw Error(`子树 ${node.subtreeFile} 缺少根节点 ${node.id}`);
    }));
  }
  for(const page of pages){
    page.links=Object.fromEntries((page.graph.nodes||[]).filter(node=>node.subtreeFile).map(node=>[node.id,byFile.get(node.subtreeFile)]));
    // A folded root may name the very file it represents; that is metadata, not a child.
    if(page.rootId&&page.links[page.rootId]===page.key)delete page.links[page.rootId];
  }
  const visited=new Set(),visiting=new Set();
  function check(key){
    if(visiting.has(key))throw Error('子树引用循环，无法生成分层导出');
    if(visited.has(key))return;
    visiting.add(key);for(const child of Object.values(pages.find(page=>page.key===key).links))check(child);
    visiting.delete(key);visited.add(key);
  }
  check('main');
  return {schema:'task-tree-export/v2',title,pages};
}

// Export the reading contract, not its hashes, model prompts or project configuration.
export function collectExportReading({treeId,document,documents=[document],discussions,localDiscussions={}}) {
  if(!treeId||document?.treeId!==treeId)throw Error('讲解归属与导出任务树不一致');
  if(!Array.isArray(document.sections)||!Array.isArray(document.sources)||!discussions||typeof discussions!=='object')throw Error('讲解或讨论数据不完整');
  const source=({key,file,nodeId,title})=>({key,file,nodeId,title});
  const sanitize=document=>{
    if(document?.treeId!==treeId||!Array.isArray(document.sections)||!Array.isArray(document.sources))throw Error('讲解归属与导出任务树不一致');
    return {treeId,reportId:document.reportId||'main',title:document.title,focus:document.focus||'',sourceScope:document.sourceScope,revision:document.revision,
    sections:document.sections.map(({id,title,markdown,sourceRefs,stale})=>({id,title,markdown,sourceRefs:[...sourceRefs],stale})),
    sources:document.sources.map(source),uncoveredSources:(document.uncoveredSources||[]).map(source),
    warnings:[...(document.warnings||[])],needsFrameworkUpdate:document.needsFrameworkUpdate===true,needsScopeUpdate:document.needsScopeUpdate===true};
  };
  const readingDocuments=documents.map(sanitize);
  if(new Set(readingDocuments.map(doc=>doc.reportId)).size!==readingDocuments.length)throw Error('导出讲解编号重复');
  const reports=readingDocuments.map(doc=>({id:doc.reportId,title:doc.title}));
  for(const doc of readingDocuments)doc.reports=reports;
  const reading=readingDocuments.find(doc=>doc.reportId==='main');
  if(!reading)throw Error('导出缺少默认讲解');
  const merged=new Map();
  for(const nodes of [discussions,localDiscussions])for(const [key,turns] of Object.entries(nodes)){
    if(!key.startsWith(treeId+'::')||!Array.isArray(turns))continue;
    for(const turn of turns){
      if(!turn.id||turn.selection?.treeId&&turn.selection.treeId!==treeId)continue;
      if(!merged.has(key))merged.set(key,new Map());
      const bucket=merged.get(key);
      if(bucket.has(turn.id)&&!turn.pendingSave)continue;
      const selection=turn.selection?Object.fromEntries(['treeId','path','nodeId','field','title','quote','action','threadId','sectionId','reportId','prefix','suffix','start','end','sourceHash'].filter(field=>typeof turn.selection[field]==='string').map(field=>[field,turn.selection[field]])):undefined;
      bucket.set(turn.id,{id:turn.id,createdAt:turn.createdAt,question:turn.question,collapsed:turn.collapsed===true,...(selection?{selection}:{}),
        models:Object.fromEntries(Object.entries(turn.models||{}).map(([id,model])=>[id,{name:model.name||id,answer:model.answer||'',ok:model.ok!==false,error:model.error||''}]))});
    }
  }
  return {treeId,reading,readingDocuments,discussions:Object.fromEntries([...merged].map(([key,turns])=>[key,[...turns.values()]]))};
}

function safeJson(value){return JSON.stringify(value).replace(/</g,'\\u003c').replace(/>/g,'\\u003e').replace(/&/g,'\\u0026').replace(/\u2028/g,'\\u2028').replace(/\u2029/g,'\\u2029');}
export function buildTreeGraphHtml(book,{assets}={}) {
  if(!book.pages?.length)throw Error('没有可导出的任务图');
  const required=['index.html','styles.css','flow-view.css','scratch-blocks.css','tree-layout.js','tree-presentation.js','app.js','selection-discussion.js','reading-view.js','reading-annotations.js','graph-export.js','graph-offline.js','graph-offline.css'];
  for(const name of required)if(!assets?.[name])throw Error(`IDE 导出资源未完整加载：${name}`);
  if(book.pages.some(page=>typeof page.markdown!=='string'))throw Error('导出页面缺少任务树内容');
  const inline=source=>source.replace(/<\/script/gi,'<\\/script');
  const css=name=>`<style>${assets[name].replace(/<\/style/gi,'<\\/style')}</style>`;
  const scripts=['vendor/katex/katex.min.js','tree-layout.js','tree-presentation.js','parallel-agents.js','candidate-delivery.js','remote-ssh.js','selection-discussion.js','app.js'];
  const lazy={'/graph-export.js':assets['graph-export.js'],'/reading-view.js':assets['reading-view.js'],'/reading-annotations.js':assets['reading-annotations.js']};
  const setup=`<script id="tree-data" type="application/json">${safeJson({...book,pages:book.pages.map(({graph,...page})=>page)})}</script><script>window.__taskTreeOffline=JSON.parse(document.getElementById('tree-data').textContent);window.__taskTreeLazyModules=${safeJson(lazy)};</script><script>${inline(assets['graph-offline.js'])}</script>`;
  return assets['index.html']
    .replace('<meta charset="utf-8">','<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'unsafe-inline\' blob:; style-src \'unsafe-inline\'; img-src data: blob:; font-src data:; connect-src \'none\'; form-action \'none\'; base-uri \'none\'">')
    .replace('<script src="/page-boot.js"></script>',()=>[...['styles.css','flow-view.css','scratch-blocks.css','vendor/katex/katex.min.css','graph-offline.css'].filter(name=>assets[name]).map(css)].join(''))
    .replace('<body>','<body class="offlineMode">')
    .replace('<script>window.taskTreeBoot.start();</script>',()=>setup+scripts.filter(name=>assets[name]).map(name=>`<script>${inline(assets[name])}</script>`).join(''));
}
export function downloadHtml(html,filename){
  const url=URL.createObjectURL(new Blob([html],{type:'text/html;charset=utf-8'}));
  const link=document.createElement('a');link.href=url;link.download=filename;document.body.append(link);link.click();link.remove();
  setTimeout(()=>URL.revokeObjectURL(url),1000);
}
