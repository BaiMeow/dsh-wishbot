/**
 * One live runtime for one normalized configuration.
 *
 * The runtime owns the OneBot transport, handler engine, state store, recent
 * history, and fallback-session bridge. Structural configuration changes
 * (workspace paths or OneBot connection settings) replace the runtime; other
 * settings are applied in place with updateConfig().
 */

import { createHash } from 'node:crypto'
import path from 'node:path'
import { ApprovalQueue } from './approval.js'
import { PhoneCheckManager } from './attention.js'
import { chatAllowed, userAllowed } from './config.js'
import { ContextManager, MemoryStore } from './context.js'
import { DiaryStore } from './diary.js'
import { WakeEventManager } from './events.js'
import { HandlerEngine, serializeError } from './handlers.js'
import { SessionBrain } from './llm.js'
import { normalizeSegments, oneBotId, parseIncomingEvent, segmentToDisplay, splitText } from './onebot.js'
import { RecentHistory, buildApprovedPrompt, buildFallbackPrompt, buildHandoffPrompt, buildWakeEventPrompt } from './prompt.js'
import { ScheduleManager, nextCronTime, parseCronExpression } from './scheduler.js'
import { JsonState } from './state.js'
import { createOneBotTools } from './tools.js'
import { OneBotTransport } from './transport.js'
import { prepareWorkspace } from './workspace.js'

const DEDUPE_TTL_MS = 120 * 1000
const DEDUPE_MAX = 5000
const QUOTE_FETCH_TIMEOUT_MS = 2500
const HANDOFF_TIMEOUT_MS = 25000

function effectiveHistoryLimit(cfg) {
  if (cfg.historyLimit === 0) return 0
  return Math.max(cfg.historyLimit, cfg.context.bootstrapMessages, cfg.context.deltaMessages)
}

function firstMessageId(response) {
  const list = Array.isArray(response) ? response : [response]
  for (const item of list) {
    const id = item?.message_id ?? item?.data?.message_id
    if (id !== undefined && id !== null && String(id) !== '') return String(id)
  }
  return undefined
}

class RecentMessageSet {
  constructor(ttlMs, max) {
    this.ttlMs = ttlMs
    this.max = max
    this.seen = new Map()
  }

  /** @returns {boolean} true when this event was already observed recently. */
  duplicate(selfId, chatKey, messageId) {
    if (messageId === undefined || messageId === null || messageId === '') return false
    const now = Date.now()
    const key = `${selfId}:${chatKey}:${String(messageId)}`
    const previous = this.seen.get(key)
    if (previous !== undefined && now - previous < this.ttlMs) return true
    this.seen.delete(key)
    this.seen.set(key, now)
    if (this.seen.size > this.max) {
      for (const [candidate, at] of this.seen) {
        if (now - at >= this.ttlMs || this.seen.size > this.max) this.seen.delete(candidate)
        else break
      }
    }
    return false
  }
}

function isSegmentArray(value) {
  return Array.isArray(value) && value.length > 0 && value.every((segment) => (
    segment !== null && typeof segment === 'object' && typeof segment.type === 'string'
  ))
}

function outgoingText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((segment) => segment !== null && typeof segment === 'object' && typeof segment.type === 'string')
    .map((segment) => segmentToDisplay(segment, ''))
    .join('')
}

function oneBotEventPath(event) {
  const postType = typeof event?.post_type === 'string' ? event.post_type : ''
  if (postType === 'notice') {
    const noticeType = typeof event.notice_type === 'string' ? event.notice_type : ''
    const subType = typeof event.sub_type === 'string' ? event.sub_type : ''
    return [postType, noticeType, subType].filter(Boolean)
  }
  if (postType === 'request') {
    const requestType = typeof event.request_type === 'string' ? event.request_type : ''
    const subType = typeof event.sub_type === 'string' ? event.sub_type : ''
    return [postType, requestType, subType].filter(Boolean)
  }
  if (postType === 'message') {
    const messageType = typeof event.message_type === 'string' ? event.message_type : ''
    return [postType, messageType].filter(Boolean)
  }
  return postType ? [postType] : []
}

function matchesOneBotFilter(event, filter) {
  if (filter === undefined || filter === null || filter === '*') return true
  if (typeof filter === 'function') return Boolean(filter(event))
  if (typeof filter !== 'string') return false
  const target = filter.trim()
  if (target === '' || target === '*') return true
  const parts = oneBotEventPath(event)
  for (let i = 1; i <= parts.length; i += 1) {
    if (parts.slice(0, i).join('.') === target) return true
  }
  return false
}

function describeOneBotNonMessage(event) {
  const parts = oneBotEventPath(event)
  const kind = parts.join('.') || 'unknown'
  const groupPart = event.group_id !== undefined && event.group_id !== null ? `群 ${event.group_id}` : ''
  const userPart = event.user_id !== undefined && event.user_id !== null ? `用户 ${event.user_id}` : ''
  const who = [groupPart, userPart].filter(Boolean).join(' ')
  if (event.post_type === 'request') {
    const comment = typeof event.comment === 'string' && event.comment.trim() !== '' ? `，附加信息：${event.comment.trim()}` : ''
    return `收到 OneBot 请求事件 (${kind})${who ? `：${who}` : ''}${comment}。请自主判断是否处理、通知管理员或忽略。`
  }
  return `收到 OneBot 通知事件 (${kind})${who ? `：${who}` : ''}。请结合上下文自主判断是否需要回应或静默忽略。`
}

/**
 * Create one runtime; call start() to prepare the workspace and begin serving.
 * @param {{ ctx: any, config: any, logger: any }} options runtime inputs.
 */
