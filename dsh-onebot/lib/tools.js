/**
 * Model-callable messaging, scheduling, media, attention, and status tools for DSH Agents.
 *
 * Compact 7-tool surface (plus `ask_admin` registered per-agent in `llm.js`):
 * - `send_message`: send QQ messages proactively (text, segments, optional @).
 * - `chat_history`: list recent chats or read recent messages in a chat.
 * - `qq_action`: call extended OneBot v11 actions.
 * - `fetch_media`: expand forward messages, inspect a message, or download media URLs.
 * - `status`: inspect connection, handlers, events, attention, and schedules.
 * - `schedule`: unified create/list/cancel/toggle for recurring cron, one-shot timers, and immediate wake-up events.
 * - `attention`: inspect unread badges, schedule a quick check-in, or mute/unmute noisy groups.
 *
 * Diary (`bot/data/diary/YYYY-MM-DD.md`) and optional memory cards (`bot/data/memory/`)
 * are plain text/Markdown files edited directly with the agent's built-in file tools.
 */

import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { chatAllowed } from './config.js'
import { extractMedia, normalizeSegments, oneBotId, plainChatText, segmentToDisplay } from './onebot.js'

const MAX_MEDIA_BYTES = 10 * 1024 * 1024
const MEDIA_FETCH_TIMEOUT_MS = 15_000

export const SEND_MESSAGE_TOOL = 'send_message'
export const CHAT_HISTORY_TOOL = 'chat_history'
export const QQ_ACTION_TOOL = 'qq_action'
export const FETCH_MEDIA_TOOL = 'fetch_media'
export const STATUS_TOOL = 'status'
export const SCHEDULE_TOOL = 'schedule'
export const ATTENTION_TOOL = 'attention'

export const SAFE_TOOLS = [
  SEND_MESSAGE_TOOL,
  CHAT_HISTORY_TOOL,
  STATUS_TOOL,
  FETCH_MEDIA_TOOL,
]

export function parseChatKey(raw) {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  const match = /^(private|group):([A-Za-z0-9_-]+)$/.exec(trimmed)
  if (!match) return undefined
  const type = match[1]
  const id = match[2]
  return {
    type,
    id,
    key: `${type}:${id}`,
    groupId: type === 'group' ? id : undefined,
    userId: type === 'private' ? id : undefined,
  }
}

function formatTime(ms, timeZone) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return null
  try {
    return new Intl.DateTimeFormat('zh-CN', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    }).format(new Date(ms))
  } catch {
    return new Date(ms).toISOString()
  }
}

const READ_ONLY_ONEBOT_ACTION_PREFIXES = ['get_', 'can_send_', 'check_']

/**
 * Whether a raw OneBot v11 action is a read-only query that does not mutate state.
 * @param {unknown} action OneBot action name.
 */
export function isReadOnlyOneBotAction(action) {
  if (typeof action !== 'string') return false
  const normalized = action.trim().toLowerCase()
  return READ_ONLY_ONEBOT_ACTION_PREFIXES.some((prefix) => normalized.startsWith(prefix))
}

function isNonAdminRestricted(context) {
  return context !== undefined && context.isAdmin !== true && context.approved !== true
}

function isTargetAllowed(config, chatKey) {
  if (chatAllowed(config.allowedChats, chatKey)) return true
  if (chatKey.startsWith('private:')) {
    const userId = chatKey.slice('private:'.length)
    if (Array.isArray(config.admins) && config.admins.includes(userId)) return true
  }
  return false
}

/**
 * Create the compact tool definitions bound to a live runtime.
 * @param {object} deps runtime collaborators.
 * @param {() => any} deps.getConfig returns current normalized config.
 * @param {() => any} deps.getTransport returns OneBotTransport.
 * @param {() => any} deps.getHistory returns RecentHistory.
 * @param {() => any} deps.getScheduler returns ScheduleManager.
 * @param {() => any} [deps.getEvents] returns EventBus.
 * @param {() => any} [deps.getAttention] returns AttentionManager.
 * @param {() => any} [deps.getHandlersSummary] returns HandlerEngine summary.
 * @param {() => any} [deps.getLastError] returns last runtime error snapshot.
 * @param {(agent: any) => any} deps.getRequestContext returns active QQ message context for an Agent (if any).
 * @param {(chat: any, content: any, connection: any, options?: any) => Promise<any[]>} deps.sendRaw sends a QQ message.
 */
