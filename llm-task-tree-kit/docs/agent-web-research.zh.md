# 执行 Agent 联网研究修复与验证

## 根因

实际业务 IDE 为 5505。其联网配置启用了免 key 的 Open-WebSearch，但服务目录不存在、3210 未监听。旧安装脚本将 npm 发布包当成源码 checkout，安装进 node_modules 后仍找外层 build/index.js，试图编译发布包中没有的 TypeScript 源码。

运行时只暴露了树知识工具中的 web action，没有明确的网页读取、文件下载与论文阅读工具。全局 Codex 规则、Skills、Hook 已加载，但复制配置不会自动获得 Codex 产品内建的联网工具。本地知识库未建立索引也不代表不能通过 HTTP 下载公开论文。

复查发现空白项目默认关闭搜索，隔离工作区可能继承不到原项目的搜索配置。现默认使用共享免 key 服务；已保存的明确禁用设置和自选服务商继续有效。

## 修复边界

- shared kit 锁定安装 open-websearch 2.2.0，发布包直接启动已有 build/index.js。macOS 安装已有 npm ci；Windows setup 同样按 shared kit lockfile 安装。没有每项目克隆或每工具冷启动。
- 搜索 daemon 共用 127.0.0.1:3210，按需启动、留有日志；显式映射系统代理到上游 USE_PROXY/PROXY_URL。浏览器渲染未安装，不假称支持 JS-only 页面。
- 所有普通执行 Worker 和最终检查 Agent 经同一 runtime 获取 web_search、fetch_url、download_file、read_document。JSON planner 原有窄工具集合保持不变；它不负责下载产物。
- web_search 复用真实服务端 search API，无新增 LLM 调用；fetch_url 返回全文与链接，HTML 去掉脚本；read_document 使用现有独立进程 PDF/Word 解析器，所有页面不截断。
- HTTP 下载由主机 curl 执行，保留 TLS 校验、HTTP 错误检测、跳转与代理；只约束网络连接/无数据响应，不设置整个任务时长上限。临时文件在成功校验后原子落盘；默认不覆盖；PDF 校验文件头，返回文件长度及 SHA256。
- 搜索、网页读取、文档读取可进入并发只读波次；下载属于写操作屏障。全局规则和工具 Hook 正常保留，未增加独立检查 Agent。
- 共享 Worker 契约版本更新，避免新 IDE 复用未加载新工具的旧常驻 Worker。

## 回归证据

旧行为红灯：新工具不存在；发布包入口解析缺失；显式启用代理时未传地址。修复后对应测试绿灯。

测试文件：server/agent-web-tools.test.js、server/web-search-config.test.js、server/web-search-http.test.js、server/deepseek-run.test.js。包括完整 HTML 正文与链接、PDF 302、200 HTML 假 PDF、404、取消中断、重复文件、旧文件保留、发布包路径、代理、无配置新项目与显式禁用、只读并发与下载屏障。

源码与安装版还运行 agent-runtime、shared-agent-worker、network-environment、task-tree-agent-tools 相邻回归，验证全局配置/Hook、持久对话、并发隔离和无任务总时限不退化。

最终源码与 shared kit 安装版各 116 项通过、0 失败。部署复测仍成功：搜索 2253 ms、网页 903 ms、下载 1720 ms、全文读取 495 ms；最终文件 /var/folders/q1/fjylgh7x6cx04ljtdp550ls40000gn/T/ide-web-live-PmDSSs/knowledge/attention.pdf。

## 真实业务运行时工具验收

scripts/test-agent-web-live.mjs 使用 shared runtime，以实际业务项目作为工具工作区，但下载到隔离临时目录，不改业务树。2026-10-14 实测：

- web_search：2240 ms，3 个真实链接，搜索引擎失败为空。
- fetch_url：977 ms，arXiv 页面全文 9497 字符，不截断。
- download_file：1666 ms，官方 Attention Is All You Need PDF，2215244 bytes。
- read_document：748 ms，15 页、41617 字符，包含正文与参考文献，不截断。
- 文件 SHA256：bdfaa68d8984f0dc02beaca527b76f207d99b666d31d1da728ee0728182df697。
- 留存文件：/var/folders/q1/fjylgh7x6cx04ljtdp550ls40000gn/T/ide-web-live-6Opd09/knowledge/attention.pdf。

搜索与网页读取并发，这一链的网络和文档处理关键路径约 4.65 秒，不等于模型端到端耗时。

## 模型自主调用验收

scripts/test-agent-web-model.mjs 使用当前配置模型，保留真实全局启动、路由与工具 Hook；这是工具能力冒烟测试，特意不执行业务最终 Stop 验收，也不修改业务树。模型自行调用 web_search 与 download_file，PDF 实际保存，最终 completed：

- 总时间 79779 ms；共享 runtime 24 ms。
- 全局 UserPromptSubmit Hook 21591 ms，项目 Hook 61 ms，并发开始。
- 首轮 glm-5.3 请求 api.yujianwudi.top 连接超时 10539 ms；切换 yujianwudi.top / deepseek-v4.1-flash 连接超时 10522 ms；yujianwudi.net 成功。
- 实际执行工具：web_search 2160 ms、download_file 1870 ms；工具前后 Hook 各约 0–1 ms。
- 两轮模型调用：首轮包含重试合计 47251 ms，第二轮 6619 ms。
- PDF 留存：/var/folders/q1/fjylgh7x6cx04ljtdp550ls40000gn/T/ide-web-model-kbdBWP/attention.pdf。

因此可声称已证明搜索与下载工具及模型调用可行，不能声称网关、全局路由 Hook 已全面提速。glm-5.3 本次未成功连接，不冒称已验证该模型；自动切换后的 DeepSeek 成功。

## 部署及不承诺的事项

5505 业务服务与 5518 源码服务通过空闲检查后的托管启动更新。原失败运行 eeac492b-8dcd-46b2-85de-0f6344fce3bc 及其隔离产物保留，没有重跑、验收或擅自合入。

5518 有旧的已保存禁用配置，默认值不会擅自覆盖它；本次按用户“配置好联网搜索”的要求通过配置 API 明确启用，使用与 5505 相同的 3210 常驻服务，真实搜索成功。

普通公开网页及开放获取 PDF 可用，不代表所有论文都可下载。付费墙、登录、验证码、出版商 403、扫描 PDF 无文字和 JS-only 页面仍应据实际错误说明；不伪造内容或下载成功。语义索引仍需支持 embedding 的配置，与全文直读及下载分别处理。

## 资料

- https://github.com/Aas-ee/open-webSearch
- https://raw.githubusercontent.com/Aas-ee/open-webSearch/main/docs/http-api.md
- https://raw.githubusercontent.com/Aas-ee/open-webSearch/main/README.md （发布包入口、免 key、代理需显式配置）
- https://stackoverflow.com/questions/61438113/fetch-download-file-from-server-nginxphp-fpm （opaque/no-cors 无法读取响应；本方案在主机下载，不用浏览器跨域下载）
