import fs from 'node:fs/promises';
import path from 'node:path';

// Run inside platform1_new. All tree creation uses the running IDE, not a guessed MCP project.
const root = process.cwd();
const base = process.env.DOCTOR_IDE_URL || 'http://127.0.0.1:33283';
const dir = 'docs/doctor-workflow';
const sourcePath = `${dir}/source/h6dp-clickpaths-v4.md`;
const treeId = 'doctor-workflow';
const phases = [
  ['账号注册、登录与个人资料', '怎样取得可用账号并进入正确的业务？', '区分注册、登录、找回、本人资料和角色入口。'],
  ['研究建库、基本设置与伦理资料', '怎样建立符合研究目的的数据库？', '明确业务方式、伦理资料、机构认证和平台支持边界。'],
  ['分组、病例容量与标准化设计', '怎样组织研究分组并控制各组容量？', '区分组设计、容量、中心配额、打印和标准化。'],
  ['访视阶段、时间窗与开放条件', '怎样让每次访视在正确时间开放正确内容？', '设计阶段顺序、周期、开放条件及量表关联。'],
  ['量表准备、题型、逻辑、预览与发布', '怎样准备可以正确采集和复用的量表？', '区分设计型与配置型、业务分类、校验和发布。'],
  ['团队、多中心分工与数据权限', '怎样把研究工作交给正确的人和中心？', '按角色分配操作权与病例范围，保留机构及后台差异。'],
  ['新增患者、导入、扫码与检索', '怎样找到或建立正确的患者记录？', '区分新建、批量导入、二维码定位和高级查询。'],
  ['纳排筛查、编号、入组与恢复', '怎样判定患者可否入组并追溯失败处理？', '区分筛查模式、编号、通过、不通过及恢复。'],
  ['基线与阶段填写、草稿和提交历史', '怎样持续保存准确的病例采集结果？', '区分填写、草稿、提交、历史、文件和采集辅助。'],
  ['随访预约、通知与超窗处理', '怎样安排后续随访并发现漏访和超窗？', '区分预约、通知、阶段状态及重复采集。'],
  ['患者自填、验证与重新填写', '怎样让患者通过受控入口完成调查？', '链接与二维码进入、发布量表、提交和允许重填。'],
  ['质控核对、质疑回复与确认', '怎样发现并闭环处理已提交数据的问题？', '区分查看状态、逐题质疑、回复和再质疑的权限。'],
  ['专项研究：药品、标本与定制数据', '特殊研究怎样追溯药品、标本和定制资料？', '按需进入专项旁支，不作为每位医生必经步骤。'],
  ['进度监测、指标统计与数据分析', '怎样判断研究进展和数据能否支持分析？', '区分全项目、本中心、本人和只读统计范围。'],
  ['数据导出、审批、脱敏与交付', '怎样按授权范围交付可用且可追溯的数据？', '拆清各类导出、规则、申请、下载与历史任务。'],
  ['方案锁定、锁库、结束与平台维护', '怎样控制方案和数据状态并审慎收尾？', '区分锁定、锁库、结束、删除及平台维护；不虚构归档。']
].map(([title, problem, approach], i) => ({ n:i+1, id:`DOC_S${String(i+1).padStart(2,'0')}`, title, problem, approach }));

