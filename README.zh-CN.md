# dsh-dev-plugins

[![license](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
[![node](https://img.shields.io/badge/node-%3E%3D20-green)](./package.json)

一组以单个 bundle 安装的 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（dsh）插件。当前版本让 dsh 的 Web UI 可以通过**非 localhost 地址**访问 —— 反向代理、SSH 隧道或局域网地址均可 —— 无需修改已安装的 dsh 源码，并附带浏览器通知、同步到飞书自定义机器人的消息、工作区 token 用量页、近期输出速度读数，以及回车换行的输入框。

[English](./README.md)

## 解决的问题

上游 `dsh web` 是为"浏览器在同一台机器"设计的。换用其它权威（authority）访问时有六处缺失或失效：

| 问题 | 上游行为 | 本插件 |
|---|---|---|
| `/api` 的 Host/Origin 信任围栏 | 只接受 loopback、监听绑定的 IP 字面量和 `--trusted-host`；经代理的权威访问所有 RPC 返回 `403` | 把 `DSH_DEV_PLUGINS_TRUSTED_HOSTS` 中的权威追加进同一列表（`--trusted-host` 继续有效） |
| 页面视图（`connection.isLoopback`） | 仅由 `location.hostname` 判定；经代理的页面被当作非回环，dsh 0.2.0 下设置只存在于进程内存（Models 页报 `settings are unavailable in this browser`），所有版本都会隐藏打开宿主机配置文件的操作 | 注入 `__DSH_TRANSPORT__ = { ownsHost: true }` —— dsh 桌面壳使用的宿主自有传输钩子 —— 已认证页面因此呈现回环视图 |
| 启动令牌 | 每个进程随机生成，重启后只能从服务日志里找登录 URL | 通过 `DSH_WEB_TOKEN`（或插件配置）固定令牌，重启后登录 URL 不变 |
| 首次登录 | 直接打开裸地址返回纯文本 `401`，必须使用打印出来的 `?token=` URL | 裸地址上提供 HTML 令牌输入框（`loginPage`，默认开启），提交后仍走上游的令牌交换 |
| 后台提醒 | 标签页在后台时，任务完成或等待批准/回答都不可见 | 用浏览器通知提醒任务完成和待处理输入（`notifications`，默认开启） |
| Token 用量历史 | 聊天统计条只显示当前会话，没有跨会话或工作区视图 | 增加侧边栏 **Token 统计** 页，从宿主持久化会话日志按工作区和日期聚合 provider 计费 token（`statsPage`，默认开启） |

认证机制不变：浏览器仍需用启动令牌换取与权威绑定的签名会话 Cookie，每次 `/api` 请求仍先经过 Host/Origin 围栏。本插件只消除部署摩擦，不新增也不绕过访问控制。

## 安装

```sh
# 从 GitHub 安装（公开仓库，无需构建）
dsh plugin --profile web add git+https://github.com/0xshawn/dsh-dev-plugins.git

# 或从本地源码安装
dsh plugin --profile web add /path/to/dsh-dev-plugins
```

之后重启 `dsh web`（dsh 在启动时加载 bundle）。确认插件行已生效：

```sh
dsh --profile web --dump-config | grep -A6 'dsh-dev-plugins'
```

卸载：`dsh plugin --profile web remove dsh-dev-plugins`，下次重启即恢复上游默认行为。

> **0.5.0 起改名。** 原包名为 `dsh-remote-access`；profile 行名与环境变量现为 `dsh-dev-plugins` 和 `DSH_DEV_PLUGINS_TRUSTED_HOSTS`。请先移除旧行再添加新行，并同步修改服务环境中的变量名。

### 从源码 patch 迁移

如果现有部署是通过 patch 已安装的 dsh bundle 实现（固定启动令牌 + 强制回环判定），迁移步骤：

1. 安装脚本里不再执行 patch；`npm install -g @deepseek-ai/dsh@<version>` 之后不需要补 patch 步骤。
2. 按上面的方式把本 bundle 装进 `web` profile，重启 `dsh web`。
3. 保留部署原有的 `DSH_WEB_TOKEN`（变量名相同，直接沿用）；`--trusted-host` 可继续使用，也可改配 `DSH_DEV_PLUGINS_TRUSTED_HOSTS`。
4. 确认启动日志仍打印固定令牌：`dsh web: ...?token=<同一个令牌>`。

## 配置

### 环境变量

| 变量 | 取值 | 作用 |
|---|---|---|
| `DSH_DEV_PLUGINS_TRUSTED_HOSTS` | 逗号分隔的裸权威，如 `dsh.example.com,dsh.example.com:8443` | 追加到 `--trusted-host`；不带端口的条目匹配任意端口 |
| `DSH_WEB_TOKEN` | 非空启动令牌 | 固定登录令牌；为空或未设置时保持上游的每进程随机令牌 |

两者都可以放在 systemd 的 `Environment=`/`EnvironmentFile=`、launchd 的 `EnvironmentVariables`、Docker 环境变量或 shell profile 中。习惯命令行参数时继续用 `--trusted-host` 即可；表达式会把这些环境权威追加到命令行列表之后。注意 patch 层会整体替换 `connection.config`：若另一个层（或更靠后的 profile patch）覆盖了 `connection`，需要在那里重新写上 `trustedHosts`（否则环境权威会丢失），并补齐仍需保留的键，例如 `cookieMaxAgeDays`、`recovery`。

```sh
DSH_WEB_TOKEN="$(cat /etc/dsh/web-token)" \
DSH_DEV_PLUGINS_TRUSTED_HOSTS="dsh.example.com" \
dsh web --host 127.0.0.1 --port 3080 --no-open
```

非法权威（带 scheme、路径、userinfo 或补零端口）会在启动时以上游的校验错误中止，而不是被静默忽略。

### 插件配置

需要按 profile 覆盖时，编辑 `$DSH_HOME/profiles/web/cordis.patch.yml` 中的 `dsh-dev-plugins` 行：

```yaml
- id: dsh-dev-plugins
  config:
    # false 表示保持上游按权威判定的页面视图。
    loopback: true
    # 固定令牌；留空则回退到 DSH_WEB_TOKEN，再回退到随机令牌。
    # 推荐使用 DSH_WEB_TOKEN：profile 配置以明文保存。
    launchToken: ''
    # 未带令牌或 Cookie 直接打开裸地址时，显示令牌输入框。
    # 设为 false 可恢复上游的纯文本 401。
    loginPage: true
    # 启用浏览器通知的客户端半边。
    notifications: true
    # 飞书自定义机器人 webhook 地址；留空即关闭飞书消息。
    feishuWebhook: ''
    # 飞书自定义机器人签名校验密钥；留空则不带签名。
    feishuSecret: ''
    # 启用侧边栏 Token 统计页及其只读数据路由。
    statsPage: true
    # 在输入框下方与会话统计中显示近 5 分钟的输出速度。
    recentTps: true
    # 让聊天输入框的回车插入换行。
    composerNewline: true
    # 启用浏览器控制 MCP 工具（重启 dsh web 后生效）。
    browserControl: true
```

设置 → **开发插件** 提供同样的开关表单，不必手改此文件。

### 首次登录：不用带 token 的 URL

未认证的浏览器直接打开裸部署地址时，会看到一个简单的登录表单，而不是纯文本 `401`。表单把令牌提交回相对的 index 路径（`GET ./?token=...`），因此上游的令牌交换、签名 Cookie、反代挂载前缀和跳转到干净 URL 的逻辑全部照旧。令牌错误时表单重新显示并给出错误提示；令牌正确则完成登录。

只有请求权威已经通过部署的 Host/Origin 围栏（loopback、监听绑定字面量，或 `DSH_DEV_PLUGINS_TRUSTED_HOSTS`/`--trusted-host` 中的权威）时才会返回表单；不受信任的权威仍得到纯文本 `401`，因此 DNS rebinding 或外部主机无法借此收集令牌。令牌仍然出现在查询串里（与打印的 URL 相同），也仍然是唯一凭据；表单没有引入第二套密码存储，也没有绕过认证。若前置代理已有自己的登录页，可设 `loginPage: false` 恢复上游 `401`。

### 反向代理

`--public-url https://dsh.example.com/` 负责对外公布浏览器使用的地址（打印的 URL、`DSH_WEB_URL`、运行时上下文），本插件不改变这一点。代理仍需：

- 原样保留浏览器侧的 `Host`（围栏逐字比较）；
- 转发前剥掉挂载前缀；
- 带上 `Upgrade`/`Connection` 转发 WebSocket 升级；
- 把 Cookie 的 `Path` 重写到挂载点，并在 HTTPS 侧补 `Secure`。

完整清单见上游文档 [Publish the Web UI behind a reverse proxy](https://github.com/deepseek-ai/deepseek-harness/blob/main/docs/user/guide/public-deployments.md)。TLS 终结、网络隔离、谁能访问监听端口，仍由运维方负责。

### 联邦网关

bundle 还带 `federation/`：一个网关，让多个 `dsh web` 进程共用同一个浏览器源，并按调用里点名的 Workspace / Session 把请求转发给拥有它的进程。

```sh
DSH_FEDERATION_CONFIG=/etc/dsh/federation.json node federation/index.js
```

```json
{
  "listen": { "host": "127.0.0.1", "port": 3099 },
  "hub": { "baseUrl": "http://127.0.0.1:3080", "token": "hub-launch-token" },
  "nodes": [
    { "id": "mac", "label": "macOS", "baseUrl": "http://127.0.0.1:13082", "token": "mac-launch-token" }
  ]
}
```

把原本指向 hub 的反向代理改为指向网关。对 hub 来说网关只是透明转发：保留浏览器侧的 `Host`、`Origin` 与 Cookie，因此原有的 `--trusted-host` / `DSH_DEV_PLUGINS_TRUSTED_HOSTS` 部署照旧。对每个节点则扮演回环浏览器：用节点的启动令牌换到 Cookie 并保存在服务端，向围栏呈现节点自己的回环权威，浏览器始终看不到节点 Cookie。

本版本合并与转发的范围：

- `workspace/follow` 在每个上游各开一路，合并成一份 baseline 后逐条转发增量。这是远端 Workspace 能出现在同一个侧栏的原因。
- `session/list` 跨上游合并。
- `session/create` 按请求里的 `workspaceId` 找到所属上游。
- `$events`（审批、用户提问、转发的 Agent 事件）在每个上游各开一路。浏览器只看到一个 ready 代；网关记住每个事件由哪个上游发起，并把回答送回那个上游。
- 其余 `/api` 调用与会话流，按参数中已知的 id 找到所属上游；未知 id 回落 hub。
- 非 API 请求（UI 外壳、插件 bundle、静态资源）走 hub。
- 目录浏览与新建工作区带的是文件系统路径而不是 id，所以用网关上的 `/federation` 选择这些调用发往哪台机器：选择写进 `dsh-fed-node` Cookie，作用于 `directoryPicker/list`、`directoryPicker/createDirectory`、`workspace/create`，直到再次更改。

限制都来自“说协议、不打补丁”这一点：

- 归属是学出来的，不是声明的：节点上新建的 Session 只有在合并列表或 follow 帧里出现后才可路由；未知 id 一律回落 hub。
- 网关不做合并的端点（搜索、follow 之外的归档/置顶列表、模型目录、设置）由 hub 作答。因此设置与凭据描述的是 hub 进程，而不是拥有该 Workspace 的节点。
- 信封与 mux 帧遵循 dsh 0.2.x 的线上格式；dsh 改流协议时要复核该目录。
- 网关会缓冲请求与响应体以便路由，超大附件走内存。

纯 hub 部署仍需要 `--trusted-host` 或 `DSH_DEV_PLUGINS_TRUSTED_HOSTS`；节点不需要，因为网关用回环 `Host` 与 `Origin` 访问它们。

版本锁定：网关只认 dsh 0.2.x 的 Remote 信封（`/api/<ns>/<method>` 上的 `{type, rpcId, method, payload}` 与上面的 mux 帧）。启动时会对每个上游探测 `session/list`；`"protocol": "strict"`（默认）遇到形状漂移直接退出，不带着半坏 UI 服务；`"protocol": "warn"` 允许继续运行，供刻意混部的场景。


### 浏览器通知

bundle 还带一个手写、无需构建的浏览器客户端：监听 Session 状态源，在以下情况发浏览器通知：

- 顶层会话从运行中变为空闲 —— `任务完成：<标题>`；
- 同一次空闲转变前有 Host agent 错误 —— `任务失败：<标题>`，正文取错误首行；
- 会话开始等待批准、计划确认或回答 —— `需要批准` / `需要确认计划` / `需要你的输入`。

失败信息来自转发的 `api-session/error` 事件，并与随后的空闲转变配对，因此模型调用失败、回合中止或工具循环报错会显示失败原因，而不是笼统的“任务完成”。任何通过 `uiSession` 注册的待处理交互都会触发通知；当前 dsh 版本注册的是批准和用户提问（含计划确认），未来未知的交互类型会回退到通用的 `需要你的输入` 文案。

后台会话的完成/失败通知即使页面在前台也会发出；当前页面正在查看的主会话则只在页面隐藏或窗口失焦时通知。待审批/提问不受主视图限制。会话空闲后，完成/失败通知会延迟 3 秒。

多个标签页通过 localStorage 协调：聚焦标签页发布自己正在查看的会话，其他标签页对该会话不再发通知，并用认领机制避免隐藏标签页重复通知。客户端每 15 秒获取一次服务端 boot manifest，插件 bundle 版本变化时自动 reload，避免热更新后旧页面继续跑旧通知逻辑（首次引入该检查的这一版仍需手动刷新一次）。如果窗口期内会话因重试、排队的后续消息或新的待处理输入重新运行，通知会被取消，避免“失败后马上重试”这类无效通知。

只有页面不可见或窗口失去焦点时才通知，且必须先获得浏览器的通知权限。页面会在第一次点击/按键时请求一次权限（按来源授权）。点击通知会把 dsh 窗口切到前台，并在当前页面打开被通知的会话。通知刻意不使用 `requireInteraction`：Chrome 会把它变成 `never_timeout`，macOS 则把这类通知交给独立的 alert helper 进程投递，点击涉及两个进程，可能让窗口到了最前却不是 key window，吞掉紧接着的一次页面点击。普通通知由 browser 进程直接投递，第一次点击即可打开被通知的会话；外观仍取决于“系统设置 → 通知”里 Chrome 的样式设置。代价是待确认/失败通知几秒后从屏幕收起，但仍留在通知中心，可以点开。子代理会话和已移除会话会被跳过，未知或尚未出现在列表中的会话不会被猜测成通知。插件配置 `notifications: false` 可关闭通知半边（输入框回车改写仍然生效）。

限制：这里用的是页面级 Web Notification，不是 Web Push。dsh 页面必须保持打开（可以切到后台）；浏览器完全关闭后不会收到通知。通知权限需要安全上下文，因此使用 HTTPS 或 loopback，局域网纯 HTTP 不行。通知正文包含会话标题，锁屏预览可能暴露它。

### 飞书消息

宿主半边还会把会话提醒同步到飞书自定义机器人。与浏览器通知不同，这不需要打开 dsh 页面：宿主直接监听自己的 Agent 和交互事件；它也不受 `notifications` 浏览器开关影响。`feishuWebhook` 非空时，以下情况会发一条文本消息：

- 顶层会话进入空闲 —— `任务完成：<标题>`；如果此前 15 秒内收到 Agent 错误，则发 `任务失败：<标题>`；
- 批准请求等待 1.5 秒仍未处理 —— `需要批准：<标题>`，正文带上工具名；
- 用户提问或计划确认等待 1.5 秒仍未处理 —— `需要你的输入：<标题>` 或 `需要确认计划：<标题>`。

宿主看不到页面是否聚焦，因此与浏览器半边不同，当前页面正在查看的会话也会上报。完成/失败沿用浏览器半边的 3 秒结算窗口：期间发生重试、排队的后续消息或新的待处理输入，消息会被取消。子代理会话（`origin: 'subagent'` 或非零 delegationDepth）会被跳过；普通 fork 会话仍会上报。消息是普通飞书 `text` 消息；宿主没有页面语言可读，因此文案固定为中文。

在设置页（或 profile patch）填写两个值。webhook 地址就是功能开关：留空即关闭功能并清空所有等待中的定时器。签名密钥可留空；填写后每个请求都带 `timestamp` 和 `sign`，算法为 `base64(HMAC-SHA256(key = timestamp + "\n" + secret, data = ""))`。在飞书目标群里创建自定义机器人，在安全设置里启用**签名校验**，再复制 webhook 地址和密钥。两个值都以明文存进 profile patch，请保护该文件，并只给机器人发消息到目标群的权限。

消息是纯文本，不带回到会话的链接。投递失败（URL 非法、HTTP 错误或飞书返回非 0 的 `code`）只记为插件警告，不会重试。webhook 必须使用 HTTPS，纯 HTTP 仅接受回环测试地址。宿主必须能访问 webhook 地址；签名不匹配会以 `19021 sign match fail` 出现在警告里。

### Token 统计

侧边栏新增 **Token 统计** 入口，打开后包含：

- 时间预设（今天、近 7 天、近 30 天、全部、自定义），日界按浏览器 IANA 时区计算；控件配色随当前浅色/深色主题变化；
- 按天柱状图展示 provider 计费 token；
- 汇总卡片：总数、未缓存输入、输出、缓存读、缓存写；
- 工作区表格：会话数与同样的四列 token。

数据来自宿主持久化的会话日志，通过 `ctx.sessionQuery` 读取且不会激活任何 Agent。插件重放与上游 `tokenUsage` 投影相同的 provider usage 样本：每个 Turn/step 一次结算，重试的 step 按替换后的 attempt 计入；fork 继承的事件前缀会被跳过，避免子会话重复计算父会话用量。子代理会话计入统计，并沿父会话链归到对应工作区；未登记工作区的会话按目录单列，没有目录的会话归入“其他会话”。

首次打开会扫描全部历史，可能需要几秒；之后的请求复用按会话的折叠缓存，由实时 `session/event` 标脏增量更新。页面上的 **刷新** 按钮会强制全量重扫。用量归属于结算事件所在的本地日期，因此跨午夜的 Turn 计入结算当天。设置 `statsPage: false` 可同时移除侧边栏页面和数据路由。

页面读取 `GET /dsh-dev-plugins/stats/data?from=<毫秒>&to=<毫秒>&tz=<IANA>`（`from`/`to` 可选，`refresh=1` 强制重扫）。该路由只读，并执行与 `/api` 相同的受信任权威和启动令牌 Cookie 校验；只返回 token 总量、工作区 id/标题/路径、日期键和扫描元数据，不返回消息内容。

### 近期输出速度

输入框下方的统计胶囊改用最近 5 分钟：bundle 按官方文档的同 id/同 order 注册、用更低 priority 替换官方 `activity` 胶囊，胶囊保留轮/步计数，TPS 只显示一个读数——近 5 分钟 TPS（`2 轮 325 步 · 189 tok/s`）。点开仍是**会话统计**，保留整会话各行（模型用时、工具用时、TTFT、整会话 TPS），并多一行 `近 5 分钟 TPS`。

读数把每个已结算 step 的解码区间（首个 token 到消息完成）裁剪到最近 5 分钟窗口，按重叠比例折算它的 provider 输出 token，再把 token 总数除以时间总数。因此在窗口前就开始的长 step 只贡献窗口内的那部分，每个 step 仍保持它自身显示的速度。没有 usage 的 step 不计；窗口内没有 step 时胶囊回退显示轮/步计数，保证弹窗仍可打开。窗口固定 5 分钟，页面每 5 秒重新计算一次。

样本来自宿主侧的 `devPluginsRecentTps` 会话投影：它保留每个已结算 step 的首 token 时间，因为浏览器分页后的 Chat 窗口会丢掉流式事件，较早历史的 `firstTokenTime` 为 null。重试过的 step 沿用最早 attempt 的首 token；fork 会话会跳过父会话继承来的前缀。样本以紧凑的 `[首 token, 消息时间, 输出 token]` 三元组传输，上限 256 条，并按最新样本重新裁剪，因此 wire 负载有界。该投影在启动时注册一次，设置页开关只控制浏览器端是否显示。宿主半边没有该投影（例如只热更新了客户端）时，客户端回退到已有的 Chat 节点；该回退在分页历史里可能一直为空。

弹窗由插件自己渲染（不再往官方 DOM 里追加行），布局与官方弹窗一致、跟随 dsh 主题。设置 `recentTps: false`（或使用设置页开关）时恢复官方胶囊。

### 设置页

设置 → **开发插件** 是一张开关表单，每项 bundle 功能一个开关，默认全部打开：回环页面视图、令牌登录页、浏览器通知、Token 统计页、近期输出速度、输入框回车换行、浏览器控制。表单还包含两个飞书文本框 —— webhook 地址和签名密钥 —— 用来启用上面的宿主侧同步。写入走宿主配置表单，因此会作为普通插件配置写进 profile patch，重启后仍然保留。

宿主侧设置是 volatile 配置：运行中的插件实时读取，因此登录页、统计路由和飞书 webhook 改完立即生效，无需重启，Host 插件重载后也保持一致。作用于浏览器半边的开关（通知、统计入口、近期速度读数、回车换行）需要刷新页面，页面在写入后会显示刷新提示条。浏览器控制是启动时拉起的 MCP 子进程，必须重启 `dsh web` 才生效。

### 输入框：回车换行

dsh 聊天输入框原本回车发送、Shift+回车换行。本 bundle 把普通回车改为换行，发送改用 Cmd/Ctrl+回车或发送按钮。改写只作用于聊天输入框的 Lexical 编辑器：其他输入框的回车、以及斜杠命令/提及/文件菜单打开时的回车都保持上游行为；被改写的按键不会发送消息，输入法组词期间也不处理。可在设置页关闭 `composerNewline` 开关（或在插件配置里设 `composerNewline: false`）。会话运行中时，键盘发送走 dsh 的加速提交路径，因此不会遵循发送按钮仍然遵循的排队/插话偏好。

### 浏览器控制

bundle 还带一个 Chrome 扩展和一个本地 bridge，把浏览器变成 dsh 工具：会话中模型可以像 DevTools 一样操作你本机的 Chrome —— 点击、输入、导航、等待、截图、读 DOM、执行页面 JS、看网络请求、读写 Cookie/存储。工具名形如 `mcp__browser__*`，bridge 由 bundle 的 `mcp-browser` 行自动拉起，不需要额外 MCP 配置。

控制是全自动的：bridge 按需 attach 目标 tab，也可以自由切 tab，所以该 Chrome 里打开的任何页面都可能被读取或操作。只在你接受这个范围时安装扩展。dsh 自身的审批仍然生效（每条工具调用可能询问一次；dsh 没有 allow-always 规则），请配合你认可的权限预设使用。

**安装。** bridge 随 bundle 装好即可；扩展使用内置固定 token，无需配对。扩展：

1. 打开 `chrome://extensions`，启用开发者模式，选 **加载已解压的扩展程序**，选中本包的 `extension/` 目录（通过 profile 安装时为 `~/.dsh/profiles/web/node_modules/dsh-dev-plugins/extension`）。Chrome 会请求 `debugger`、`tabs`、`storage`、`alarms`、`downloads` 权限。
2. 重启 `dsh web`，让 bundle 的 `mcp-browser` 行拉起 bridge。扩展会自动重连；弹窗显示 **Connected** 与已 attach 的 tab 即成功。只有 bridge 设置 `DSH_BROWSER_BRIDGE_TOKEN` 时才需要在弹窗的“Token override”里填同样的值。从 0.7.0/0.7.1 升级时，扩展里旧的随机 64 位十六进制 token 会自动清除一次；自定义的十六进制 override 需要重新填一次。

需要运行 `dsh web` 的机器上有 Chrome 120+；attach 期间 Chrome 会显示“正在由自动化测试软件控制”提示条。bridge 只监听 `127.0.0.1`。

**工具**（均返回 JSON；截图额外返回 image 内容块）：

| 工具 | 用途 |
|---|---|
| `tabs` | 列出、新建、切换、关闭 tab |
| `navigate` | URL、后退、前进、刷新；默认等待加载完成 |
| `observe` | 返回 URL、标题、页面文本，以及带稳定 `ref` 的可交互元素 |
| `screenshot` | 视口、整页、元素或 `ref` 截图 |
| `wait` | 等元素、等文本、等网络空闲或超时 |
| `click` | 按 `ref`（或 CSS selector）真实鼠标点击 |
| `type` | 向输入框输入文本，可先清空或提交 |
| `key` | 组合键，如 `Control+A`、`Shift+Enter`、`Escape` |
| `scroll` | 元素或视口滚动 |
| `dialog` | 处理 `alert`/`confirm`/`prompt` |
| `evaluate` | 在页面执行 JavaScript，返回 JSON 值 |
| `network` | 开始/停止抓包、列请求、取单个响应体（上限 2MB） |
| `upload` | 从允许的本地目录为文件输入框选文件 |
| `download` | 把 URL 抓取到本地下载目录，或列出 Chrome 最近的下载 |
| `cookies` | 读取、设置、清除 Cookie |
| `storage` | 读取、设置、清除 `localStorage`/`sessionStorage` |

交互类工具优先用 `ref`，回退 CSS `selector`；`evaluate` 是一切兜底。`ref` 在下一次 `observe`、页面导航或切 tab 后失效，过期会返回提示让模型重新 observe。

**安全与限制。** 全部本地：`127.0.0.1` 上的 WebSocket、共享 token（默认内置固定值，可覆盖）、`Origin: chrome-extension://<id>` 校验（可选按扩展 ID 白名单收紧，建议其他本机扩展不可信时启用）。每次工具调用写入 `$DSH_HOME/browser-bridge/audit.jsonl`，不记录密钥与输入文本。`upload` 只能读 `DSH_BROWSER_BRIDGE_UPLOAD_ROOTS`（默认 `~/Downloads,~/Desktop`）下的真实文件，`download op:"url"` 只写 `DSH_BROWSER_BRIDGE_DOWNLOAD_DIR`（默认 `~/Downloads/dsh-browser`）——页面自身触发的下载仍走 Chrome 的下载目录设置；截图只作为 image 内容块返回、不落盘；网络响应体只在内存。危险工具可用 `DSH_BROWSER_BRIDGE_DISABLE` 单独关闭；`DSH_BROWSER_BRIDGE=0` 让 bridge 直接退出，不注册任何浏览器工具。设置页的 **浏览器控制** 开关通过插件配置表达同样意图，bridge 在启动时读取，因此修改后要重启 `dsh web`。

| 变量 | 默认 | 作用 |
|---|---|---|
| `DSH_BROWSER_BRIDGE` | `1` | `0` 关闭 bridge 与全部浏览器工具（设置页开关重启后等效） |
| `DSH_BROWSER_BRIDGE_PORT` | `8790` | 本地 WebSocket 端口 |
| `DSH_BROWSER_BRIDGE_TOKEN` | 内置固定值 | 私有部署的 token 覆盖 |
| `DSH_BROWSER_BRIDGE_HOME` | `$DSH_HOME/browser-bridge` | 审计目录 |
| `DSH_BROWSER_BRIDGE_EXTENSION_ID` | 空 | 允许的扩展 ID（逗号分隔） |
| `DSH_BROWSER_BRIDGE_UPLOAD_ROOTS` | `~/Downloads,~/Desktop` | 上传允许根目录 |
| `DSH_BROWSER_BRIDGE_DOWNLOAD_DIR` | `~/Downloads/dsh-browser` | bridge 侧下载目录 |
| `DSH_BROWSER_BRIDGE_DISABLE` | 空 | 禁用的工具（逗号分隔） |
| `DSH_BROWSER_BRIDGE_NETWORK_LIMIT` | `500` | 网络抓包环形缓冲大小 |

无头服务器上没有 Chrome 可 attach，不装扩展、让 bridge 空转即可（或设 `DSH_BROWSER_BRIDGE=0`）。

## 工作原理

本包是一个 dsh **bundle**：`cordis.patch.yml` 是叠加在 `@deepseek-ai/dsh-base` 与 `@deepseek-ai/dsh-web-app` 之上的 patch 层，用到以下扩展点。

1. **信任权威 —— patch 层。** 在 `connection` 行的 `trustedHosts` 上把环境变量列表拼接到命令行列表之后。表达式优先读取 0.2.0 的 `ctx.get('webRuntime')`（其中已包含通配绑定推导出的 LAN 字面量与命令行附加项），再回退到 0.2.1 的 `ctx.get('webStartup')`；0.2.0 同时提供这两个服务，因此必须优先 runtime，否则会丢掉通配绑定的 LAN 权威。一份 patch 覆盖两种布局。Host/Origin 围栏与 `allowsRemoteAuthorities` 判定都交回上游实现。
2. **回环视图 —— index 注入。** 宿主插件监听 `webserver/index-inject`，向返回的 index 注入一段内联经典脚本：

   ```js
   if (globalThis.__DSH_TRANSPORT__ === void 0) globalThis.__DSH_TRANSPORT__ = { ownsHost: true };
   ```

   `ClientTransportHooks.ownsHost` 是上游"本页面拥有 Host"的标志，但文档将其保留给自行组装 transport 的 shell，并声明服务端返回的页面从不携带该全局变量。本 bundle 有意设置它来获得 owner 视图：`dsh-client-connection` 据此报告回环视图，但页面仍使用正常的 HTTP + WebSocket 传输。守卫语句不会覆盖真实 shell 提供的 transport，脚本在 shell 入口和全部客户端插件之前执行。
3. **启动令牌 —— 服务字段。** 插件等待 `ctx.connection` 就绪，在 Loader 结算前设置 `connection.browserAuth.launchToken`，打印的认证 URL 与令牌校验因此统一使用固定值。若未来 dsh 隐藏该字段，插件会显式报错，而不是悄悄退回随机 URL。
4. **登录表单 —— index 授权。** 插件包装 `connection.authorizeIndex`：`dsh-host-frontend-static` 在返回 index 前调用它。来自受信任权威、未认证的 GET index 请求得到令牌表单（内容为 HTML 的 `401`）；已认证、携带有效令牌、来自不受信任权威或非 GET 的请求都交回上游实现。插件卸载时恢复原方法。若未来 dsh 移除该方法，表单会静默禁用，裸地址恢复上游纯文本 `401`，其余功能不受影响。


5. **通知 —— 客户端插件。** `package.json` 声明 `dsh.client`（`platform: web`）并导出 `./client`；`dsh-client-modules` 把浏览器 bundle 发给页面。客户端通过 `sessions` 与 `uiSession` 服务订阅 `ctx.uiSession.sessionStatus`，在本地发 Web Notification；`ctx.remote.$on('api-session/error')` 为下一次空闲转变提供失败详情。宿主侧只注入 `config.notifications` 对应的 `__DSH_DEV_PLUGINS_NOTIFY__` 开关。
6. **Token 统计 —— 宿主路由加客户端页面。** 每个会话日志被折叠成 provider usage 结算记录（`assistant/message`/`assistant/attempt` 的 usage 样本，处理替换与重试），并按会话 id 缓存。`session/event` 监听器把会话标脏，下次请求只重读变化部分。宿主在 `ctx.webServer` 上注册精确路由 `/dsh-dev-plugins/stats/data`，并用 `connection.isTrusted` 与 `connection.browserAuth.isAuthenticated` 校验。浏览器半边注册 `main` 面板与 `sidebar.panellist` 入口；宿主根据 `config.statsPage` 注入 `__DSH_DEV_PLUGINS_STATS__` 开关。
7. **飞书同步 —— 宿主监听器。** `installFeishuNotifier` 订阅 `agent/status`、`agent/error`、`session/event`（`approval/asked` / `approval/decided` 审计对）和 `user-questions/request` waterfall。空闲转变先等 3 秒结算；批准、提问与计划确认等 1.5 秒，期间收到决定或回答就不发。webhook 地址和密钥在每次发送时通过 `.get()` 实时读取，因此设置页改完立即生效；地址为空时不做任何发送。请求由宿主用 Node HMAC-SHA256 签名并通过宿主自己的 `fetch` 发出，通知客户端看不到这两个值；设置页本身会读取它们以便编辑。

9. **浏览器控制 —— MCP bridge 加扩展。** bundle patch 插入一行 `@deepseek-ai/dsh-mcp-client`（`mcp-browser`，`serverName: browser`），stdio 命令是当前 Node 解释器，参数是按 `$DSH_HOME/profiles/$DSH_PROFILE/node_modules/dsh-dev-plugins/` 解析出的 `bridge/index.js`。bridge 提供 MCP 工具和本机 WebSocket 中继；MV3 扩展连中继、持有 `chrome.debugger`、转发 CDP 命令与事件。工具调用及其触碰的页面内容都不离开本机。

## 安全说明

- **启动令牌就是凭据。** 持有打印出来的 `?token=` URL 即可换取会话 Cookie 并获得完整 owner 权限。请谨慎分发；固定令牌是长期凭据，绝不能提交到仓库。修改 `DSH_WEB_TOKEN` 并重启只会让旧 URL 失效，**不会**吊销已经签发的 Cookie（默认有效期 `cookieMaxAgeDays` 为 30 天）；要真正吊销，请清除该站点的 Cookie，或删除 browser-session 凭据记录后重启。
- **信任权威不等于认证。** 它只让该权威通过 Host/Origin 围栏；签名会话 Cookie 仍把守每个 RPC。不要把监听端口暴露到不受信任的网络；需要时用 TLS 和自控代理。
- **回环视图是权限决定。** dsh 0.2.0 下它让已认证远程浏览器的设置改为写入宿主机；所有版本下它会暴露仅限本机的界面操作，例如 **Open configuration file** 会在**宿主机**的编辑器里打开设置文件。远程浏览器本来就持有 owner 凭据；希望保持上游最小权限视图的运维方可以设置 `loopback: false`。
- **回环视图超出了文档化的客户端契约。** 上游把 `ownsHost` 保留给自行组装 transport 的 shell，并声明服务端返回的页面从不携带该全局变量；本 bundle 有意设置它。当前 dsh 的所有消费方都只把它用于 `isLoopback`，但未来或第三方客户端插件可能把它当作宿主所有权的证明。设置 `loopback: false` 可消除该暴露面。
- **纯 HTTP 会泄露令牌。** 在代理侧或通过 `--tls-cert/--tls-key` 终结 TLS；Cookie 的 `Secure` 行为见上游文档。
- **通知会在系统通知/锁屏上显示会话标题。** 权限按浏览器来源授予；对共享屏幕或锁屏环境敏感时可用 `notifications: false` 关闭。
- **登录表单不做限流。** 它只是把同一个高熵启动令牌的输入入口暴露出来；对公网端点仍建议在代理层做限流。Host/Origin 围栏拒绝的权威永远不会看到表单。
- **统计路由会暴露用量元数据。** 它与 `/api` 使用同一套启动令牌 Cookie 和受信任权威围栏；返回内容只有按工作区/按天的 token 总量和工作区路径，不含提示词、回复或工具参数。持有 owner 凭据的人本来就能看到完整界面；`statsPage: false` 可移除该路由。
- **飞书配置就是凭据。** webhook 地址内嵌机器人 hook token，签名密钥授权向该群发消息。两者都以明文保存在 profile patch 中，持有 owner 凭据的人（设置页）也能读到，`dsh --dump-config` 也会原样打印；请保护 profile 文件，并只给机器人发消息到目标群的权限。`feishuWebhook: ''` 会立即停止投递。
- **不要新增会拦截内联脚本的 CSP。** 回环视图行是一段内联经典脚本；dsh 自身的启动全局变量已经要求内联脚本权限，但代理注入的不含 `'unsafe-inline'`（或未用 nonce 覆盖）的 CSP 会静默拦截该脚本，而页面仍能加载。

8. **输入框回车 —— 客户端捕获监听。** 客户端半边在页面 document 上安装一个捕获阶段的 `keydown` 监听器。位于聊天输入框 Lexical 编辑器内（`[data-composer-card]` 中的 `[data-lexical-editor="true"]`）的普通回车会被取消，并重放成上游已经映射为换行的 Shift+回车；Cmd/Ctrl+回车仍然发送。斜杠命令、提及或文件菜单（`[data-trigger-menu]`）打开时，以及输入法组词期间，不执行改写。

10. **近期输出速度 —— 宿主投影加替换的 dock 单元。** 宿主注册 `devPluginsRecentTps` 会话投影，从紧凑的 assistant 流里折叠每个已结算 step 的首 token、消息时间与 provider 输出 token，按事件时钟裁剪到 6 分钟，并作为 wire 投影发给浏览器。客户端半边以同 id/同 order、更低 priority 重新注册官方 `activity` 单元（官方文档的替换缝），渲染计数加近 5 分钟速度，并自己渲染会话统计弹窗：保留整会话各行，追加近 5 分钟行；不再做 DOM 注入。宿主根据 `config.recentTps` 注入 `__DSH_DEV_PLUGINS_RECENT_TPS__` 开关。

## 兼容性

### 兼容性

在 Linux 与 macOS 上针对 dsh `0.2.2-rc.4` 实测，也就是部署所锁定的那个版本。网关只说 `0.2.x` 的 Remote 信封，遇到漂移的上游会拒绝启动（见联邦网关一节的版本锁定）。

- 近期输出速度胶囊及其弹窗行已在 dsh `0.2.2-rc.4`（`hapi-deployment` 固定的版本）的实时 Web UI 上检查；插槽注册与开关链路由 `npm test` 覆盖。
- 已在 dsh `0.2.2-rc.1`（三个部署入口的两半均验证；登录与设置流程在本机入口及其 `:9443` 代理上验证）、`0.2.1-rc.2`、`0.2.1-rc.3` 与 `0.2.0-rc.2` 的 Web profile 上验证。
- 声明范围：`engines.dsh >=0.2.0-0 <0.3.0-0`。dsh 0.1.x 不受支持，也未测试；dsh 0.3.x 在插件完成验证前保持在范围之外。dsh 0.2.2 的版本门禁按 prerelease 参与比较，因此 `0.2.2-rc.1` 无需版本豁免即可通过兼容性检查（安装与启动共用同一判定器）。
- dsh 0.2.0 中 profile 级通配绑定（`webserver.host: 0.0.0.0`）会推导出 LAN 权威；本 patch 会保留它们，因此打印出的 LAN URL 无需额外 trusted-host 即可使用。
- 插件行仅适用于 Web profile；没有 `connection` 服务的 profile 中该行保持 inactive，安装也不会生效。
- `npm install -g @deepseek-ai/dsh@<version>` 升级 dsh 不会改动 profile，插件继续可用；升级后重启 `dsh web` 即加载新版本。
- 固定令牌依赖 `connection.browserAuth.launchToken` 字段。若 dsh 改变该结构，配置了令牌时插件会在启动阶段报错；取消令牌配置或升级插件即可。
- 浏览器控制需要 Chrome 120+ 并以“加载已解压”方式装扩展；attach 期间因 `debugger` 权限会显示 Chrome 自动化提示条。无头服务器没有 Chrome，bridge 空转，工具返回 `bridge_disconnected`。
- patch 按 `$DSH_HOME` 与 `$DSH_PROFILE` 解析 `bridge/index.js`；若启动 `dsh web` 时没有这两个变量，则回退到 `~/.dsh` 和 `web` profile。用其他 profile 名时需要设置这两个变量（上游 CLI 会导出它们）。
- 替换后的统计胶囊依赖 `conversation.composer.dock` 插槽契约、`sessionStats` 投影（或其 Chat 节点回退）、`chat` 标准 props，以及 `sessionProjections` 注册表里的 `devPluginsRecentTps`。若 dsh 去掉插槽契约，官方胶囊保持原样；缺少投影时读数回退到分页的 Chat 节点，而较早历史的 `firstTokenTime` 为 null，长会话可能一直不显示。
- 输入框回车改写依赖 dsh 内部 DOM 标记（`[data-composer-card]`、`[data-lexical-editor="true"]`、`[data-trigger-menu]`）。若未来 dsh 改名，监听器找不到输入框便静默失效，恢复上游“回车发送”，不会破坏页面。
- 登录表单包装 `connection.authorizeIndex` 并读取 `browserAuth.isAuthenticated`。若未来 dsh 移除二者，表单会被跳过，裸地址恢复上游纯文本 `401`，插件其余功能继续工作。
- 飞书投递依赖 `agent/status`、`agent/error`、`session/event` 的批准审计事件对，以及 `user-questions/request` waterfall。若未来 dsh 移除其中一项，对应事件类型会静默失效，浏览器半边继续工作。宿主必须能通过 HTTPS 访问 webhook（测试可用回环 HTTP）；消息不重试，设置以明文保存在 profile patch。
- 浏览器通知依赖客户端模块系统、`ctx.uiSession.sessionStatus` 与 `ctx.sessions`；若未来 dsh 移除其中任一项，客户端半边会静默失效，宿主半边继续工作。通知要求页面保持打开，没有 service worker 或 push 订阅。客户端会话列表会把原始 `parentSessionId` 字段投影到行上的 `parentId`；两种形状都会抑制带父链接的行，因此子会话行不会再发通知。
- Token 统计依赖 `ctx.sessionQuery`（`listSessions` 与 `readSession`）、`ctx.workspaceRegistry`（可选；缺失时回退为按目录分组）以及 `ctx.webServer.register`。会话查询服务缺失时，数据路由返回 `503`，页面显示加载错误。
- 固定动作只在启动时执行一次。宿主插件热重载（HMR）可能用 dsh 缓存的每进程令牌重建 Connection 服务，且不会重新打印启动 URL；更换令牌或升级 dsh 后请重启 `dsh web`。

## 开发

```sh
npm install
npm test        # node:test：配置、令牌解析、index 注入、用量折叠与路由鉴权单元测试
```

隔离 home 的端到端验证（不影响真实 profile）：

```sh
export DSH_HOME=$(mktemp -d)
dsh plugin --profile web add "$PWD"
DSH_WEB_TOKEN=dev-token DSH_DEV_PLUGINS_TRUSTED_HOSTS=dsh.test \
  dsh --profile web --host 127.0.0.1 --port 3199 --no-open
# 再通过你的代理打开 http://<非 localhost 地址>:3199/?token=dev-token
```

## 许可证

[MIT](./LICENSE) © 2026 shawn
