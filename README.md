# dsh-wishbot（OneBot 自编程机器人）

基于 [DeepSeek Harness (DSH)](https://github.com/deepseek-ai) 的 OneBot v11 机器人项目：把 QQ 消息、通知与请求桥接到一个具备**代码热重载、持久记忆日记、统一事件唤醒和异步管理员审批**能力的 DSH 会话工作区。

- 当前插件版本：`dsh-wishbot` `0.6.6`（兼容 `@deepseek-ai/dsh@0.3.0-rc.2`）
- 代码仓库：<https://github.com/BaiMeow/dsh-wishbot>
- 镜像仓库：`ghcr.io/baimeow/dsh-wishbot`
- Helm OCI Chart：`oci://ghcr.io/baimeow/charts/dsh-onebot`

## 核心特性

- **代码优先 + 热重载**：收到的 QQ 消息、通知（`notice`）和请求（`request`）先交给 `bot/handlers/*.mjs` 处理；匹配成功直接由代码响应，不消耗模型调用。新增或修改处理器会在下一条事件前自动热重载。
- **纯主动发送架构**：插件只把事件上下文投递进持久 DSH 会话的 inbox（无回复超时）。模型的思考文本不会自动发往 QQ，需要说话时通过 `onebot_send_message` 主动发送；没被叫到或不想插话时可保持静默。
- **ATRI 人格与双层记忆**：
  - **去 Coding Agent 化**：内置 `atri` preset 与系统提示词过滤，移除默认开发身份与无关技能目录，使会话专注于 QQ 陪伴与对话；新会话启动或轮转时注入第一人称苏醒引导。
  - **短期记忆轮转**：按 `context.idleResetMinutes`（默认 `120` 分钟，设 `0` 关闭）、`maxTurnsPerSession`（默认 `50`）或 `maxSessionChars`（默认 `120000`）自动轮转会话代次，并在轮转前可选生成交接摘要（`handoffSummary`）。
  - **长期日记本**：`bot/data/diary/YYYY-MM-DD.md` 按日持久保存，通过 `diary_read`、`diary_write`、`diary_search` 读写与检索，冷启动时自动附上最近日记摘要；另有可选的轻量备忘卡片 `bot/data/memory/`（`context.memoryEnabled`）。
- **统一事件唤醒与自主节奏**：
  - 定时与一次性提醒统一走事件唤醒总线（`onebot_schedule_*` / `onebot_event_*`）。
  - 可开启“自主看手机”节奏（`events.phoneCheckEnabled`）：在 `checkMinMinutes`–`checkMaxMinutes` 间汇总查看未读群消息，没新消息时不消耗 token；支持免打扰时段（`events.quietHours`）、额外唤醒词（`events.keywords`）和群折叠（`onebot_attention`）。
  - 处理器热重载报错时可自动发出自愈事件（`events.selfHealHandlers`），提醒会话排查修复。
- **媒体与合并转发解析**：通过 `onebot_fetch_media` 展开合并转发聊天记录、查询指定消息附件，或下载图片/媒体到本地查看。
- **异步管理员审批**：非管理员触发敏感操作（写文件、执行命令、跨聊天发消息、写操作 OneBot API 等）时，通过 `onebot_admin_approval` 向管理员 QQ 私聊发送确认请求并立即返回 `pending`（不阻塞聊天）。管理员回复 `同意 <编号>` / `拒绝 <编号>`、引用回复，或使用 `/pending`、`/trust`、`/untrust`、`/trusts` 即可处理。
- **增量上下文持久化**：本地消息缓冲区持久化在 `bot/data/history.json`，基于游标按需注入未见消息、折叠代码命令噪音并解析引用原文。

## 目录结构

```text
.
├── AGENTS.md                 # DSH 会话自动加载的工作区指令
├── bot/
│   ├── BOT.md                # 处理器与 ctx API 的客观参考手册
│   ├── handlers/             # 热重载处理器（*.mjs；_ 或 . 开头忽略）
│   └── data/                 # 运行时数据（state.json、history.json、diary/、memory/ 等）
├── dsh-onebot/               # DSH Host 插件包（npm: dsh-wishbot）
│   ├── index.js              # 插件入口与配置热更新调度
│   ├── client.js             # DSH Web Settings 配置页
│   ├── cordis.patch.yml      # Bundle 默认配置补丁
│   ├── lib/                  # 核心模块（config、schema、runtime、transport、handlers、
│   │                         #          context、diary、persona、events、scheduler、
│   │                         #          attention、approval、tools、prompt、llm、onebot、state、workspace）
│   └── templates/            # 首次运行脚手架模板
├── deploy/
│   ├── Dockerfile            # 打包 @deepseek-ai/dsh 与本插件的容器镜像
│   ├── onebot.overlay.patch.yml
│   ├── helm/dsh-onebot/      # Kubernetes Helm Chart
│   └── README.md             # 容器与集群部署说明
└── tests/                    # 单元与集成测试（node --test）及 mock-onebot.mjs
```

## 工作流程

1. OneBot v11 客户端（NapCat、LLOneBot、Lagrange、go-cqhttp 等）通过反向或正向 WebSocket 将事件发给 `dsh-onebot`。
2. 插件先按文件名顺序执行 `bot/handlers/*.mjs` 中的匹配处理器；命中则直接处理（消息、通知、请求均可拦截）。
3. 未命中或处理器抛错时，插件将时间、聊天、发送者与权限标记、触发原因、错误摘要、引用原文及增量上下文投递到持久 DSH 会话的 inbox。
4. 会话按需调用内置工具完成对话、查记忆、看图、定提醒或执行任务；需要回复 QQ 时调用 `onebot_send_message`。
5. 涉及高风险操作且发送者不是管理员（也无临时授权）时，工具守卫会拦截并要求先调用 `onebot_admin_approval`；管理员同意后会话自动唤醒继续执行。
6. 若会话新增或修改了 `bot/handlers/*.mjs`，下一条事件会自动热重载生效。

## 内置工具一览

| 分类 | 工具 | 说明 |
| --- | --- | --- |
| 消息与查询 | `onebot_send_message` / `onebot_list_chats` / `onebot_get_history` / `onebot_call_action` / `onebot_status` | 主动发消息、查看在线聊天与历史、调用扩展 OneBot API、查看运行状态 |
| 媒体解析 | `onebot_fetch_media` | 展开合并转发、读取指定消息正文/附件、下载媒体 URL |
| 日记与记忆 | `diary_read` / `diary_write` / `diary_search` / `onebot_memory_read` / `onebot_memory_write` | 读写与检索按日保存的长期日记；读写可选的简短备忘卡片 |
| 定时与事件 | `onebot_schedule_create` / `list` / `delete` / `toggle`、`onebot_event_emit` / `list` / `cancel` | 管理 cron/一次性定时提醒与即时或延迟唤醒事件 |
| 自主节奏 | `onebot_attention` | 查看未读红点与下次看手机时间、预约回看（`check_in`）、群免打扰（`mute` / `unmute`） |
| 权限审批 | `onebot_admin_approval` | 为非管理员请求提交异步管理员确认 |

## 快速开始与验证

插件配置已接入 DSH **Settings → OneBot 机器人**（英文界面为 **OneBot bot**），多数行为配置保存后**实时生效**，仅连接和工作区路径等结构变更会重启运行时。

默认使用反向 WebSocket，监听 `ws://127.0.0.1:8765/`。在 OneBot 客户端配好反向 WS 地址后可做快速检查：

- 发送 `ping` → 回复 `pong`（`bot/handlers/ping.mjs`）
- 发送 `echo 你好` → 回复 `你好`（`bot/handlers/echo.mjs`）
- 发送 `帮助` → 列出当前处理器（`bot/handlers/help.mjs`）
- 发送 `flip` → 回复“正面”或“反面”（`bot/handlers/flip.mjs`，演示会话自编程热加载）
- 发送普通聊天 → 进入 DSH 会话后备，由 `onebot_send_message` 主动回复
- 访问 `http://127.0.0.1:8765/_onebot/health` → 查看连接、处理器、加载错误和配置摘要（配置了 token 时需带 `Authorization: Bearer <token>` 或 `?access_token=<token>`）

### 常用配置分组

详细字段说明见 [dsh-onebot/README.md](dsh-onebot/README.md) 与 [bot/BOT.md](bot/BOT.md)：

- **连接（`onebot.*`）**：`reverse` / `forward` 模式、地址端口、路径、`accessTokenEnv`（推荐）与 `allowedOrigins`。
- **访问与审批（`allowedChats` / `admins` / `approval.*`）**：`approval.mode`（`standard` / `strict` / `off`）、`ttlMinutes`（默认 `30`）、`grantMinutes`（默认 `15`）。
- **上下文与记忆（`context.*`）**：`persistHistory`、`maxChats`、`bootstrapMessages`、`deltaMessages`、`filterHandlerNoise`、`resolveQuote`、`idleResetMinutes`、`maxTurnsPerSession`、`maxSessionChars`、`handoffSummary`、`memoryEnabled`、`memoryMaxChars`。
- **事件与自主节奏（`events.*`）**：`selfHealHandlers`、`phoneCheckEnabled`、`checkMinMinutes`、`checkMaxMinutes`、`keywords`、`quietHours`。
- **模型与会话（`sessionMode` / `llm.*`）**：推荐 `sessionMode: 'bot'`（跨聊天共享一个独立持久 Agent）；支持自定义 `provider` / `model` / `reasoningEffort` / `agentPreset`。

## 容器与 Kubernetes 部署

`deploy/` 提供开箱即用的容器镜像与 Helm Chart：

- [deploy/Dockerfile](deploy/Dockerfile)：基于 Node 24，打包 `@deepseek-ai/dsh@0.3.0-rc.2` 与本插件；容器内 DSH Web 监听 `127.0.0.1` 并通过 TCP relay 对外暴露端口。
- [deploy/helm/dsh-onebot](deploy/helm/dsh-onebot)：单副本 Deployment、`DSH_HOME` 与 `/workspace` PVC、Web 与 OneBot Service；支持通过 `dsh.providers` 接入外部 OpenAI / Anthropic / OpenRouter / 自定义网关，并通过 `dsh.webTools` 配置 DeepSeek 搜索/抓取路由。
- [deploy/README.md](deploy/README.md)：部署细节、Secret、模型路由与验证步骤。

CI/CD（[`.github/workflows/container.yml`](.github/workflows/container.yml)）：
- 推送 `main`、`v*` tag 或手动触发时运行测试、`helm lint --strict` 并构建推送容器镜像到 `ghcr.io/baimeow/dsh-wishbot`。
- 推送 `v*` tag 或手动触发时额外打包推送 Helm OCI Chart。
- 真实的 QQ 号、私有网关等配置请放在被 `.gitignore` 忽略的 `deploy/values.local.yaml` 中，密钥通过 Kubernetes Secret 注入。

## 测试

```bash
node --test tests/context.test.mjs tests/unit.test.mjs tests/approval.test.mjs \
  tests/runtime-reload.test.mjs tests/forward-mode.test.mjs tests/tools-scheduler.test.mjs \
  tests/events.test.mjs tests/autonomy.test.mjs tests/diary-persona.test.mjs
```

仓库内还包含 `tests/notice-filter.test.mjs`、`tests/persona-skill-filter.test.mjs` 可单独运行：

```bash
node --test tests/notice-filter.test.mjs tests/persona-skill-filter.test.mjs
```

本地连调反向 WebSocket 可以使用最小测试客户端：

```bash
node tests/mock-onebot.mjs code
node tests/mock-onebot.mjs group "ping"
```

## 安全提醒

- 处理器代码在 DSH Host 进程中以 Node.js 权限运行，不属于沙箱隔离代码。
- 建议显式配置 `allowedChats`、`llm.allowedChats` 与 `llm.allowedUsers` 限定可用范围；`admins` 是可信权限边界，切勿添加不可信账号。
- 非管理员请求在 `approval.mode: 'standard'` 下默认无法直接调用高风险工具，必须经 `admins` 中的管理员确认。
- 反向 WS 默认仅监听回环地址并拒绝带 `Origin` 的升级请求；绑定非回环地址时必须设置 `onebot.accessTokenEnv`（推荐）或 `onebot.accessToken`。
