import {readFile,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';

// Snapshot implementation files only: never read env, dialogue stores or keys.
// This proves what was observed NOW, not what was loaded by an earlier process.
const entries=process.argv.slice(2).filter(x=>!x.startsWith('--'));
const out=process.argv.find(x=>x.startsWith('--out='))?.slice(6);
if(!entries.length||!out)throw Error('Pass source entry points and --out=<new manifest>');
const root=process.cwd(),files=new Map();
async function visit(file){
 const absolute=path.resolve(root,file),relative=path.relative(root,absolute);
 if(relative.startsWith('..')||!/[.]m?js$/.test(relative))throw Error('Only project JS implementation sources allowed');
 if(files.has(relative))return;
 const source=await readFile(absolute,'utf8');
 if(/\bsk-[A-Za-z0-9_-]{24,}/.test(source))throw Error('Potential embedded credential; refusing to snapshot source');
 files.set(relative,{sha256:createHash('sha256').update(source).digest('hex'),source});
 const imports=[...source.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s*)['"]([.][.\/][^'"]+[.]m?js)['"]/g)].map(m=>m[1]);
 for(const dependency of imports)await visit(path.resolve(path.dirname(absolute),dependency));
}
for(const entry of entries)await visit(entry);
const ordered=Object.fromEntries([...files].sort(([a],[b])=>a.localeCompare(b)));
const manifest={schema:'ide-memory-source-observation/v1',observedAt:new Date().toISOString(),entries,
 scope:'Static local JS dependency closure observed at snapshot time. Does not retroactively prove sources loaded at earlier experiment start. Dynamic computed imports and external packages require separate provenance.',
 aggregateSha256:createHash('sha256').update(JSON.stringify(Object.entries(ordered).map(([name,v])=>[name,v.sha256]))).digest('hex'),files:ordered};
await writeFile(out,JSON.stringify(manifest,null,2)+'\n',{flag:'wx'});
console.log(JSON.stringify({out,files:files.size,aggregateSha256:manifest.aggregateSha256}));
