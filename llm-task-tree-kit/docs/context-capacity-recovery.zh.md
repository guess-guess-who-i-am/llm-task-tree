# 上下文容量误中断：定位与修复

用户看到的“当前请求、规则或最新工具结果超过上下文容量”由本地 `createDeepSeekContext.prepare` 抛出，不是模型网关的容量错误。默认64000和UTF-8字节数除以2是保守估算；旧版把全部系统规则、当前请求、图片和最新完整工具组固定，固定部分过大时摘要调用为零，直接中断。合成最新工具报告、大规则和多图都能复现该文案。未找到用户这次45秒运行的原始失败载荷，因此不声称已测出那次具体哪个工具占了多少容量。

## 修复后的职责边界

- 本地估算只引导整理，不冒充真实容量拒绝。不可约规则、当前请求、图片先原样交给模型。
- 普通历史及已完成大工具结果可自动整理，全文分块消费，仅改变模型视图；保留用户原话、规则、最新调用参数、推理和回执ID，不执行任何工具来“重放”历史。
- 多回执同组原子替换；摘要失败或取消不会留下半替换结果。工具-only整理不虚构持久对话覆盖索引。对话原文、已保存文件和树不回滚。
- 真实HTTP/SSE容量拒绝后强制整理并继续；只剩旧摘要也允许进一步压短；相同请求指纹拒绝后不无限发送。流已经产生输出时不自动重播。
- 摘要请求包含前段记忆、源片段、提示及二次JSON转义的预算。无用的膨胀摘要不提交；容量记录只存分项估算与耗时，不存正文或密钥。

## 证据与复验

两项上下文单测和三项执行集成回归先失败：大最新结果尚未摘要便抛原错误；保存文件后不能继续。修复后验证完整消费5000段文本及尾端接口约束、工具配对合法、实际文件只写一次、原对话不变。另覆盖多回执失败原子性、取消、未完成工具组、规则/多图估算不误杀、再次压缩旧摘要、Windows反斜杠转义、真实拒绝与无变化输入停止。相邻长任务、重启和单最终验收回归同时检查。

最终源码145项全部通过，安装版123项全部通过。三份发行运行时与源码修复文件一致，5518部署前确认没有活动任务；定向重启后页面HTTP200且执行流程无漂移。

N3子树和主树索引的实际逐字段旧值→新值见 [保存回执](context-capacity-tree-receipts.zh.md)，焦点与流程顺序未变，精炼检查通过。

测试入口：`server/deepseek-context.test.js`、`server/deepseek-run.test.js`、`server/execution-progress.test.js`、`server/deepseek-dialogue.test.js`、`server/shared-agent-worker.test.js`、`server/single-final-review.test.js`、`server/single-final-review-http.test.js`、`server/review-recheck-regression.test.js`。

真实网关的合成只读大结果验收：`scripts/test-latest-tool-context-recovery.mjs`，产物 `docs/latest-tool-context-recovery-live.json`。只读工具报告是合成数据，不代表用户业务质量或网关长期稳定性；不执行业务节点。

两次当前glm-5.3实测均完成且工具只执行一次、尾端验收标记保留。首次44.511秒，整理29.099秒/5片；发现源分块再分块产生零碎额外请求，并发现工具摘要推测了等待用户的门槛。修正为跨传输边界连续打包和专用工具摘要指令后，第二次32.406秒，整理21.227秒/3片，输入估算29612→7331 token，无新增等待门槛。两次受网关波动影响，只证明真实恢复可用，不是稳定提速对照；首轮完整证据另存 `docs/latest-tool-context-recovery-live.first.json`。

## 不能承诺无限模型窗口

模型的单请求窗口客观有限，任务总长度不必因此受限：用任务树、持久对话和按需交接持续推进。即使官方型号宣布更大窗口，也不能替第三方网关别名断言容量。若真实网关拒绝且固定规则和当前请求仍无法适配，不能谎称无限或成功；要保留成果并清楚说明真实失败来源，而不是盲目重复。

参考：DeepSeek请求定义 https://api-docs.deepseek.com/api/create-chat-completion 明确输入和输出共同受模型窗口约束；实际超窗讨论 https://stackoverflow.com/questions/78602027/badrequesterror-context-length-exceeded-the-8192-token-limit-resulting-in-erro 。
