# 多方向联网研究：能力、根因和实测边界

## 结论

已补齐单次批量搜索工具、主机并发池、URL 去重、方向及引擎来源、请求合并、一分钟短缓存、异常结果证据和计时。执行 Worker 与最终检查 Agent 共用 runtime，因此无需每个方向再启动 Agent 或模型回合。JSON planner 的窄工具集不变。

没有达到或承诺“任何任务都能在一两秒内检索并读完100篇相关文档”。免 key 抓取引擎有空结果和查询偏移；网络候选的语义质量、正文可达性和端到端模型等待必须分开测。

## 实际调用链与第一处偏差

Agent 调用 web_search_batch → 共享常驻 Worker → task_tree_knowledge 的 web_batch → 项目 HTTP /api/web-search/batch → searchWebBatch → searchWeb → 共享 Open-WebSearch daemon 3210 → 上游引擎。批量接口不调用 LLM；默认100并发，可配置，不是任务总时长或工具轮数限制。

旧单条调用已经能重叠，但没有多方向聚合契约和可靠来源记录。10方向基线用了2290毫秒，150原始条、142独立URL。这是混合研究方向，不是142篇已验证相关文档。Bing 针对 LLMCompiler 返回抖音、鼠标、邮箱等网页；直接取其原始 HTTP 页面仍错，排除了 IDE 文本渲染、结果排序或解析器独自造成的问题。请求URL和页面标题保留原关键词，所以不能简单断言是URL参数漏传。搜索引擎/HTTP获取链路为何返回错误正文，当前证据不能区分区域策略、代理缓存或上游异常。

DuckDuckGo 单独查询能命中正确 arXiv、ICML、GitHub。但连续实验也曾全部为空；Open-WebSearch 返回 status=ok 且无 partialFailures，不能将HTTP成功视为搜索覆盖成功。新结果同时给出 nonemptyQueries、empty_results 和各方向情况，空结果不缓存。

原服务把总条数平均分给引擎；坏引擎占掉正常引擎额度。现对每个显式配置引擎独立并发请求完整额度，再去重；默认只请求本次能正常命中的 DuckDuckGo，用户显式引擎配置不被覆盖。保留 engine 和引擎耗时，不把 partialFailures 拼接进每条摘要。

## 本轮落地的机制

- 查询一次打包。池内有空位就启动下一条，没有每20条等待最慢请求的整波屏障；默认100，可调高。未改未知 Hook 的安全串行规则。
- 同批相同查询合并一次网络请求；不同方向标签仍保留。相同配置、查询、额度的在途请求也在项目服务中合并。
- URL 去重只去片段和明确跟踪参数，保留有意义的查询参数。不把所有同域网页合成一篇，也不把同论文的不同网页假称独立论文。
- RRF 使用各查询的排名融合；重复查询不重复投票。每个命中的原摘要和查询归属可追溯。排名不是语义验收，也不是可信性评分。
- 显式 site:约束不满足的结果排除并保留原始证据。对英语多关键词查询，Bing整组完全缺少词证据时标记 engine_query_drift，原文进入 rejected。此窄启发式针对已复现故障，不等于通用相关性分类器；中文和改述结果仍由研究者判断。
- 缓存键包含服务商、端点、配置身份、引擎和查询的哈希；不输出配置或密钥。缓存60秒、最多256条，仅本项目进程内，重启不持久；失败、空结果、有警告不缓存。refresh 可以绕过缓存。没有宣称跨项目全局或持久缓存。
- 批量输出只存一份主候选清单；方向明细给 resultUrls，匹配方向保留全部不同摘要，减少重复上下文。正文没有字符截断。搜索结果 topK 是数量契约，不是正文截断。
- parallel-web-research 按需技能包含一次批量调用例子；安装在全局 Codex skills 和 IDE runtime skills。工具在 skills_list 可检索。不加每页面摘要 LLM、不加独立检查 Agent，不把整个研究技能塞进常驻 Hook。

## 搜索与正文实验

scripts/benchmark-web-batch.mjs 使用15个围绕并行研究工具、检索和网络问题的方向。原始响应保存在 batch-live.json、batch-final.json、batch-quality-final.json；各实验阶段代码不同，不混成一个严格同版本统计。

