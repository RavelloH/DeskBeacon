# (( · )) DeskBeacon

让 AI 连接并使用你的电脑。

DeskBeacon 是一个开源、自托管的远程设备 MCP 服务。连接后，你可以在 ChatGPT、Claude、Codex 等支持 MCP 的 AI 客户端中，让 AI 在已授权的设备上执行操作。

## 可以做什么

- **执行命令**：运行脚本、构建项目、启动或停止后台任务。
- **处理文件**：查看、搜索、编辑文件，压缩或解压。
- **传输文件**：在 AI 客户端与设备之间传输文件。
- **查看设备状态**：检查进程、网络、运行状况，并在受支持的平台上截图。
- **操作桌面**：在支持的图形系统上读取应用与控件树、查找元素、语义点击、编辑输入框及管理窗口。
- **管理多台设备**：通过一个服务器连接多台电脑，分别为它们命名。

## 快速开始

### 1. 部署服务器

准备 Cloudflare 和 GitHub 账号，点击：

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https%3A%2F%2Fgithub.com%2FRavelloH%2FDeskBeacon)

按照页面提示复制仓库、选择 Cloudflare 账号，并设置自己的授权密码 `MCP_AUTH_SECRET`。

如果需要填写构建设置，请使用：

| 设置 | 值 |
| --- | --- |
| 根目录 | `/` |
| 构建命令 | `pnpm build` |
| 部署命令 | `pnpm deploy` |
| `NODE_VERSION` | `24` |
| `PNPM_VERSION` | `11.1.3` |

部署后记下服务器地址，例如 `https://deskbeacon.your-account.workers.dev`。

也可以在自己的电脑上手动部署：

```bash
git clone https://github.com/RavelloH/DeskBeacon.git
cd DeskBeacon
pnpm install --frozen-lockfile
pnpm build
pnpm --filter @deskbeacon/server exec wrangler login
pnpm deploy
```

### 2. 连接电脑

