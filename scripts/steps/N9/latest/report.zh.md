# N9 — 可移植任务树 Kit 打包

## 本步做什么

导出 `llm-task-tree-kit/` 子目录安装包：projectRoot 指向项目根、install 合并 AGENTS 标记块、不覆盖已有 AGENTS；一键更新 17 项目 stub+prompts。

## 子步骤

1. **Kit 同步 build-kit** — `scripts/build-kit.ps1` 从仓库根同步到 kit。
2. **一键更新 17 项目** — stub-refreshed=17, prompts-synced=17, failed=0。

## 关联

- [step.json](./step.json) · [prompts/01.zh.md](./prompts/01.zh.md)

## SSH 远程工作区（2026-10-17）

已部署到 SSH 别名 hyf 的 `/home/hyf/memes`，保留已有代码和指令。真实 Agent 工具已验证远程文件读写、命令、Git 版本查询及读树；断开本地隧道不停止远程后台，重连复用同一后台。5 项自动回归、桌面/手机连接界面与失败恢复、插件打包和 MCP 检查通过。

服务器模型 API 尚未配置，真实模型生成和模型工具循环未验证。详细架构、测量值、参考来源与复验入口见 [SSH 说明](../../../../docs/remote-ssh.zh.md)。


共享IDE程序与空闲更新：本机6个服务和194的3个项目已同版；详细验收见 docs/shared-ide-runtime-20261108/report.zh.md。

## SSH Node 20 故障修复（2026-11-14）

旧代码在认证成功后直接拒绝 Node 20；现在按需下载并校验官方 Node 22，在远端用户私有目录原子安装。单元与集成回归 21/21 通过（约 2.28 秒），包含校验失败、并发安装、指定旧版本路径和转发禁止诊断。

fqd:22222 独立 SSH 服务原来禁止 TCP 转发；仅开启本地转发并限定目标 127.0.0.1，保持密钥登录。通过正式本地 API 完成连接，远端根目录 /data1/hyf/毕设，页面与项目接口均返回 200，连接管理器状态为已连接。系统 Node 仍为 20.20.2，IDE 使用 22.23.5；两次重连任务树哈希相同。共享源码与两个分发副本已同步，本机 5518 已加载新版本。本次没有执行远端模型任务。

证据：[机器回执](outputs/ssh-node22-live.json)。

## 5932 项目服务恢复

退出占端口与重复启动已修复；30项定向回归及真实页面验证通过，树与对话未变。根因、边界和证据见 docs/project-startup-5932-20261115/report.zh.md。