在初版混合引擎下：并发4622毫秒、225原始条、218候选；串行31318毫秒、177原始条、170候选；第二次并发2709毫秒。查询集相同，但引擎输出数量不稳定且含坏结果，不能据此宣称等质量6.8倍加速。

在新聚合接口及默认DuckDuckGo下：并发3952毫秒、225候选，约3625毫秒累计到100个候选；后续串行29613毫秒及并发1854毫秒都返回空，明确保留负结果。快速空结果不算提速成功。质量修复后的最终单批4381毫秒，219候选，约3312毫秒累计100候选；缓存复用27毫秒。缓存数字不算新的实时网络检索能力。

人工查看最终批次前一版15方向每方向前三条，论文/仓库方向确有原论文与源码命中；“query drift”方向却出现同名SEO网站。没有盲评或标注全部候选，故不报告精确率，更不把219候选写成219篇相关文档。真实语义覆盖仍需针对具体业务问题检验。

12个已知公开页面和代码文件并发获取：1736毫秒，12/12 HTTP获取成功，原文全部保存。包括两篇论文HTML全文、四个论文摘要页、文档和仓库源文件；不能写成12篇完整论文。见 fulltext-live.json 和 fulltext/。

100个搜索候选URL同时获取：8992毫秒，84个网页文本完整落盘，6个识别为PDF，10个HTTP失败（429、403、404、405）。再用正确的download_file/read_document工具并发下载及读取6个PDF，2267毫秒全部成功。因此90个URL内容实际获取成功，两段执行时间之和11259毫秒，中间人工分析间隔不计入；这是抓取实验，不是100篇全部相关且互相独立的论文。没有以标题识别出验证页，但未全面人工审核正文，不能保证每份文本都含目标正文。结果见hundred-pages-live.json、hundred-documents-live.json；所有成功原文在hundred-pages/保存。

## 模型与 Hook 不要混入工具性能

shared runtime 实际调用两个方向，2305毫秒，10个候选，目标论文命中，技能可检索。见 runtime-live.json。

真实模型自主选择 web_search_batch，一次工具调用、两方向、6候选；工具2332毫秒，pre Hook1毫秒，post Hook3毫秒。全部54,196毫秒：全局 UserPromptSubmit 15,139毫秒，首轮两个网关连接超时合计21,071毫秒，再经第三网关成功；最终答复另一次模型调用。运行保留全局启动、路由、工具Hook，仅跳过业务最终Stop，因为它是隔离工具测试，不是业务任务验收。GLM本轮未连通，成功调用来自自动备用DeepSeek，不冒称GLM验证成功。见 model-live.json。

因而“工具约两秒”和“点击按钮两秒交付研究”不同。全局路由和模型连接是另一个性能问题，本轮没有擅自删除规则或修改用户指定模型来掩盖它。

## 研究依据：确认级别和借鉴边界

已核对一级来源并保存 sources/。如下五项有对应CCF-A会议论文来源：

1. An LLM Compiler for Parallel Function Calling，ICML 2024。PMLR正式页面及论文全文、task_fetching_unit.py均已获取。独立调用应同时启动，只对真实依赖等待。本方案借用单次列出调用、主机执行，不复制其额外Planner/Joiner模型回合。论文最高3.7倍等数字是其任务上的结果，不是本IDE指标。https://proceedings.mlr.press/v235/kim24y.html
2. Reciprocal rank fusion outperforms Condorcet and individual rank learning methods，SIGIR 2009。Google研究页面确认会议与DOI，作者PDF公开可取。借用跨查询排名融合；不假设RRF能去除虚假或不相关结果。https://research.google/pubs/reciprocal-rank-fusion-outperforms-condorcet-and-individual-rank-learning-methods/
3. Generation-Augmented Retrieval for Open-Domain Question Answering，ACL 2021。多种查询上下文及融合有益；这里借用不同问题角度，而不强行新增生成模型调用。https://aclanthology.org/2021.acl-long.316/
4. Precise Zero-Shot Dense Retrieval without Relevance Labels（HyDE），ACL 2023。假想文档后用真实库检索；依赖编码器和语料库，不是免key网页引擎加速器。本轮未实现HyDE或声称其质量收益。https://aclanthology.org/2023.acl-long.99/
5. WebThinker，NeurIPS 2025主会，正式proceedings已核对。按知识缺口交替查阅和推进，不是每次强制百篇，也不是通过提示词获得训练后的策略。本轮借用按缺口补查，不复制训练。https://proceedings.neurips.cc/paper_files/paper/2025/hash/ae03bdef276132fae089692445725635-Abstract-Conference.html

