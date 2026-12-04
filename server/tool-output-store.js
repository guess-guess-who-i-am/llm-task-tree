import {mkdir,mkdtemp,writeFile,rm} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import {estimateContextTokens} from './deepseek-context.js';
import {textWindow} from './text-window.js';

const commandReceiptTools=new Set(['exec_command','command_session','write_stdin','completion_review_verify',
  'completion_review_session','inspect_command','inspect_command_session']);
const receiptBatches=new Map([['read_files','read_file'],['exec_commands','exec_command'],
  ['completion_review_verify_batch','completion_review_verify']]);

// Keep the earliest full result and immutable references to it. Rewriting old
// messages on each new duplicate invalidates the provider's cached prefix.
export function createToolReceiptProjection({minimumBytes=16384}={}) {
  const known=new WeakMap(),batches=new WeakMap(),locations=new WeakMap();
  const hookMetadata=new WeakMap(),hookOriginals=new WeakMap();
  function projectHooks(messages) {
    const anchors=new Map();
    return messages.map(message=>{
      if(message.role!=='tool'||!message.tool_call_id||typeof message.content!=='string'
        ||!message.content.includes('"hookContext"'))return message;
      if(!hookMetadata.has(message)){
        let value;
        try{value=JSON.parse(message.content);}catch{}
        const hook=value?.hookContext;
        hookMetadata.set(message,typeof hook==='string'&&Buffer.byteLength(hook)>=1024
          &&value.hookBlocked===false&&value.ok!==false&&!value.error&&!value.isError
          &&!value.timedOut&&(value.exitCode===undefined||value.exitCode===0)
          ? {key:createHash('sha256').update(JSON.stringify([message.name,hook])).digest('hex')} : null);
      }
      const meta=hookMetadata.get(message);
      if(!meta)return message;
      const anchor=anchors.get(meta.key);
      if(!anchor){anchors.set(meta.key,message.tool_call_id);return message;}
      if(meta.anchor!==anchor){
        const {hookContext,...observation}=JSON.parse(message.content);
        const content=JSON.stringify({...observation,hookContextReference:{toolCallId:anchor,
          note:'本次宿主 Hook 提示与所指回执逐字相同，仍适用于本次操作；本次操作结果见当前回执。'}});
        if(Buffer.byteLength(content)>=Buffer.byteLength(message.content))return message;
        meta.view={...message,content};meta.anchor=anchor;
        hookOriginals.set(meta.view,message);
      }
      return meta.view;
    });
  }
  const location=message=>locations.get(message)||{};
  const commandStreams=message=>{
    if(!commandReceiptTools.has(message.name)||Buffer.byteLength(message.content)<2048)return null;
    let value;try{value=JSON.parse(message.content);}catch{return null;}
    if(value?.exitCode!==0||value.ok===false||value.running||value.error||value.isError||value.hookBlocked
      ||value.timedOut||value.cancelled||value.archivedOutput||value.truncated||value.outputTruncated)return null;
    const {stdout,stderr,...metadata}=value;
    if((typeof stdout!=='string'&&stdout!==undefined)||(typeof stderr!=='string'&&stderr!==undefined)||!(stdout||stderr))return null;
    const fields=['stdout','stderr'].filter(key=>typeof value[key]==='string');
    return {metadata,fields,hash:createHash('sha256').update(JSON.stringify([stdout??null,stderr??null])).digest('hex')};
  };
  const skillBody=message=>{
    if(message.name!=='skills_read')return null;
    let value;try{value=JSON.parse(message.content);}catch{return null;}
    if(typeof value?.path!=='string'||!value.path||typeof value.content!=='string'||!value.content
      ||value.ok===false||value.error||value.isError||value.hookBlocked)return null;
    const {content,...metadata}=value;
    const sha256=createHash('sha256').update(content).digest('hex');
    return {key:JSON.stringify([value.path,sha256]),sha256,metadata};
  };
  const readWindow=message=>{
    if(message.name!=='read_file')return null;
    let value;try{value=JSON.parse(message.content);}catch{return null;}
    return value&&typeof value.path==='string'&&typeof value.content==='string'&&!value.error&&!value.isError&&!value.hookBlocked&&value.ok!==false
      &&Number.isSafeInteger(value.offset)&&value.offset>=1&&Number.isSafeInteger(value.column)&&value.column>=0?value:null;
  };
  const containedStart=(anchor,current)=>{
    if(anchor.path!==current.path||anchor.totalLines!==current.totalLines||current.offset<anchor.offset)return -1;
    let start=0;
    for(let line=anchor.offset;line<current.offset;line++){
      const newline=anchor.content.indexOf('\n',start);if(newline<0)return -1;start=newline+1;
    }
    start+=current.column-(current.offset===anchor.offset?anchor.column:0);
    return start>=0&&anchor.content.slice(start,start+current.content.length)===current.content?start:-1;
  };
  const project=messages=>{
    const started=performance.now(),anchors=new Map(),sources=new Map(),skills=new Map(),commandOutputs=new Map(),replacements=new Map();
    let savedBytes=0,duplicateReceipts=0;
    for(const message of messages){
      if(message.role!=='tool'||!message.tool_call_id||typeof message.content!=='string')continue;
      let meta=known.get(message);
      if(!meta){
        const bytes=Buffer.byteLength(message.content);
        const skill=skillBody(message);
        const streams=commandStreams(message);
        const window=readWindow(message);
        if(bytes<minimumBytes&&!skill&&!streams&&!window)continue;
        meta={hash:bytes>=minimumBytes?createHash('sha256').update(message.name||'').update('\0').update(message.content).digest('hex'):null,
          bytes,original:message,window,skill,streams};
        known.set(message,meta);
      }
      let content,reference,sourceReference=false;
      const exact=anchors.get(meta.hash);
      const priorStreams=meta.streams&&commandOutputs.get(meta.streams.hash);
      if(priorStreams){
        reference=priorStreams.tool_call_id;sourceReference=true;
        content=JSON.stringify({...meta.streams.metadata,outputReference:{toolCallId:reference,...location(priorStreams),
          fields:meta.streams.fields,sha256:meta.streams.hash},
          outputGuidance:'本命令已实际执行；当前回执保留本次状态。输出与所指回执逐字相同，可直接复用所指输出。'});
      }else if(exact){
        reference=exact.tool_call_id;
        content=JSON.stringify({identicalReceipt:reference,...location(exact),sha256:meta.hash,completeBytes:meta.bytes,
          note:'本次工具回执与所指调用完全相同；完整内容在该调用的回执中，不是空结果或摘要。无需重复读取。'});
      }else if(meta.skill&&skills.has(meta.skill.key)){
        reference=skills.get(meta.skill.key).tool_call_id;sourceReference=true;
        content=JSON.stringify({...meta.skill.metadata,contentReference:{toolCallId:reference,sha256:meta.skill.sha256,
          note:'当前技能原文与所指回执一致，该回执含完整原文；本次路径和 Hook 回执保留。'}});
      }else if(meta.window){
        for(const anchor of sources.get(meta.window.path)||[]){
          const start=containedStart(anchor.window,meta.window);if(start<0)continue;
          const {content:body,...metadata}=meta.window;
          reference=anchor.message.tool_call_id;sourceReference=true;
          content=JSON.stringify({...metadata,contentReference:{toolCallId:reference,...location(anchor.message),startUtf16:start,endUtf16:start+body.length,
            sha256:createHash('sha256').update(body).digest('hex')},
            contentGuidance:'本次源码窗口与此前所指回执中的区间逐字相同；完整原文已在上下文，不是未读取或空文件。保留本次路径、行列、续读位置及Hook回执，不必重读。'});
          break;
        }
      }
      if(reference){
        if(meta.reference===reference&&!!meta.sourceReference===sourceReference)continue;
        // Tiny savings do not justify adding an indirection to the model view.
        if(Buffer.byteLength(content)>=meta.bytes)content=undefined;
      }
      if(content!==undefined){
        const replacement={...message,content};known.set(replacement,{...meta,reference,sourceReference});replacements.set(message,replacement);
        savedBytes+=Math.max(0,Buffer.byteLength(message.content)-Buffer.byteLength(content));
        if(!meta.reference)duplicateReceipts++;
      }else{
        // Compaction may remove a source anchor. Restore exact bytes before
        // indexing the remaining observation; references never point to refs.
        if(meta.reference)replacements.set(message,meta.original);
        if(meta.hash)anchors.set(meta.hash,meta.original);
        if(meta.streams&&!commandOutputs.has(meta.streams.hash))commandOutputs.set(meta.streams.hash,meta.original);
        if(meta.skill&&!skills.has(meta.skill.key))skills.set(meta.skill.key,meta.original);
        if(meta.window){if(!sources.has(meta.window.path))sources.set(meta.window.path,[]);sources.get(meta.window.path).push({message:meta.original,window:meta.window});}
      }
    }
    return {messages:replacements.size?messages.map(m=>replacements.get(m)||m):messages,
      savedBytes,duplicateReceipts,durationMs:performance.now()-started};
  };
  return messages=>{
    const started=performance.now(),expanded=[],entries=[];
    const previous=messages;
    // Restore only this pass's view before resolving exact-content references.
    // When compaction removes the anchor, the next surviving receipt carries
    // the full Hook text again. Never deduplicate a failed or blocked result.
    if(messages.some(m=>hookOriginals.has(m)))messages=messages.map(m=>hookOriginals.get(m)||m);
    for(const message of messages){
      const childTool=receiptBatches.get(message.name);
      if(message.role!=='tool'||!childTool||!message.tool_call_id||typeof message.content!=='string'){
        expanded.push(message);entries.push(null);continue;
      }
      let batch=batches.get(message);
      if(!batch){
        let value;try{value=JSON.parse(message.content);}catch{}
        if(!Array.isArray(value?.results)||value.hookBlocked){expanded.push(message);entries.push(null);continue;}
        const fileBatch=message.name==='read_files';
        const children=value.results.map((item,resultIndex)=>{
          if(item?.ok!==true||!item.toolCallId)return null;
          const body=fileBatch?item.result:item;
          if(!body||body.hookBlocked||body.error||body.isError||body.ok===false)return null;
          if(!fileBatch&&!commandStreams({name:childTool,content:JSON.stringify(body)}))return null;
          const child={role:'tool',name:childTool,tool_call_id:item.toolCallId,content:JSON.stringify(body)};
          locations.set(child,{batchToolCallId:message.tool_call_id,resultIndex});
          return child;
        });
        batch={original:message,value,children,originalChildren:children,fileBatch};batches.set(message,batch);
      }
      entries.push(batch);
      expanded.push(...batch.children.filter(Boolean));
    }
    const projected=project(expanded);let cursor=0;
    const result=messages.map((message,index)=>{
      const batch=entries[index];
      let next;
      if(!batch)next=projected.messages[cursor++];
      else{
        const children=batch.children.map(child=>child?projected.messages[cursor++]:null);
        if(children.every((child,i)=>child===batch.children[i]))return message;
        if(children.every((child,i)=>child===batch.originalChildren[i]))next=batch.original;
        else{
          next={...batch.original,content:JSON.stringify({...batch.value,results:batch.value.results.map((item,i)=>{
            if(!children[i])return item;
            const body=JSON.parse(children[i].content);
            return batch.fileBatch?{...item,result:body}:body;
          })})};
          batches.set(next,{...batch,children});
        }
      }
      return next;
    });
    const hooks=projectHooks(result);
    let bytesRemoved=0,changed=false,newHookReferences=0;
    for(let i=0;i<hooks.length;i++){
      const next=hooks[i],before=previous[i];
      if(next===before)continue;
      changed=true;
      bytesRemoved+=Buffer.byteLength(before.content||'')-Buffer.byteLength(next.content||'');
      if(hookOriginals.has(next)&&!hookOriginals.has(before))newHookReferences++;
    }
    return {...projected,messages:changed?hooks:previous,
      duplicateReceipts:projected.duplicateReceipts+newHookReferences,
      savedBytes:Math.max(0,bytesRemoved),durationMs:performance.now()-started};
  };
}