const assignment = new Map();
function put(stage, numbers) { for(const id of numbers.split(/\s+/).filter(Boolean)) { const v=assignment.get(id)||[]; if(!v.includes(stage))v.push(stage); assignment.set(id,v); } }
put(1, '2.1 2.2 3.1 3.2 3.3 3.4 3.5 3.6 3.7 5.1 6.1 7.1 8.1 9.1 10.1 11.1 12.1 13.1 15.1 17.1 19.1 23.1 26.1 27.1');
put(2, '3.8 5.2 5.3 5.4 5.41 6.2 6.15 7.2 7.19 8.2 8.6 8.12 9.7 10.5 11.2 11.7 12.2 12.6 13.2 15.6 15.7 15.8 15.9 15.10 17.2 17.3 17.4 17.6 19.6 19.9 19.10 19.11 19.12 27.3 27.8');
put(3, '5.5 5.6 5.7 5.8 5.9 5.10 5.17 6.3 6.4 6.6 6.8 11.3 12.3 13.4 19.8 26.2 26.3');
put(4, '5.11 5.12 5.13 6.5 7.10');
put(5, '3.9 3.10 3.11 3.12 3.14 3.15 3.23 5.14 17.7 23.2 23.3 23.4 23.5 24.1 24.2 24.3 24.4 24.5 24.6 24.7 27.9');
put(6, '5.15 5.16 5.18 5.19 5.20 5.21 5.22 6.7 6.9 6.10 8.3 8.4 8.5 11.4 12.4 13.3 13.5 13.6 13.7 15.2 15.3 15.4 15.5 19.2 19.3 19.4 19.5 27.2 27.4 27.5 27.6 27.7');
put(7, '5.23 5.27 5.28 6.12 7.3 7.4 7.5 7.6 8.8 11.5 11.6 12.5');
put(8, '5.24 5.25 5.26 6.11 6.13 7.8 7.9 8.9 11.5 12.5');
put(9, '5.32 5.33 6.14 7.11 7.12 7.13 7.14 7.15 7.16 8.10 12.5');
put(10, '5.29 5.30 5.33 6.12 7.7 7.10 7.16 8.2 8.9');
put(11, '4.1 4.2 4.3 4.4 4.5');
put(12, '5.34 7.17 9.2 9.3 9.4 9.5 9.6 10.2 10.3 10.4');
put(13, '5.33 12.6 14.1 14.2 14.3 14.4 14.5 14.6 14.7');
put(14, '5.31 5.44 5.45 6.15 7.2 7.19 8.2 8.12 9.7 10.5 11.2 11.7 12.2 12.6 13.2 15.9');
put(15, '5.35 5.36 5.37 5.38 5.39 5.40 6.16 7.18 8.7 8.11 11.8 12.7');
put(16, '5.46 5.47 5.48 5.49 6.17 17.5 17.8 19.7 27.8 27.12');

