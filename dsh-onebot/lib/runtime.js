/**
 * One live runtime for one normalized configuration.
 *
 * The runtime owns the OneBot transport, handler engine, state store, recent
 * history, and fallback-session bridge. Structural configuration changes
 * (workspace paths or OneBot connection settings) replace the runtime; other
 * settings are applied in place with updateConfig().
 */

import path from 'node:path'
import { ApprovalQueue } from './approval.js'
import { chatAllowed, userAllowed } from './config.js'
import { ContextManager, MemoryStore } from './context.js'
import { WakeEventManager } from './events.js'
import { HandlerEngine, serializeError } from './handlers.js'
import { SessionBrain } from './llm.js'
import { normalizeSegments, oneBotId, parseIncomingEvent, segmentToDisplay, splitText } from './onebot.js'
import { RecentHistory, buildApprovedPrompt, buildFallbackPrompt, buildHandoffPrompt, buildWakeEventPrompt } from './prompt.js'
import { ScheduleManager } from './scheduler.js'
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
    createSetupApi: (file) => createSetupApi(file),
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
    getMemory: () => memoryStore,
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
    if (config.sessionMode === 'bot') return `OneBot 机器人 ${parsed.selfId || '未知账号'}`
    return parsed.chat.type === 'group' ? `QQ 群 ${parsed.chat.id}` : `QQ 私聊 ${parsed.chat.id}`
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

  async function prepareSessionTurn(chatKey, selfId, currentSeq, parsed, connection) {
    const baseSessionId = brain.sessionIdFor(chatKey, selfId, 0)
    const now = Date.now()
    let meta = contextManager.get(baseSessionId)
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
    const sessionId = brain.sessionIdFor(chatKey, selfId, meta.epoch)
    sessionToBase.set(sessionId, baseSessionId)
    const isColdStart = meta.turnCount === 0
    const lastInjectedSeq = contextManager.getCursor(baseSessionId, chatKey)
    const historyResult = history.forTurn(chatKey, currentSeq, {
      isColdStart,
      lastInjectedSeq,
      bootstrapLimit: config.context.bootstrapMessages,
      deltaLimit: config.context.deltaMessages,
      filterHandlerNoise: config.context.filterHandlerNoise,
    })
    const handoff = contextManager.pendingHandoff(baseSessionId)
    const memory = await loadMemoryBlocks(baseSessionId, chatKey, isColdStart)
    const quote = await resolveQuote(parsed, historyResult.entries, connection)
    const charsBefore = meta.approxChars
    const latestCursorSeq = currentSeq ?? history.lastSeq(chatKey)
    return {
      baseSessionId,
      sessionId,
      historyResult,
      handoff,
      memoryBlocks: memory.blocks,
      quote,
      commit(promptLength = 0) {
        if (latestCursorSeq > 0) contextManager.advanceCursor(baseSessionId, chatKey, latestCursorSeq)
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
      if (record) history.addBot(chat.key, outgoingText(content), Date.now(), { messageId: firstMessageId(data), source, handlerName })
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
    if (record) history.addBot(chat.key, content, Date.now(), { messageId: firstMessageId(results[0]), source, handlerName })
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

  function createSetupApi(file) {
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
    return {
      wake: events.emit,
      events,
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
    const { baseSessionId, sessionId, historyResult, handoff, memoryBlocks, quote } = turn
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
      const baseSessionId = event.sessionId || brain.sessionIdFor(scopeKey, lastSelfId, 0)
      const meta = contextManager.get(baseSessionId)
      const sessionId = event.sessionId || brain.sessionIdFor(scopeKey, lastSelfId, meta.epoch)
      sessionToBase.set(sessionId, baseSessionId)
      const prompt = buildWakeEventPrompt(event, config.timeZone)
      const charsBefore = meta.approxChars
      logger.info(`[onebot] dispatching wake event "${event.name}" (#${event.id}, type=${event.type}, source=${event.source}) to session ${sessionId}`)
      await brain.dispatch({
        sessionId,
        prompt,
        title: event.chatKey ? `事件唤醒 ${event.name}` : `OneBot 事件唤醒`,
      })
      const afterChars = contextManager.get(baseSessionId).approxChars
      contextManager.recordTurn(baseSessionId, {
        chars: afterChars === charsBefore ? prompt.length : 0,
        now: Date.now(),
      })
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
    if (config.groupRequireAt && parsed.chat.type === 'group' && !parsed.atMe) {
      debug(`[onebot] ignored unaddressed group message in ${parsed.chatKey}`)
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
    start,
    stop,
    updateConfig,
    handleEvent,
  }
}
