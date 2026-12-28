# Web Terminal

为远程 Codex 等 CLI 提供浏览器终端、图片粘贴上传和路径图片预览。首次输入 token，验证成功后保存在当前浏览器、当前站点的 `localStorage`；刷新或再次打开时自动验证。点击退出登录会清除本机保存的 token。

## 启动

需要 Node.js 22+、pnpm 11，推荐 Linux/WSL。安装 node-pty 时可能需要 Python 3、make 和 C++ 编译工具。

```bash
pnpm install
pnpm build
pnpm start
```

打开 http://localhost:3840 。首次启动在 `~/.web-terminal/config.yaml` 中生成 `token`，读取该字段后粘贴到登录页：

```bash
cat ~/.web-terminal/config.yaml
```

也可以在启动时通过 `WEB_TERMINAL_TOKEN` 指定非空 token。token 不放入页面 URL、图片链接或 WebSocket URL。

开发模式使用 `pnpm dev`，前后端共用 3840 端口。`pnpm test` 验证文件访问、认证、真实 PTY 和断线重连；`pnpm check` 做类型检查。

## 全局 CLI 与本地 link

服务包名为 `@dadigua/web-terminal`，命令名为 `web-terminal`。npm 上的无 scope 同名包是其他项目，不要安装它。安装服务：

```bash
npm install -g @dadigua/web-terminal
web-terminal start
```

本地开发使用 link：

```bash
pnpm build
npm link
web-terminal start
web-terminal status
web-terminal restart
web-terminal stop
```

link 指向当前项目；服务端或前端源码修改后执行 `pnpm build`，再重启服务。安装命令为 `npm install -g @dadigua/web-terminal`。

CLI、VS Code 插件和 `pnpm start` / `pnpm dev` 默认共用 `~/.web-terminal/config.yaml`，密码保存在其中的 `token` 字段，相对路径以配置文件所在目录为准。未配置 token 时沿用已有数据目录中的旧密码，否则自动生成；旧 token 文件保留但不再作为密码来源。CLI 的会话数据、状态和日志仍位于 `~/.web-terminal/servers/<端口>/`；源码启动默认仍使用启动目录下的 `.data/` 保存会话数据，可通过 `dataDir` 指定。可用 `--url http://localhost:3841` 选择端口、`--config /path/config.yaml` 指定配置，`--home /path/state` 指定管理目录。CLI 启动为后台进程，关闭客户端不会结束服务；重启保留 token 和终端会话。

终端由独立的终端服务进程持有，网页后端只连接它。`web-terminal restart`、`stop`、后端崩溃或升级都不会结束终端里的程序；后端重新启动后恢复画面并补上期间的输出。后端停止时每个终端最多暂存约 8 MB 输出，超出后程序会等待后端恢复，不丢弃内容。结束全部会话使用 `web-terminal stop --all`（`restart --all` 结束后重新启动）；没有会话且后端已停止时，终端服务自动退出。升级后有会话时继续使用正在运行的终端服务，没有会话时在后端下次启动时换用新版；Windows 升级 npm 包前需运行 `stop --all`，否则文件被占用。从 0.1.21 及更早版本升级时，首次重启仍会结束会话；系统重启也会结束会话。`pnpm start` / `pnpm dev` 按 Ctrl+C 停止后同样保留会话，不需要时在页面中关闭标签。

CLI 只停止自己登记且启动标识匹配的进程，不接管 `pnpm start` 或 systemd 启动的外部服务。外部服务可以连接，重启时会提示使用原管理器。用 systemd 管理时需在服务单元中设置 `KillMode=process`，否则重启会连同终端服务一起结束。

需要局域网访问时，在服务运行机器的 `~/.web-terminal/config.yaml` 中设置 `host: 0.0.0.0`，再运行 `web-terminal restart` 或点击 VS Code 插件的重启后台服务按钮。监听地址优先使用 `HOST` 环境变量，其次为配置中的 `host`；未设置时使用本机管理地址。插件的 `webTerminal.serverUrl` 保持 `http://localhost:3840`，其他设备访问 `http://服务器局域网IP:3840`；端口仍由管理 URL 决定。WSL/Windows 还需允许对应端口的局域网入站访问。

## 发布

推送与 `package.json` 版本一致的 `v*` 标签后，`.github/workflows/publish.yaml` 自动检查、构建、打包，并通过 npm Trusted Publishing 发布，再创建 GitHub Release 和上传附件。npm 仅信任 `laopo001/web-terminal` 仓库中的此工作流，不需要发布 token。手动运行工作流只验证和生成产物。

