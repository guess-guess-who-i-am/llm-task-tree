import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
const source=await readFile(path.resolve(import.meta.dirname,'../public/app.js'),'utf8');
function fn(name){const declarations=[...source.matchAll(/^(?:async )?function (\w+)\(/gm)];const index=declarations.findIndex(item=>item[1]===name);assert.ok(index>=0,name);return source.slice(declarations[index].index,declarations[index+1]?.index??source.length);}
const text='完整对话'.repeat(5000);
const turns=Array.from({length:40},(_,i)=>({id:''+i,question:text+i,models:{main:{answer:text+i,toolEvents:[{query:'TRANSIENT_TOOL'}]}},autoRetrieval:{executedQuery:'TRANSIENT_TOOL'}}));
const sandbox={modelNodeTurns:{ROOT:turns},knowledgeHistory:turns.map(t=>({id:t.id,kind:'ask',query:t.question,answer:t.question,results:[{content:'TRANSIENT_TOOL'}]})),buildModelTurnSummary:()=>'',buildTurnSummary:()=>'',localStorage:{setItem(){throw new Error('quota');}},console:{warn(){}}};
vm.createContext(sandbox);
for(const name of ['serializeModelNodeConversationsForStorage','buildModelConversationForApi','serializeKnowledgeHistoryForStorage','persistKnowledgeHistoryToLocalStorage'])vm.runInContext(fn(name),sandbox);
const models=sandbox.serializeModelNodeConversationsForStorage();assert.equal(models.ROOT.length,40);assert.equal(models.ROOT[0].models.main.answer,text+'0');assert.ok(!JSON.stringify(models).includes('TRANSIENT_TOOL'));
assert.equal(sandbox.buildModelConversationForApi('ROOT','main').length,80);
const kb=sandbox.serializeKnowledgeHistoryForStorage();assert.equal(kb.length,40);assert.ok(!JSON.stringify(kb).includes('TRANSIENT_TOOL'));
sandbox.persistKnowledgeHistoryToLocalStorage();assert.equal(sandbox.knowledgeHistory.length,40);
console.log(JSON.stringify({ok:true,modelTurns:40,knowledgeTurns:40,apiMessages:80,quotaDoesNotDelete:true,toolResultsStored:false}));

const element=()=>({textContent:'',innerHTML:'',value:'',disabled:false,dataset:{},scrollTop:0,scrollHeight:100,clientHeight:100,querySelector:()=>null,querySelectorAll:()=>[]});
const ui={viewTreeId:'tree-a',directRunStates:new Map(),directRunPollers:new Map(),deletedDirectRunIds:new Set(),directRunDeletingNodes:new Set(),activeDirectRunId:'old',nodes:[{id:'ROOT',title:'目标'},{id:'N1',title:'身体'}],directRunConversationListSignature:'',directRunTranscriptRunId:'',directRunTranscriptMessageSignature:'',directRunTranscriptFollowOutput:false,directRunTranscriptRendering:false,els:Object.fromEntries(['directRunDialog','directRunTranscript','directRunDialogTitle','directRunDialogStatus','directRunConversationMeta','directRunConversationSelect','directRunPrevBtn','directRunNextBtn','directRunSendBtn','directRunDeleteBtn','directRunMessageInput','directRunReopenBtn'].map(key=>[key,element()])),escapeHtml:String,attr:String,renderMarkdownLite:String,clearTimeout:()=>{},setSaveState:message=>{ui.notice=message;}};
vm.createContext(ui);
Object.assign(ui,{treeRegistry:{trees:[{id:'tree-a',title:'树甲'},{id:'tree-b',title:'树乙'}]},directRunEditing:null,
  directRunSubmittingNodes:new Set(),directRunStoppingNodes:new Set(),directRunExportingNodes:new Set(),
  directRunAttachmentDrafts:new Map(),directRunTextDrafts:new Map(),directRunActionNotices:new Map(),directRunMaterialSelection:new Map(),nodeMaterialPending:new Set(),
  renderAttachmentDrafts(){},syncDirectRunComposerDraft(){},saveDirectRunDraft(){},cancelDirectRunEdit(){},attachmentDrafts:()=>[]});
for(const name of ['directRunEditHint','directRunCancelEditBtn','directRunStopBtn','directRunExportBtn','directRunActionStatus','directRunMaterialsBtn','directRunUseMaterials'])ui.els[name]=element();
for(const name of ['directRunMessageParts','directRunDisclosureHtml','directRunMessageHtml','directRunLiveParts','directRunNodeKey','orderedDirectRuns','isDirectRunBusy','directRunStatusLabel','directRunDurationLabel','directRunProgressText','directRunVisibleError','directRunEventsHtml','directRunTypingLabel','directRunParallelHtml','directRunCompletionNotice','directRunTranscriptHtml','directRunMessageSignature','directRunStreamValue','updateDirectRunStreamElement','renderDirectRunDialog','selectAdjacentDirectRun','deleteDirectRunConversation','stopDirectRunPolling','continueDirectRun'])vm.runInContext(fn(name),ui);
for(const run of [
  {id:'old',treeId:'tree-a',nodeId:'ROOT',createdAt:'2026-10-01',updatedAt:'2026-10-07',status:'completed'},
  {id:'new',treeId:'tree-a',nodeId:'ROOT',createdAt:'2026-10-02',status:'completed',messages:[{role:'user',content:'最初的问题'},{role:'assistant',content:'先前答案'}],output:'最新答案'},
  {id:'other-tree',treeId:'tree-b',nodeId:'ROOT',createdAt:'2026-10-03',status:'completed'},
  {id:'child',treeId:'tree-a',nodeId:'N1',createdAt:'2026-10-04',status:'running'}
])ui.directRunStates.set(run.id,run);
assert.deepEqual(Array.from(ui.orderedDirectRuns(),run=>run.id),['new','child']);
ui.renderDirectRunDialog();
assert.equal(ui.activeDirectRunId,'new');
assert.equal((ui.els.directRunConversationSelect.innerHTML.match(/<option/g)||[]).length,3);
assert.match(ui.els.directRunConversationSelect.innerHTML,/目标（ROOT）/);
assert.match(ui.els.directRunTranscript.innerHTML,/最初的问题/);
assert.match(ui.els.directRunTranscript.innerHTML,/先前答案/);
ui.viewTreeId='tree-b';ui.renderDirectRunDialog();assert.equal(ui.activeDirectRunId,'other-tree');assert.equal((ui.els.directRunConversationSelect.innerHTML.match(/<option/g)||[]).length,3);
ui.viewTreeId='tree-a';ui.activeDirectRunId='new';ui.nodes[0].title='更新目标';ui.renderDirectRunDialog();assert.match(ui.els.directRunConversationSelect.innerHTML,/更新目标（ROOT）/);
ui.selectAdjacentDirectRun(1);assert.equal(ui.activeDirectRunId,'child');assert.equal(ui.els.directRunDeleteBtn.disabled,true);
ui.selectAdjacentDirectRun(-1);assert.equal(ui.activeDirectRunId,'new');
let calls=[];ui.fetch=async(url,options)=>{calls.push({url,options});return {ok:true,json:async()=>({ok:true,deletedRunIds:['old','new']})};};
await ui.deleteDirectRunConversation();
assert.equal(calls[0].url,'/api/codex/conversation?treeId=tree-a&nodeId=ROOT');assert.equal(calls[0].options.method,'DELETE');
assert.equal(ui.directRunStates.has('old'),false);assert.equal(ui.directRunStates.has('new'),false);assert.equal(ui.directRunStates.has('other-tree'),true);
assert.equal(ui.deletedDirectRunIds.has('new'),true);assert.equal(ui.activeDirectRunId,'child');
await ui.deleteDirectRunConversation();assert.equal(calls.length,1,'running node cannot be deleted');
ui.directRunStates.get('child').status='completed';
ui.fetch=async()=>({ok:false,status:409,json:async()=>({error:'节点正在执行，不能删除'})});
await assert.rejects(ui.deleteDirectRunConversation(),/节点正在执行/);assert.equal(ui.directRunStates.has('child'),true);assert.equal(ui.directRunDeletingNodes.size,0);
ui.fetch=async()=>({ok:true,json:async()=>({ok:true,deletedRunIds:['child']})});await ui.deleteDirectRunConversation();
assert.equal(ui.activeDirectRunId,'');assert.equal(ui.els.directRunSendBtn.disabled,true);assert.equal(ui.els.directRunDeleteBtn.disabled,true);assert.match(ui.els.directRunTranscript.innerHTML,/从节点右上角/);
ui.directRunStates.set('resume',{id:'resume',treeId:'tree-a',nodeId:'ROOT',status:'completed',createdAt:'2026-10-05'});ui.activeDirectRunId='resume';ui.els.directRunMessageInput.value='继续推进';ui.runCodex=async body=>{calls.push({body});return false;};
await ui.continueDirectRun();assert.equal(calls.at(-1).body.fresh,false);assert.equal(calls.at(-1).body.nodeId,'ROOT');assert.equal(calls.at(-1).body.treeId,'tree-a');assert.equal(ui.els.directRunMessageInput.value,'继续推进','failed send retains text');
assert.match(fn('runDirectNode'),/fresh: false/);
console.log(JSON.stringify({ok:true,uniqueNodeConversations:true,crossTreeIsolation:true,nodeNavigation:true,deletePersistenceContract:true,activeDeleteBlocked:true,deleteFailurePreservesRecord:true,emptyState:true,continuedDialogue:true}));
