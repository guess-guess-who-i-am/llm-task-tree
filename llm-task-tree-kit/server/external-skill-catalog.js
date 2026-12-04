import path from 'node:path';
import {readFile, realpath, stat} from 'node:fs/promises';

// Shared by broker sessions. Load a catalog only on an actual discovery request,
// coalescing simultaneous reads; exact routed paths need just the tiny manifest.
const files=new Map();
async function jsonFile(file) {
  let info;try{info=await stat(file);}catch(error){if(error.code==='ENOENT')return null;throw error;}
  const version=`${info.mtimeMs}:${info.size}`;
  let entry=files.get(file);
  if(entry?.version!==version){
    entry={version,promise:readFile(file,'utf8').then(JSON.parse)};files.set(file,entry);
    entry.promise.catch(()=>{if(files.get(file)===entry)files.delete(file);});
  }
  return entry.promise;
}
const within=(root,file)=>{const relative=path.relative(root,file);return relative!==''&&!relative.startsWith('..'+path.sep)&&relative!=='..'&&!path.isAbsolute(relative);};

export function externalSkillCatalog(codexHome) {
  const manifestFile=path.join(codexHome,'skill-registry/external-skills-manifest.json');
  const modulesFile=path.join(codexHome,'skill-registry/resource-modules.json');
  const resourceRoots=['resource-adapters','resource-packages'].map(dir=>path.resolve(codexHome,dir));
  let moduleIndex;
  async function moduleData(){
    const data=await jsonFile(modulesFile);
    let info;try{info=await stat(modulesFile);}catch(error){if(error.code==='ENOENT')return {entries:[],byPath:new Map(),byId:new Map()};throw error;}
    const version=`${info.mtimeMs}:${info.size}`;
    if(moduleIndex?.version!==version){
      const entries=(data?.modules||[]).filter(entry=>typeof entry.path==='string'&&path.isAbsolute(entry.path)
        &&resourceRoots.some(root=>within(root,path.resolve(entry.path))))
        .map(entry=>({id:entry.id,name:entry.name,kind:entry.kind,path:entry.path,
          description:entry.description||'',availability:entry.availability,source:'global-resource'}));
      moduleIndex={version,entries,byPath:new Map(entries.map(entry=>[path.resolve(entry.path),entry])),
        byId:new Map(entries.map(entry=>[entry.id,entry]))};
    }
    return moduleIndex;
  }
  async function modules(){
    return (await moduleData()).entries;
  }
  async function manifest(){
    const data=await jsonFile(manifestFile);
    return data?.schemaVersion==='graph-tool-call-skills/1'&&path.isAbsolute(data.rootPath||'')&&path.isAbsolute(data.catalogPath||'')?data:null;
  }
  return {
    async status(){
      const entries=await modules(),experts=entries.filter(entry=>entry.kind==='expert');
      return {catalogPath:modulesFile,moduleCount:entries.length,experts:{registered:experts.length,
        state:experts.length?'registered':'missing',executionVerified:false},
        note:'登记与读取不等于任务执行成功；原宿主专有工具仍需实际核验。'};
    },
    async list(query){
      if(!query)return []; // Do not dump 15k external entries into model context.
      const text=query.toLowerCase();
      const resources=(await modules()).filter(entry=>`${entry.id} ${entry.name} ${entry.kind} ${entry.description} ${entry.path}`.toLowerCase().includes(text));
      const source=await manifest();if(!source)return resources;
      const catalog=await jsonFile(source.catalogPath);
      const root=path.resolve(source.rootPath);
      return [...resources,...(catalog?.skills||[]).flatMap(raw=>{
        if(typeof raw.dir!=='string'||path.isAbsolute(raw.dir))return [];
        const file=path.resolve(root,raw.dir,'SKILL.md');if(!within(root,file))return [];
        const entry={id:`external:${raw.dir}`,name:raw.name||raw.dir,
          description:[raw.description,raw.problem_cn,raw.when_cn].filter(Boolean).join(' '),path:file,source:'external-library'};
        return `${entry.id} ${entry.name} ${entry.description} ${entry.path}`.toLowerCase().includes(text)?[entry]:[];
      })];
    },
    async readExact(file){
      const index=await moduleData();
      const entry=path.isAbsolute(file)?index.byPath.get(path.resolve(file)):index.byId.get(file);
      if(entry){
        file=entry.path;
        const trusted=resourceRoots.find(root=>within(root,path.resolve(file)));
        const [root,resolved]=await Promise.all([realpath(trusted),realpath(file)]);
        if(!within(root,resolved))throw new Error('登记资源的符号链接超出允许范围');
        return {...entry,path:file,content:await readFile(resolved,'utf8')};
      }
      if(!path.isAbsolute(file))return null;
      if(path.basename(file)!=='SKILL.md')return null;
      const source=await manifest();if(!source)return null;
      if(!within(path.resolve(source.rootPath),path.resolve(file)))return null;
      const root=await realpath(source.rootPath);
      let resolved;try{resolved=await realpath(file);}catch(error){if(error.code==='ENOENT')return null;throw error;}
      if(!within(root,resolved))return null;
      const content=await readFile(resolved,'utf8');
      return {id:`external:${path.relative(root,path.dirname(resolved)).split(path.sep).join('/')}`,
        name:content.match(/^name:\s*["']?([^\r\n"']+)/m)?.[1]?.trim()||path.basename(path.dirname(resolved)),
        path:resolved,source:'external-library',content};
    }
  };
}
