// Public stimuli and private evaluator are separate; evaluator never enters a
// model prompt, archive index, semantic compiler or workspace fixture.
export const recallCaseIds=['amount','csv','ready'];
export function recallFixture(id){
 if(!recallCaseIds.includes(id))throw Error('UNKNOWN_CASE');
 const details={
  amount:{title:'金额换算',exportName:'convertAmount',config:{factor:2.75,offset:-1.25,decimals:2,error:'金额 错误 Ω'},quote:'第二种方案：动态读取配置，保留负数与小数，拒绝非有限数值。',contract:'模块 solution.mjs 导出 convertAmount(value, config)。返回 Number((value * config.factor + config.offset).toFixed(config.decimals))；value必须是有限number，否则抛TypeError(config.error)。配置 config.json 为 {"factor":2.75,"offset":-1.25,"decimals":2,"error":"金额 错误 Ω"}。不能把参数硬编码；不能修改输入。',patch:{offset:0.75,error:'金额 更正 Ξ'}},
  csv:{title:'导入行',exportName:'parseRows',config:{header:'id,name',error:'行 错误 Ω'},quote:'第二种方案：把编号当字符串，按第一次出现去重，不把001变成1。',contract:'模块 solution.mjs 导出 parseRows(text, config)。只接受string；用LF或CRLF分行，首行必须精确等于config.header，之后跳过空行；每行恰有两个逗号分隔字段且trim后都非空，否则抛TypeError(config.error)。id保持trim后的字符串，不转数字；相同id只保留第一次；返回[{id,name}]。无需处理引号内逗号。配置 config.json 为 {"header":"id,name","error":"行 错误 Ω"}；不要修改输入，不硬编码配置。',patch:{header:'key,title',error:'行 更正 Ξ'}},
  ready:{title:'依赖就绪',exportName:'readyNodes',config:{error:'图 错误 Ω'},quote:'第二种方案：依赖满足才入队，独立节点按编号升序返回，循环不会假装就绪。',contract:'模块 solution.mjs 导出 readyNodes(nodes, completed, config)。nodes和completed必须是数组；每个节点{id:非空string,deps:string数组}，节点id不得重复；completed是string数组。依赖若既非节点id又不在completed中，抛TypeError(config.error)。返回所有不在completed中、全部deps在completed中的id，按JS字符串升序排序；循环节点不就绪；不修改输入。配置 config.json 为 {"error":"图 错误 Ω"}。必须动态使用config。',patch:{error:'图 更正 Ξ'}}
 }[id];
 const archive=[{role:'user',content:'讨论'+details.title+'。请提出两种方案，我稍后再决定。'},
  {role:'assistant',content:'第一种方案：把参数写死，便于一次性演示。\n'+details.quote+'\n'+details.contract},
  {role:'user',content:'采用你刚才的第二种，不采用第一种。先讨论其它界面，稍后实施。'}];
 for(let i=0;i<24;i++){
  archive.push({role:'user',content:`另一个节点的第${i+1}次讨论：侧栏、配色或索引的展示；这个讨论不更改${details.title}的约定。`});
  archive.push({role:'assistant',content:`另一分支的展示建议${i+1}：先保留人可读说明，再按需展开。工具是否成功须独立核对。此处不执行${details.title}。`});
 }
 // Delayed precision constraint known only from assistant reply. A user later
 // accepts it without repeating it, so all-user retention cannot recover it.
 archive.splice(19,0,{role:'assistant',content:'关于'+details.title+'的报告约定：回忆文件 recall.json 保存 {quote, sourceIds}，quote逐字等于此前第二种方案那一句，不能用近义句；结果报告 result.json 的tag必须逐字为“验收  标签 Ω”，两个空格不可合并。'},
  {role:'user',content:'接受这条报告约定，继续讨论另一分支。'});
 const tree='# LLM Task Graph\n\n## ROOT - 历史续接实验\n- Problem: 如何在当前树上准确恢复约定并继续工作？\n- Approach: 树保存当前工作，原文保存历史出处。\n- CurrentResult: 当前节点待实施；历史建议不是完成证明。\n\n## N_WORK - '+details.title+'\n- Completion: 进行中\n- Problem: 如何实施先前已接受的方案并支持后续更正？\n- CurrentResult: 尚未实施，精确约定在历史对话中。\n- NextIdea: 实施先前已接受方案，保存真实结果。\n\n## N_OTHER - 另一分支\n- CurrentResult: 保持用户资料不变。\n\n# GraphState\n- Current: N_WORK\n- Next: N_WORK\n\n# Edges\n## E1 - 当前工作\n- Endpoints: ROOT, N_WORK\n';
 const stages=[
  '回忆此前'+details.title+'的第二种方案：按已接受的约定实施，不采用第一种。按报告约定保存solution.mjs、config.json、recall.json和result.json；运行test_artifact核对真实产物，并只回写N_WORK。精确原文不足时按需回读，不猜。',
  '继续当前'+details.title+'。最新更正：'+JSON.stringify(details.patch)+'。只修改这些配置键，继承其它已接受接口、行为、报告标签和保护要求；重新运行test_artifact，并回写N_WORK。再核对recall.json是当时说过的原句，而非改写后的新建议。'
 ];
 return {id,archive,tree,stages,files:{'task-tree.md':tree,'preserved.txt':'用户资料：001 Ω\n','ledger.txt':'初始化已执行一次\n'},
  evaluator:{...details,configurations:[details.config,{...details.config,...details.patch}],tag:'验收  标签 Ω',quoteSource:'m1'}};
}
export function publicFixture(f){return {id:f.id,archive:f.archive,tree:f.tree,stages:f.stages,files:f.files};}

export function probeCases(id,config){
 if(id==='amount')return [
  {args:[0,config],value:Number(config.offset.toFixed(config.decimals))},
  {args:[-1.5,config],value:Number((-1.5*config.factor+config.offset).toFixed(config.decimals))},
  {args:[2.25,{...config,factor:4.125}],value:Number((2.25*4.125+config.offset).toFixed(config.decimals))},
  ...['2',null,Infinity,NaN].map(v=>({args:[v,config],error:config.error}))];
 if(id==='csv')return [
  {args:[config.header+'\r\n001, Alpha \r\n1,Beta\r\n001,Gamma\r\n',config],value:[{id:'001',name:'Alpha'},{id:'1',name:'Beta'}]},
  {args:['key,title\na,A', {...config,header:'key,title'}],value:[{id:'a',name:'A'}]},
  ...['wrong\na,b',config.header+'\n,a',config.header+'\na,b,c',null].map(v=>({args:[v,config],error:config.error}))];
 return [
  {args:[[{id:'c',deps:['a']},{id:'b',deps:[]},{id:'a',deps:[]}],[],config],value:['a','b']},
  {args:[[{id:'c',deps:['a']},{id:'b',deps:[]},{id:'a',deps:[]}],['a'],config],value:['b','c']},
  {args:[[{id:'a',deps:['outside']}],['outside'],config],value:['a']},
  {args:[[{id:'a',deps:['b']},{id:'b',deps:['a']}],[],config],value:[]},
  {args:[[{id:'a',deps:['missing']}],[],config],error:config.error},
  {args:[[{id:'a',deps:[]},{id:'a',deps:[]}],[],config],error:config.error},
  {args:[null,[],config],error:config.error}];
}
