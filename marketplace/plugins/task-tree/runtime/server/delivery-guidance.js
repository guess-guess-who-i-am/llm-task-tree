export const SERVICE_RECOVERY_GUIDANCE='后台服务采集在跑不等于处理恢复。自身模型输出缺字段、输出合同不匹配及重试调度缺陷属于可修的软件问题，不能当作外部条件。已有明确下次重试时间的退避等待也不是外部缺项：核对当前配置、失败所属配置、唯一写入者和队列状态，修复后继续低频观察自然批次提交及用户入口读回，不清空队列或强清退避，不重复付费重跑。用户明确关闭自动处理时保留其选择；重启或测试通过不能替代新批次完成证据。';
export const BLOCKER_GUIDANCE='缺少输入、工具或运行条件时先自己补齐：查当前目录、来源项目、已有成果和已授权来源；缺依赖就用现有环境或装好，缺公开信息就检索，兄弟分支负责的输入就发消息推动。能独立完成的部分先做，只有确实要消费尚未产生的成果才等待。遇到困难先判断是否影响用户核心目标；非关键或能安全绕过的问题，说明后继续。真正阻碍按已知根因调查，复用已有成果，不重复失败路线；仍有可行办法就继续。没有固定操作次数要求，不为凑次数搜索、复盘或填表；缺少决定性外部信息时检索。已证实必须由外部补充的真实输入，不伪造替代，也不重复无关操作。确实不能继续时，如实说明缺什么、实际尝试及结果、保留的成果和恢复条件。证据要真实，不伪造、不降低核心要求、不绕过授权。用户停止立即生效。'+SERVICE_RECOVERY_GUIDANCE;
export const RECOVERY_SKILL_NAME='evidence-driven-recovery';
export const RECOVERY_SPLIT_GUIDANCE=`受阻且存在竞争假设时，可并行核验机制不同的路线，优先探索5路但不凑数。每路说明实际依据、不同预测和最小区分实验，换命令外观不算新方法；按需读取内置技能${RECOVERY_SKILL_NAME}及已登记的相关专家。共享已有证据，各路独立交证据，同计划安排消费证据并修复原目标的后继，调查完成不等于交付。`;

// Advice is request-local. The portable method is a lazily read bundled Skill,
// not another reflection turn or the entire external expert catalogue.
export function parallelRecoveryGuidance(toolNames,{repeated=false,completionReview=false}={}){
 if(!repeated||completionReview)return '';
 const split=[...toolNames].find(name=>['task_tree_split_work','task_tree_plan_execute'].includes(name));
 const skill=toolNames.includes('skills_read')?`仍不清楚怎么换路线时，用skills_read读取内置${RECOVERY_SKILL_NAME}；已读且仍在上下文就复用。`:'';
 if(!split&&!skill)return '';
 return `\n【受阻方法选择】原因已明确且能直接修好，直接修；否则从真实失败证据提出机制不同的竞争假设，各写依据、不同预测、证伪条件和最小区分实验，换命令或改参数不算新方法。${skill}${split?`可独立核验的路线当前轮用${split}并行探索，优先5路；不足5个真实方向不凑数。sharedContract复用原目标、已有失败证据及已否定路线；各路交独立证据路径，不同时改正式入口或共享外部状态。分工成功会结束父会话，同计划必须安排后继修复：inputPaths消费实际证据，dependsOn列需要的探索taskId，选择有依据的路线修改原成果并验证原目标。调查不等于交付，不把修复留给已结束的父会话。`:''}沿用正常执行轮次，不另开反思回合；已有探索先复用，真实外部输入不伪造。`;
}