export function createOneBotTools({
  getConfig,
  getTransport,
  getHistory,
  getScheduler,
  getEvents,
  getAttention,
  getHandlersSummary,
  getLastError,
  getRequestContext,
  sendRaw,
}) {
  const sendMessageTool = defineTool({
    name: SEND_MESSAGE_TOOL,
    description: '向 QQ 好友或群聊发送一条消息。我心里的想法不会自动发到 QQ，想说话时就调用这个工具（不想回话也可以不调用，安静待着）。QQ 不支持 Markdown，要写自然简短的口语纯文本，不要使用代码块、反引号或复杂长句。',
    parameters: {
      chatKey: {
        type: 'string',
        description: '目标聊天标识，格式为 "group:<群号>" 或 "private:<QQ号>"。回复当前聊天时可省略；主动找别人或换群说话时填写。',
      },
      text: {
        type: 'string',
        description: '要发送的纯文本内容。用自然、简短、适合 QQ 聊天的口语短句。text 和 segments 二选一。',
      },
      segments: {
        type: 'array',
        description: '可选的富媒体消息段数组（例如图片、@、表情等），用来代替纯文本。',
        items: {
          type: 'object',
          properties: {
            type: { type: 'string', required: true },
            data: { type: 'object', additionalProperties: true },
          },
          additionalProperties: true,
        },
      },
      at: {
        type: 'string',
        description: '可选：在群聊消息开头 @ 某位群友的 QQ 号。',
      },
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean', required: true },
          chatKey: { type: 'string' },
          chunks: { type: 'integer' },
          messageIds: { type: 'array', items: { type: 'string' } },
          error: { type: 'string' },
        },
        additionalProperties: false,
      },
      render: (_args, result) => [{
        type: 'text',
        text: result.ok
          ? `已发送消息到 ${result.chatKey}（共 ${result.chunks ?? 1} 条）。`
          : `发送消息失败：${result.error ?? '未知错误'}`,
      }],
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const config = getConfig()
      const context = getRequestContext(exec?.agent)
      const requestedKey = typeof args?.chatKey === 'string' && args.chatKey.trim() !== ''
        ? args.chatKey.trim()
        : context?.chatKey

      if (!requestedKey) {
        return { ok: false, error: '缺少目标 chatKey（例如 "group:123456" 或 "private:789012"）。' }
      }
      const targetChat = parseChatKey(requestedKey)
      if (targetChat === undefined) {
        return { ok: false, error: `无效的 chatKey "${requestedKey}"，格式必须为 private:<id> 或 group:<id>。` }
      }
      if (isNonAdminRestricted(context) && targetChat.key !== context.chatKey) {
        return {
          ok: false,
          chatKey: targetChat.key,
          error: '非管理员消息在获得管理员审批前只能向当前聊天发送消息，不能向其他聊天发送消息。请先调用 ask_admin。',
        }
      }
      if (!isTargetAllowed(config, targetChat.key)) {
        return {
          ok: false,
          chatKey: targetChat.key,
          error: `目标聊天 "${targetChat.key}" 不在允许的聊天列表（allowedChats）中。`,
        }
      }

      const hasSegments = Array.isArray(args?.segments) && args.segments.length > 0
      const cleanedText = typeof args?.text === 'string' ? plainChatText(args.text) : ''
      if (!hasSegments && cleanedText === '') {
        return { ok: false, chatKey: targetChat.key, error: '必须提供非空的 text 或 segments。' }
      }

      const explicitAt = typeof args?.at === 'string' && args.at.trim() !== '' ? args.at.trim() : undefined
      const recordSource = typeof context?.source === 'string' && context.source !== '' ? context.source : 'llm'
      const useAt = explicitAt !== undefined && targetChat.type === 'group'
      const chatForSend = useAt ? { ...targetChat, userId: explicitAt } : targetChat
      const sendOptions = { record: true, source: recordSource, at: useAt, quote: false }

      const content = hasSegments ? args.segments : cleanedText
      try {
        const responses = await sendRaw(chatForSend, content, context?.connection, sendOptions)
        const messageIds = (responses ?? [])
          .map((item) => (item?.message_id !== undefined && item?.message_id !== null ? String(item.message_id) : undefined))
          .filter(Boolean)
        return {
          ok: true,
          chatKey: targetChat.key,
          chunks: Array.isArray(responses) ? responses.length : 1,
          messageIds,
        }
      } catch (error) {
        return {
          ok: false,
          chatKey: targetChat.key,
          error: error?.message ?? String(error),
        }
      }
    },
  })

  const chatHistoryTool = defineTool({
    name: CHAT_HISTORY_TOOL,
    description: '查看 QQ 聊天列表或翻看某个聊天最近的聊天记录。传 action="list" 列出最近聊天和在线状态；传 action="messages"（默认，在聊天里省略 chatKey 即当前聊天）查看消息记录。',
    parameters: {
      action: {
        type: 'string',
        description: '可选："list"（聊天列表）或 "messages"（消息记录，默认）。',
      },
      chatKey: {
        type: 'string',
        description: '目标聊天标识（private:<QQ号> 或 group:<群号>），查看当前聊天时可省略。',
      },
      limit: {
        type: 'integer',
        description: '最多查看多少条最近消息。',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
      },
      render: (_args, result) => [{
        type: 'text',
        text: result.ok === false ? `读取聊天记录失败：${result.error ?? '未知错误'}` : JSON.stringify(result, null, 2),
      }],
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const config = getConfig()
      const transport = getTransport()
      const history = getHistory()
      const context = getRequestContext(exec?.agent)
      const restricted = isNonAdminRestricted(context)
      const rawAction = typeof args?.action === 'string' ? args.action.trim().toLowerCase() : ''
      const requestedKey = typeof args?.chatKey === 'string' && args.chatKey.trim() !== ''
        ? args.chatKey.trim()
        : context?.chatKey

      const wantList = rawAction === 'list' || (rawAction === '' && !requestedKey)
      if (wantList) {
        const allRecent = history.listChats().map((item) => ({
          chatKey: item.chatKey,
          messageCount: item.messageCount,
          lastMessageAt: formatTime(item.lastTime, config.timeZone),
        }))
        return {
          ok: true,
          action: 'list',
          connected: Boolean(transport?.hasConnection?.()),
          currentChat: context?.chatKey ?? null,
          allowedChats: restricted
            ? (context?.chatKey ? [context.chatKey] : [])
            : [...(config.allowedChats ?? [])],
          admins: restricted ? [] : [...(config.admins ?? [])],
          recentChats: restricted
            ? allRecent.filter((item) => item.chatKey === context?.chatKey)
            : allRecent,
        }
      }

      if (!requestedKey) {
        return { ok: false, error: '请提供 chatKey（例如 "group:123456" 或 "private:789012"），或传 action="list"。' }
      }
      const targetChat = parseChatKey(requestedKey)
      if (targetChat === undefined) {
        return { ok: false, error: `无效的 chatKey "${requestedKey}"。` }
      }
      if (restricted && targetChat.key !== context.chatKey) {
        return { ok: false, chatKey: targetChat.key, error: '非管理员消息不能读取其他聊天的消息记录。' }
      }
      const entries = history.snapshot(targetChat.key)
      const limit = Number.isInteger(args?.limit) && args.limit > 0 ? args.limit : entries.length
      const sliced = entries.slice(-limit).map((entry) => ({
        role: entry.role,
        name: entry.name ?? '',
        userId: entry.userId ?? null,
        time: formatTime(entry.time, config.timeZone),
        text: entry.text ?? '',
      }))
      return { ok: true, action: 'messages', chatKey: targetChat.key, messages: sliced }
    },
  })

  const qqActionTool = defineTool({
    name: QQ_ACTION_TOOL,
    description: '执行扩展的 QQ OneBot 操作（例如查询群列表 get_group_list、群成员 get_group_member_list、好友资料 get_stranger_info、点赞 send_like、撤回 delete_msg 等）。普通发消息请直接用 send_message。',
    parameters: {
      action: {
        type: 'string',
        required: true,
        description: '要执行的 QQ OneBot 操作名。',
      },
      params: {
        type: 'object',
        description: '可选的参数对象。',
        additionalProperties: true,
      },
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean', required: true },
          action: { type: 'string', required: true },
          data: { type: 'json' },
          error: { type: 'string' },
        },
        additionalProperties: false,
      },
      render: (_args, result) => [{
        type: 'text',
        text: result.ok
          ? `OneBot action ${result.action} 成功：${JSON.stringify(result.data)}`
          : `OneBot action ${result.action} 失败：${result.error ?? '未知错误'}`,
      }],
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const action = typeof args?.action === 'string' ? args.action.trim() : ''
      if (action === '') return { ok: false, action: '', error: 'action 不能为空。' }
      const params = args?.params !== null && typeof args?.params === 'object' && !Array.isArray(args.params)
        ? args.params
        : {}
      const transport = getTransport()
      const context = getRequestContext(exec?.agent)
      if (isNonAdminRestricted(context) && !isReadOnlyOneBotAction(action)) {
        return {
          ok: false,
          action,
          error: '非管理员消息在获得管理员审批前只能调用只读 OneBot 查询动作。请先调用 ask_admin。',
        }
      }
      try {
        const data = await transport.request(action, params, { connection: context?.connection })
        return { ok: true, action, data: data ?? null }
      } catch (error) {
        return { ok: false, action, error: error?.message ?? String(error) }
      }
    },
  })

  const scheduleTool = defineTool({
    name: SCHEDULE_TOOL,
    description: '统一管理自己的闹钟、周期提醒和待触发唤醒事件。action="set" 创建（支持 cron / runAt / delaySeconds，三者都不填则立刻触发一次）；action="list" 查看全部定时任务与待触发事件；action="cancel" 按 ID 删除/取消；action="toggle" 开启或暂停定时任务。',
    parameters: {
      action: {
        type: 'string',
        required: true,
        description: '操作："set"、"list"、"cancel" 或 "toggle"。',
      },
      id: {
        type: 'string',
        description: 'cancel / toggle 时要操作的任务或事件 ID。',
      },
      enabled: {
        type: 'boolean',
        description: 'toggle 时使用：true 为启用，false 为暂停。',
      },
      name: {
        type: 'string',
        description: 'set 时使用：简短好懂的提醒名称。',
      },
      prompt: {
        type: 'string',
        description: 'set 时使用：到点醒来时给自己看的备忘内容。如需发 QQ 消息，写上目标 chatKey 并提醒自己调用 send_message。',
      },
      cron: {
        type: 'string',
        description: 'set 时可选：标准 5 位 cron 周期表达式（分 时 日 月 周），例如每天 8:30 是 "30 8 * * *"。',
      },
      runAt: {
        type: 'string',
        description: 'set 时可选：一次性提醒的 ISO-8601 时间（例如 "2026-12-18T09:00:00+08:00"）。',
      },
      delaySeconds: {
        type: 'number',
        description: 'set 时可选：多少秒后提醒（0 表示立刻，>0 为一次性倒计时）。',
      },
      chatKey: {
        type: 'string',
        description: 'set 时可选：关联的 QQ 聊天（group:<群号> 或 private:<QQ号>），默认当前聊天。',
      },
      maxRuns: {
        type: 'integer',
        description: 'set 时可选：周期提醒最多触发几次后自动关闭。',
      },
      limit: {
        type: 'integer',
        description: 'list 时可选：最多列出多少条最近事件记录（默认 20）。',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
      },
      render: (_args, result) => [{
        type: 'text',
        text: (() => {
          if (!result.ok) return `操作提醒失败：${result.error ?? '未知错误'}`
          if (result.action === 'set') {
            if (result.kind === 'event') {
              return result.status === 'scheduled'
                ? `已预约提醒 #${result.event.id}（${result.event.name}），触发时间：${result.event.deliverAtFormatted ?? '稍后'}。`
                : `已触发提醒 #${result.event.id}（${result.event.name}，状态：${result.status}）。`
            }
            return `已创建定时任务 #${result.task.id}（${result.task.name}），下次触发：${result.task.nextRunAtFormatted ?? '无'}。`
          }
          if (result.action === 'cancel') {
            return result.cancelled ? `已取消提醒 #${result.id}。` : `未找到提醒 #${result.id}。`
          }
          if (result.action === 'toggle') {
            return `定时任务 #${result.task.id} 已${result.task.enabled ? '启用' : '停用'}。`
          }
          return JSON.stringify(result, null, 2)
        })(),
      }],
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const config = getConfig()
      const scheduler = getScheduler()
      const events = typeof getEvents === 'function' ? getEvents() : undefined
      const context = getRequestContext(exec?.agent)
      const restricted = isNonAdminRestricted(context)
      const action = typeof args?.action === 'string' ? args.action.trim().toLowerCase() : ''

      if (action === 'list') {
        const filter = (item) => !restricted || item.chatKey === context?.chatKey
        const tasks = scheduler
          ? scheduler.list().filter(filter).map((task) => ({
            ...task,
            nextRunAtFormatted: formatTime(task.nextRunAt, config.timeZone),
            lastRunAtFormatted: formatTime(task.lastRunAt, config.timeZone),
          }))
          : []
        const pendingEvents = events
          ? events.listPending().filter(filter).map((item) => ({
            ...item,
            deliverAtFormatted: formatTime(item.deliverAt, config.timeZone),
          }))
          : []
        const limit = Number.isInteger(args?.limit) && args.limit > 0 ? args.limit : 20
        const recentEvents = events
          ? events.recent(limit).filter(filter).map((item) => ({
            ...item,
            atFormatted: formatTime(item.at, config.timeZone),
          }))
          : []
        return { ok: true, action: 'list', timeZone: config.timeZone, tasks, pendingEvents, recentEvents }
      }

      if (action === 'set') {
        const prompt = typeof args?.prompt === 'string' ? args.prompt.trim() : ''
        if (prompt === '') {
          return { ok: false, action: 'set', error: 'set 操作必须提供非空的 prompt。' }
        }
        const chatKey = typeof args?.chatKey === 'string' && args.chatKey.trim() !== ''
          ? args.chatKey.trim()
          : context?.chatKey
        if (chatKey !== undefined) {
          const parsedChat = parseChatKey(chatKey)
          if (parsedChat === undefined) {
            return { ok: false, action: 'set', error: `无效的 chatKey "${chatKey}"。` }
          }
          if (restricted && parsedChat.key !== context.chatKey) {
            return { ok: false, action: 'set', error: '非管理员消息在获得管理员审批前只能为当前聊天创建提醒。请先调用 ask_admin。' }
          }
          if (!isTargetAllowed(config, parsedChat.key)) {
            return { ok: false, action: 'set', error: `目标聊天 "${parsedChat.key}" 不在允许的聊天列表中。` }
          }
        } else if (restricted) {
          return { ok: false, action: 'set', error: '非管理员消息在获得管理员审批前只能为当前聊天创建提醒。请先调用 ask_admin。' }
        }

        const hasCron = typeof args?.cron === 'string' && args.cron.trim() !== ''
        const hasRunAt = typeof args?.runAt === 'string' && args.runAt.trim() !== ''
        const hasDelay = typeof args?.delaySeconds === 'number' && Number.isFinite(args.delaySeconds)
        const isImmediate = !hasCron && !hasRunAt && (!hasDelay || args.delaySeconds <= 0)

        try {
          if (isImmediate && events) {
            const emitted = await events.emit({
              type: 'custom.reminder',
              name: args?.name,
              source: 'tool',
              prompt,
              chatKey,
              sessionId: exec?.agent?.id,
              delaySeconds: 0,
            })
            return {
              ok: true,
              action: 'set',
              kind: 'event',
              status: emitted.status,
              event: {
                ...emitted.event,
                deliverAtFormatted: formatTime(emitted.event.deliverAt, config.timeZone),
              },
            }
          }
          if (!scheduler) return { ok: false, action: 'set', error: '定时任务管理器不可用。' }
          const created = await scheduler.create({
            name: args?.name,
            prompt,
            cron: args?.cron,
            runAt: args?.runAt,
            delaySeconds: args?.delaySeconds,
            chatKey,
            maxRuns: args?.maxRuns,
            sessionId: exec?.agent?.id,
          })
          return {
            ok: true,
            action: 'set',
            kind: 'schedule',
            task: {
              ...created,
              nextRunAtFormatted: formatTime(created.nextRunAt, config.timeZone),
            },
          }
        } catch (error) {
          return { ok: false, action: 'set', error: error?.message ?? String(error) }
        }
      }

      if (action === 'cancel') {
        const id = String(args?.id ?? '').trim()
        if (id === '') return { ok: false, action: 'cancel', error: 'cancel 操作必须提供 id。' }
        if (scheduler) {
          const existingTask = scheduler.list().find((item) => item.id === id)
          if (existingTask !== undefined) {
            if (restricted && existingTask.chatKey !== context.chatKey) {
              return { ok: false, action: 'cancel', id, cancelled: false, error: '非管理员消息只能取消当前聊天的提醒。' }
            }
            const deleted = await scheduler.remove(id)
            return { ok: deleted, action: 'cancel', id, cancelled: deleted }
          }
        }
        if (events) {
          const existingEvent = events.getPending(id)
          if (existingEvent !== undefined) {
            if (restricted && existingEvent.chatKey !== context.chatKey) {
              return { ok: false, action: 'cancel', id, cancelled: false, error: '非管理员消息只能取消当前聊天的提醒。' }
            }
            const cancelled = await events.cancel(id)
            return { ok: cancelled, action: 'cancel', id, cancelled }
          }
        }
        return { ok: false, action: 'cancel', id, cancelled: false }
      }

      if (action === 'toggle') {
        const id = String(args?.id ?? '').trim()
        if (id === '') return { ok: false, action: 'toggle', error: 'toggle 操作必须提供 id。' }
        if (typeof args?.enabled !== 'boolean') return { ok: false, action: 'toggle', error: 'toggle 操作必须提供布尔值 enabled。' }
        if (!scheduler) return { ok: false, action: 'toggle', error: '定时任务管理器不可用。' }
        if (restricted) {
          const existing = scheduler.list().find((item) => item.id === id)
          if (existing !== undefined && existing.chatKey !== context.chatKey) {
            return { ok: false, action: 'toggle', error: '非管理员消息在获得管理员审批前只能修改当前聊天的定时任务。请先调用 ask_admin。' }
          }
        }
        try {
          const updated = await scheduler.setEnabled(id, args.enabled)
          if (updated === undefined) return { ok: false, action: 'toggle', error: `未找到定时任务 #${id}。` }
          return {
            ok: true,
            action: 'toggle',
            task: {
              ...updated,
              nextRunAtFormatted: formatTime(updated.nextRunAt, config.timeZone),
            },
          }
        } catch (error) {
          return { ok: false, action: 'toggle', error: error?.message ?? String(error) }
        }
      }

      return { ok: false, error: 'action 必须是 set、list、cancel 或 toggle。' }
    },
  })

  const statusTool = defineTool({
    name: STATUS_TOOL,
    description: '查看当前 QQ 在线状态、定时提醒、事件队列和后台小功能的运行状况。',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
      },
      render: (_args, result) => [{
        type: 'text',
        text: JSON.stringify(result, null, 2),
      }],
    },
    isConcurrencySafe: () => true,
    async execute(_args, exec) {
      const transport = getTransport()
      const scheduler = getScheduler()
      const events = typeof getEvents === 'function' ? getEvents() : undefined
      const handlers = typeof getHandlersSummary === 'function' ? getHandlersSummary() : { files: 0, handlers: [], errors: [], loadedAt: 0 }
      const lastError = typeof getLastError === 'function' ? getLastError() : undefined
      const context = getRequestContext(exec?.agent)
      if (isNonAdminRestricted(context)) {
        return {
          connected: Boolean(transport?.hasConnection?.()),
          handlerCount: handlers.handlers?.length ?? 0,
        }
      }
      return {
        connected: Boolean(transport?.hasConnection?.()),
        handlers,
        events: events ? events.summary() : null,
        attention: typeof getAttention === 'function' ? getAttention()?.summary?.() ?? null : null,
        schedules: scheduler ? scheduler.summary() : null,
        lastError: lastError ? { at: lastError.at, context: lastError.context, name: lastError.name, message: lastError.message } : null,
      }
    },
  })

  const fetchMediaTool = defineTool({
    name: FETCH_MEDIA_TOOL,
    description: '查看 QQ 里的合并转发聊天记录（forwardId）、某条消息的正文和图片/附件（messageId），或者把图片/媒体链接下载到本地以便查看（url）。三者每次只填一个。',
    parameters: {
      forwardId: {
        type: 'string',
        description: '要展开查看的合并转发消息 ID。',
      },
      messageId: {
        type: 'string',
        description: '要查看详情的消息 ID。',
      },
      url: {
        type: 'string',
        description: '要下载到本地查看的 http(s) 图片或媒体链接（最大 10 MB）。',
      },
      filename: {
        type: 'string',
        description: '可选：保存时的文件名（例如 "photo.png"）。',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
      },
      render: (_args, result) => [{
        type: 'text',
        text: result.ok ? JSON.stringify(result, null, 2) : `获取媒体失败：${result.error ?? '未知错误'}`,
      }],
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const config = getConfig()
      const transport = getTransport()
      const context = getRequestContext(exec?.agent)
      const hasForward = typeof args?.forwardId === 'string' && args.forwardId.trim() !== ''
      const hasMessage = typeof args?.messageId === 'string' && args.messageId.trim() !== ''
      const hasUrl = typeof args?.url === 'string' && args.url.trim() !== ''
      const modes = [hasForward, hasMessage, hasUrl].filter(Boolean).length
      if (modes !== 1) {
        return { ok: false, error: '请只提供 forwardId、messageId 或 url 中的一项。' }
      }

      if (hasForward) {
        try {
          const data = await transport.request('get_forward_msg', { id: args.forwardId.trim() }, { connection: context?.connection })
          const rawMessages = Array.isArray(data?.messages) ? data.messages : (Array.isArray(data) ? data : [])
          const messages = rawMessages.slice(0, 50).map((item) => {
            const payload = item?.data && typeof item.data === 'object' ? item.data : item
            const segments = normalizeSegments({ message: payload?.content ?? payload?.message })
            const text = segments.map((seg) => segmentToDisplay(seg, '')).join('').trim()
            const sender = payload?.sender?.nickname || payload?.name || payload?.nickname || payload?.user_id || '未知'
            return {
              sender: String(sender),
              text,
              media: extractMedia(segments),
            }
          })
          return { ok: true, kind: 'forward', count: rawMessages.length, messages }
        } catch (error) {
          return { ok: false, error: error?.message ?? String(error) }
        }
      }

      if (hasMessage) {
        try {
          const data = await transport.request('get_msg', { message_id: oneBotId(args.messageId.trim()) }, { connection: context?.connection })
          const segments = normalizeSegments(data)
          const text = segments.map((seg) => segmentToDisplay(seg, '')).join('').trim()
          return {
            ok: true,
            kind: 'message',
            messageId: args.messageId.trim(),
            text,
            media: extractMedia(segments),
          }
        } catch (error) {
          return { ok: false, error: error?.message ?? String(error) }
        }
      }

      // Download URL into bot/data/media/
      if (isNonAdminRestricted(context)) {
        return { ok: false, error: '非管理员消息在获得管理员审批前不能直接下载外部 URL。请先调用 ask_admin。' }
      }
      let parsedUrl
      try {
        parsedUrl = new URL(args.url.trim())
        if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
          throw new Error('only http and https URLs are supported')
        }
      } catch (error) {
        return { ok: false, error: `无效的 URL：${error?.message ?? error}` }
      }

      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), MEDIA_FETCH_TIMEOUT_MS)
      timer.unref?.()
      try {
        const res = await fetch(parsedUrl.href, { signal: controller.signal })
        if (!res.ok) return { ok: false, error: `HTTP ${res.status} ${res.statusText}` }
        const contentType = res.headers.get('content-type') || 'application/octet-stream'
        const buf = Buffer.from(await res.arrayBuffer())
        if (buf.length > MAX_MEDIA_BYTES) {
          return { ok: false, error: `媒体文件超过大小限制（${buf.length} > ${MAX_MEDIA_BYTES} 字节）。` }
        }
        const mediaDir = path.join(path.dirname(config.dataFile), 'media')
        await mkdir(mediaDir, { recursive: true })
        const extMap = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp', 'audio/mpeg': '.mp3', 'audio/ogg': '.ogg' }
        const mimeBase = contentType.split(';')[0].trim().toLowerCase()
        const inferredExt = extMap[mimeBase] || path.extname(parsedUrl.pathname).slice(0, 10) || '.bin'
        const rawName = typeof args?.filename === 'string' && args.filename.trim() !== ''
          ? path.basename(args.filename.trim()).replace(/[^A-Za-z0-9._-]/g, '_')
          : `media-${Date.now()}${inferredExt}`
        const safeName = rawName.startsWith('.') ? `media${rawName}` : rawName
        const outPath = path.join(mediaDir, safeName)
        await writeFile(outPath, buf)
        return { ok: true, kind: 'file', path: outPath, contentType: mimeBase, size: buf.length }
      } catch (error) {
        return { ok: false, error: error?.message ?? String(error) }
      } finally {
        clearTimeout(timer)
      }
    },
  })

  const attentionTool = defineTool({
    name: ATTENTION_TOOL,
    description: '查看或调整自己看手机的节奏："status" 查看各群未读红点与下次看手机时间；"check_in" 约好几分钟后再回看一眼（比如刚问完问题想等回复）；"mute" / "unmute" 暂时折叠或取消折叠太吵的群。',
    parameters: {
      action: {
        type: 'string',
        required: true,
        description: '操作："status"、"check_in"、"mute" 或 "unmute"。',
      },
      chatKey: {
        type: 'string',
        description: '目标群聊（"group:<群号>"），用于 mute / unmute（在群里默认当前群）或筛选 status。',
      },
      delayMinutes: {
        type: 'number',
        description: 'action="check_in" 时，隔几分钟后再看一眼手机（默认 5，最大 720）。',
      },
      durationMinutes: {
        type: 'number',
        description: 'action="mute" 时，暂时免打扰的分钟数（默认 180，最大 10080）。',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
      },
      render: (_args, result) => [{
        type: 'text',
        text: result.ok ? JSON.stringify(result, null, 2) : `调整看手机节奏失败：${result.error ?? '未知错误'}`,
      }],
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const attention = typeof getAttention === 'function' ? getAttention() : undefined
      if (!attention) return { ok: false, error: '看手机节奏管理器不可用。' }
      const context = getRequestContext(exec?.agent)
      const action = typeof args?.action === 'string' ? args.action.trim().toLowerCase() : ''
      const rawKey = typeof args?.chatKey === 'string' && args.chatKey.trim() !== ''
        ? args.chatKey.trim()
        : context?.chatKey

      if (action === 'status') {
        const filterKey = isNonAdminRestricted(context) ? context.chatKey : rawKey
        return { ok: true, ...attention.inspect(filterKey) }
      }

      if (action === 'check_in') {
        try {
          const state = attention.scheduleCheckIn(args?.delayMinutes ?? 5)
          return { ok: true, ...state }
        } catch (error) {
          return { ok: false, error: error?.message ?? String(error) }
        }
      }

      if (action === 'mute' || action === 'unmute') {
        if (!rawKey || !rawKey.startsWith('group:')) {
          return { ok: false, error: '请提供有效的群聊 chatKey（例如 "group:123456"）。' }
        }
        if (isNonAdminRestricted(context) && rawKey !== context.chatKey) {
          return { ok: false, error: '非管理员消息在获得管理员审批前只能调整当前群聊的免打扰状态。' }
        }
        try {
          const state = action === 'mute'
            ? attention.mute(rawKey, args?.durationMinutes ?? 180)
            : attention.unmute(rawKey)
          return { ok: true, ...state }
        } catch (error) {
          return { ok: false, error: error?.message ?? String(error) }
        }
      }

      return { ok: false, error: 'action 必须是 status、check_in、mute 或 unmute。' }
    },
  })

  return [
    sendMessageTool,
    chatHistoryTool,
    qqActionTool,
    scheduleTool,
    statusTool,
    fetchMediaTool,
    attentionTool,
  ]
}
