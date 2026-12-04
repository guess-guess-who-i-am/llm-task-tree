import {mkdir, writeFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import path from 'node:path';

const root=path.resolve('docs/agent-context-research/assistant-recall-v27-sources');
export const papers=[
 ['hiagent','https://aclanthology.org/2025.acl-long.1575/','HiAgent2024/HiAgent'],
 ['rmm','https://aclanthology.org/2025.acl-long.413/'],
 ['amem','https://papers.nips.cc/paper_files/paper/2025/hash/19909c36f51abc4856b4560aff3d36d6-Abstract-Conference.html','WujiangXu/A-mem'],
 ['seem','https://aclanthology.org/2026.acl-long.277/'],
 ['apex','https://aclanthology.org/2026.acl-long.749/'],
 ['mnemis','https://aclanthology.org/2026.acl-long.1096/','microsoft/Mnemis'],
 ['evermemos','https://aclanthology.org/2026.acl-long.2125/','EverMind-AI/EverOS'],
 ['nemori','https://aclanthology.org/2026.acl-long.1607/','nemori-ai/nemori'],
 ['com','https://aclanthology.org/2026.acl-long.534/','Xiucheng-Xu/CoM'],
 ['scaffold','https://aclanthology.org/2026.acl-long.1170/']
];
const sha=b=>createHash('sha256').update(b).digest('hex');
const decode=s=>s.replace(/&#(?:x([0-9a-f]+)|(\d+));/gi,(_,h,d)=>String.fromCodePoint(parseInt(h||d,h?16:10))).replace(/&quot;/g,'"').replace(/&amp;/g,'&').replace(/&lt;/g,'<').replace(/&gt;/g,'>');
const text=s=>decode(s.replace(/<[^>]+>/g,' ')).replace(/\s+/g,' ').trim();
async function get(url){const r=await fetch(url,{headers:{'user-agent':'task-tree-memory-research'},signal:AbortSignal.timeout(45000)});if(!r.ok)throw Error('HTTP '+r.status+' '+url);return Buffer.from(await r.arrayBuffer());}
async function inspect([id,url,repo]){
 const row={id,url,checkedAt:new Date().toISOString()};
 try{
  const bytes=await get(url),html=bytes.toString();await writeFile(path.join(root,id+'.html'),bytes);
  const metas=Object.fromEntries([...html.matchAll(/<meta[^>]+>/g)].map(m=>Object.fromEntries([...m[0].matchAll(/([\w_-]+)=(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g)].map(x=>[x[1],decode(x[2]??x[3]??x[4])]))).filter(m=>m.name||m.property).map(m=>[m.name||m.property,m.content]));
  Object.assign(row,{status:200,sha256:sha(bytes),title:metas.citation_title||text(html.match(/<title>([\s\S]*?)<\/title>/)?.[1]||''),date:metas.citation_publication_date,venue:metas.citation_conference_title,abstract:text(html.match(/<div[^>]*class=["'][^"']*abstract[^"']*["'][\s\S]*?<\/div>/)?.[0]||html.match(/<h4>Abstract<\/h4>[\s\S]*?<p>([\s\S]*?)<\/p>/)?.[1]||'')});
  const pdf=url.includes('aclanthology')?url.replace(/\/$/,'.pdf'):url.replace('-Abstract-Conference.html','-Paper-Conference.pdf');
  try{const b=await get(pdf);await writeFile(path.join(root,id+'.pdf'),b);row.pdf={url:pdf,sha256:sha(b)};}catch(e){row.pdfError=e.message;}
  row.linkedRepositories=[...new Set((html.match(/https:\/\/github.com\/[\w.-]+\/[\w.-]+/g)||[]).filter(x=>!x.includes('acl-org/')))];
  if(repo){
   const metadata=JSON.parse((await get('https://api.github.com/repos/'+repo)).toString());
   const commit=JSON.parse((await get('https://api.github.com/repos/'+repo+'/commits/HEAD')).toString());
   row.repository={url:metadata.html_url,stars:metadata.stargazers_count,sha:commit.sha,defaultBranch:metadata.default_branch};
   try{const b=await get('https://raw.githubusercontent.com/'+repo+'/'+commit.sha+'/README.md');await writeFile(path.join(root,id+'.README.md'),b);row.repository.readmeSha256=sha(b);}catch(e){row.repository.readmeError=e.message;}
  }
 }catch(e){row.error=e.message;}
 return row;
}
if(process.argv[1]===import.meta.filename){
 await mkdir(root,{recursive:true});
 const rows=await Promise.all(papers.map(inspect));
 const extras=[];
 for(const [id,url] of [['ccf-ai','https://www.ccf.org.cn/Academic_Evaluation/AI/'],['pi-compaction','https://raw.githubusercontent.com/earendil-works/pi-mono/main/packages/coding-agent/docs/compaction.md'],['mem0','https://api.github.com/repos/mem0ai/mem0'],['graphiti','https://api.github.com/repos/getzep/graphiti']]){
  try{const b=await get(url);await writeFile(path.join(root,id+'.txt'),b);extras.push({id,url,status:200,sha256:sha(b)});}catch(e){extras.push({id,url,error:e.message});}
 }
 await writeFile(path.join(root,'manifest.json'),JSON.stringify({checkedAt:new Date().toISOString(),rows,extras},null,2)+'\n');
 console.log(JSON.stringify({rows:rows.map(({abstract,...r})=>r),extras},null,2));
}