## 使用

1. 首次打开时选择已有会话，或点击“新建 Shell”进入普通命令行；不会自动接入第一条历史会话。通过“＋”选择工作目录；VS Code 中可快捷选择工作区目录。
2. 在终端里运行 `codex`，照常操作 CLI。 底部输入框点击“发送”或按 Enter 会写入文字并提交一次；中文输入法选词时不会提交。
3. 粘贴截图、拖入图片，或点击工具栏的附件按钮。图片默认保存到服务器的 `~/.web-terminal/uploads/<12位短文件名>.png`（扩展名随图片格式变化，可通过 `uploadDir` 配置目录），附件区显示预览、上传状态与移除按钮；点击“发送”时，将文字与附件路径一起送入当前终端。支持多图和全部清除。
4. 悬停图片路径查看缩略图；在浏览器中点击文件路径，弹出图片或文本预览对话框，路径带行号（如 `src/a.ts:12:5`、`src/a.ts(12,5)`）时定位到该行；可复制路径、下载文件，按 Esc 或点击遮罩关闭。Markdown、代码和 YAML 等文本按原文显示，最多 1 MiB。VS Code 内点击路径会交给编辑器打开文件并定位行列。点击 URL 会新建标签页，VS Code 内由系统浏览器打开；触屏点按 URL 先弹出对话框，显示完整地址，可打开、复制或取消。手指偏一行或两格也算点中；触屏点按输出内容不会弹出键盘，点光标附近或下方才开始输入。终端里的 CLI 接管鼠标时，点中链接和文件路径仍由页面处理，不再同时发给 CLI；需要交给 CLI 时，电脑按住 Alt（Mac 为 ⌘）点击，触屏在弹窗中选择“交给程序”。
5. VS Code、Electron 和浏览器连接同一服务器并选择同一会话，就会共用一个终端；两端输入会进入同一个 Shell，当前操作的窗口控制尺寸，其他窗口按相同行列数显示。关闭浏览器不会结束会话。默认直接运行 Shell，重启 Web 服务后继续运行；点击会话的结束按钮才会终止 Shell 并删除该会话上传的图片。

会话首次选中时加载终端和连接，之后切换只隐藏或显示，不重新连接；各会话独立保留草稿、滚动位置、上传和文件预览。隐藏会话继续接收输出，不抢焦点或上报尺寸；关闭会话或退出登录时释放资源。

标签栏采用紧凑间距，触屏设备上的标签文字略小。右键标签或点击标签上的“⋯”，可关闭标签、创建分组、移至已有分组或移出分组；分组可编辑名称和颜色，点击组名折叠或展开。拖动标签和组名可排序，拖到组名上加入分组；菜单还提供置前和前后移动。标签颜色、分组、顺序和折叠状态由服务端保存，并同步到连接同一服务的各设备。升级后会在服务端尚无自定义布局时导入浏览器中的旧布局。每个窗口单独记住当前选中的标签，刷新后恢复；关闭当前标签后切到相邻标签，桌面端切换后可直接输入；重新打开页面、重载 VS Code 面板或重启 Electron 时，恢复最近一次选中的标签。折叠和取消分组均保留终端运行及草稿。

底部草稿区默认一行，随内容向上浮动展开，最多约 10 行，超出后内部滚动；输入区和上传提示不挤占终端高度。Enter 发送、Shift+Enter 换行；发送成功清空后缩回一行，断线时保留草稿和终端画面，并显示重连倒计时与“立即重连”按钮；网络恢复或切回页面时立即重连。单次发送最多 1 MB，超出时不发送并保留草稿。重新打开已结束的终端时，草稿和附件转到新终端。工具栏提供图片上传、Esc 和 Ctrl+C，触屏设备另提供 Tab 和方向键。

图片支持 PNG、JPEG、WebP、GIF，每张最多 20 MiB；解码限制为 6400 万像素。上传路径插入与 Codex 识别成附件是两个阶段；遇到 CLI 未自动附加的情况，可以在提示中明确要求读取该绝对路径。服务不读取或同步系统剪贴板，上传由浏览器的粘贴/拖拽动作触发。

当前一台服务对应一台机器，远程使用应将服务部署在 Codex 所在机器。终端内再 SSH 到其他机器后，其路径不会自动映射回当前文件服务。绝对路径最可靠；没有输出时工作目录信息的历史相对路径无法保证还原当时含义。

## 远程访问和配置

服务默认仅监听 `127.0.0.1`。可通过 SSH 转发访问：

```bash
ssh -N -L 3840:127.0.0.1:3840 user@server
```

