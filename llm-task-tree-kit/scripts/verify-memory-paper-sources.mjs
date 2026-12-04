import {writeFile} from 'node:fs/promises';
const papers=[
 ['hiagent','2025.acl-long.1575','HiAgent2024/HiAgent'],['rmm','2025.acl-long.413'],
 ['amem',null,'WujiangXu/A-mem'],['seem','2026.acl-long.277'],['apex','2026.acl-long.749'],
 ['mnemis','2026.acl-long.1096','microsoft/Mnemis'],['evermemos','2026.acl-long.2125','EverMind-AI/EverOS'],
 ['nemori','2026.acl-long.1607','nemori-ai/nemori'],['com','2026.acl-long.534','Xiucheng-Xu/CoM'],['scaffold','2026.acl-long.1170']];
const get=async url=>{try{const r=await fetch(url,{headers:{'user-agent':'IDE-memory-research'},signal:AbortSignal.timeout(30000)});return{url,status:r.status,text:await r.text()};}catch(e){return{url,error:e.message};}};
const rows=await Promise.all(papers.map(async([method,id,repo])=>{
 const row={method,...(id?{paper:`https://aclanthology.org/${id}/`}:{paper:'https://arxiv.org/abs/2502.12110'}),migration:'IDE adaptation, not complete original reproduction'};
 if(id){const data=await get(row.paper);row.status=data.status;row.error=data.error;
  const meta=name=>data.text?.match(new RegExp(`<meta\\s+content="([^"]*)"\\s+name=${name}>`))?.[1]
    ||data.text?.match(new RegExp(`name="${name}" content="([^"]*)"`))?.[1];
  row.title=meta('citation_title');row.date=meta('citation_publication_date');row.venue=meta('citation_conference_title');}
 if(repo){const head=await get(`https://api.github.com/repos/${repo}/commits/HEAD`);try{row.sourceCommit=JSON.parse(head.text).sha;}catch{}row.repository=`https://github.com/${repo}`;row.repositoryStatus=head.status;}
 return row;
}));
await writeFile(new URL('../docs/agent-context-research/memory-paper-sources.json',import.meta.url),JSON.stringify({checkedAt:new Date().toISOString(),ccf:'https://www.ccf.org.cn/Academic_Evaluation/AI/',rows},null,2)+'\n');
console.log(JSON.stringify(rows,null,2));