const source=await fs.readFile(path.join(root, sourcePath),'utf8');
const lines=source.split('\n');
const heads=[...source.matchAll(/^### (\d+\.\d+)\s+(.+)$/gm)];
const sections=heads.filter(h=>Number(h[1].split('.')[0])>=2).map(h=>{
  const next=heads[heads.indexOf(h)+1];
  return {id:h[1], title:h[2], line:source.slice(0,h.index).split('\n').length, text:source.slice(h.index,next?.index??source.length), stages:assignment.get(h[1])||[]};
});
const missing=sections.filter(s=>!s.stages.length);
if(missing.length)throw new Error(`未分配来源：${missing.map(s=>s.id)}`);
await fs.mkdir(path.join(root,dir,'parts'),{recursive:true});
const common=source.slice(0,source.indexOf('## 2.'))+'\n'+(source.match(/## 28\.[\s\S]*/)?.[0]||'');
await fs.writeFile(path.join(root,dir,'source-rules.md'),common);
for(const phase of phases) {
  const chosen=sections.filter(s=>s.stages.includes(phase.n));
  await fs.writeFile(path.join(root,dir,'parts',`${phase.id}.source.md`),`# ${phase.title}：完整来源节选\n\n> 原文：${sourcePath}；完整节段按原文保留；跨阶段复合功能只展开本阶段部分。\n\n`+chosen.map(s=>`<!-- 原文第${s.line}行 -->\n${s.text}`).join('\n'));
}
await fs.writeFile(path.join(root,dir,'source-manifest.json'),JSON.stringify({sourcePath,sourceBytes:Buffer.byteLength(source),sourceLines:lines.length,sections:sections.map(({text,...s})=>s),phases},null,2)+'\n');
const node=(id,title,fields)=>`## ${id} - ${title}\n\n`+Object.entries(fields).map(([k,v])=>`- ${k}: ${v}`).join('\n')+'\n\n';
let markdown='# LLM Task Graph\n\n> 医生工作顺序是业务关系，不是 Worker 等待依赖；专项与后台支持按需使用。\n\n';
markdown+=node('DOC_ROOT','医生实际使用流程与功能需求',{Completion:'进行中',Problem:'怎样按医生真实使用顺序完整理解原H6DP每项功能的需求、理由与实现？',Approach:'沿注册到研究收尾组织主干；角色差异与特殊需求挂在相应阶段，完整依据原文。',Input:sourcePath,Output:'各阶段功能子树；来源覆盖映射见 docs/doctor-workflow/source-manifest.json。',Metrics:'每个原文功能可定位；每个功能写清问题、思路、权限与证据边界。',CurrentResult:'来源已完整保存；16阶段骨架已建立，具体功能待并行补全和核对。',Notes:'这是独立参考树，不改变原项目树焦点或代码执行脚本。',NextIdea:'并行补全各阶段具体功能并核对原文章节覆盖。'});
for(const p of phases)markdown+=node(p.id,`${String(p.n).padStart(2,'0')} ${p.title}`,{Completion:'未开始',Problem:p.problem,Approach:p.approach,CurrentResult:'仅建立阶段索引，功能子树待补全。'});
markdown+='# GraphState\n\n- Current: DOC_ROOT\n- Next: DOC_ROOT\n- NextPlan:\n\n# Edges\n';
for(let i=0;i<phases.length;i++) {
  const from=i===12?'DOC_S08':i===13?'DOC_S12':i?phases[i-1].id:'DOC_ROOT';
  markdown+=`\n## E_DOC_${i+1} - ${i?'后续工作':'进入业务'}\n- Endpoints: ${from}, ${phases[i].id}\n- Label: ${i===12?'可选专项；不作为后续分析前置条件':i?'业务先后；不代表任务必须串行':'进入医生工作流程'}\n`;
}
await fs.writeFile(path.join(root,dir,'initial-tree.md'),markdown);
const api=async(route,body)=>{const res=await fetch(base+route,body?{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)}:{});const json=await res.json();if(!res.ok)throw new Error(`${route}: ${res.status} ${JSON.stringify(json)}`);return json;};
const registry=await api('/api/trees');
if(!registry.trees.some(t=>t.id===treeId)) {
  const receipt=await api('/api/trees',{id:treeId,title:'医生实际使用流程与功能需求',role:'reference',path:'trees/doctor-workflow.md',description:'从医生真实工作顺序理解原H6DP所有功能、角色差异及实现依据',markdown});
  await fs.writeFile(path.join(root,dir,'creation-receipt.json'),JSON.stringify(receipt,null,2)+'\n');
  console.log(JSON.stringify({created:receipt.tree,bytes:Buffer.byteLength(markdown),sourceSections:sections.length}));
} else console.log('新树已登记，保留现有正文。');

const sharedContract=`目标是医生真实工作顺序的独立树 treeId=doctor-workflow，主树 trees/doctor-workflow.md。主干已建16阶段，不改原task-tree.md或其它任务树。原文完整保存在 ${sourcePath}，公共规则 ${dir}/source-rules.md，章节覆盖 ${dir}/source-manifest.json。各Worker只产出自己的阶段完整子树文件 subtrees/doctor-DOC_Sxx.md 及 ${dir}/parts/DOC_Sxx.coverage.json，不共同改主树；最终检查一次统一关联阶段子树，不让不同分支同时改主树。每个文件含同名DOC_Sxx折叠根，正文按节点→GraphState→Edges，子节点ID统一 DOC_Sxx_描述，不用全局N编号。节点Problem写医生具体困境和实际需求，Approach写为什么需要和实现该需求的业务步骤（不能仅写“查看源码/分析”），Input/Output写业务输入结果，Metrics写实际验收，Notes写原文章节号、角色/范围及证据等级，CurrentResult区分原文已证实、页面入口、源码和待确认，不冒称本次实测。细项按有独立问题和结果拆分，不能将多种题型/导出/权限揉成一个模糊节点。证据原文精确路径和控件说明可放 ${dir}/parts/DOC_Sxx.evidence.md；树中每个功能仍须有足够医生可读的需求和思路，不能只给路径。每个文件不超过12KiB；超量按主题再分子树（subtrees/doctor-DOC_Sxx-主题.md），有真实Folded/SubtreeFile索引和二元边，不能机械截断。coverage.json格式：[{"source":"5.23","nodeIds":["DOC_S07_NEW"],"scope":"本阶段覆盖内容"}]，必须指向实际节点。复合章节跨阶段时只展开分配主题，以其它阶段ID短引用避免重抄。后台管理是支持分支不是医生必经操作；只读监察有配置例外；稽查不改原值；负责人不默认拥有新病例按钮；草稿不进入质控；日志空入口/注释功能不得当现有能力。源文无独立归档证据，不补造。所有模型保持gpt-6.1-sol，无需改配置或重启服务。Worker交付落盘的完整树和映射，简短回写自己的执行节点。最终检查负责核验全部来源功能与细项、权限/证据真实性、ID唯一及父子索引，按正确treeId用task_tree_subtree关联各阶段；可以修复产物。主树保持简短索引不塞叶子；最终保留完整持久化changes回执到 ${dir}/write-receipts.json，生成 ${dir}/verification.md。该参考树不改变scripts/project.json研发执行流程。`;
const jobs=phases.map(p=>({taskId:`doctor-s${String(p.n).padStart(2,'0')}`,nodeId:p.id,title:p.title,dependsOn:[],workEstimate:'一个完整业务阶段，独立需求分析及树产物，避免再拆微任务',writeSet:[`subtrees/doctor-${p.id}*.md`,`${dir}/parts/${p.id}.*`],instruction:`负责第${p.n}阶段“${p.title}”。读 ${dir}/parts/${p.id}.source.md（完整节选）和 source-rules.md，按共享约定创建 subtrees/doctor-${p.id}.md 的完整功能树与 ${dir}/parts/${p.id}.coverage.json。必要细节从完整原文定位，不重复全篇检索。主干父节点=${p.id}；按医生需求解释每个功能，不是按人物目录抄标题。完成后交由最终检查关联doctor-workflow主树，不改共享主树。不要执行原H6DP破坏性按钮，不修改应用业务代码。` }));
const dispatch={reason:'16个医生业务阶段已有边界，各自读分片并写独立子树可同时完成，业务顺序不是Worker依赖。',sharedContract,jobs};
await fs.writeFile(path.join(root,dir,'dispatch.json'),JSON.stringify(dispatch,null,2)+'\n');
if(process.argv.includes('--dispatch')) {
  const existing=await api('/api/codex/runs');
  if(existing.runs?.some(r=>r.treeId===treeId&&['starting','running','stopping'].includes(r.status)))throw new Error('该树已有运行，不重复提交。');
  const receipt=await api('/api/codex/run',{progress:true,treeId,nodeId:'DOC_ROOT',fresh:true,prompt:`请完成这棵独立的医生使用流程树。基础阶段、完整原文和精确分片已经落盘。第一步读 ${dir}/dispatch.json，立即用它的reason、sharedContract、jobs原样调用task_tree_plan_execute并发启动16个阶段（其中nodeId都是已存在的阶段节点），不要重新设计Planner，不先自己包揽正文。Worker完成后最终检查按sharedContract将完整子树接入本树，核对所有来源功能和权限细项并实际落盘；保持原任务及原树不动。用户授权你直接修复本任务产物，不用等待确认。`});
  await fs.writeFile(path.join(root,dir,'run-receipt.json'),JSON.stringify(receipt,null,2)+'\n');
  console.log(JSON.stringify(receipt));
}