然后在本机打开 http://localhost:3840 。也可放到已有 HTTPS 反向代理后，代理需支持 WebSocket 并保留 Host。直接用远程 HTTP 地址时，浏览器的部分剪贴板能力可能不可用。

按需编辑 `~/.web-terminal/config.yaml` 中的监听地址、端口、默认目录和 `token`，字段示例见 `config.example.yaml`。项目目录的 `config.yaml` 不再自动读取，可通过 `WEB_TERMINAL_CONFIG` 显式指定。环境变量支持 `HOST`、`PORT`、`WEB_TERMINAL_CONFIG`、`WEB_TERMINAL_DATA_DIR`、`WEB_TERMINAL_TOKEN`。相对配置文件路径以启动目录为基准，文件内的相对目录以配置文件所在目录为基准。

登录者拥有服务运行用户的终端权限。配置文件包含登录 token，会话数据目录包含会话元数据和上传文件，不应提交到 Git。

## 当前验证

已通过类型检查、生产构建和集成测试（含客户端）。共享 Windows Chrome 中验证了 token 保存与刷新恢复、原生文件上传、图片剪贴板粘贴、中文及空格路径的 hover、图片与文本弹窗预览，以及 VS Code 文件打开桥接。Codex CLI 0.159.2 的实际输入框已识别上传图片为 `[Image #1]`，并保留原有文字；测试未提交模型请求。

## VS Code 与 Electron

两个客户端加载独立的 Node.js 服务，共用端口检测、身份检查和 CLI 启动逻辑；不打包前端副本或终端运行时。本机端口未启动时自动调用全局 CLI，冲突或缺少安装会明确报错；远程地址只连接。

### VS Code

安装全局 CLI 后，用一条命令安装 npm 包自带的插件：

```bash
web-terminal install-vscode
```

自动安装到检测到的 VS Code Stable 和 Insiders；WSL 下同时安装 WSL 扩展宿主和 Windows 宿主。已打开的窗口需运行 `Developer: Reload Window` 加载插件。可用 `web-terminal install-vscode --vsix /path/web-terminal.vsix` 安装指定文件。

本地开发打包并安装：

```bash
pnpm install:vscode
```

也可运行 `pnpm package:vscode`，在 VS Code 的扩展菜单选择“从 VSIX 安装”，打开 `release/web-terminal.vsix`。点击活动栏终端图标或运行 `Web Terminal: Show Sidebar` 打开侧边窗口；`Web Terminal: Open` 在编辑器标签页打开。两处均加载现有 Web 页面。默认地址为 `http://localhost:3840`；通过 `Web Terminal: Set Server URL` 或设置 `webTerminal.serverUrl` 修改，`Web Terminal: Reload` 重载；侧栏及编辑器标题栏的重启按钮重启后台并等待就绪。Remote WSL/SSH 在扩展宿主所在机器检测和启动，再使用 VS Code 的端口转发能力。Windows 本机默认先查本机全局 CLI，再查默认 WSL；可通过 `webTerminal.runtime` 和 `webTerminal.cliPath` 调整。

选中编辑器中的文本后，右键选择“发送选中文本到 Web Terminal”，以附件形式加入当前会话，带有文件路径、语言与行号。点击发送后送入终端。

### Electron

```bash
pnpm electron
pnpm package:electron:win
```

开发命令打开桌面客户端；Windows 命令生成 `release/Web-Terminal-0.1.11-win-x64.zip`，解压后运行 `Web Terminal.exe`。菜单“连接 → 打开连接配置”打开 `client.yaml`，只需修改 `serverUrl`，再选择“重新加载服务器”；“重启后台服务”通过全局 CLI 重启。`client.yaml` 的 `runtime` 可选 auto、native、wsl，`cliPath` 可指定本机 CLI 路径。也可用 `WEB_TERMINAL_URL` 临时覆盖地址。Linux 目录包通过 `pnpm package:electron:linux` 生成。

浏览器、VS Code、Electron 各自首次在同一 Web 登录页输入 token，验证后保存在各自 Webview 的持久 localStorage 中。客户端配置不保存 token。Electron 远程页面开启 sandbox/contextIsolation、关闭 Node 集成；VS Code 通过专用 `/?embed=vscode` 入口加载，普通入口仍禁止 iframe 嵌入。

客户端验证：Windows VS Code 开发宿主中已实际显示 Web 登录页；Electron 在 WSL 的真实渲染器中恢复 token 并连接已有终端。Windows ZIP 已完成打包及内容检查，应用归档仅有 `main.cjs` 和 `package.json`，未包含后端依赖。
