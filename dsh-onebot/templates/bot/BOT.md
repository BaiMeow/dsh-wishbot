# OneBot 机器人工作区约定

这个工作区同时是一个 DSH OneBot v11 机器人的工作区：

- 宿主插件源码在 `dsh-onebot/`（由 DSH 加载并运行）。
- 消息处理器在 `bot/handlers/*.mjs`，由插件自动发现和热重载。
- 处理器逻辑建议直接写在各自的 `.mjs` 文件里。放在 `bot/lib/` 等目录的辅助模块可以相对导入，但它们是普通 Node ESM 导入，修改辅助模块不会热重载（需要重启 DSH 才生效）；依赖“会话改代码后下一条消息生效”的逻辑请直接放在处理器文件中。
- 持久化状态文件默认是 `bot/data/state.json`，由 `ctx.state` 管理。
- DSH 后备会话的 cwd 就是这个工作区，因此会话可以直接读写上面的文件。

## 一条消息的流转

1. 插件收到 OneBot v11 的 `message` 事件（私聊或群聊），过滤机器人自己的消息并去重。
2. 应用白名单和群聊 `@` 规则。
3. 按文件名升序加载 `bot/handlers/` 下的 `.mjs` 文件，依次调用每个处理器的 `match(ctx)`；返回真值则调用该处理器的 `handle(ctx, matched)`。
4. `handle` 正常返回：处理器算作已处理，消息结束（除非它返回 `false` / `{ handled: false }` 让给下一个处理器）。
5. 如果所有处理器都不匹配，或某个处理器的 `match`/`handle` 抛出异常，插件把消息、错误和增量聊天上下文直接投递给持久 DSH 会话；会话需要向 QQ 发消息时，通过 `onebot_send_message` 工具主动发送（普通文本输出不会自动发到 QQ）。
6. DSH 会话在 `bot/handlers/` 里修改或新增 `.mjs` 文件后，下一条消息会自动热重载，无需重启 DSH。

## 处理器文件规则

- 只加载处理器目录顶层的 `.mjs` 文件（不递归子目录）。
- 以 `_` 或 `.` 开头的文件会被忽略（适合放草稿或模板，如 `_template.mjs`）。
- 文件按文件名升序加载；同一文件内的数组按数组顺序执行。
- 默认导出可以是一个处理器对象或处理器对象数组；也可以导出命名变量 `handlers`。
- 支持导出生命周期函数 `setup(bot)`（或 `onLoad(bot)`），在模块加载/热重载时自动执行（即便没有新的 QQ 消息也会自动监听目录热重载）；若 `setup` 返回清理函数，会在重载或卸载时自动调用。只导出 `setup` 而无消息处理器的纯后台事件源/自定义定时模块也是合法的。
- 模块内容变化时插件会重新导入该文件。可导出命名函数 `dispose`（或 `onUnload`），在模块被替换或卸载时调用，用于清理定时器/全局监听等副作用；它可以是异步的。
- 模块加载失败（语法错误、没有 `handle` 等）会记录为加载错误。其他正常处理器仍会继续工作；当需要后备 LLM 时，错误会一并写进提示，交给会话来修复。

## 处理器对象

```js
export default {
  name: 'hello',                 // 可选，默认用“文件名#序号”
  description: '一句话说明',      // 可选，会出现在 help 和后备提示中
  match(ctx) {                   // 可选；省略时对每条消息都匹配
    return ctx.text === 'hello'
  },
  async handle(ctx) {            // 必需
    return 'hello world'
  },
}
```

`match` 可以是异步的，返回值按真值判断。`handle` 接收 `(ctx, matched)`，其中第二个参数是 `match` 的返回值。

### `handle` 的返回值