// The observation display budget is independent of the model's context window.
// Full streams remain retrievable; head/tail previews avoid a second paid round
// merely to discover a command's result. This limits display, never execution.
export const COMMAND_OUTPUT_INLINE_TOKENS=8000;
function previewStream(text,maxBytes){
  if(Buffer.byteLength(JSON.stringify({text}))<=maxBytes)return {text};
  const piece=(length,tail=false)=>{
    let part=tail?text.slice(-length):text.slice(0,length);
    if(tail&&/^[\uDC00-\uDFFF]/.test(part))part=part.slice(1);
    if(!tail&&/[\uD800-\uDBFF]$/.test(part))part=part.slice(0,-1);
    return part;
  };
  let low=0,high=Math.min(text.length,Math.floor(maxBytes/2));
  while(low<high){
    const middle=Math.ceil((low+high)/2);
    if(Buffer.byteLength(JSON.stringify({head:piece(middle),tail:piece(middle,true),omitted:true}))<=maxBytes)low=middle;
    else high=middle-1;
  }
  return {head:piece(low),tail:piece(low,true),omitted:true};
}

// Keep the runtime/Hook receipt intact. Only the model's view of a large shell
// output is replaced with explicit previews plus exact retrievable streams.
export async function projectCommandOutput(result,{inlineTokenBudget=COMMAND_OUTPUT_INLINE_TOKENS,codexHome}={}) {
  const content=JSON.stringify(result);
  if(!result || (typeof result.stdout!=='string'&&typeof result.stderr!=='string')
    || !Number.isFinite(inlineTokenBudget)
    || estimateContextTokens([{role:'tool',content}])<=inlineTokenBudget) return {content};
  const started=performance.now();
  let directory;
  try {
    const root=path.join(codexHome||process.env.CODEX_HOME||path.join(os.homedir(),'.codex'),'task-tree-tool-output');
    await mkdir(root,{recursive:true,mode:0o700});
    directory=await mkdtemp(path.join(root,'command-'));
    const receiptPath=path.join(directory,'receipt.json');
    const archive={receiptPath,sha256:createHash('sha256').update(content).digest('hex'),bytes:Buffer.byteLength(content),complete:true};
    const {stdout,stderr,...metadata}=result;
    const writes=[];
    for(const key of ['stdout','stderr'])if(typeof result[key]==='string') {
      archive[key+'Path']=path.join(directory,key+'.txt');
      archive[key+'Lines']=result[key]?result[key].split('\n').length:0;
      writes.push(writeFile(archive[key+'Path'],result[key],{encoding:'utf8',mode:0o600,flag:'wx'}));
    }
    const settled=await Promise.allSettled(writes);
    const failed=settled.find(value=>value.status==='rejected');
    if(failed)throw failed.reason;
    // Streams are stored exactly once. The receipt is the small reconstruction
    // index, not another JSON-escaped copy of multi-megabyte stdout/stderr.
    await writeFile(receiptPath,JSON.stringify({...metadata,streams:Object.fromEntries(['stdout','stderr'].filter(key=>typeof result[key]==='string').map(key=>[key,archive[key+'Path']]))}),{encoding:'utf8',mode:0o600,flag:'wx'});
    const streams=['stdout','stderr'].filter(key=>typeof result[key]==='string');
    const budget=Math.min(inlineTokenBudget,COMMAND_OUTPUT_INLINE_TOKENS);
    // Preserve a useful preview even when multiple command receipts share the
    // normal allowance. Metadata remains inline regardless of the stream cap.
    const previewBytes=Math.max(256,Math.floor((budget*2-Math.min(4096,budget))/streams.length));
    const outputPreview=Object.fromEntries(streams.map(key=>[key,previewStream(result[key],previewBytes)]));
    return {content:JSON.stringify({...metadata,archivedOutput:archive,outputPreview,
      outputGuidance:'命令输出较大，本轮临时文件完整保存了两个输出流。outputPreview 是首尾预览，omitted 表示中段未展示；先根据退出码和预览推进，信息不足时才在 stdoutPath/stderrPath 按目标检索，receiptPath 保存元数据和输出流位置。任务正常结束后临时文件删除；需交付的证据请写入项目文件。不要再次读取全部日志。'}),
      archive,durationMs:performance.now()-started};
  } catch(error) {
    if(directory)await rm(directory,{recursive:true,force:true}).catch(()=>{});
    // Disk problems must not silently lose output or turn a finished command
    // into a retried side effect. Retain the original model view as fallback.
    return {content,error:String(error.message||error),durationMs:performance.now()-started};
  }
}

