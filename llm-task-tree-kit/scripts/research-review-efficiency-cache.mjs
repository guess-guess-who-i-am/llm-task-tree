import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
const folder='docs/review-efficiency-research-20261013';
const sources=JSON.parse(await readFile(`${folder}/sources.json`,'utf8'));
const sha=repo=>sources.repositories.find(r=>r.repo===repo).sha;
const urls=[
 ['bazel-action-cache',`https://raw.githubusercontent.com/bazelbuild/bazel/${sha('bazelbuild/bazel')}/docs/remote/caching.mdx`],
 ['bazel-incremental',`https://raw.githubusercontent.com/bazelbuild/bazel/${sha('bazelbuild/bazel')}/docs/reference/skyframe.mdx`],
 ['turbo-cache',`https://raw.githubusercontent.com/vercel/turborepo/${sha('vercel/turborepo')}/apps/docs/content/docs/crafting-your-repository/caching.mdx`],
 ['ekstazi','https://www.ekstazi.org/'],
 ['stack-overflow-cache','https://api.stackexchange.com/2.3/search/advanced?order=desc&sort=votes&q=bazel%20cache%20environment&site=stackoverflow&filter=withbody']
];
await mkdir(folder,{recursive:true});
const records=await Promise.all(urls.map(async([id,url])=>{
 try {const response=await fetch(url,{signal:AbortSignal.timeout(45000)}),body=await response.text();
 await writeFile(`${folder}/${id}.txt`,body);return{id,url,status:response.status,sha256:createHash('sha256').update(body).digest('hex')};
 }catch(e){return{id,url,error:e.message}}
}));
await writeFile(`${folder}/cache-sources.json`,JSON.stringify(records,null,2)+'\n');
console.log(JSON.stringify(records,null,2));