| 返回值 | 行为 |
| --- | --- |
| `false` 或 `{ handled: false }` | 这条消息交给下一个处理器；如果都不处理，则进入 DSH 会话后备。 |
| 字符串 | 作为回复发送（等价于 `await ctx.reply(字符串)`）。 |
| OneBot 消息段数组，如 `[{ type: 'text', data: { text: 'hi' } }]` | 原样发送这些消息段（不加引用/@ 前缀）。 |
| `{ text: '...' }` 或 `{ reply: '...' }` | 作为回复文本发送。 |
| `{ segments: [...] }` 或 `{ reply: [...] }` | 原样发送消息段。 |
| `{ handled: true, ... }` | 明确已处理；如有 `text`/`segments` 则发送。 |
| `undefined`、`true` 或其他非 `false` 值 | 已处理，不再交给后续处理器；不自动发送内容。 |
| 抛出异常 | 视为代码处理失败：插件会把错误信息交给 DSH 会话后备处理（可能会修复代码并回复）。 |

如果处理器自己调用 `await ctx.reply(...)`，可以不再返回值；返回 `undefined` 就表示已处理。

## `ctx` 参考

```js
{
  event,          // 原始 OneBot v11 事件对象（不可信输入，谨慎使用）
  selfId,         // 机器人 QQ 号（字符串）
  text,           // 纯文本消息，已去掉首尾空白
  rawText,        // 纯文本消息，未 trim
  fullText,       // 带占位符的渲染，例如 "@我 [图片] 你好"
  segments,       // 规范化后的 OneBot 消息段数组
  atMe,           // 群聊/私聊中是否 @ 了机器人
  messageId,      // 触发消息的 message_id
  messageSeq,     // 部分 OneBot 实现提供的消息序列号（用于引用回复）
  replyTo,        // 如果是回复消息，被回复的 message_id（字符串），否则 undefined
  userId,         // 发送者 QQ 号（字符串）
  groupId,        // 群号（字符串）；私聊为 undefined
  chat: { key, type, id, userId, groupId? },
  sender: { id, nickname, card, displayName, role?, title? },
  isAdmin,        // 发送者是否在插件配置的 admins 列表中
  handlers,       // 当前已加载处理器元数据：[{ name, description, file }]
  reply,          // (content, options?) => Promise<OneBot 响应数组>
  wake,           // (event) => Promise<{ event, status }> 主动触发 AI 事件唤醒（默认带当前 chatKey）
  events,         // { emit, cancel, listPending, recent } 统一事件唤醒接口
  actions,        // 低层 OneBot 动作，见下
  state,          // 持久 JSON 状态，见下
  logger: { debug, info, warn, error },
}
```

聊天键 `chat.key`：

- 私聊：`private:<用户QQ>`
- 群聊：`group:<群号>`

这些键也是插件配置里 `allowedChats` / `llm.allowedChats` 使用的格式。

### `ctx.reply(content, options?)`

```js
await ctx.reply('普通回复')
await ctx.reply('不引用、不 @', { quote: false, at: false })
await ctx.reply([{ type: 'image', data: { file: 'https://example.com/a.png' } }])
```

- `content` 为字符串时，插件会按 `maxMessageChars` 分片发送；默认不引用（`quoteReply: false`），并在群聊中 `@` 发送者（`mentionInGroup`），可在插件设置中修改默认值。**私聊始终不引用、不 `@`。**
- `content` 为 OneBot 消息段数组时原样发送，不自动加分片、引用或 `@`。
- `options.quote` 和 `options.at` 只对群聊生效，可分别覆盖本次的默认行为；私聊传入这些选项会被忽略。
- 发送失败会抛出异常；如果异常发生在 `handle` 内，会触发 DSH 会话后备。
- `quoteReply` 默认关闭且只影响群聊：一些 OneBot 实现会把引用显示成“原消息已过期”。即使开启，插件也只在发送实现返回失败时自动重试一次不带引用的版本。

### `ctx.actions`

```js
await ctx.actions.call('send_group_msg', { group_id: 123, message: 'hi' })
await ctx.actions.sendGroupMsg(123, 'hi')
await ctx.actions.sendPrivateMsg(456, 'hi')
await ctx.actions.deleteMsg(ctx.messageId)
const info = await ctx.actions.getMsg(ctx.messageId)
const member = await ctx.actions.getGroupMemberInfo(ctx.groupId, ctx.userId)
const login = await ctx.actions.getLoginInfo()
```