安装 [Node.js 24 或更新版本](https://nodejs.org/)，然后运行：

```bash
npm install -g deskbeacon
deskbeacon
```

首次启动时填入自己的服务器地址，并按提示在浏览器中使用授权密码完成配对。连接其他电脑时，重复相同的步骤。

你也可以使用 `npx deskbeacon`，无需全局安装。

如果电脑没有浏览器（如 SSH 终端或 VPS），在该设备上运行：

```bash
deskbeacon setup --device --url https://你的服务器地址
```

然后在手机或其他电脑上打开终端显示的地址，输入验证码并确认授权。

### 3. 连接 AI 客户端

在支持远程 MCP 的 AI 客户端中添加：

```text
https://deskbeacon.your-account.workers.dev/mcp
```

按提示授权后，就可以让 AI 查看已连接的设备或执行操作。如果连接了多台电脑，请在请求中明确指定目标设备。

### 4. 查找和调用工具

在 AI 客户端刷新 DeskBeacon 的工具列表。让 AI 先用 `device` 的 `list` 动作找到设备，再按需查询 `help`。例如，查询 `help({"tool":"fs","action":"read"})` 可查看文件读取的字段、限制和示例。

直接调用 MCP 工具时，在顶层填写 `action` 和目标 `deviceId`，将动作参数放入 `args`。以下用 `fs` 读取一个文件。

```json
{"deviceId":"<设备 ID>","action":"read","args":{"path":"notes.txt","maxLines":50}}
```

已有脚本可在同一个 `/mcp` 地址继续使用旧工具名和参数。MCP 客户端刷新后会显示功能域工具。

### 5. 配置远程文件交换（可选）

小文件可继续使用 `transfer`。如需交换较大的文件，在 Cloudflare R2 创建私有 bucket，再为该 bucket 创建仅有对象读写权限的 R2 API token。在部署 DeskBeacon 的 Worker 中添加下列配置。

| Worker 配置 | 填写内容 |
| --- | --- |
| `R2_REMOTE_ACCOUNT_ID` | R2 所在的 Cloudflare 账号 ID |
| `R2_REMOTE_BUCKET` | 私有 bucket 名称 |
| `R2_REMOTE_ACCESS_KEY_ID` | R2 S3 Access Key ID |
| `R2_REMOTE_SECRET_ACCESS_KEY` | R2 S3 Secret Access Key，设为 Worker secret |

刷新 MCP 工具后，用 `help({"tool":"remote_transfer"})` 查看可用动作。可按以下流程交换文件。

1. 用 `create` 提交文件名、准确大小和用途说明。可以提供源文件的 SHA-256。
2. 用签发的 PUT 地址直传 R2，发送签发响应要求的请求头。大文件可用 Multipart，先用 `upload_urls` 领取分片地址，再用 `complete` 的 `upload` 阶段确认上传。
3. 下载到已连接的设备时，用 `download` 的 `mode: "device"`，在 `args` 内指定 `transferId`、`deviceId` 和设备上的绝对路径 `targetPath`。调用返回 `downloadId`，设备在后台下载、校验并保存。默认拒绝覆盖已有文件。需要覆盖时显式传入 `overwrite: true`。
4. 用 `status` 和两个 ID 查询进度、速度及预计剩余秒数。速度或估时尚不可用时返回 `null`。用 `cancel` 停止任务，也可以在设备的终端界面选择对应的后台下载后按 `X`。
5. 由 AI 客户端自行接收时，用 `mode: "url"` 获取临时 GET 地址。下载到临时路径，校验后保存，再用 `complete` 的 `download` 阶段报告实际接收结果。

默认在确认下载成功后清理远端对象。设备下载会自动确认，取消或校验失败后可重新下载。如果要分发给多个设备，创建时选择 `retain`，用完后调用 `delete`。

对象默认保留 24 小时，最长 7 天。单个链接默认最多 1 小时，可在对象有效期内续签。启用 bucket 生命周期规则兜底清理过期对象和未完成分片，并确保规则期限覆盖所配置的对象保留期。关闭交换配置前，请先清理现有传输并确认分片和对象均已回收。

临时链接相当于短期凭证。AI 客户端的工具历史可能包含链接。通过设备执行上传或下载命令时，将链接放在命令的环境变量里，避免回显链接。下载确认来自实际接收方，文件内容需在接收端校验。

## 常用命令

| 命令 | 用途 |
| --- | --- |
| `deskbeacon` | 打开终端界面并连接设备 |
| `deskbeacon setup --url <服务器地址>` | 更换服务器或重新配对 |
| `deskbeacon status` | 查看连接状态 |
| `deskbeacon config name "我的电脑"` | 修改设备名称 |
| `deskbeacon service start` | 在后台运行 |
| `deskbeacon service stop` | 停止后台服务 |
| `deskbeacon service restart` | 重启后台服务 |
| `deskbeacon config proxy-auto true` | 自动发现系统代理 |
| `deskbeacon config proxy-url http://127.0.0.1:7890` | 手动指定代理 |
| `deskbeacon config proxy-url null` | 清除手动代理 |
| `deskbeacon doctor [--json]` | 检查运行环境，可输出 JSON |
| `deskbeacon service logs` | 查看客户端日志 |
| `deskbeacon help` | 查看完整帮助 |

后台服务不会自动设置开机启动。需要 AI 随时连接设备时，请确保设备已开机、联网且 DeskBeacon 正在运行。

## 终端界面

| 按键 | 操作 |
| --- | --- |
| `↑` / `↓` | 选择记录 |
| `Tab` | 切换活动、详情和后台任务 |
| `s` | 搜索活动 |
| `i` / `o` | 查看完整输入 / 输出 |
| `/` | 打开命令面板 |
| `x` | 停止选中的任务 |
| `?` | 查看快捷键 |
| `q` | 退出界面 |

## 桌面控制

DeskBeacon 默认安装桌面自动化依赖。使用 `desktop` 观察界面和截图，使用 `desktop_control` 操作窗口和控件。桌面功能会在调用时检查平台和权限。

桌面控制支持 Windows、macOS 及满足原生运行条件的 Linux 图形会话；不支持的系统（如 Android / Termux）会返回明确错误，不影响文件、命令或网络工具。普通截图仍使用 DeskBeacon 原有实现。

默认采用非侵入式 Headless 控件操作。真实键鼠或需要切换焦点的操作必须显式请求 Headed，并经设备端权限策略允许；不会自动从 Headless 回退到 Headed。不同 Agent 的操作记录继续出现在原有活动历史与详情界面，输入文本和截图不会被完整保存在普通操作日志中。

桌面策略由设备使用者在本机管理，不允许远程 Agent 修改。默认 `desktop-mode=headed_allowed`、`desktop-cursor=true`，可以通过现有 TUI 的 `/config` 或 CLI 修改：

```bash
deskbeacon config desktop-mode observe_only
deskbeacon config desktop-mode headless_only
deskbeacon config desktop-mode headed_allowed
deskbeacon config desktop-cursor true
deskbeacon config desktop-cursor false
```

`observe_only` 只允许观察界面。`headless_only` 允许语义控件操作。`headed_allowed` 额外允许 Agent 显式请求真实键鼠输入。调用 `desktop_control` 的 `app` 动作时，在 `args` 中提供 `action: "launch"`，可用 `launchArgs` 传入文档路径。`launchState` 分别报告进程启动、窗口出现和前台焦点。Ref 绑定到当前 Agent 授权和会话。多 Agent Cursor Overlay 默认在实际桌面调用时按需显示，可通过本机设置关闭。截图和无障碍快照可能包含敏感内容，请仅将设备授权给可信的 Agent。

## 浏览器控制

Agent 默认可通过 `browser` 操作已授权的设备。Windows x64 支持 Edge 和 Chrome。Linux x64 支持使用非 root 用户运行的独立无界面浏览器，需要为 DeskBeacon 运行时委派 cgroup v2 并安装相应浏览器。运行 `deskbeacon doctor` 检查本机依赖。Agent 可用 `browser` 的 `status` 查询设备支持的浏览器模式，用 `help` 查询每个动作的参数。

- **使用独立浏览器**。调用 `launch`。Windows 可选 `mode: "headless"` 或 `mode: "headed"`。Linux 使用 `mode: "headless"`，安装 Chromium 时可选择 `channel: "chromium"`。默认使用临时资料。设置 `profile: "persistent"` 会为当前 Agent 授权保留专用资料，关闭浏览器再用相同渠道和资料模式启动时会复用登录态。
- **连接正在使用的浏览器资料**。在目标资料中安装 [Playwright 官方扩展](https://chromewebstore.google.com/detail/playwright-extension/mmlmfjhmonkocbjadbfplnigmagldckm)，打开要共享的网站，再调用 `attach`。`channel` 可选 `msedge` 或 `chrome`，`profileDirectory` 默认是 `Default`。在扩展授权页选中要共享的标签或标签组，再点 **Allow**。一个连接可连续操作获批标签和 Agent 在其中新开的标签。人工附加重新连接时需要再次批准。共享资料沿用其中的账号状态，只应将它交给可信 Agent。

### 受信自动重连（Windows）

1. 让准备授权的 Agent 调用 `browser` 的 `status`，取得该设备上的 `trustSubject`。
2. 在目标浏览器资料的 Playwright 扩展管理页复制令牌。在设备本机运行 `deskbeacon browser trust set <trustSubject> msedge Default`，按提示粘贴令牌。令牌由当前 Windows 用户加密保存。Chrome 使用 `chrome`，其他资料可传入其目录名，例如 `"Profile 1"`。
3. 保持浏览器运行。Agent 以相同的渠道和资料目录调用 `attach`，在 `args` 中指定 `approval: "trusted"`。后续连接会在该资料内从新标签开始并复用登录态。

用 `deskbeacon browser trust revoke <trustSubject> msedge Default` 撤销该 Agent 对该资料的本机信任。撤销会结束对应的受信连接。

`headed` 和 `attach` 需要设备端策略为 `headed_allowed`，并且 DeskBeacon 正在 Windows 交互会话中运行。每次页面操作都使用当前授权下的 `sessionId` 和 `tabId`。用 `snapshot` 获取当前页面的元素引用，然后用 `interact` 操作。导航、切换标签或页面变化后，先刷新快照再使用引用。

使用 `detach` 断开扩展连接并保留原有浏览器标签，使用 `close` 关闭独立浏览器。设备端可用原有活动界面停止在途操作。若调用超时或中断，先确认页面状态，再决定是否重试已经提交的操作。

在独立无界面会话的单个网页标签中，可用 `files` 的 `upload` 动作选择设备上的一个文件。先用 `snapshot` 找到文件输入控件，再提供它的 `ref` 和绝对路径。触发网页下载后，用 `list_downloads` 查找已完成的文件，再用 `save_download` 将选中的文件保存到指定路径。单文件上限为 32 MiB。关闭会话会清理暂存文件。

## 更新与排查

```bash
deskbeacon service stop
npm install -g deskbeacon@latest
deskbeacon
```

如果设备无法连接，先确认服务器地址、网络和后台服务状态，再运行 `deskbeacon doctor`。

DeskBeacon 使用运行客户端的系统账户权限执行操作。请妥善保管授权密码，仅授权你信任的 AI 客户端。