export function createRuntime({ ctx, config: initialConfig, logger }) {
  let config = initialConfig
  let disposed = false
  const dataDir = path.dirname(config.dataFile)
  const history = new RecentHistory(effectiveHistoryLimit(config), {
    maxChats: config.context.maxChats,
    file: path.join(dataDir, 'history.json'),
    persist: config.context.persistHistory,
    logger,
  })
  const contextManager = new ContextManager({
    file: path.join(dataDir, 'context-meta.json'),
    logger,
  })
  const memoryStore = new MemoryStore({
    dir: path.join(dataDir, 'memory'),
    logger,
  })
  const diaryStore = new DiaryStore({
    dir: path.join(dataDir, 'diary'),
    timeZone: config.timeZone,
    logger,
  })
  const sessionToBase = new Map()
  const stateStore = new JsonState(config.dataFile, logger)
  const wakeEventsFile = path.join(dataDir, 'events.json')
  const wakeEventsInbox = path.join(dataDir, 'events', 'inbox')
  const wakeEvents = new WakeEventManager({
    file: wakeEventsFile,
    inboxDir: wakeEventsInbox,
    logger,
    onWake: (event) => runWakeEvent(event),
  })
  const schedulesFile = path.join(dataDir, 'schedules.json')
  const scheduler = new ScheduleManager({
    file: schedulesFile,
    timeZone: config.timeZone,
    logger,
    onTrigger: (task) => wakeEvents.emit({
      type: 'schedule.triggered',
      name: task.name,
      source: 'scheduler',
      prompt: task.prompt,
      chatKey: task.chatKey,
      sessionId: task.sessionId,
      payload: {
        scheduleId: task.id,
        kind: task.kind,
        cron: task.cron,
        runCount: task.runCount,
        maxRuns: task.maxRuns,
      },
    }).then(() => undefined),
  })
  const engine = new HandlerEngine({
    handlersDir: config.handlersDir,
    logger,
    createSetupApi: (file, registerCleanup) => createSetupApi(file, registerCleanup),
    onReloadError: (errors) => {
      if (disposed || !config.llm.enabled || !config.events.selfHealHandlers) return
      const lines = errors.map((e) => `${path.basename(e.file)}: ${e.message}`)
      const summary = lines.join('\n')
      const hash = createHash('sha256').update(summary).digest('hex').slice(0, 12)
      void wakeEvents.emit({
        type: 'system.handler_error',
        name: '处理器热重载异常',
        source: 'system',
        dedupeKey: `handler-error:${hash}`,
        prompt: `检测到 bot/handlers/ 热重载出现以下加载或 setup() 错误，请检查并修复对应文件，修复后可调用 onebot_status 确认恢复正常：\n${summary}`,
        payload: {
          errors: errors.map((e) => ({ file: path.basename(e.file), message: e.message })),
        },
      }).catch((error) => {
        logger.warn(`[onebot] failed to emit self-heal event: ${error?.message ?? error}`)
      })
    },
  })
  const onebotListeners = new Set()
  const attention = new PhoneCheckManager({
    getConfig: () => config,
    logger,
    onCheck: ({ reason, groups }) => {
      if (disposed || !config.llm.enabled || groups.length === 0) return
      const single = groups.length === 1 ? groups[0] : undefined
      const totalUnread = groups.reduce((sum, g) => sum + g.unreadCount, 0)
      const intro = reason === 'check_in'
        ? '我按自己刚定的回看计划拿起手机看了一眼 QQ'
        : '我忙完手头的事，按自己的节奏随手拿起手机看了一眼 QQ'
      const summary = single
        ? `${single.chatKey} 有 ${single.unreadCount} 条未读消息`
        : `${groups.length} 个群共有 ${totalUnread} 条未读消息`
      const prompt = `${intro}（${summary}，下方只展示了各群最近的几条消息，不需要爬楼；如对某个话题感兴趣想看更早记录可调 onebot_get_history）。有想插话或能帮上忙的，用 onebot_send_message 发到对应 chatKey；有值得记住的趣事、约定或心情可以用 diary_write 记进日记本；都不需要回就直接结束继续做自己的事。如果想等几分钟再看回复，可调 onebot_attention(action="check_in", delayMinutes=...)；如果某个群太吵，可调 onebot_attention(action="mute", chatKey=...)。`
      const dedupeSuffix = groups.map((g) => `${g.chatKey}:${g.latestSeq ?? g.unreadCount}`).join(',')
      return wakeEvents.emit({
        type: 'chat.phone_check',
        name: reason === 'check_in' ? '回看手机' : '随手看一眼手机',
        source: 'attention',
        chatKey: single?.chatKey,
        dedupeKey: `phone-check:${dedupeSuffix}`,
        prompt,
        payload: {
          reason,
          unreadGroups: groups,
        },
      }).then(() => undefined)
    },
  })
  let globalToolsActive = false
  const globalToolDisposers = []
  let lastSelfId = ''
  const onebotTools = createOneBotTools({
    getConfig: () => config,
    getTransport: () => transport,
    getHistory: () => history,
    getScheduler: () => scheduler,
    getEvents: () => wakeEvents,
    getAttention: () => attention,
    getMemory: () => memoryStore,
    getDiary: () => diaryStore,
    getHandlersSummary: () => engine.summary(),
    getLastError: () => lastError,
    getRequestContext: (agent) => brain.getRequestContext(agent),
    sendRaw: (chat, content, connection, options) => sendRaw(chat, content, connection, options),
  })
  const brain = new SessionBrain({
    ctx,
    config,
    logger,
    extraTools: onebotTools,
    hasGlobalTools: () => globalToolsActive,
    onSessionChars: (sessionId, chars) => {
      const baseSessionId = sessionToBase.get(sessionId) ?? sessionId
      contextManager.addChars(baseSessionId, chars)
    },
  })
  const dedupe = new RecentMessageSet(DEDUPE_TTL_MS, DEDUPE_MAX)
  const queues = new Map()
  let lastError

  const debug = (message) => {
    if (typeof logger.debug === 'function') logger.debug(message)
  }

  const noteError = (context, error) => {
    lastError = {
      at: Date.now(),
      context,
      ...serializeError(error, { fullStack: true }),
    }
  }

  const transport = new OneBotTransport({
    config,
    logger,
    onEvent: (event, connection) => handleEvent(event, connection),
    statusProvider: () => {
      let settings
      try {
        const service = ctx.get('settings')
        const rows = typeof service?.describe === 'function' ? service.describe() : []
        const own = rows.find((row) => row.ns === 'onebot')
        settings = {
          namespace: 'onebot',
          served: own !== undefined,
          autoGenerate: own?.autoGenerate,
        }
      } catch (error) {
        settings = { namespace: 'onebot', error: String(error?.message ?? error) }
      }
      return {
        workspace: config.workspace,
        handlers: engine.summary(),
        llm: {
          enabled: config.llm.enabled,
          allowedChats: config.llm.allowedChats,
          allowedUsers: config.llm.allowedUsers,
          sessionMode: config.sessionMode,
        },
        schedules: scheduler.summary(),
        events: wakeEvents.summary(),
        attention: attention.summary(),
        context: {
          persistHistory: config.context.persistHistory,
          cachedChats: history.byChat.size,
          memoryEnabled: config.context.memoryEnabled,
          ...contextManager.summary(),
        },
        approval: {
          mode: config.approval.mode,
          ...approvals.summary(),
        },
        settings,
        lastError: lastError === undefined
          ? undefined
          : { at: lastError.at, context: lastError.context, name: lastError.name, message: lastError.message },
      }
    },
  })
  const approvals = new ApprovalQueue({
    logger,
    ttlMs: config.approval.ttlMinutes * 60_000,
    grantMs: config.approval.grantMinutes * 60_000,
    sendPrivate: (adminId, text, connection) => sendRaw(
      { type: 'private', id: adminId, key: `private:${adminId}` },
      text,
      connection,
      { record: false },
    ),
    sendChat: (chat, text, connection) => sendRaw(chat, text, connection, { record: false }),
    onApproved: (entry) => runApprovedContinuation(entry),
    onDenied: (entry) => {
      if (disposed || !entry.chat) return
      void sendRaw(
        entry.chat,
        `管理员未同意编号 #${entry.code} 的操作请求。`,
        entry.connection,
        { record: false },
      ).catch((error) => {
        logger.warn(`[onebot] could not send the denial notice to ${entry.chat.key}: ${error?.message ?? error}`)
      })
    },
  })

  function chatTitleFor(parsed) {
    if (config.sessionMode === 'bot') return `ATRI (${parsed.selfId || 'QQ'})`
    return parsed.chat.type === 'group' ? `ATRI · QQ 群 ${parsed.chat.id}` : `ATRI · QQ 私聊 ${parsed.chat.id}`
  }

  async function resolveQuote(parsed, selectedEntries, connection) {
    if (!config.context.resolveQuote || !parsed?.replyTo) return undefined
    const targetId = String(parsed.replyTo)
    if (Array.isArray(selectedEntries) && selectedEntries.some((entry) => entry.messageId === targetId)) {
      return undefined
    }
    const local = history.findByMessageId(parsed.chatKey, targetId)
    if (local !== undefined) {
      return { role: local.role, name: local.name, userId: local.userId, text: local.text }
    }
    if (!connection) return undefined
    let timer
    try {
      const data = await Promise.race([
        transport.request('get_msg', { message_id: oneBotId(targetId) }, { connection }),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('quote fetch timeout')), QUOTE_FETCH_TIMEOUT_MS)
          timer.unref?.()
        }),
      ])
      if (!data || typeof data !== 'object') return undefined
      const segments = normalizeSegments(data)
      const text = segments.map((segment) => segmentToDisplay(segment, parsed.selfId || lastSelfId)).join('').trim()
      if (text === '') return undefined
      const senderRaw = data.sender !== null && typeof data.sender === 'object' ? data.sender : {}
      const userId = senderRaw.user_id ?? data.user_id
      const name = String(senderRaw.card || senderRaw.nickname || userId || '未知发送者')
      return {
        role: String(userId ?? '') === String(parsed.selfId || lastSelfId) ? 'assistant' : 'user',
        name,
        userId: userId !== undefined && userId !== null && String(userId) !== '' ? String(userId) : undefined,
        text,
      }
    } catch (error) {
      debug(`[onebot] could not resolve quoted message ${targetId} in ${parsed.chatKey}: ${error?.message ?? error}`)
      return undefined
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  async function loadMemoryBlocks(baseSessionId, chatKey, isColdStart) {
    if (!config.context.memoryEnabled) return { blocks: [], delivered: [] }
    let loaded
    try {
      loaded = await memoryStore.loadForChat(chatKey)
    } catch (error) {
      logger.warn(`[onebot] failed to load memory for ${chatKey}: ${error?.message ?? error}`)
      return { blocks: [], delivered: [] }
    }
    const blocks = []
    const delivered = []
    if (loaded.global) {
      const seenHash = contextManager.getInjectedMemoryHash(baseSessionId, loaded.global.scopeKey)
      if (isColdStart || seenHash !== loaded.global.hash) {
        blocks.push({ label: '全局备忘', text: loaded.global.text })
        delivered.push({ scopeKey: loaded.global.scopeKey, hash: loaded.global.hash })
      }
    }
    if (loaded.chat) {
      const seenHash = contextManager.getInjectedMemoryHash(baseSessionId, loaded.chat.scopeKey)
      if (isColdStart || seenHash !== loaded.chat.hash) {
        blocks.push({ label: `当前聊天 (${chatKey})`, text: loaded.chat.text })
        delivered.push({ scopeKey: loaded.chat.scopeKey, hash: loaded.chat.hash })
      }
    }
    return { blocks, delivered }
  }

  async function prepareSessionTurn(chatKey, selfId, currentSeq, parsed, connection, options = {}) {
    const { overrideSessionId, includeHistory = true, historyCap } = options
    const baseSessionId = overrideSessionId || brain.sessionIdFor(chatKey, selfId, 0)
    const now = Date.now()
    let meta = contextManager.get(baseSessionId)
    if (!overrideSessionId) {
      const rotation = contextManager.shouldRotate(baseSessionId, now, config.context)
      if (rotation.rotate) {
        const oldSessionId = brain.sessionIdFor(chatKey, selfId, meta.epoch)
        let handoffSummary = ''
        if (config.context.handoffSummary && meta.turnCount > 0) {
          try {
            handoffSummary = await brain.summarize({
              sessionId: oldSessionId,
              prompt: buildHandoffPrompt(config.timeZone),
              timeoutMs: HANDOFF_TIMEOUT_MS,
            })
          } catch (error) {
            logger.warn(`[onebot] handoff summary skipped before rotating "${oldSessionId}": ${error?.message ?? error}`)
          }
        }
        meta = contextManager.rotate(baseSessionId, { handoffSummary, now })
        logger.info(`[onebot] rotated session for ${chatKey} to epoch ${meta.epoch} (reason=${rotation.reason}, handoff=${handoffSummary ? 'yes' : 'no'})`)
      }
    }
    const sessionId = overrideSessionId || brain.sessionIdFor(chatKey, selfId, meta.epoch)
    sessionToBase.set(sessionId, baseSessionId)
    const isColdStart = meta.turnCount === 0
    const lastInjectedSeq = includeHistory ? contextManager.getCursor(baseSessionId, chatKey) : 0
    const bootstrapLimit = typeof historyCap === 'number'
      ? Math.min(config.context.bootstrapMessages, historyCap)
      : config.context.bootstrapMessages
    const deltaLimit = typeof historyCap === 'number'
      ? Math.min(config.context.deltaMessages, historyCap)
      : config.context.deltaMessages
    const historyResult = includeHistory
      ? history.forTurn(chatKey, currentSeq, {
        isColdStart,
        lastInjectedSeq,
        bootstrapLimit,
        deltaLimit,
        filterHandlerNoise: config.context.filterHandlerNoise,
      })
      : { entries: [], omittedCount: 0, isDelta: false }
    const handoff = contextManager.pendingHandoff(baseSessionId)
    const memory = await loadMemoryBlocks(baseSessionId, includeHistory ? chatKey : undefined, isColdStart)
    let diaryDigest = ''
    if (isColdStart) {
      try {
        const digest = await diaryStore.recentDigest()
        diaryDigest = digest.text
      } catch (error) {
        logger.warn(`[onebot] failed to load recent diary digest: ${error?.message ?? error}`)
      }
    }
    const quote = parsed ? await resolveQuote(parsed, historyResult.entries, connection) : undefined
    const charsBefore = meta.approxChars
    const latestCursorSeq = includeHistory ? (currentSeq ?? history.lastSeq(chatKey)) : 0
    return {
      baseSessionId,
      sessionId,
      historyResult,
      handoff,
      diaryDigest,
      memoryBlocks: memory.blocks,
      quote,
      commit(promptLength = 0) {
        if (includeHistory && latestCursorSeq > 0) contextManager.advanceCursor(baseSessionId, chatKey, latestCursorSeq)
        if (handoff) contextManager.markHandoffInjected(baseSessionId)
        for (const item of memory.delivered) {
          contextManager.markMemoryInjected(baseSessionId, item.scopeKey, item.hash)
        }
        const afterChars = contextManager.get(baseSessionId).approxChars
        const fallbackChars = afterChars === charsBefore ? promptLength : 0
        contextManager.recordTurn(baseSessionId, { chars: fallbackChars, now: Date.now() })
      },
    }
  }

  async function sendRaw(chat, content, connection, { quote = false, at = false, replyTo, replySeq, record = false, source = 'llm', handlerName } = {}) {
    if (isSegmentArray(content)) {
      const action = chat.type === 'group' ? 'send_group_msg' : 'send_private_msg'
      const params = chat.type === 'group'
        ? { group_id: oneBotId(chat.groupId ?? chat.id), message: content }
        : { user_id: oneBotId(chat.userId ?? chat.id), message: content }
      const data = await transport.request(action, params, { connection })
      if (record) {
        history.addBot(chat.key, outgoingText(content), Date.now(), { messageId: firstMessageId(data), source, handlerName })
        if (chat.type === 'group') attention.markRead(chat.key)
      }
      return [data]
    }
    if (typeof content !== 'string') throw new TypeError('reply content must be a string or a non-empty OneBot segment array')

    const trimmed = content.trim()
    if (trimmed === '') return []
    const chunks = splitText(trimmed, config.maxMessageChars)
    const results = []
    for (let index = 0; index < chunks.length; index += 1) {
      let segments = []
      // Quoting is a group-chat affordance; private replies stay plain text.
      const useQuote = quote && chat.type === 'group' && index === 0 && replyTo !== undefined && replyTo !== null && replyTo !== ''
      const useAt = at && index === 0 && chat.type === 'group'
      if (useQuote) {
        const replyData = { id: String(replyTo) }
        if (replySeq !== undefined && replySeq !== null && replySeq !== '') {
          const sequence = Number(replySeq)
          if (Number.isSafeInteger(sequence)) replyData.seq = sequence
        }
        segments.push({ type: 'reply', data: replyData })
      }
      if (useAt) segments.push({ type: 'at', data: { qq: String(chat.userId) } })
      let text = chunks[index]
      if (segments.length > 0 && !/^\s/.test(text)) text = ` ${text}`
      segments.push({ type: 'text', data: { text } })

      const action = chat.type === 'group' ? 'send_group_msg' : 'send_private_msg'
      const params = chat.type === 'group'
        ? { group_id: oneBotId(chat.groupId ?? chat.id), message: segments }
        : { user_id: oneBotId(chat.userId ?? chat.id), message: segments }

      try {
        results.push(await transport.request(action, params, { connection }))
      } catch (error) {
        if (useQuote && error?.timedOut !== true) {
          // Some OneBot implementations reject reply segments. Retrying without
          // the quote keeps the answer flowing instead of triggering fallback.
          const retry = segments.filter((segment) => segment.type !== 'reply')
          if (retry[0]?.type === 'text') {
            retry[0] = { ...retry[0], data: { text: chunks[index] } }
          }
          results.push(await transport.request(action, { ...params, message: retry }, { connection }))
        } else {
          throw error
        }
      }
    }
    if (record) {
      history.addBot(chat.key, content, Date.now(), { messageId: firstMessageId(results[0]), source, handlerName })
      if (chat.type === 'group') attention.markRead(chat.key)
    }
    return results
  }

  function replyOptions(parsed, options = {}) {
    const quote = parsed.chat.type === 'group'
      && (typeof options.quote === 'boolean' ? options.quote : config.quoteReply)
    const at = typeof options.at === 'boolean' ? options.at : (config.mentionInGroup && parsed.chat.type === 'group')
    return {
      quote,
      at,
      replyTo: parsed.messageId,
      replySeq: parsed.messageSeq,
      record: true,
      source: options.source ?? 'handler',
      handlerName: options.handlerName,
    }
  }

  function actionHelpers(connection) {
    const call = (action, params = {}) => {
      if (typeof action !== 'string' || action.trim() === '') {
        throw new TypeError('ctx.actions.call(action, params): action must be a non-empty string')
      }
      if (params === null || typeof params !== 'object' || Array.isArray(params)) {
        throw new TypeError('ctx.actions.call(action, params): params must be an object')
      }
      return transport.request(action.trim(), params, { connection })
    }

    const explicitMessage = (message) => {
      if (isSegmentArray(message)) return message
      if (typeof message === 'string') return [{ type: 'text', data: { text: message } }]
      throw new TypeError('message must be a string or a non-empty OneBot segment array')
    }

    return {
      call,
      sendGroupMsg: (groupId, message) => call('send_group_msg', {
        group_id: oneBotId(groupId),
        message: explicitMessage(message),
      }),
      sendPrivateMsg: (userId, message) => call('send_private_msg', {
        user_id: oneBotId(userId),
        message: explicitMessage(message),
      }),
      deleteMsg: (messageId) => call('delete_msg', { message_id: oneBotId(messageId) }),
      getMsg: (messageId) => call('get_msg', { message_id: oneBotId(messageId) }),
      getGroupMemberInfo: (groupId, userId) => call('get_group_member_info', {
        group_id: oneBotId(groupId),
        user_id: oneBotId(userId),
      }),
      getLoginInfo: () => call('get_login_info', {}),
    }
  }

  function createEventHelpers(defaultSource, defaultChatKey) {
    const emit = (input) => {
      const normalized = typeof input === 'string'
        ? { prompt: input }
        : (input !== null && typeof input === 'object' ? { ...input } : input)
      if (normalized !== null && typeof normalized === 'object') {
        if (!normalized.source && defaultSource) normalized.source = defaultSource
        if (!normalized.chatKey && defaultChatKey) normalized.chatKey = defaultChatKey
      }
      return wakeEvents.emit(normalized)
    }
    return {
      emit,
      cancel: (id) => wakeEvents.cancel(id),
      listPending: () => wakeEvents.listPending(),
      recent: (limit) => wakeEvents.recent(limit),
    }
  }

  function createSetupApi(file, registerCleanup = () => {}) {
    const fileName = path.basename(file)
    const defaultSource = `handler:${fileName}`
    const events = createEventHelpers(defaultSource)
    const state = {
      get: (key, fallback) => stateStore.get(key, fallback),
      set: (key, value) => stateStore.set(key, value),
      delete: (key) => stateStore.delete(key),
      update: (key, fallback, updater) => stateStore.update(key, fallback, updater),
    }
    const handlerLogger = {
      debug: (message, ...args) => logger.debug?.(`[onebot:handler:${fileName}] ${message}`, ...args),
      info: (message, ...args) => logger.info(`[onebot:handler:${fileName}] ${message}`, ...args),
      warn: (message, ...args) => logger.warn(`[onebot:handler:${fileName}] ${message}`, ...args),
      error: (message, ...args) => logger.error(`[onebot:handler:${fileName}] ${message}`, ...args),
    }

    const onOneBotEvent = (filterOrFn, maybeFn) => {
      const filter = typeof filterOrFn === 'function' && maybeFn === undefined ? undefined : filterOrFn
      const fn = typeof filterOrFn === 'function' && maybeFn === undefined ? filterOrFn : maybeFn
      if (typeof fn !== 'function') throw new TypeError('bot.onOneBotEvent requires a listener function')
      const entry = { file: fileName, filter, fn }
      onebotListeners.add(entry)
      const unsubscribe = () => { onebotListeners.delete(entry) }
      registerCleanup(unsubscribe)
      return unsubscribe
    }

    const cron = (expression, fn) => {
      if (typeof fn !== 'function') throw new TypeError('bot.cron(expression, fn) requires a callback function')
      const parsed = parseCronExpression(expression)
      let stopped = false
      let timer
      let nextAt = nextCronTime(parsed, Date.now(), config.timeZone)
      const arm = () => {
        if (stopped || disposed || typeof nextAt !== 'number') return
        const delay = Math.max(10, Math.min(60_000, nextAt - Date.now()))
        timer = setTimeout(() => {
          timer = undefined
          if (stopped || disposed) return
          const now = Date.now()
          if (now >= nextAt) {
            nextAt = nextCronTime(parsed, now, config.timeZone)
            Promise.resolve().then(() => fn()).catch((error) => {
              handlerLogger.error(`bot.cron("${parsed.expression}") failed: ${error?.stack ?? error}`)
            })
          }
          arm()
        }, delay)
        timer.unref?.()
      }
      arm()
      const stop = () => {
        stopped = true
        if (timer !== undefined) {
          clearTimeout(timer)
          timer = undefined
        }
      }
      registerCleanup(stop)
      return stop
    }

    return {
      wake: events.emit,
      events,
      attention: {
        inspect: (chatKey) => attention.inspect(chatKey),
        scheduleCheckIn: (delayMinutes) => attention.scheduleCheckIn(delayMinutes),
        mute: (chatKey, durationMinutes) => attention.mute(chatKey, durationMinutes),
        unmute: (chatKey) => attention.unmute(chatKey),
        summary: () => attention.summary(),
      },
      cron,
      onOneBotEvent,
      scheduler: {
        create: (input) => scheduler.create(input),
        list: () => scheduler.list(),
        get: (id) => scheduler.get(id),
        remove: (id) => scheduler.remove(id),
        setEnabled: (id, enabled) => scheduler.setEnabled(id, enabled),
      },
      actions: actionHelpers(undefined),
      state,
      logger: handlerLogger,
    }
  }

  function createHandlerContext(parsed, connection, handlersMeta, getActiveHandlerName = () => undefined) {
    const actions = actionHelpers(connection)
    const state = {
      get: (key, fallback) => stateStore.get(key, fallback),
      set: (key, value) => stateStore.set(key, value),
      delete: (key) => stateStore.delete(key),
      update: (key, fallback, updater) => stateStore.update(key, fallback, updater),
    }
    const handlerLogger = {
      debug: (message, ...args) => logger.debug?.(`[onebot:handler] ${message}`, ...args),
      info: (message, ...args) => logger.info(`[onebot:handler] ${message}`, ...args),
      warn: (message, ...args) => logger.warn(`[onebot:handler] ${message}`, ...args),
      error: (message, ...args) => logger.error(`[onebot:handler] ${message}`, ...args),
    }
    const events = createEventHelpers(undefined, parsed.chatKey)
    const emitWithHandlerSource = (input) => {
      const activeName = getActiveHandlerName()
      const normalized = typeof input === 'string'
        ? { prompt: input }
        : (input !== null && typeof input === 'object' ? { ...input } : input)
      if (normalized !== null && typeof normalized === 'object' && !normalized.source) {
        normalized.source = activeName ? `handler:${activeName}` : 'handler'
      }
      return events.emit(normalized)
    }
    return {
      event: parsed.event,
      selfId: parsed.selfId,
      text: parsed.text,
      rawText: parsed.rawText,
      fullText: parsed.fullText,
      segments: parsed.segments,
      atMe: parsed.atMe,
      messageId: parsed.messageId,
      messageSeq: parsed.messageSeq,
      replyTo: parsed.replyTo,
      userId: parsed.userId,
      groupId: parsed.groupId,
      chat: { ...parsed.chat },
      sender: { ...parsed.sender },
      isAdmin: config.admins.includes(parsed.userId),
      handlers: handlersMeta.map((handler) => ({
        name: handler.name,
        description: handler.description,
        file: path.basename(handler.file),
      })),
      reply: (content, options = {}) => sendRaw(
        parsed.chat,
        content,
        connection,
        replyOptions(parsed, { ...(options ?? {}), source: 'handler', handlerName: getActiveHandlerName() }),
      ),
      wake: emitWithHandlerSource,
      events: {
        ...events,
        emit: emitWithHandlerSource,
      },
      actions,
      state,
      logger: handlerLogger,
    }
  }

  async function runHandlers(handlerCtx, snapshot, setActiveHandlerName = () => {}) {
    const loadErrors = snapshot.errors
    for (const handler of snapshot.handlers) {
      let matched
      try {
        matched = handler.match === undefined ? true : await handler.match(handlerCtx)
      } catch (error) {
        return {
          handled: false,
          reason: 'match_error',
          handlerName: handler.name,
          error: serializeError(error, { fullStack: true }),
          loadErrors,
        }
      }
      if (!matched) continue
      setActiveHandlerName(handler.name)
      try {
        const result = await handler.handle(handlerCtx, matched)
        if (result === false) {
          setActiveHandlerName(undefined)
          continue
        }
        if (result !== null && typeof result === 'object' && !Array.isArray(result) && result.handled === false) {
          setActiveHandlerName(undefined)
          continue
        }

        if (typeof result === 'string') {
          if (result.trim() !== '') await handlerCtx.reply(result)
        } else if (Array.isArray(result)) {
          if (result.length > 0) await handlerCtx.reply(result)
        } else if (result !== null && typeof result === 'object') {
          if (Array.isArray(result.segments)) {
            if (result.segments.length > 0) await handlerCtx.reply(result.segments)
          } else if (typeof result.text === 'string' && result.text.trim() !== '') {
            await handlerCtx.reply(result.text)
          } else if (typeof result.reply === 'string' && result.reply.trim() !== '') {
            await handlerCtx.reply(result.reply)
          } else if (Array.isArray(result.reply)) {
            if (result.reply.length > 0) await handlerCtx.reply(result.reply)
          }
        }
        return { handled: true, handler, loadErrors }
      } catch (error) {
        return {
          handled: false,
          reason: 'handler_error',
          handlerName: handler.name,
          error: serializeError(error, { fullStack: true }),
          loadErrors,
        }
      }
    }
    return { handled: false, reason: 'no_match', loadErrors }
  }

  async function runFallback(parsed, connection, outcome, currentSeq) {
    const turn = await prepareSessionTurn(parsed.chatKey, parsed.selfId, currentSeq, parsed, connection)
    const { baseSessionId, sessionId, historyResult, handoff, diaryDigest, memoryBlocks, quote } = turn
    const senderIsAdmin = config.admins.includes(parsed.userId)
    const trust = senderIsAdmin
      ? { trusted: true }
      : approvals.isTrusted({ userId: parsed.userId, chatKey: parsed.chatKey })
    const prompt = buildFallbackPrompt({
      parsed,
      history: historyResult.entries,
      omittedCount: historyResult.omittedCount,
      isDelta: historyResult.isDelta,
      quote,
      handoff,
      diaryDigest,
      memoryBlocks,
      reason: {
        kind: outcome.reason,
        handlerName: outcome.handlerName,
        error: outcome.error,
      },
      loadErrors: outcome.loadErrors ?? [],
      timeZone: config.timeZone,
      senderIsAdmin,
      approvalMode: config.approval.mode,
      senderTrustedUntil: !senderIsAdmin && trust.trusted ? trust.expiresAt : undefined,
    })

    const approvalContext = {
      isAdmin: senderIsAdmin,
      approved: senderIsAdmin || config.approval.mode === 'off' || trust.trusted,
      requestApproval: (summary) => approvals.submit({
        adminIds: config.admins.filter((adminId) => adminId !== parsed.selfId),
        summary,
        requester: `${parsed.sender.displayName} (QQ ${parsed.userId})`,
        requesterId: parsed.userId,
        chat: parsed.chat,
        connection,
        payload: {
          baseSessionId,
          sessionId,
          parsed,
          title: chatTitleFor(parsed),
        },
      }),
    }

    const requestContext = {
      chat: parsed.chat,
      chatKey: parsed.chatKey,
      connection,
      source: 'llm',
    }

    try {
      await brain.dispatch({
        sessionId,
        prompt,
        title: chatTitleFor(parsed),
        approvalContext,
        requestContext,
      })
      turn.commit(prompt.length)
      debug(`[onebot] dispatched message to DSH session ${sessionId} for ${parsed.chatKey} (delta=${historyResult.isDelta}, entries=${historyResult.entries.length})`)
    } catch (error) {
      noteError('llm-fallback', error)
      logger.error(`[onebot] LLM dispatch failed for ${parsed.chatKey}: ${error?.stack ?? error}`)
      const shouldNotifyError = parsed.chat.type === 'private' || parsed.atMe
      if (shouldNotifyError) {
        try {
          await sendRaw(parsed.chat, config.llm.fallbackErrorMessage, connection, { record: false })
        } catch (sendError) {
          logger.error(`[onebot] could not send the fallback error message: ${sendError?.stack ?? sendError}`)
        }
      }
      return
    }
  }

  async function runApprovedContinuation(entry) {
    if (disposed || !config.llm.enabled) return
    const chatKey = entry.chat?.key
    if (!chatKey) return
    const title = entry.payload?.title || (entry.chat.type === 'group' ? `QQ 群 ${entry.chat.id}` : `QQ 私聊 ${entry.chat.id}`)
    await enqueue(chatKey, async () => {
      if (disposed) return
      const turn = await prepareSessionTurn(chatKey, lastSelfId, undefined, entry.payload?.parsed, entry.connection)
      const prompt = buildApprovedPrompt(entry, config.timeZone, {
        handoff: turn.handoff,
        diaryDigest: turn.diaryDigest,
        memoryBlocks: turn.memoryBlocks,
        history: turn.historyResult.entries,
        omittedCount: turn.historyResult.omittedCount,
        quote: turn.quote,
      })
      const requestContext = {
        chat: entry.chat,
        chatKey,
        connection: entry.connection,
        source: 'approval',
      }
      logger.info(`[onebot] resuming approved request #${entry.code} in session ${turn.sessionId}`)
      try {
        await brain.dispatch({
          sessionId: turn.sessionId,
          prompt,
          title,
          approvalContext: { isAdmin: false, approved: true },
          requestContext,
        })
        turn.commit(prompt.length)
      } catch (error) {
        noteError('approval-resume', error)
        logger.error(`[onebot] approved continuation dispatch failed for #${entry.code}: ${error?.stack ?? error}`)
        try {
          await sendRaw(entry.chat, `管理员已同意 #${entry.code}，但继续执行时出错了，请稍后再试。`, entry.connection, { record: false })
        } catch {}
      }
    })
  }

  async function runWakeEvent(event) {
    if (disposed || !config.llm.enabled) return
    const execute = async () => {
      if (disposed) return
      const scopeKey = event.chatKey ?? (event.source === 'scheduler' ? 'schedule' : 'event')
      const isPhoneCheck = event.type === 'chat.phone_check'
      const turn = await prepareSessionTurn(scopeKey, lastSelfId, undefined, undefined, undefined, {
        overrideSessionId: event.sessionId,
        includeHistory: Boolean(event.chatKey),
        historyCap: isPhoneCheck ? 8 : undefined,
      })
      const unreadGroups = []
      const extraCursors = []
      if (!event.chatKey && Array.isArray(event.payload?.unreadGroups)) {
        const perGroupLimit = Math.min(6, Math.max(1, config.context.deltaMessages || 6))
        for (const item of event.payload.unreadGroups.slice(0, 8)) {
          if (!item?.chatKey) continue
          const lastSeq = contextManager.getCursor(turn.baseSessionId, item.chatKey)
          const res = history.forTurn(item.chatKey, undefined, {
            isColdStart: lastSeq === 0,
            lastInjectedSeq: lastSeq,
            bootstrapLimit: perGroupLimit,
            deltaLimit: perGroupLimit,
            filterHandlerNoise: config.context.filterHandlerNoise,
          })
          unreadGroups.push({
            chatKey: item.chatKey,
            unreadCount: item.unreadCount ?? res.entries.length,
            entries: res.entries,
            omittedCount: res.omittedCount,
          })
          const latest = item.latestSeq ?? history.lastSeq(item.chatKey)
          if (latest > 0) extraCursors.push({ chatKey: item.chatKey, seq: latest })
        }
      }
      const prompt = buildWakeEventPrompt(event, config.timeZone, {
        handoff: turn.handoff,
        diaryDigest: turn.diaryDigest,
        memoryBlocks: turn.memoryBlocks,
        history: turn.historyResult.entries,
        omittedCount: turn.historyResult.omittedCount,
        isDelta: turn.historyResult.isDelta,
        unreadGroups,
      })
      logger.info(`[onebot] dispatching wake event "${event.name}" (#${event.id}, type=${event.type}, source=${event.source}) to session ${turn.sessionId}`)
      await brain.dispatch({
        sessionId: turn.sessionId,
        prompt,
        title: event.chatKey ? `事件唤醒 ${event.name}` : `OneBot 事件唤醒`,
      })
      turn.commit(prompt.length)
      for (const cur of extraCursors) {
        contextManager.advanceCursor(turn.baseSessionId, cur.chatKey, cur.seq)
      }
    }
    if (event.chatKey) {
      await enqueue(event.chatKey, execute)
    } else {
      await execute()
    }
  }

  function registerGlobalTools() {
    const attach = (toolsService) => {
      if (disposed || globalToolsActive) return
      if (toolsService === undefined || typeof toolsService.register !== 'function') return
      const added = []
      try {
        for (const definition of onebotTools) {
          added.push(toolsService.register(definition))
        }
        globalToolsActive = true
        globalToolDisposers.push(() => {
          globalToolsActive = false
          for (const dispose of added) {
            try { dispose?.() } catch {}
          }
        })
      } catch (error) {
        for (const dispose of added) {
          try { dispose?.() } catch {}
        }
        logger.warn(`[onebot] could not register global OneBot tools on ctx.tools: ${error?.message ?? error}`)
      }
    }
    const existing = ctx.get?.('tools')
    if (existing !== undefined) {
      attach(existing)
      return
    }
    if (typeof ctx.inject === 'function') {
      try {
        const disposeInject = ctx.inject(['tools'], (child) => {
          attach(child?.tools ?? child?.get?.('tools'))
        })
        if (typeof disposeInject === 'function') globalToolDisposers.push(disposeInject)
      } catch (error) {
        logger.warn(`[onebot] could not inject ctx.tools for global OneBot tools: ${error?.message ?? error}`)
      }
    }
  }

  async function sendHandlerErrorNotice(parsed, connection) {
    try {
      await sendRaw(parsed.chat, config.llm.fallbackErrorMessage, connection, replyOptions(parsed))
    } catch (error) {
      logger.warn(`[onebot] could not send the handler error notice to ${parsed.chatKey}: ${error?.message ?? error}`)
    }
  }

  function enqueue(chatKey, task) {
    const previous = queues.get(chatKey) ?? Promise.resolve()
    const next = previous.then(() => task(), () => task())
    queues.set(chatKey, next)
    next.finally(() => {
      if (queues.get(chatKey) === next) queues.delete(chatKey)
    }).catch(() => {})
    return next
  }

  async function handleEvent(event, connection) {
    if (disposed) return
    if (event === null || typeof event !== 'object') return
    if (event.self_id !== undefined && event.self_id !== null && String(event.self_id) !== '') {
      lastSelfId = String(event.self_id)
    }
    if (event.post_type === 'notice' || event.post_type === 'request') {
      const chatKey = event.group_id !== undefined && event.group_id !== null && String(event.group_id) !== ''
        ? `group:${event.group_id}`
        : (event.user_id !== undefined && event.user_id !== null && String(event.user_id) !== '' ? `private:${event.user_id}` : undefined)
      const listenerCtx = {
        actions: actionHelpers(connection),
        chatKey,
        wake: (input) => createEventHelpers('onebot', chatKey).emit(input),
      }
      for (const entry of [...onebotListeners]) {
        if (!matchesOneBotFilter(event, entry.filter)) continue
        Promise.resolve()
          .then(() => entry.fn(event, listenerCtx))
          .catch((error) => {
            logger.warn(`[onebot] onOneBotEvent listener in "${entry.file}" failed: ${error?.message ?? error}`)
          })
      }
      const shouldBridge = (event.post_type === 'notice' && config.events.bridgeNotice)
        || (event.post_type === 'request' && config.events.bridgeRequest)
      if (shouldBridge && config.llm.enabled && (!chatKey || chatAllowed(config.allowedChats, chatKey))) {
        const eventPath = oneBotEventPath(event).join('.')
        void wakeEvents.emit({
          type: `onebot.${eventPath}`,
          name: `OneBot ${eventPath}`,
          source: 'onebot',
          chatKey,
          prompt: describeOneBotNonMessage(event),
          payload: event,
        }).catch((error) => {
          logger.warn(`[onebot] failed to bridge OneBot ${eventPath} event: ${error?.message ?? error}`)
        })
      }
      return
    }
    if (event.post_type !== 'message') return
    const parsed = parseIncomingEvent(event)
    if (parsed === undefined) return
    if (parsed.selfId) lastSelfId = parsed.selfId
    if (dedupe.duplicate(parsed.selfId, parsed.chatKey, parsed.messageId)) return
    if (await approvals.handleCommand({
      text: parsed.text,
      isAdmin: config.admins.includes(parsed.userId),
      userId: parsed.userId,
      replyTo: parsed.replyTo,
      chat: parsed.chat,
      connection,
    })) return
    if (!chatAllowed(config.allowedChats, parsed.chatKey)) return

    const currentSeq = history.addUser(parsed)
    const isGroup = parsed.chat.type === 'group'
    const phoneCheckOn = config.events.phoneCheckEnabled === true
    const repliedToBot = Boolean(
      isGroup
      && phoneCheckOn
      && parsed.replyTo
      && history.findByMessageId(parsed.chatKey, parsed.replyTo)?.role === 'assistant',
    )
    const keywordHit = isGroup && phoneCheckOn && attention.matchesKeyword(parsed.text)
    const directlyAddressed = !isGroup || parsed.atMe || repliedToBot || keywordHit

    if (isGroup && directlyAddressed) {
      attention.markRead(parsed.chatKey)
    } else if (isGroup && config.groupRequireAt) {
      if (phoneCheckOn && config.llm.enabled && chatAllowed(config.llm.allowedChats, parsed.chatKey)) {
        attention.recordUnread(parsed.chatKey, currentSeq)
      } else {
        debug(`[onebot] ignored unaddressed group message in ${parsed.chatKey}`)
      }
      return
    }

    await enqueue(parsed.chatKey, async () => {
      if (disposed) return

      let snapshot
      try {
        snapshot = await engine.load()
      } catch (error) {
        snapshot = {
          handlers: [],
          errors: [{
            file: config.handlersDir,
            message: error?.message ?? String(error),
            stack: error?.stack,
          }],
          files: [],
        }
      }

      let activeHandlerName
      const handlerCtx = createHandlerContext(parsed, connection, snapshot.handlers, () => activeHandlerName)
      const outcome = await runHandlers(handlerCtx, snapshot, (name) => { activeHandlerName = name })
      if (outcome.handled) {
        history.markSource(parsed.chatKey, currentSeq, 'handler', outcome.handler.name)
        logger.info(`[onebot] ${parsed.chatKey} handled by "${outcome.handler.name}"`)
        for (const error of outcome.loadErrors ?? []) {
          debug(`[onebot] handler file still failing to load: ${error.file}: ${error.message}`)
        }
        return
      }

      if (outcome.error !== undefined) {
        const phase = outcome.reason === 'match_error' ? 'match' : 'handle'
        noteError(`${phase}-error`, outcome.error)
        logger.warn(`[onebot] handler "${outcome.handlerName}" ${phase} failed in ${parsed.chatKey}: ${outcome.error.message}`)
      }

      if (!config.llm.enabled) {
        debug(`[onebot] ${parsed.chatKey} not handled and LLM fallback is disabled`)
        if (outcome.error !== undefined) await sendHandlerErrorNotice(parsed, connection)
        return
      }
      if (!chatAllowed(config.llm.allowedChats, parsed.chatKey) || !userAllowed(config.llm.allowedUsers, parsed.userId)) {
        debug(`[onebot] ${parsed.chatKey} not handled; LLM fallback is not allowed for this chat or sender`)
        if (outcome.error !== undefined) await sendHandlerErrorNotice(parsed, connection)
        return
      }
      if (isGroup && !directlyAddressed && phoneCheckOn && outcome.error === undefined) {
        attention.recordUnread(parsed.chatKey, currentSeq)
        return
      }
      logger.info(`[onebot] ${parsed.chatKey} falling back to DSH session (${outcome.reason})`)
      await runFallback(parsed, connection, outcome, currentSeq)
    })
  }

  async function start() {
    try {
      await prepareWorkspace(config, logger)
    } catch (error) {
      noteError('workspace', error)
      logger.error(`[onebot] workspace preparation failed: ${error?.stack ?? error}`)
    }
    if (disposed) return
    await Promise.allSettled([history.load(), contextManager.load()])
    if (disposed) return
    try {
      await wakeEvents.start()
    } catch (error) {
      noteError('events-start', error)
      logger.warn(`[onebot] failed to start wake event manager: ${error?.message ?? error}`)
    }
    if (disposed) return
    try {
      const snapshot = await engine.load()
      for (const error of snapshot.errors) {
        logger.warn(`[onebot] handler load error in ${error.file}: ${error.message}`)
      }
      if (snapshot.handlers.length > 0) logger.info(`[onebot] loaded ${snapshot.handlers.length} handler(s) from ${config.handlersDir}`)
      engine.startWatching()
    } catch (error) {
      logger.warn(`[onebot] initial handler scan failed: ${error?.message ?? error}`)
    }
    if (disposed) return
    registerGlobalTools()
    try {
      await scheduler.start()
    } catch (error) {
      noteError('scheduler-start', error)
      logger.warn(`[onebot] failed to start schedule manager: ${error?.message ?? error}`)
    }
    if (disposed) return
    attention.start()
    if (disposed) return
    try {
      await transport.start()
    } catch (error) {
      noteError('transport-start', error)
      logger.error(`[onebot] failed to start the OneBot transport: ${error?.stack ?? error}`)
    }
  }

  async function stop() {
    if (disposed) return
    disposed = true
    scheduler.stop()
    wakeEvents.stop()
    attention.stop()
    onebotListeners.clear()
    for (const dispose of globalToolDisposers.splice(0)) {
      try { dispose?.() } catch {}
    }
    globalToolsActive = false
    approvals.dispose()
    brain.dispose()
    queues.clear()
    const tasks = []
    try {
      tasks.push(Promise.resolve(transport.stop()))
    } catch (error) {
      logger.warn(`[onebot] transport stop failed: ${error?.message ?? error}`)
    }
    try {
      tasks.push(engine.dispose())
    } catch (error) {
      logger.warn(`[onebot] handler dispose failed: ${error?.message ?? error}`)
    }
    tasks.push(history.flush(), contextManager.flush())
    await Promise.allSettled(tasks)
  }

  function updateConfig(nextConfig) {
    if (disposed) return
    config = nextConfig
    brain.setConfig(nextConfig)
    history.configure({
      maxChats: nextConfig.context.maxChats,
      persist: nextConfig.context.persistHistory,
    })
    history.setLimit(effectiveHistoryLimit(nextConfig))
    scheduler.setTimeZone(nextConfig.timeZone)
    diaryStore.setTimeZone(nextConfig.timeZone)
    attention.reconfigure()
    approvals.updateOptions({
      ttlMs: nextConfig.approval.ttlMinutes * 60_000,
      grantMs: nextConfig.approval.grantMinutes * 60_000,
    })
  }

  return {
    get config() { return config },
    get lastError() { return lastError },
    get disposed() { return disposed },
    scheduler,
    events: wakeEvents,
    attention,
    diary: diaryStore,
    start,
    stop,
    updateConfig,
    handleEvent,
  }
}