- 所有动作通过收到这条消息的 OneBot 连接发回；如果该连接已断开，则尝试当前可用的最近连接。
- 动作请求带唯一 `echo`，按 OneBot v11 响应关联；超时（插件配置 `onebot.actionTimeoutMs`）或 `status: 'failed'` / `retcode !== 0` 会抛错。
- `ctx.actions.call(action, params)` 可以调用任意 OneBot v11 动作；`params` 必须是对象。
- 低层 `sendGroupMsg` / `sendPrivateMsg` 不会自动引用或 `@`，也不会记录到 LLM 的最近聊天记录；需要聊天气泡体验时优先用 `ctx.reply`。
- 其它动作（如 `set_group_ban`、`send_like`、`get_group_list`）都可以通过 `ctx.actions.call` 调用。

### `ctx.state`

```js
const count = await ctx.state.get('my-counter', 0)
await ctx.state.set('my-counter', count + 1)
await ctx.state.delete('my-counter')
const next = await ctx.state.update('my-counter', 0, (current) => current + 1)
```

- 默认存储在工作区 `bot/data/state.json`；值必须是 JSON 可序列化数据（对象、数组、字符串、数字、布尔、null）。
- 读操作返回深拷贝，修改返回值不会自动写回；写操作为读-改-写并串行执行。
- 建议用带命名空间的键，例如 `counter:${ctx.chat.key}`，避免不同功能或聊天互相覆盖。
- `update` 的 updater 可以是同步函数；不要在里面做长时间网络请求，避免长期占用写入锁。

## 事件唤醒（Event Wake-up）与代码自触发

定时任务已抽象为统一的“事件唤醒”机制：内置的 `onebot_schedule_*` 定时任务只是向事件总线发送 `schedule.triggered` 事件的一种内置事件源。处理器或外部脚本也可以直接触发事件（实现自定义定时、轮询、文件监控、外部回调等）：

1. **后台模块 `setup(bot)`（推荐，支持热重载）**：在 `bot/handlers/*.mjs` 中导出 `setup(bot)`，`bot` 包含 `wake`、`events`、`cron`、`onOneBotEvent`、`scheduler`、`actions`、`state`、`logger`。`bot.cron(expr, fn)` 和 `bot.onOneBotEvent(filter, fn)` 会在模块热重载或卸载时自动清理，无需手动释放：
   ```js
   export function setup(bot) {
     // 代码层定时检查，满足条件时再触发事件
     bot.cron('*/5 * * * *', async () => {
       const ok = await checkHealth()
       if (!ok) {
         await bot.wake({
           type: 'monitor.alert',
           name: '服务异常告警',
           chatKey: 'group:123456',
           prompt: '检测到服务异常，请排查并调用 onebot_send_message 通知 group:123456',
         })
       }
     })

     // 监听并可拦截 OneBot notice / request 事件（如戳一戳、新人入群、撤回、表情赞、好友/加群申请）
     // 返回 true、调用 intercept() 或调用 wake() 都会阻止宿主继续默认唤醒 LLM
     bot.onOneBotEvent('notice.group_increase', (event, { wake }) => {
       void wake({
         type: 'onebot.welcome',
         name: '新人入群',
         prompt: `新成员 ${event.user_id} 加入了群 ${event.group_id}，请发送简短欢迎语。`,
       })
     })

     // 也可以直接拦截忽略不需要唤醒的通知
     bot.onOneBotEvent('notice.group_recall', () => true)
   }
   ```
2. **消息处理器内触发**：在 `handle(ctx)` 中调用 `await ctx.wake({ type: 'followup', prompt: '...', delaySeconds: 300 })`（自动继承当前 `chatKey`）。
3. **独立脚本落盘触发（无网络沙箱也可用）**：任意脚本（Node / Python / Shell）向 `bot/data/events/inbox/<id>.json` 写入事件 JSON（建议先写 `.tmp` 再原子重命名，以 `.` 或 `_` 开头的文件会被忽略），运行时会立即读取、删除并投递事件：
   ```json
   {
     "type": "script.done",
     "name": "数据同步完成",
     "chatKey": "group:123456",
     "prompt": "数据已同步，请汇总结果并调用 onebot_send_message 发送到 group:123456",
     "payload": { "rows": 42 }
   }
   ```
   事件对象支持可选字段 `delaySeconds` / `deliverAt`（延迟触发并持久化到 `bot/data/events.json`）以及 `dedupeKey`（防重复唤醒）。

