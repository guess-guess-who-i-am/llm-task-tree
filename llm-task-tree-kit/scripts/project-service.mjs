import path from 'node:path';
import {readFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';

const stubDir=process.env.TASK_TREE_STUB_DIR;
let kitDir=process.env.TASK_TREE_SHARED_RUNTIME||path.resolve(import.meta.dirname,'..');
if(stubDir){
 const config=await readFile(path.join(stubDir,'task-tree.config.json'),'utf8').then(text=>JSON.parse(text.replace(/^\uFEFF/,''))).catch(error=>{if(error.code==='ENOENT')return {};throw error;});
 if(config.sharedKitDir)kitDir=path.resolve(stubDir,config.sharedKitDir);
}
const {startProjectService}=await import(pathToFileURL(path.join(kitDir,'server/shared-runtime-service.js')).href);

const service=await startProjectService({kitDir,
 projectRoot:process.env.TASK_TREE_PROJECT_ROOT,stubDir,
 port:process.env.PORT||0,host:process.env.HOST||'127.0.0.1',envFile:process.env.TASK_TREE_GLOBAL_ENV_FILE});
for(const signal of ['SIGTERM','SIGINT'])process.once(signal,()=>service.stop(signal));
process.exit(await service.done);
