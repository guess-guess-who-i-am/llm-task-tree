// Explicit user delivery is independent of model acceptance. No model call or
// mutation happens when opening the preview or changing the selected files.
(() => {
  const dialog=document.createElement('dialog');dialog.className='candidateDeliveryDialog';
  dialog.setAttribute('aria-label','预览与选择合入');document.body.append(dialog);
  const style=document.createElement('style');style.textContent=`
    .candidateDeliveryDialog{width:min(1140px,calc(100vw - 32px));max-height:88vh;box-sizing:border-box;overflow:auto;padding:20px;border:1px solid #cbd5ce;border-radius:14px;background:#fafcf9;color:#25322b;font:14px/1.65 system-ui}
    .candidateDeliveryDialog::backdrop{background:#14251c70}.candidateDeliveryDialog header,.candidateDeliveryActions{display:flex;align-items:center;justify-content:space-between;gap:12px}.candidateDeliveryDialog h2{margin:0;font-size:19px}.candidateDeliveryDialog button,.candidateDeliveryDialog select{padding:7px 10px;border:1px solid #bbc9bf;border-radius:6px;background:white;color:inherit;cursor:pointer}.candidateDeliveryDialog button:disabled{opacity:.5;cursor:default}.candidateDeliveryDialog select{width:100%;margin:10px 0}.candidateDeliveryGrid{display:grid;grid-template-columns:minmax(200px,30%) minmax(0,1fr);gap:18px}.candidateDeliveryFiles{max-height:52vh;overflow:auto}.candidateDeliveryFiles label{display:flex;gap:7px;align-items:start;padding:6px 0;overflow-wrap:anywhere}.candidateDeliveryFiles button{border:0;background:transparent;padding:0;text-align:left;overflow-wrap:anywhere}.candidateDeliveryFiles small{display:block;color:#53685a}.candidateDeliveryPreview{min-width:0;max-height:52vh;overflow:auto}.candidateDeliveryPreview pre{white-space:pre-wrap;overflow-wrap:anywhere;font-size:12px}.candidateDeliveryPreview article{border:1px solid #d3ddd5;border-radius:8px;padding:12px;margin:10px 0}.candidateDeliveryPreview h3{margin:0 0 6px}.candidateDeliveryPreview dl{margin:0}.candidateDeliveryPreview dt{font-weight:600;margin-top:7px}.candidateDeliveryPreview dd{margin:0;white-space:pre-wrap;overflow-wrap:anywhere}.candidateDeliveryActions{border-top:1px solid #d3ddd5;padding-top:12px;margin-top:12px}.candidateDeliveryStatus{white-space:pre-wrap;overflow-wrap:anywhere}.candidateDeliveryStatus[data-error=true]{color:#a32b2b}@media(max-width:640px){.candidateDeliveryGrid{grid-template-columns:1fr}.candidateDeliveryFiles{max-height:22vh}.candidateDeliveryPreview{max-height:40vh}}`;
  style.textContent+=`.candidateDeliveryFiles input[type=checkbox]{flex:0 0 16px;width:16px;min-width:16px;max-width:16px;height:16px;margin:5px 0 0;padding:0}.candidateDeliveryFiles label>span{flex:1;min-width:0}`;
  document.head.append(style);
  const text=(tag,value)=>{const element=document.createElement(tag);element.textContent=value;return element;};
  const labels={Problem:'解决什么问题',Approach:'解决思路',Input:'输入',Output:'输出',Metrics:'怎样判断完成',CurrentResult:'当前结果',RootCauseAnalysis:'问题原因',NextIdea:'下一步',Notes:'补充说明',Completion:'完成状态',SubtreeFile:'子树文件'};
  const integrationLabels={'recorded-current':'已有合入回执，当前与主项目一致；无需重复合入','identical-unconfirmed':'当前与主项目一致；没有此候选的合入回执，不能确认合入历史','recorded-different':'曾有合入回执，当前与主项目不同；请核对差异','pending':'与主项目不同，可选择合入'};
  const runLabels={failed:'本轮执行失败',blocked:'待补充条件',stopped:'本轮已停止',completed:'本轮已完成',accepted:'本轮已验收',paused:'本轮已暂停',running:'本轮运行中'};
  let endpoint='',data=null,selectedCandidate=null,selection=new Set(),busy=false,applying=false,epoch=0,previewEpoch=0;
  async function request(url,options){const response=await fetch(url,options),body=await response.json();if(!response.ok)throw new Error([body.error,...(body.files||[])].join('\n'));return body;}
  const status=(value,error=false)=>{const element=dialog.querySelector('[data-delivery-status]');element.textContent=value;element.dataset.error=String(error);};
  function updateAction(){const button=dialog.querySelector('[data-delivery-apply]');button.disabled=busy||!selection.size;button.textContent=busy?(applying?'正在合入…':'正在核对…'):`合入所选 ${selection.size} 个文件`;
    dialog.querySelector('[data-delivery-select]').disabled=busy;dialog.querySelector('[data-delivery-refresh]').disabled=busy;
    dialog.querySelectorAll('input[type=checkbox]').forEach(input=>{input.disabled=busy||input.dataset.already==='true';});}
  async function preview(file){
    const token=++previewEpoch,owner=epoch,candidate=selectedCandidate;const panel=dialog.querySelector('[data-delivery-preview]');panel.replaceChildren(text('p','正在读取已冻结的候选版本…'));
    try{
      const result=await request(`${endpoint}/preview?${new URLSearchParams({previewToken:candidate.previewToken,file})}`);
      if(token!==previewEpoch||owner!==epoch)return;
      const item=candidate.files.find(item=>item.path===file);
      panel.replaceChildren(text('h3',file),text('p',integrationLabels[item.integrationStatus]),text('small',`候选版本 ${result.commit.slice(0,12)} · ${result.after.exists?'候选文件内容':'候选将删除此文件'}`));
      if(result.nodes.length){
        panel.append(text('p','以下直接展示这份候选树的节点内容；勾选此树文件会合入文件内全部候选修改。'));
        for(const node of result.nodes){const card=document.createElement('article');card.append(text('h3',`${node.id} · ${node.title}`));const dl=document.createElement('dl');for(const [field,value] of Object.entries(node.fields)){if(!value.trim()||['Position','Size'].includes(field))continue;dl.append(text('dt',labels[field]||field),text('dd',value));}card.append(dl);panel.append(card);}
      }else if(result.after.text!==undefined)panel.append(text('pre',result.after.text));
      else panel.append(text('p',result.after.binary?'此文件为二进制，差异在下方显示。':`此文件较大（${result.after.bytes||0} 字节），不在对话框中加载全文。`));
      const details=document.createElement('details');details.append(text('summary','查看与原始基线的差异'),text('pre',result.patch));panel.append(details);
    }catch(error){if(token===previewEpoch&&owner===epoch)panel.replaceChildren(text('p',error.message));}
  }
  function files(){
    selection=new Set();++previewEpoch;const list=dialog.querySelector('[data-delivery-files]');list.replaceChildren();
    dialog.querySelector('[data-delivery-preview]').replaceChildren(text('p','点击文件名预览，勾选你想合入的文件。默认不勾选。'));
    const summary=dialog.querySelector('[data-delivery-summary]');summary.replaceChildren();
    if(selectedCandidate&&!selectedCandidate.error){
      const s=selectedCandidate.summary;
      summary.append(text('p',s.changedFiles
        ?`本候选相对原始基线修改 ${s.changedFiles} 个文件；当前与主项目一致 ${s.matchesCurrent} 个，仍有差异 ${s.remainingFiles} 个。`
        :'本候选相对原始基线没有文件修改。其他候选可能已包含完成的成果。'));
      if(s.recordedCurrentFiles)summary.append(text('p',`其中 ${s.recordedCurrentFiles} 个文件已有合入回执，且当前一致，无需重复合入。`));
      if(s.identicalWithoutReceipt)summary.append(text('p',`其中 ${s.identicalWithoutReceipt} 个文件当前一致，但没有此候选的合入回执；仅凭内容相同不能确认合入历史。`));
      if(s.recordedDifferentFiles)summary.append(text('p',`其中 ${s.recordedDifferentFiles} 个文件曾有合入回执，但当前内容不同；请预览后再决定。`));
      summary.append(text('small',`原始基线 ${selectedCandidate.baseCommit.slice(0,12)} → 候选版本 ${selectedCandidate.commit.slice(0,12)}。候选之间可能重复包含同一批成果，数量不累加。`));
      if(s.changedFiles&&!s.remainingFiles)dialog.querySelector('[data-delivery-preview]').replaceChildren(text('p','本候选的全部修改当前都已与主项目一致，无需重复合入。仍可点击文件查看候选内容和相对原始基线的差异。'));
    }
    if(selectedCandidate?.error)list.append(text('p',selectedCandidate.error));
    for(const item of selectedCandidate?.files||[]){
      const row=document.createElement('label'),input=document.createElement('input'),wrap=document.createElement('span'),button=document.createElement('button');
      input.type='checkbox';input.value=item.path;input.disabled=item.matchesCurrent;input.dataset.already=String(item.matchesCurrent);
      input.setAttribute('aria-label',`选择 ${item.path}`);input.addEventListener('change',()=>{if(input.checked)selection.add(item.path);else selection.delete(item.path);updateAction();});
      button.type='button';button.textContent=item.path;button.addEventListener('click',event=>{event.preventDefault();void preview(item.path);});
      wrap.append(button,text('small',integrationLabels[item.integrationStatus]),text('small',`${item.change} · ${item.bytes} 字节`));row.append(input,wrap);list.append(row);
    }
    if(!selectedCandidate?.error&&!selectedCandidate?.files.length)list.append(text('p','此候选没有文件修改。'));
    updateAction();
  }
  async function refresh(){
    const token=++epoch;busy=true;updateAction();status('正在核对真实候选及主项目内容…');
    try{data=await request(endpoint);if(token!==epoch)return;
      if(data.candidates.some(candidate=>!candidate.error&&!candidate.summary))throw new Error('当前后台尚未载入新版成果状态；请等正在运行的任务结束并更新后台后，再重新核对。候选成果继续保留。');
      const select=dialog.querySelector('[data-delivery-select]');select.replaceChildren(...data.candidates.map(candidate=>{const option=text('option',`${candidate.label} · ${candidate.error?'不可合入':`相对基线修改 ${candidate.summary.changedFiles} 个 · 当前仍有差异 ${candidate.summary.remainingFiles} 个`}`);option.value=candidate.id;return option;}));
      selectedCandidate=data.candidates.find(candidate=>candidate.id===selectedCandidate?.id)||data.candidates.find(candidate=>!candidate.error)||data.candidates[0];
      if(selectedCandidate)select.value=selectedCandidate.id;
      dialog.querySelector('[data-delivery-notice]').textContent=data.notice;
      dialog.querySelector('[data-delivery-project]').textContent=`当前主项目：${data.projectRoot}`;
      dialog.querySelector('[data-delivery-receipts]').textContent=`原运行状态：${runLabels[data.status]||data.status}。原合入回执：${data.appliedFiles.length} 个文件；用户选择合入记录：${data.receipts.length} 次。历史回执不等于当前内容或整体验收结论。${data.candidates.length?'':'没有可定位的候选成果。'}`;
      const review=data.review,reviewLabel=review?.status==='pending'||['model-quota','model-authentication'].includes(review?.failureCategory)?'验收中断，尚未得出最终结论':review?.verdict==='pass'?'整体验收通过':review?.verdict==='blocked'?'待补充条件，尚未完成整体验收':review?.verdict==='failed'?'整体验收未通过':'尚无最终验收结论';
      dialog.querySelector('[data-delivery-review]').textContent=`${reviewLabel}。${review?.reason||''}`;
      const receipts=dialog.querySelector('[data-delivery-history]');receipts.replaceChildren();
      if(data.appliedFiles.length){const applied=document.createElement('details');applied.append(text('summary','查看原运行已经合入的文件（历史回执）'),text('pre',data.appliedFiles.join('\n')));receipts.append(applied);}
      for(const receipt of data.receipts){const entry=document.createElement('details');entry.append(text('summary',`${new Date(receipt.at).toLocaleString()} · 用户选择合入 ${receipt.appliedFiles.length} 个文件（未代表整体验收）`),text('pre',receipt.appliedFiles.join('\n')||'文件已与主项目一致，没有重复写入'));
        for(const tree of receipt.treeChanges||[])entry.append(text('pre',`${tree.treePath}\n${tree.changes.map(change=>`${change.nodeId} · ${change.field}：${change.before||'（空）'} → ${change.after||'（空）'}`).join('\n')}`));receipts.append(entry);}
      files();status('预览不会改动主项目；文件内的节点不单独拆选。');
    }catch(error){if(token===epoch)status(error.message,true);}finally{if(token===epoch){busy=false;updateAction();}}
  }
  async function open(kind,id){
    if(busy)return;endpoint=`/api/codex/${kind}/${encodeURIComponent(id)}/deliveries`;selectedCandidate=null;
    dialog.innerHTML='<header><h2>预览与选择合入</h2><button type="button" data-delivery-close aria-label="关闭成果预览">×</button></header><p class="candidateDeliveryStatus" data-delivery-project></p><p data-delivery-notice></p><small data-delivery-receipts></small><p class="candidateDeliveryStatus" data-delivery-review></p><div data-delivery-history></div><label>选择候选成果<select data-delivery-select aria-label="选择候选成果"></select></label><section data-delivery-summary aria-label="候选合入状态"></section><div class="candidateDeliveryGrid"><div class="candidateDeliveryFiles" data-delivery-files></div><section class="candidateDeliveryPreview" data-delivery-preview aria-label="候选内容"></section></div><p class="candidateDeliveryStatus" data-delivery-status role="status"></p><footer class="candidateDeliveryActions"><button type="button" data-delivery-refresh>重新核对候选</button><button type="button" data-delivery-apply disabled>合入所选文件</button></footer>';
    dialog.querySelector('[data-delivery-close]').onclick=()=>{if(!busy)dialog.close();};
    dialog.querySelector('[data-delivery-refresh]').onclick=()=>void refresh();
    dialog.querySelector('[data-delivery-select]').onchange=event=>{selectedCandidate=data.candidates.find(candidate=>candidate.id===event.target.value);files();};
    dialog.querySelector('[data-delivery-apply]').onclick=async()=>{
      if(busy||!selection.size)return;busy=true;applying=true;updateAction();
      try{const result=await request(endpoint,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({previewToken:selectedCandidate.previewToken,files:[...selection]})});
        const message=`${result.notice} 本次新增合入 ${result.receipt.appliedFiles.length} 个文件。`;
        busy=false;applying=false;await refresh();status(message);document.dispatchEvent(new CustomEvent('candidate-delivery-applied',{detail:result.receipt}));
      }catch(error){status(error.message,true);}finally{busy=false;applying=false;updateAction();}
    };
    if(!dialog.open)dialog.showModal();await refresh();
  }
  dialog.addEventListener('cancel',event=>{if(busy)event.preventDefault();});
  dialog.addEventListener('close',()=>{epoch++;previewEpoch++;});
  document.addEventListener('click',event=>{const button=event.target.closest('[data-delivery-run]');if(button)void open(button.dataset.deliveryKind||'run',button.dataset.deliveryRun);});
})();
