# N6 — 节点内多模型协作

## 本步做什么

节点内配置多个 OpenAI-compatible 模型，并发独立分析当前节点；API key 不进 task-tree；对话按轮持久化；run 前 server 自动 searchRetrieval。

## 子步骤

1. **多模型配置与运行 API** — `/api/model-agents` GET/PUT/run；分模型 ok/error 响应。
2. **对话持久化与自动检索** — GET/PUT/DELETE `/api/model-conversations`；勾选协作时预检索关键词。
3. **推理强度配置的服务版本一致性** — 三类配置和角色覆盖已实现；5505 旧后端加载新界面导致空控件及误保存。现已恢复原托管服务并加载新版，实际页面验证 Worker 8 档、角色覆盖 9 项、三类保存和刷新重开成功。222 个树与说明等文件哈希一致，原会话 4 条消息保留。配置相关 33 项及推理请求定向 10 项通过，另有 3 项扩大回归失败未归入通过范围。详情见 `docs/reasoning-settings.zh.md`。

## 关联

- [step.json](./step.json) · [prompts/01.zh.md](./prompts/01.zh.md) · 子树 [subtrees/N6-subtree.md](../../../subtrees/N6-subtree.md)

## 模型HTML与图片展示

答复中直接显示图片及隔离HTML；27项回归、桌面/窄屏和5932真实页面验证通过。证据：docs/model-output-media-20261115/report.zh.md。

旧“打开文件”入口已修正：HTML和图片进入实际资源页面，源码读取明确使用raw=1。28项回归及真实5505原链接验证通过，样式、外部JS筛选与图片正常，原树和项目文件哈希不变。证据：docs/model-output-media-20261115/file-open-5505.json。