其他有用来源单独标级别：Query2doc（EMNLP2023，不混称CCF-A）；W&D: Scaling Parallel Tool Calling for Efficient Deep Research Agents（2026 arXiv预印本，验证其全文但未验证A会录用），强调单Agent调用宽度而非复杂多Agent层级；Nature2026 Paper2Agent强调把文献和源码变成真实可测试工具，不支持“百篇两秒”的性能承诺；Nature旗下Eye短文讨论系统综述质量，不能当Nature主刊或加速算法；Characterizing Deep Research的2025 NeurIPS网页为workshop poster，不是主会论文。未将仅搜索到的标题当完整复现。

## GitHub 实现：实际看过什么

2026-10-14公开API观察：SearXNG约3.84万star、GPT Researcher约3.01万、LangChain open_deep_research约1.27万、Firecrawl约19.13万；数字是观察值，star不证明质量。LLMCompiler约1896、Open-WebSearch约1857，不能混称高star规模相同。

- LangChain utils.py的tavily_search_async以asyncio.gather并发所有查询；tavily_search按URL去重，然后可额外并发摘要模型。本IDE借查询并发与URL去重，未照搬每页摘要模型，避免新增费用和回合。https://github.com/langchain-ai/open_deep_research
- GPT Researcher skills/researcher.py以asyncio.gather处理子查询，visited_urls避免重复下载；query_processing.py另外调用战略模型生成查询。这里已有执行Agent能一次形成方向，不再加一个战略请求。https://github.com/assafelovic/gpt-researcher
- SearXNG search/__init__.py给每引擎独立线程并设置网络超时；online.py记录网络失败。适合引擎隔离和共享服务。本轮沿用现有daemon，不安装一个未配置好的新搜索服务，也不宣称已拥有SearXNG全能力。https://github.com/searxng/searxng
- Firecrawl v2/batch-scrape.ts通过maxConcurrency和持久队列分发抓取。适合长批次抓取与进度，不能保证任意网站秒级。本轮未引入其队列/付费依赖。https://github.com/firecrawl/firecrawl
- Open-WebSearch searchService.js本身Promise.all，但按引擎均分limit、空结果未列失败、最后等全部完成。Bing request路径取cn.bing.com。保留现依赖，适配层增加独立额度及结果质量记录，不改node_modules。https://github.com/Aas-ee/open-webSearch

StackOverflow 40639432的高票解法体现“并发池”和Promise.all的区别：不是先启动无限请求再用Promise.all限速，而是空槽再取下一个。本IDE实现可配置池，没有把100写成不可增加的最大值。https://stackoverflow.com/questions/40639432

## 验证与剩余工作

源码与安装版各124项相邻回归通过，包括并发开始、重复查询合并、URL参数保留、site越界、Bing漂移、缓存失效/身份隔离/空失败不缓存、取消、工具桥接、HTTP配置、Hook、上下文与网关恢复。新研究技能通过skill-creator校验。三处分发runtime同步，5505与5518通过空闲检测更新；原业务树没有被执行、下载或验收。

仍需稳定的搜索后端才能给严格延迟/质量目标：当前接口已支持用户自配Tavily、Brave、Exa或SearXNG，但本轮没有这些服务的可用授权凭证，不能假装已验证。免key引擎空结果的恢复应只补失败方向，不能永远重复查询造成限流；要以实际错误/不足为依据。没有做百篇相关性人工标注和同题多次配对实验，不能宣布质量与原能力等价或“彻底无问题”。