// The web tool and Hooks keep the complete page. Only its model observation is
// windowed; no sentence, reference, whitespace or source metadata is discarded.
export async function projectWebPageOutput(result,{codexHome}={}) {
  const content=JSON.stringify(result);
  if(!result||typeof result.content!=='string'||typeof result.url!=='string'
    ||!Array.isArray(result.links)||result.status!==200
    ||estimateContextTokens([{role:'tool',content}])<=COMMAND_OUTPUT_INLINE_TOKENS)return {content};
  const started=performance.now();let directory;
  try {
    const root=path.join(codexHome||process.env.CODEX_HOME||path.join(os.homedir(),'.codex'),'task-tree-tool-output');
    await mkdir(root,{recursive:true,mode:0o700});directory=await mkdtemp(path.join(root,'page-'));
    const archive={receiptPath:path.join(directory,'receipt.json'),textPath:path.join(directory,'content.txt'),
      linksPath:path.join(directory,'links.json'),sha256:createHash('sha256').update(content).digest('hex'),
      bytes:Buffer.byteLength(content),complete:true,linkCount:result.links.length};
    const writes=await Promise.allSettled([
      writeFile(archive.receiptPath,content,{mode:0o600,flag:'wx'}),
      writeFile(archive.textPath,result.content,{mode:0o600,flag:'wx'}),
      writeFile(archive.linksPath,JSON.stringify(result.links,null,2),{mode:0o600,flag:'wx'})
    ]);
    const failed=writes.find(r=>r.status==='rejected');if(failed)throw failed.reason;
    const {content:body,links,...metadata}=result;
    return {content:JSON.stringify({...metadata,...textWindow(body,{path:archive.textPath}),source:archive,
      sourceGuidance:'网页完整正文和全部链接已保存，content仅为首个窗口，不代表已读全文。nextRead交给read_file续读；按目标用rg定位正文或linksPath中的原文链接，不要为取链接再次抓取网页。receiptPath是未改动的完整工具回执。本轮成功结束后临时来源会清理，需交付的证据应保存到项目文件。'}),
      archive,durationMs:performance.now()-started};
  }catch(error){
    if(directory)await rm(directory,{recursive:true,force:true}).catch(()=>{});
    return {content,error:String(error.message||error),durationMs:performance.now()-started};
  }
}

export function createCommandOutputStore({codexHome}={}) {
  const directories=new Set();
  // Only exact successful observations share an archive, within this turn.
  // Distinct paths used to defeat receipt deduplication for identical pages.
  // Coalesce storage, never HTTP requests; a changed result gets a new source.
  const pages=new Map();
  return {
    async project(result,options) {
      const projected=await projectCommandOutput(result,{...options,codexHome});
      if(projected.archive)directories.add(path.dirname(projected.archive.receiptPath));
      return projected;
    },
    async projectWebPage(result) {
      const key=createHash('sha256').update(JSON.stringify(result)).digest('hex');
      if(!pages.has(key)) {
        const pending=projectWebPageOutput(result,{codexHome}).then(projected=>{
          if(projected.archive)directories.add(path.dirname(projected.archive.receiptPath));
          else pages.delete(key);
          return projected;
        },error=>{pages.delete(key);throw error;});
        pages.set(key,pending);
      }
      return pages.get(key);
    },
    async close({retain=false}={}) {
      // Failure evidence remains available for continuation; only this turn's
      // successfully consumed temporary receipts are eligible for removal.
      if(!retain)await Promise.all([...directories].map(directory=>rm(directory,{recursive:true,force:true})));
      pages.clear();
    }
  };
}
