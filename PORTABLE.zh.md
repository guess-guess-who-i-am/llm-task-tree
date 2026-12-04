# 完整 IDE 搬机包

这一份交付使用 `llm-task-tree-kit/` 的统一源码。完整交付仓库是自动生成的私有快照，包含源码、测试、文档、已有版本记录、专家原包和技能；不是另一套需要分别维护的 IDE。

## 启动

- Mac：双击根目录 `Start-IDE.command`。
- Windows 10/11：双击根目录 `Start-IDE.cmd`。
- Linux：运行 `bash Start-IDE.command`。

启动器自动校验并安装当前平台的 Node.js 22，按锁文件安装 npm 依赖、安装独立 Codex CLI、校验并恢复分卷资料，随后启动统一 Kit。第一次需要联网。终端会显示本机网址。关闭该终端即可停止此次前台服务。

也可以在已经安装 Node.js 22 和 npm 的电脑运行 `node scripts/portable-start.mjs`。`--setup-only` 只安装依赖，`--no-browser` 不自动打开浏览器。

Git 克隆请使用完整快照仓库，而不是只复制其中的 `server.js`。从 GitHub 下载 ZIP 也包含所有分卷；启动器自动恢复，无需手工拼接。超出 GitHub 单文件限制的原文件同样在分卷中，并由清单列出。

Windows 用下面的命令克隆，启用长路径后再检出，保留完整历史目录。先安装 Git；私有仓库需要登录有访问权限的 GitHub 账户。

```sh
git -c core.longpaths=true clone https://github.com/guess-guess-who-i-am/llm-task-tree-complete.git
```

解压整包时使用支持长路径的工具（例如 7-Zip），避免 Windows 默认解压程序遗漏深层文件。启动后无需修改程序源码。

## 数据与配置

不携带 API 密钥、登录令牌、SSH 私钥。已有诊断文本中的凭据在交付副本内脱敏，本机原件不修改。新电脑在 IDE 中配置自己的 API 连接；需要账户登录的服务仍需在新电脑登录。

专家与技能原包保存在 `.portable/profile/resource-packages/` 与 `.portable/skills/`，运行时路径按新位置绑定。个人原始角色正文不改写。原宿主专有工具、Docker、Python 和外部 MCP 服务仍需其对应运行环境，不能把登记的专家数量当作这些服务已全部通过执行测试。

进程锁、PID、端口、缓存和测试临时目录不恢复为正在运行的任务；保留范围及排除原因见 `DELIVERY-MANIFEST.json`。新电脑不会自动重放旧任务。

Mac、Windows、Linux 的程序源码相同，npm 依赖按实际平台安装。验证结果见 `docs/portable-delivery/verification.json`，未实际验证的平台不会标记为通过。
