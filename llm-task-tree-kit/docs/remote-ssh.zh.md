# SSH 远程工作区

本地浏览器通过 OpenSSH 隧道访问服务器上的 IDE 后端。树、资料、Git 工作区、Agent、Hook、文件读写和命令全部属于远程主机；本地只负责连接管理和显示。断开隧道不停止远程任务。

## 使用

打开顶栏「项目 → SSH 远程工作区」（或「更多 → SSH 远程」），选择已有连接或输入 SSH 别名（推荐复用 `~/.ssh/config`）、服务器项目绝对路径，点击「连接并打开」。首次连接上传独立的运行时并安装 npm 依赖，后续复用内容版本相同的运行时。不会上传本地项目代码、对话、密钥或 API 配置，不会覆盖远程项目的已有代码。远程缺少树时初始化树；已有树保留。

远程需要 Linux/macOS、Node.js 22 或更新版本、npm、Git、tar。Node 可配置绝对路径；默认优先 `$HOME/.local/bin/node`，然后使用 PATH。SSH 登录使用本机 OpenSSH 的密钥、代理、跳板和 known_hosts。先在终端完成一次 SSH 登录，确认主机指纹；界面不会存储密码或自动接受未知指纹。首次依赖安装优先复用服务器 npm 缓存；仅网络失败时自动尝试 npmmirror 备用源，保留锁文件完整性校验。

模型 API 在远程界面的「API 配置」中配置；全局 skills、Hook 使用服务器上当前账号的配置。远程页面会标注主机和目录，提供「返回本地」。远程项目菜单切换也通过本地连接管理器建立对应隧道，而不是错误地打开本机同名路径。

## HTTP 契约（本地连接管理器）

- `GET /api/remote-ssh`：`{ profiles, aliases }`；profiles 包含 id、name、host、user、port、identityFile、projectRoot、nodePath、globalEnvFile 和最近的连接信息。没有密码或私钥内容。
- `POST /api/remote-ssh/save`：保存上述配置字段；host 可为 SSH 别名，port/user 不填时使用 SSH 配置。返回 `{ profile }`。
- `POST /api/remote-ssh/connect`：同样的配置或 `{ id }`，可覆盖 projectRoot；返回 HTTP 202 `{ job }`。同配置正在连接时复用 job，不重复部署。
- `GET /api/remote-ssh/jobs/:id`：`{ job }`，status 为 running/completed/failed，stage/message 表示当前阶段，完成时 job 包含 url、root、hostname、reused、runtimeRevision。失败时 error 解释认证、依赖、启动或隧道问题。
- `POST /api/remote-ssh/disconnect`：`{ id }`；只关闭本连接的本地 SSH 隧道，远程服务和任务保留。
- `GET /api/project` 新增 `executionHost: { mode, hostname, platform }`，mode 为 local/ssh；root 始终是实际执行端的项目目录。

配置持久化在本地 `~/LLMTaskTree/remote-ssh.json`。运行时按内容摘要部署在远程 `~/.local/share/task-tree-remote/runtimes/<digest>`；服务记录和日志位于远程 `~/.local/share/task-tree-remote/projects/<digest>`。OpenSSH ControlMaster 复用连接，ServerAlive 检测断线，ExitOnForwardFailure 防止把端口占用误报成成功。打开前读取远程 `/api/project` 核对项目目录及运行主机。重新连接会重建隧道并复用远程后端。

同一项目的启动使用服务器上的排他锁，避免多个客户端创建两个写入同一目录的后台。重连复用仍在工作的后台，即使本机运行时版本已更新；不会为了升级中断远程任务。需要升级远程后台时，应等运行中的任务完成再停止旧后台后重连。安装前备份已有项目指令和 IDE 入口配置，已有树注册不清理。

## 参考与适用范围

- [Zed remote development](https://github.com/zed-industries/zed/blob/main/docs/src/remote-development.md)：本地 UI + SSH 启动的远程 headless server；我们的 Web UI 可直接经隧道访问整个后端。
- [Zed SSH transport 源码](https://github.com/zed-industries/zed/blob/main/crates/remote/src/transport/ssh.rs)：复用 OpenSSH 和 ControlMaster，保留用户 SSH 配置。
- [code-server SSH 指南](https://github.com/coder/code-server/blob/main/docs/guide.md#port-forwarding-via-ssh)：loopback 监听、SSH 本地转发、ServerAliveInterval、ExitOnForwardFailure。
- [Stack Overflow：SSH 隧道的 localhost 指向](https://stackoverflow.com/a/16838293)：转发目标的 localhost 属于远程主机。
- [Stack Overflow：ControlMaster 复用](https://stackoverflow.com/questions/22411932/setup-and-use-ssh-controlmaster-session-in-a-shell-script)：避免每个操作重连认证；主连接与子会话分离。

2026-10-17 GitHub API 查询：code-server 79,639 stars，Zed 91,848 stars。star 数仅用于识别成熟参考，不代表本 IDE 的性能或可用性证据。采用其架构机制，并未复制它们的源代码。

## 实机验证（2026-10-17）

已连接本机 SSH 别名 `hyf` 指向的 194 服务器，项目为 `/home/hyf/memes`。`/api/project` 与 Agent 的 `pwd`、`hostname` 均确认实际执行主机是 `yyd-SYS-7049GP-TRT`，不是 Mac。通过实际 Agent 工具完成临时文件写入、读取、Git 版本查询，以及任务树焦点/内容读取；临时文件已清理。此次工具初始化耗时 105 ms，发现服务器上的 42 个 Skill 和 1 个 Hook 配置来源；这只证明发现配置，不代表所有 Hook 都已执行验证，也不等于复制了 Mac 的全局配置。

首次实际部署遇到官方 npm 下载超时；已添加仅网络错误时的备用源重试。后续一次部署成功用时约 52 秒，依赖安装命中缓存，用时约 24 秒。断开本地隧道后，服务器 API 仍可访问；重连用时 15.2 秒，并复用原 PID/端口。重连这次包含更新运行时的准备与部署；随后由本地 IDE HTTP 入口再连，相同运行时复用用时约 2.7 秒。这些不是模型响应耗时，也不保证其他网络条件下相同。

自动回归：SSH 管理/归档/排他启动/保留已有树/网络备用源 5 项通过；桌面、手机连接界面及失败恢复测试通过；插件打包与真实 MCP 启动检查通过。实机复验可运行 `node scripts/test-remote-ssh-live.mjs <当前隧道URL>`，会短暂断开该连接并重连，远程后台继续运行。

真实浏览器验证通过：本机项目菜单选择已保存连接 → 打开服务器上的树 → 项目菜单返回本机连接管理器；检查实际项目目录、远程主机标识、树选择项，并确认没有浏览器脚本错误。复验脚本为 `scripts/test-remote-ssh-live-ui.mjs`，截图保存在 `artifacts/remote-ssh-live.png`。

服务器尚未配置本 IDE 的模型 API；本次没有测试真实模型生成、自动改代码或远程模型工具循环。请在远程页面配置 API 后使用节点执行。SSH、文件和命令工具成功不能替代这一步的验证。