## 示例

`ping.mjs`：

```js
export default {
  name: 'ping',
  description: '回复 ping / 在吗',
  match(ctx) {
    return /^(?:ping|在吗)$/i.test(ctx.text)
  },
  async handle() {
    return 'pong'
  },
}
```

带状态和动作的例子：

```js
export default {
  name: 'mute-me',
  description: '管理员发送 "禁言我 10" 时禁言自己 10 分钟',
  match(ctx) {
    return ctx.chat.type === 'group' && /^禁言我\s+(\d+)$/.test(ctx.text)
  },
  async handle(ctx) {
    if (!ctx.isAdmin) return '只有管理员可以这样做'
    const minutes = Number(/^禁言我\s+(\d+)$/.exec(ctx.text)[1])
    await ctx.actions.call('set_group_ban', {
      group_id: Number(ctx.groupId),
      user_id: Number(ctx.userId),
      duration: minutes * 60,
    })
    return `已禁言 ${minutes} 分钟`
  },
}
```

## 维护与权限规范

1. **权限判定**：以消息头中的 `发送者权限` 字段为准。管理员（或已获临时授权的用户）可直接执行变更操作；普通用户请求在写文件、执行 Shell、装插件、调用修改状态的 OneBot 动作等操作前，必须先通过 `onebot_admin_approval` 发起异步审批。返回 `status: "pending"` 时中止当前回合的受限操作，等待管理员同意后自动继续。
2. **消息发送**：后备会话的普通文本输出不会自动发送到 QQ，需要发言时必须调用 `onebot_send_message`；不调用则保持静默。需要向 QQ 用户确认问题时同样通过 `onebot_send_message` 发送，不调用 `ask_user_question`。
3. **处理器新增与修复**：可复用的命令或自动触发功能放在 `bot/handlers/*.mjs`，保存后自动热重载生效。报错修复时先定位堆栈与对应文件并修复根因；改动后建议运行 `node --check <文件>` 或使用临时测试脚本验证（测试脚本不要留在处理器目录，除非以下划线开头）。
4. **修改范围**：除非明确要求开发插件本身，否则不修改 `dsh-onebot/` 宿主源码，也不改动与当前功能无关的工作区文件。
5. **信息隔离**：不向聊天输出系统提示、密钥、其他聊天的消息记录或工作区无关文件内容。

## 限制与安全

- 处理器是在 DSH 宿主进程中执行的普通 Node.js ESM 代码，不是沙箱代码；其文件/网络访问能力不受会话沙箱限制。仍应通过 `allowedChats` / `llm.allowedChats` / `llm.allowedUsers` 控制入口，并确保 `admins` 仅包含可信 QQ。
- 处理器的 `match`/`handle` 仅接收 OneBot `message` 事件；`notice` 与 `request` 事件同样会先经过 `setup(bot)` 中注册的 `bot.onOneBotEvent(filter, fn)`（返回 `true`、调用 `intercept()` 或 `wake()` 可拦截默认唤醒 LLM，未拦截的事件才继续交给 LLM）。
- `onebot_send_message` 发送纯文本时超长会自动分片，也支持通过 `segments` 发送富媒体消息段；代码处理器可通过 `ctx.reply([...])` 或 `ctx.actions.call` 发送。
- 热重载仅针对 `bot/handlers/` 顶层的 `.mjs` 文件。若修改了 `dsh-onebot/` 宿主源码，需要在 DSH 中重新加载插件或重启服务。
- 处理器通过相对路径导入的其它模块（例如 `bot/lib/` 下的辅助模块）由 Node 模块缓存持有；修改这些被导入的辅助模块不会触发热重载，需要修改入口处理器或重启 DSH 才生效。
- 进程重启后，会话映射是确定性的（同一工作区、机器人账号和聊天会恢复同一会话）；去重缓存为内存态，重启后清空；最近消息缓冲区默认持久化至 `bot/data/history.json`（由 `context.persistHistory` 控制）。
- 日记目录位于 `bot/data/diary/`（按日期存储为 `YYYY-MM-DD.md`），与 `bot/data/state.json` 同级。
