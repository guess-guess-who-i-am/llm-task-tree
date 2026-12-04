import {readFile,stat} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import {parse} from 'smol-toml';

const cache=new Map();
export async function readGlobalExecutionProfile(codexHome=process.env.CODEX_HOME||path.join(os.homedir(),'.codex')){
  const file=path.join(codexHome,'config.toml');
  let info;try{info=await stat(file);}catch(error){if(error.code!=='ENOENT')throw error;}
  const version=info?`${info.mtimeMs}:${info.size}`:'missing';
  const cached=cache.get(file);if(cached?.version===version)return cached.value;
  let content;
  try{content=await readFile(file,'utf8');}catch(error){if(error.code!=='ENOENT')throw error;content='';}
  const data=content?parse(content):{};
  const configured=data.agents?.max_concurrent_threads_per_session;
  if(configured!==undefined&&(!Number.isInteger(configured)||configured<1))throw new Error('全局 agents 并发上限必须为正整数');
  const enabled=data.agents?.enabled!==false&&data.features?.multi_agent!==false;
  const value={source:file,sha256:createHash('sha256').update(content).digest('hex'),
    agents:{enabled,configuredLimit:configured??20,hostLimit:Math.min(20,enabled?(configured??20):1)},
    inheritance:{instructions:'global-and-project-AGENTS',hooks:'global-and-project-hooks.json',
      skills:'global-local-and-external-registries',experts:'registered-original-resource-modules',
      mcp:'codex-cli-effective-enabled-servers-lazy-connect'},
    hostOwned:['IDE model/API connection','workspace execution scope','completion review sandbox'],
    appOnly:['Codex desktop UI and chat management','Codex native model/provider and approval UI'],
    note:'接入全局资源和运行规则；桌面专有能力及认证以真实连接结果为准。全局配置中的模型不会覆盖项目明确选择的 API。'};
  cache.set(file,{version,value});return value;
}
