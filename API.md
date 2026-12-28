# 前后端接口

HTTP 请求使用 `Authorization: Bearer <token>`。GET /api/auth 验证 token 返回 `{ok:true}`，无效 401。验证成功才将 token 写入 localStorage (`web-terminal.token`)。`/api/*` 均鉴权。`GET /health` 无需 token，仅返回服务标识 `@dadigua/web-terminal`、版本、管理协议版本、实例 ID、PID 和是否由 CLI 管理；不返回 token、路径或配置。客户端检查该身份后才连接或启动服务。错误统一 `{error:string}`。

- GET /api/info → ServerInfo
- GET /api/sessions → SessionInfo[]
- POST /api/sessions，JSON `{name?:string,cwd?:string,replaceId?:string}` → SessionInfo (201)，默认目录由 info 提供，不自动执行 Codex。传入 `replaceId` 时替换已结束的会话，并继承标签位置、分组和颜色。
- GET /api/tab-layout → `{layout:TabLayout|null}`，`null` 代表采用默认顺序且尚无自定义布局。
- POST /api/tab-layout，提交 `TabLayoutAction` 或 `{type:"import",layout:TabLayout}` → `{layout:TabLayout|null}`。服务端按最新布局应用操作，已有自定义布局时保留服务端布局。
- DELETE /api/sessions/:id → `{ok:true}`，会结束 shell，前端需用户明确点结束并确认。
- GET /api/sessions/:id/files/meta?path=... → FileInfo。相对路径按该会话当前 cwd 解析；可传 base=已知的绝对 cwd 固定解析基准。
- GET /api/sessions/:id/files/content?path=...&thumbnail=1 → 图片缩略图。省略 thumbnail 获取原图或原始文件，可加 download=1 下载。使用鉴权 fetch 转 blob URL，不将 token 放 URL。
- POST /api/sessions/:id/uploads，multipart 字段 file → FileInfo (201)，上传后保留在附件区，点击发送时与文字一起提交。支持图像 PNG/JPEG/WebP/GIF，最大 20MiB。

WebSocket 同源 /ws，不使用 query token。连接后 5 秒内发送 `auth`（`protocol: 2`）；服务端先发送 `snapshot`（画面、行列数、尺寸控制权），再发送 `ready`，后续增量为 `output`。快照与增量必须顺序写入 xterm。终端查询由服务端统一响应，浏览器拦截自动响应，避免多端重复回传。

标签状态使用独立只读订阅：发送 `{type:"auth",protocol:2,token,scope:"sessions"}`，接收 `{type:"sessions",sessions:SessionInfo[],tabLayout:TabLayout|null}`。订阅覆盖全部会话，不连接 PTY、不占用尺寸控制权。`running` 表示后端 Shell 存活，`outputActive` 由后端在真实 PTY 输出时置为 true，800ms 无输出后置为 false；历史快照不会触发。创建、退出、删除、标签布局及输出活动变化立即推送；标题和进度变化合并推送，间隔至少 100ms；前台命令和目录每 5 秒检查，有变化才推送。连接和重连先收到当前完整状态，前端不再根据本地终端连接或输出计时推断标签状态。

`title` 来自 CLI 的 OSC 0/2 标题序列，前端保留原文。可选 `progress:{state:1|2|3|4,value:number}` 来自 OSC 9;4：1 为百分比进度、2 为错误、3 为不确定进度、4 为暂停或警告，value 为 0–100。状态 0、终端重置或 Shell 退出清除 progress；服务重启不恢复旧进度。进度与 outputActive 独立，随会话状态推送并在重连时返回当前值。

第一个连接控制尺寸。`resize` 更新该窗口期望尺寸，只有控制窗口会改变 PTY；`claim` 在用户操作时转交控制权。所有窗口按服务端行列数显示，窄窗口可滚动，尺寸变化发送新快照。键盘使用 `input`；文字、图片路径使用 `paste`（`text`、`submit`），由服务端按当前粘贴模式编码，提交回车在粘贴结束标记之外。

服务端合并排队中的 `output`。客户端接收过慢时暂停增量，待缓冲排空后发送新的 `snapshot` 追上当前画面，不断开连接；中间输出不补发。服务端每 30 秒发送 WebSocket ping，到下一次仍无 pong 时断开连接。

HTTP 与 WebSocket 共用登录失败限制：同一来源地址一分钟内失败 30 次后，HTTP 返回 429，WebSocket 以 1013 关闭，客户端保留 token 并退避重连。

未认证关闭码为 4401，协议版本不匹配为 4406（刷新页面），会话结束为 4404。单条消息最大 1 MiB，超出时连接被关闭，客户端发送前检查。断网自动指数退避重连，网络恢复、切回页面或手动点击时立即重连；已访问会话切换时保留连接。

服务端保留会话，浏览器断开不结束进程。PTY 由独立的终端服务（`src/ptyHost`）持有，它只转发字节和暂存输出，不解析画面；Web 服务重启、停止或崩溃时程序继续运行。两者通过本机 socket 通信，状态文件 `pty-host.yaml` 含连接密钥，仅所有者可读。后端按处理进度确认输出，每约 1 MB 提交一次画面检查点；重启后用检查点和之后的输出重建画面，已应答的终端查询不再应答。终端服务跨版本运行，通信协议只增加可选字段。字体、路径 hover、图片粘贴、文件预览对话框、上传进度、手机按钮由前端实现。路径 provider 要考虑软换行、中文、引号和路径中的空格；尽可能用单一解析 helper 并加测试。支持图片与文本预览，其他文件可下载；VS Code 内通过插件打开对应文件。不要将服务端文字插入 innerHTML。
