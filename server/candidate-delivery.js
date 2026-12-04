import {createHash, randomUUID} from 'node:crypto';
import {lstat, readFile, readlink, rename, rm} from 'node:fs/promises';
import {writeFile} from 'node:fs/promises';
import path from 'node:path';
import {createGitWorkspaceManager, gitCommand, projectChanges} from './parallel-worktree.js';
import {parseTreeNodeFields} from './tree-quality.js';

const fail=(message,code='INVALID_DELIVERY',status=400)=>Object.assign(new Error(message),{code,status});
const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const terminal=status=>['failed','stopped','completed','accepted','paused'].includes(status);
const split=value=>String(value).split('\0').filter(Boolean);
const identity={GIT_AUTHOR_NAME:'Task Tree User Delivery',GIT_AUTHOR_EMAIL:'task-tree@local',GIT_COMMITTER_NAME:'Task Tree User Delivery',GIT_COMMITTER_EMAIL:'task-tree@local'};
const validFile=file=>typeof file==='string'&&file.length>0&&!path.isAbsolute(file)&&!file.includes('\\')&&!file.includes('\0')&&!file.split('/').some(p=>!p||p==='.'||p==='..');

// The host owns source identity and baselines. Clients never supply a workspace
// path or commit. A stopped/failed branch may still contain useful saved work.
export function deliverySources(run) {
  const sources=[];
  const add=(label,source,baseCommit,commit='',appliedFiles=[])=>{
    if(!source&&!commit)return;
    const record={label,workspacePath:source||'',baseCommit:baseCommit||'',commit:commit||'',appliedFiles};
    record.id=hash([record.workspacePath,record.baseCommit,record.commit]).slice(0,24);
    if(!sources.some(item=>item.id===record.id))sources.push(record);
  };
  const states={completed:'分支完成',accepted:'已验收',failed:'失败后保留',stopped:'停止后保留',paused:'暂停后保留'};
  for(const job of run.jobs||[])if(terminal(job.status))add(`分支：${job.title||job.taskId} · ${states[job.status]}`,job.workerPath,job.sourceCommit,job.commit,job.appliedFiles||[]);
  if(terminal(run.status)||run.workerCompleted){
    const base=run.checkpoint?.snapshotCommit||run.workspace?.snapshotCommit;
    add('执行者成果',run.checkpoint?.workerPath,base,'',run.appliedFiles||[]);
    add('已完成分支汇总',run.workspace?.integrationPath,run.workspace?.snapshotCommit,run.workspace?.integrationCommit,
      [...(run.appliedFiles||[]),...(run.result?.appliedFiles||[]),...(run.jobs||[]).flatMap(job=>job.appliedFiles||[])]);
    add('验收候选',run.reviewCandidatePath,run.reviewCandidateBaseCommit);
    const exact=(run.retainedWorkspaces||[]).find(item=>item.workspacePath===run.workspacePath&&item.baseCommit);
    const lastBase=run.workspacePath===run.reviewCandidatePath?run.reviewCandidateBaseCommit
      :run.workspacePath===run.checkpoint?.workerPath?base
      :run.workspacePath===run.workspace?.integrationPath?run.workspace?.snapshotCommit:exact?.baseCommit;
    add('最后保留候选',run.workspacePath,lastBase,exact?.commit);
    for(const item of [...(run.retainedWorkspaces||[]),...(run.reviewRepairs||[])])
      add(`${item.role||'保留成果'}${item.taskId?` · ${item.taskId}`:''}`,item.workspacePath,item.baseCommit||item.snapshotCommit, item.commit);
  }
  return sources;
}

