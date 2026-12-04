import {readFile,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';
const root=path.resolve('docs/agent-context-research/assistant-recall-v27-sources');
const get=async url=>{const r=await fetch(url,{headers:{'user-agent':'IDE-recall-research'},signal:AbortSignal.timeout(30000)});if(!r.ok)throw Error('HTTP '+r.status);return Buffer.from(await r.arrayBuffer());};
const sources=[['mem0','mem0ai/mem0',['README.md','mem0/memory/main.py']],['graphiti','getzep/graphiti',['README.md','graphiti_core/search/search.py']],['mnemis','microsoft/Mnemis',['README.md']],['hiagent','HiAgent2024/HiAgent',['README.md']],['nemori','nemori-ai/nemori',['README.md']],['com-code','Xiucheng-Xu/CoM',[]],['amem-code','WujiangXu/A-mem',[]]];
const rows=await Promise.all(sources.map(async([id,repo,files])=>{
 const row={id,repo,files:[]};try{
  const commit=JSON.parse((await get('https://api.github.com/repos/'+repo+'/commits/HEAD')).toString());row.sha=commit.sha;
  const tree=JSON.parse((await get('https://api.github.com/repos/'+repo+'/git/trees/'+commit.sha+'?recursive=1')).toString());row.tree=tree.tree.map(x=>({path:x.path,sha:x.sha,type:x.type}));
  if(!files.length)files=tree.tree.filter(x=>x.type==='blob'&&/\.py$/.test(x.path)&&/memory|retriev|chain|search/.test(x.path)).slice(0,3).map(x=>x.path);
  for(const file of files){try{const entry=tree.tree.find(x=>x.path===file);if(!entry)throw Error('PATH_NOT_FOUND');const blob=JSON.parse((await get('https://api.github.com/repos/'+repo+'/git/blobs/'+entry.sha)).toString());const content=Buffer.from(blob.content,'base64');const local=id+'.'+file.replaceAll('/','_');await writeFile(path.join(root,local),content);row.files.push({path:file,local,sha256:createHash('sha256').update(content).digest('hex')});}catch(e){row.files.push({path:file,error:e.message});}}
 }catch(e){row.error=e.message;}return row;
}));
const html=await readFile(path.join(root,'amem.html'),'utf8'),pdfUrl=html.match(/name="citation_pdf_url" content="([^"]+)"/)?.[1];
let amemPdf;try{const bytes=await get(pdfUrl);await writeFile(path.join(root,'amem.pdf'),bytes);amemPdf={url:pdfUrl,sha256:createHash('sha256').update(bytes).digest('hex')};}catch(e){amemPdf={error:e.message};}
await writeFile(path.join(root,'code-manifest.json'),JSON.stringify({checkedAt:new Date().toISOString(),rows,amemPdf},null,2)+'\n');
console.log(JSON.stringify({rows:rows.map(({tree,...r})=>r),amemPdf},null,2));
