import {createHash} from 'node:crypto';
import {createWriteStream} from 'node:fs';
import {mkdtemp, rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {Readable, Transform} from 'node:stream';
import {pipeline} from 'node:stream/promises';

export const nodeEnvironmentCode = 'console.log(JSON.stringify({node:process.execPath,version:process.versions.node,home:require("os").homedir(),platform:process.platform,arch:process.arch}))';
export const supportsRemoteNode = environment => /^\d+\./.test(environment.version || '') && Number(environment.version.split('.')[0]) >= 22;

// Download on the client: the SSH host need not reach nodejs.org. The manifest
// stays authoritative; never execute an archive that failed its checksum.
export async function buildRemoteNode(environment, {request = fetch} = {}) {
  const {platform,arch} = environment;
  if(!['linux','darwin'].includes(platform) || !['x64','arm64'].includes(arch))
    throw Error(`暂不支持自动安装 Node：${platform}/${arch}；请配置 Node 22 或更新版本的绝对路径`);
  const get = async url => {
    const response = await request(url,{signal:AbortSignal.timeout(120000)});
    if(!response.ok) throw Error(`Node 官方下载失败：HTTP ${response.status} (${url})`);
    return response;
  };
  const manifest = await (await get('https://nodejs.org/dist/latest-v22.x/SHASUMS256.txt')).text();
  const entry = manifest.split('\n').map(line=>line.trim().split(/\s+/)).find(parts =>
    /^[a-f0-9]{64}$/.test(parts[0]) && new RegExp(`^node-v22\\.\\d+\\.\\d+-${platform}-${arch}\\.tar\\.gz$`).test(parts[1] || ''));
  if(!entry) throw Error(`Node 官方校验清单没有 ${platform}/${arch} 安装包`);
  const [sha256,filename] = entry, directory=filename.slice(0,-7),version=filename.match(/^node-(v22\.\d+\.\d+)-/)[1];
  const temporary=await mkdtemp(path.join(os.tmpdir(),'task-tree-node-'));
  const archive=path.join(temporary,filename);
  try {
    const response=await get(`https://nodejs.org/dist/${version}/${filename}`);
    const hash=createHash('sha256');
    await pipeline(Readable.fromWeb(response.body),new Transform({transform(chunk,_encoding,callback){hash.update(chunk);callback(null,chunk);}}),createWriteStream(archive,{mode:0o600}));
    if(hash.digest('hex')!==sha256) throw Error('Node 安装包 SHA-256 校验失败，未上传或执行');
    return {temporary,archive,directory,sha256};
  } catch(error) { await rm(temporary,{recursive:true,force:true});throw error; }
}

// Runs with the host's existing Node (including Node 20). All mutations are
// confined to the IDE's private runtime root. Publish only after executing the
// staged binary successfully; concurrent installs cannot expose partial files.
export const installRemoteNodeCode = `// task-tree-node-install
const fs=require('node:fs'),p=require('node:path'),os=require('node:os'),cp=require('node:child_process'),crypto=require('node:crypto');
const {pipeline}=require('node:stream/promises');
(async()=>{
 const config=JSON.parse(process.argv[1]);
 if(!/^node-v22\\.\\d+\\.\\d+-(linux|darwin)-(x64|arm64)$/.test(config.directory)||! /^[a-f0-9]{64}$/.test(config.sha256))throw Error('Node 安装元数据无效');
 const root=p.join(os.homedir(),'.local/share/task-tree-remote/node');fs.mkdirSync(root,{recursive:true,mode:0o700});
 const temporary=fs.mkdtempSync(p.join(root,'.install-')),target=p.join(root,config.directory),archive=p.join(temporary,'node.tgz');
 const inspect=directory=>{
  const binary=p.join(directory,'bin/node');
  const info=JSON.parse(cp.execFileSync(binary,['-e',${JSON.stringify(nodeEnvironmentCode)}],{encoding:'utf8'}));
  if(Number(info.version.split('.')[0])<22)throw Error('下载的 Node 版本不满足运行要求');
  fs.accessSync(p.join(directory,'bin/npm'),fs.constants.X_OK);
  return info;
 };
 try {
  await pipeline(process.stdin,fs.createWriteStream(archive,{mode:0o600}));
  const hash=crypto.createHash('sha256');for await(const chunk of fs.createReadStream(archive))hash.update(chunk);
  if(hash.digest('hex')!==config.sha256)throw Error('远程 Node 安装包 SHA-256 校验失败');
  cp.execFileSync('tar',['-xzf',archive,'-C',temporary],{stdio:['ignore','ignore','pipe']});
  const staged=p.join(temporary,config.directory);inspect(staged);
  try{fs.renameSync(staged,target);}catch(error){if(!['EEXIST','ENOTEMPTY'].includes(error.code))throw error;inspect(target);}
  const info=inspect(target),link=p.join(temporary,'current');fs.symlinkSync(target,link);fs.renameSync(link,p.join(root,'current'));
  console.log(JSON.stringify(info));
 }finally{fs.rmSync(temporary,{recursive:true,force:true});}
})().catch(error=>{console.error('IDE 专用 Node 安装失败：'+error.message);process.exitCode=1;});`;