// File-level contract: list freezes a Git version; preview reads that exact
// version; apply selects only listed paths from it. Model verdicts are untouched.
export function createCandidateDelivery({projectRoot,readRun}) {
  const workspace=createGitWorkspaceManager({projectRoot});
  const statePath=path.join(projectRoot,'.task-tree-manual-deliveries.json');
  let cached={previews:{},receipts:[]};
  let queue=Promise.resolve();
  const serial=operation=>{const result=queue.catch(()=>{}).then(operation);queue=result;return result;};
  const load=async()=>{
    try{cached=JSON.parse(await readFile(statePath,'utf8'));return cached;}
    catch(error){if(error.code==='ENOENT')return cached;throw error;}
  };
  const save=async state=>{
    const temp=`${statePath}.${randomUUID()}.tmp`;
    try{await writeFile(temp,JSON.stringify(state)+'\n');await rename(temp,statePath);cached=state;}
    finally{await rm(temp,{force:true});}
  };
  async function context(kind,id){
    const run=await readRun(kind,id);
    if(!run)throw fail('找不到执行记录','RUN_NOT_FOUND',404);
    return {run,key:`${Array.isArray(run.jobs)?'parallel':kind}:${run.id||id}`,sources:deliverySources(run)};
  }
  async function freeze(source){
    if(!source.baseCommit)throw fail('缺少此候选的原始基线，不能安全判断修改范围；请选择有基线的执行分支或修复分支','CANDIDATE_BASE_MISSING',409);
    await gitCommand(projectRoot,['cat-file','-e',`${source.baseCommit}^{commit}`]);
    if(source.commit){
      await gitCommand(projectRoot,['cat-file','-e',`${source.commit}^{commit}`]);
      return source.commit;
    }
    if(source.workspacePath){
      const exists=await lstat(source.workspacePath).catch(error=>{if(error.code==='ENOENT')return null;throw error;});
      if(!exists)return workspace.checkpointVersion(source.workspacePath);
      // Verify path/repository identity without replacing an existing checkout.
      // Missing checkouts use Git objects directly: preview must not recreate
      // gigabytes of historical working directories just to display text.
        await workspace.restoreWorkspace(source.workspacePath);
        return await workspace.commit(source.workspacePath,'User preview snapshot',await workspace.head(source.workspacePath));
    }
    throw fail('缺少成果版本和工作区','CANDIDATE_UNAVAILABLE',409);
  }
  async function filesAt(base,commit){
    const files=split(await gitCommand(projectRoot,['diff','--no-renames','--name-only','-z',base,commit,'--']));
    return projectChanges(files).filter(validFile);
  }
  async function blob(commit,file){
    const row=split(await gitCommand(projectRoot,['--literal-pathspecs','ls-tree','-l','-z',commit,'--',file]))[0];
    if(!row)return null;
    const [mode,type,oid,size]=row.slice(0,row.indexOf('\t')).trim().split(/\s+/);
    return {mode,type,oid,bytes:Number(size)};
  }
  async function content(commit,file,limit=2*1024*1024){
    const entry=await blob(commit,file);
    if(!entry)return {exists:false,text:''};
    if(entry.type!=='blob'||entry.bytes>limit)return {exists:true,bytes:entry.bytes,tooLarge:true};
    const bytes=await gitCommand(projectRoot,['show',`${commit}:${file}`],{encoding:'buffer'});
    if(bytes.includes(0))return {exists:true,bytes:bytes.length,binary:true};
    return {exists:true,bytes:bytes.length,text:bytes.toString('utf8')};
  }
  return {
    initialize:load,
    receipts(kind,id){return cached.receipts.filter(receipt=>receipt.key===`${kind}:${id}`);},
    async list(kind,id){return serial(async()=>{
      const {run,key,sources}=await context(kind,id),state=await load();
      const candidates=[];
      const trees=new Map();
      const treeAt=async commit=>{
        if(!trees.has(commit))trees.set(commit,String(await gitCommand(projectRoot,['rev-parse',`${commit}^{tree}`])).trim());
        return trees.get(commit);
      };
      for(const source of sources){
        try{
          const commit=await freeze(source),files=await filesAt(source.baseCommit,commit);
          const previewToken=hash([key,source.id,source.baseCommit,commit]);
          // A named ref keeps previews usable after checkout cleanup/reboot.
          await gitCommand(projectRoot,['update-ref',`refs/task-tree/deliveries/${previewToken}`,commit]);
          const record={key,candidateId:source.id,baseCommit:source.baseCommit,commit,files};
          state.previews[previewToken]=record;
          const manuallyApplied=new Set();
          for(const receipt of state.receipts){
            const original=state.previews[receipt.previewToken];
            if(receipt.key!==key||original?.baseCommit!==source.baseCommit||!receipt.appliedFiles.length)continue;
            // Preview snapshots may have different commit timestamps/parents
            // despite the same baseline and identical candidate tree.
            if(original.commit===commit||await treeAt(original.commit)===await treeAt(commit))
              receipt.appliedFiles.forEach(file=>manuallyApplied.add(file));
          }
          const entries=[];
          for(const file of files){
            const entry=await blob(commit,file),target=path.join(projectRoot,file);
            let ordinaryParents=true;
            let parent=projectRoot;
            for(const part of file.split('/').slice(0,-1)){
              parent=path.join(parent,part);
              const info=await lstat(parent).catch(error=>{if(error.code==='ENOENT')return null;throw error;});
              if(info&&(!info.isDirectory()||info.isSymbolicLink())){ordinaryParents=false;break;}
            }
            const info=ordinaryParents?await lstat(target).catch(error=>{if(error.code==='ENOENT')return null;throw error;}):null;
            const current=info?.isSymbolicLink()?Buffer.from(await readlink(target)):info?.isFile()?await readFile(target):null;
            const mode=info?.isSymbolicLink()?'120000':info?.mode&0o111?'100755':'100644';
            const same=entry?.type==='blob'&&current
              ?mode===entry.mode&&hashBlob(current,entry.oid.length)===entry.oid:ordinaryParents&&!entry&&!info;
            // Content equality and integration history are independent facts.
            // Never borrow another branch's receipt just because its path matches.
            const mergeEvidence=[];
            if(source.appliedFiles.includes(file))mergeEvidence.push('run');
            if(manuallyApplied.has(file))mergeEvidence.push('manual');
            const integrationStatus=same?(mergeEvidence.length?'recorded-current':'identical-unconfirmed')
              :(mergeEvidence.length?'recorded-different':'pending');
            entries.push({path:file,change:entry?'写入':'删除',matchesCurrent:Boolean(same),bytes:entry?.bytes||0,integrationStatus,mergeEvidence});
          }
          const matchesCurrent=entries.filter(file=>file.matchesCurrent).length;
          const summary={changedFiles:entries.length,matchesCurrent,remainingFiles:entries.length-matchesCurrent,
            recordedCurrentFiles:entries.filter(file=>file.integrationStatus==='recorded-current').length,
            recordedDifferentFiles:entries.filter(file=>file.integrationStatus==='recorded-different').length,
            identicalWithoutReceipt:entries.filter(file=>file.integrationStatus==='identical-unconfirmed').length};
          candidates.push({id:source.id,label:source.label,previewToken,baseCommit:source.baseCommit,commit,files:entries,summary});
        }catch(error){candidates.push({id:source.id,label:source.label,files:[],error:error.message,code:error.code||'CANDIDATE_UNAVAILABLE'});}
      }
      await save(state);
      return {projectRoot,status:run.status,review:run.review||null,candidates,
        receipts:state.receipts.filter(receipt=>receipt.key===key),
        appliedFiles:[...new Set([...(run.appliedFiles||[]),...(run.result?.appliedFiles||[]),...(run.jobs||[]).flatMap(job=>job.appliedFiles||[])])],
        selectionUnit:'file',notice:'只合入你勾选的文件；文件内全部候选修改一起合入。手动合入不代表整体通过验收。未选择的成果继续保留。'};
    });},
    async preview(kind,id,{previewToken,file}){
      const {key}=await context(kind,id),state=await load(),record=state.previews[previewToken];
      if(!record||record.key!==key||!record.files.includes(file))throw fail('文件不属于本次预览','PREVIEW_NOT_FOUND',404);
      const [before,after]=await Promise.all([content(record.baseCommit,file),content(record.commit,file)]);
      const patch=before.tooLarge||after.tooLarge?'文件较大，请根据文件内容和大小选择；未截断后冒充完整差异。':String(await gitCommand(projectRoot,['--literal-pathspecs','diff','--no-ext-diff','--no-renames',record.baseCommit,record.commit,'--',file]));
      return {file,commit:record.commit,before,after,patch,
        nodes:after.text&&/^# (?:LLM Task Graph|Subtree Work Site)\b/m.test(after.text)?parseTreeNodeFields(after.text):[]};
    },
    async apply(kind,id,{previewToken,files}){return serial(async()=>{
      const {key}=await context(kind,id),state=await load(),record=state.previews[previewToken];
      if(!record||record.key!==key)throw fail('请先预览成果，再选择合入','PREVIEW_NOT_FOUND',409);
      if(!Array.isArray(files)||!files.length||files.some(file=>!validFile(file)||!record.files.includes(file)))throw fail('只能选择本次预览中的文件');
      files=[...new Set(files)];
      const runId=`manual-${randomUUID()}`;
      let candidatePath;
      const index=path.join(projectRoot,`.task-tree-delivery-${randomUUID()}.index`);
      try{
        // Build exactly the selected delta in a private index. accept() merges
        // a whole candidate tree, so passing changedFiles alone is insufficient.
        const env={...identity,GIT_INDEX_FILE:index};
        await gitCommand(projectRoot,['read-tree',record.baseCommit],{env});
        await gitCommand(projectRoot,['--literal-pathspecs','reset','-q',record.commit,'--pathspec-from-file=-','--pathspec-file-nul'],{env,input:files.join('\0')+'\0'});
        const tree=String(await gitCommand(projectRoot,['write-tree'],{env})).trim();
        const commit=String(await gitCommand(projectRoot,['commit-tree',tree,'-p',record.baseCommit,'-m','User selected delivery'],{env})).trim();
        candidatePath=await workspace.createWorker(runId,'selected',commit);
        let result;
        try{result=await workspace.accept({integrationPath:candidatePath,snapshotCommit:record.baseCommit,changedFiles:files});}
        catch(error){
          if(error.code==='CHERRY_PICK_CONFLICT')throw Object.assign(fail('所选文件与主项目有冲突，未覆盖任何当前修改。可取消这些文件，先合入其他文件。','DELIVERY_CONFLICT',409),{files:error.files});
          throw error;
        }
        const receipt={id:randomUUID(),key,previewToken,files,appliedFiles:result.appliedFiles,treeChanges:result.treeChanges||[],at:new Date().toISOString(),acceptance:'user-selected-unreviewed'};
        state.receipts.push(receipt);await save(state);
        return {receipt,notice:'所选成果已合入主项目；整体任务和验收状态不变。'};
      }finally{
        await rm(index,{force:true});
        if(candidatePath)await workspace.cleanup({integrationPath:candidatePath,runId});
      }
    });}
  };
}

function hashBlob(bytes,length){return createHash(length===64?'sha256':'sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');}
