import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import { normalizeConfig } from '../dsh-onebot/lib/config.js'
import { ContextManager, MemoryStore } from '../dsh-onebot/lib/context.js'
import { SessionBrain } from '../dsh-onebot/lib/llm.js'
import { parseIncomingEvent } from '../dsh-onebot/lib/onebot.js'
import {
  RecentHistory,
  buildApprovedPrompt,
  buildFallbackPrompt,
  buildHandoffPrompt,
} from '../dsh-onebot/lib/prompt.js'
import { createRuntime } from '../dsh-onebot/lib/runtime.js'
import { Config } from '../dsh-onebot/lib/schema.js'
import {
  ONEBOT_MEMORY_READ_TOOL,
  ONEBOT_MEMORY_WRITE_TOOL,
  SAFE_ONEBOT_TOOLS,
  createOneBotTools,
} from '../dsh-onebot/lib/tools.js'

const quietLogger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
}

async function tempDir(prefix = 'dsh-onebot-ctx-') {
  return mkdtemp(path.join(os.tmpdir(), prefix))
}

function makeParsed(chatKey, userId, text, extra = {}) {
  const [type, id] = chatKey.split(':')
  const event = type === 'group'
    ? {
        post_type: 'message',
        message_type: 'group',
        self_id: '10000',
        user_id: userId,
        group_id: id,
        message_id: extra.messageId ?? Math.floor(Math.random() * 1000000),
        time: Math.floor((extra.time ?? 1700000000000) / 1000),
        sender: { nickname: extra.name ?? `User${userId}` },
        message: extra.segments ?? [{ type: 'text', data: { text } }],
      }
    : {
        post_type: 'message',
        message_type: 'private',
        self_id: '10000',
        user_id: userId,
        message_id: extra.messageId ?? Math.floor(Math.random() * 1000000),
        time: Math.floor((extra.time ?? 1700000000000) / 1000),
        sender: { nickname: extra.name ?? `User${userId}` },
        message: extra.segments ?? [{ type: 'text', data: { text } }],
      }
  return parseIncomingEvent(event)
}

test('context config defaults and schema validation', () => {
  const config = normalizeConfig({})
  assert.equal(config.context.mode, 'delta')
  assert.equal(config.context.persistHistory, true)
  assert.equal(config.context.maxChats, 500)
  assert.equal(config.context.bootstrapMessages, 16)
  assert.equal(config.context.deltaMessages, 20)
  assert.equal(config.context.filterHandlerNoise, true)
  assert.equal(config.context.resolveQuote, true)
  assert.equal(config.context.idleResetMinutes, 120)
  assert.equal(config.context.maxTurnsPerSession, 50)
  assert.equal(config.context.maxSessionChars, 120000)
  assert.equal(config.context.handoffSummary, true)
  assert.equal(config.context.memoryEnabled, false)
  assert.equal(config.context.memoryMaxChars, 1500)

  assert.throws(() => normalizeConfig({ context: { mode: 'invalid' } }), /context\.mode/)
  assert.throws(() => normalizeConfig({ context: { maxChats: 0 } }), /context\.maxChats/)
  assert.throws(() => normalizeConfig({ context: { memoryMaxChars: 10 } }), /context\.memoryMaxChars/)

  const parsed = Config({ context: { mode: 'legacy', memoryEnabled: true, memoryMaxChars: 2000 } })
  const unwrap = (value) => (value !== null && typeof value === 'object' && typeof value.get === 'function' ? value.get() : value)
  assert.equal(unwrap(parsed.context).mode, 'legacy')
  assert.equal(unwrap(parsed.context).memoryEnabled, true)
  assert.throws(() => Config({ context: { mode: 'bad' } }))
})

test('RecentHistory uses true LRU eviction, persists to disk, and resolves delta & handler noise', async () => {
  const dir = await tempDir()
  const file = path.join(dir, 'history.json')
  try {
    const history = new RecentHistory(20, { maxChats: 2, file, persist: true, logger: quietLogger })
    const sA1 = history.addUser(makeParsed('group:A', '1', 'a1', { messageId: 'm1', time: 1700000001000 }))
    history.addUser(makeParsed('group:B', '2', 'b1', { messageId: 'm2', time: 1700000002000 }))
    // Touch group:A so group:B becomes least-recently-used.
    history.snapshot('group:A')
    history.addUser(makeParsed('group:C', '3', 'c1', { messageId: 'm3', time: 1700000003000 }))
    assert.deepEqual(history.listChats().map((c) => c.chatKey), ['group:A', 'group:C'])

    const sA2 = history.addUser(makeParsed('group:A', '1', 'ping', { messageId: 'm4', time: 1700000004000 }))
    history.markSource('group:A', sA2, 'handler', 'ping')
    history.addBot('group:A', 'pong', 1700000004500, { messageId: 'm5', source: 'handler', handlerName: 'ping' })
    history.addBot('group:A', 'llm reply already in session', 1700000005000, { messageId: 'm6', source: 'llm' })
    const sA3 = history.addUser(makeParsed('group:A', '1', 'side chatter', { messageId: 'm7', time: 1700000006000 }))
    const sA4 = history.addUser(makeParsed('group:A', '1', 'current', { messageId: 'm8', time: 1700000007000 }))

    const delta = history.forTurn('group:A', sA4, {
      mode: 'delta',
      isColdStart: false,
      lastInjectedSeq: sA1,
      bootstrapLimit: 10,
      deltaLimit: 10,
      filterHandlerNoise: true,
    })
    assert.equal(delta.isDelta, true)
    assert.equal(delta.omittedCount, 0)
    assert.equal(delta.entries.length, 2)
    assert.equal(delta.entries[0].role, 'system')
    assert.match(delta.entries[0].text, /ping/)
    assert.equal(delta.entries[1].text, 'side chatter')
    assert.equal(sA3 > sA1, true)
    assert.equal(history.findByMessageId('group:A', 'm5')?.text, 'pong')

    // When nothing unseen exists, delta omits history block completely.
    const emptyDelta = history.forTurn('group:A', sA4, {
      mode: 'delta',
      isColdStart: false,
      lastInjectedSeq: sA3,
      deltaLimit: 10,
      filterHandlerNoise: true,
    })
    assert.equal(emptyDelta.entries.length, 0)
    const prompt = buildFallbackPrompt({
      parsed: makeParsed('group:A', '1', 'current', { messageId: 'm8' }),
      history: emptyDelta.entries,
      isDelta: emptyDelta.isDelta,
      contextMode: 'delta',
      reason: { kind: 'no_match' },
      timeZone: 'Asia/Shanghai',
      handoff: 'previous topic summary',
      memoryBlocks: [{ label: '全局备忘', text: '保持简短' }],
      quote: { role: 'assistant', name: '机器人', text: 'pong' },
    })
    assert.doesNotMatch(prompt, /\[新增消息\]/)
    assert.doesNotMatch(prompt, /\[最近消息\]/)
    assert.match(prompt, /\[上轮交接/)
    assert.match(prompt, /\[长期记忆/)
    assert.match(prompt, /\[引用消息\]/)
    assert.match(prompt, /pong/)

    await history.flush()
    const reloaded = new RecentHistory(20, { maxChats: 2, file, persist: true, logger: quietLogger })
    await reloaded.load()
    assert.equal(reloaded.findByMessageId('group:A', 'm7')?.text, 'side chatter')
    assert.equal(reloaded.lastSeq('group:A'), sA4)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('ContextManager tracks shared-session per-chat cursors, rotates epochs, and persists', async () => {
  const dir = await tempDir()
  const file = path.join(dir, 'context-meta.json')
  try {
    const manager = new ContextManager({ file, logger: quietLogger })
    await manager.load()
    const base = 'onebot-shared-bot'

    assert.equal(manager.shouldRotate(base, 1000, { idleResetMinutes: 10, maxTurnsPerSession: 2, maxSessionChars: 1000 }).rotate, false)
    manager.advanceCursor(base, 'group:1', 10)
    manager.advanceCursor(base, 'group:2', 25)
    manager.recordTurn(base, { chars: 200, now: 1000 })
    assert.equal(manager.getCursor(base, 'group:1'), 10)
    assert.equal(manager.getCursor(base, 'group:2'), 25)

    // Turn limit reached.
    manager.recordTurn(base, { chars: 200, now: 2000 })
    assert.deepEqual(
      manager.shouldRotate(base, 2500, { idleResetMinutes: 10, maxTurnsPerSession: 2, maxSessionChars: 10000 }),
      { rotate: true, reason: 'turns' },
    )

    // Idle timeout reached.
    assert.deepEqual(
      manager.shouldRotate(base, 2000 + 11 * 60_000, { idleResetMinutes: 10, maxTurnsPerSession: 99, maxSessionChars: 10000 }),
      { rotate: true, reason: 'idle' },
    )

    // Char limit reached.
    manager.addChars(base, 900)
    assert.deepEqual(
      manager.shouldRotate(base, 2500, { idleResetMinutes: 0, maxTurnsPerSession: 0, maxSessionChars: 1000 }),
      { rotate: true, reason: 'chars' },
    )

    const rotated = manager.rotate(base, { handoffSummary: '正在排查 counter', now: 3000 })
    assert.equal(rotated.epoch, 1)
    assert.equal(rotated.turnCount, 0)
    assert.equal(rotated.approxChars, 0)
    assert.equal(manager.getCursor(base, 'group:1'), 0)
    assert.equal(manager.pendingHandoff(base), '正在排查 counter')
    manager.markHandoffInjected(base)
    assert.equal(manager.pendingHandoff(base), '')

    await manager.flush()
    const reloaded = new ContextManager({ file, logger: quietLogger })
    await reloaded.load()
    assert.equal(reloaded.get(base).epoch, 1)
    assert.equal(reloaded.get(base).handoffSummary, '正在排查 counter')
    assert.equal(reloaded.get(base).handoffInjected, true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('MemoryStore enforces scope validation, size limits, and tool access restrictions', async () => {
  const dir = await tempDir()
  try {
    const store = new MemoryStore({ dir, logger: quietLogger })
    assert.equal((await store.read('global')).text, '')
    const saved = await store.write('chat', 'group:123', '群友喜欢简短回复', { mode: 'replace', maxChars: 100 })
    assert.equal(saved.scopeKey, 'group:123')
    await store.write('chat', 'group:123', '每周五汇报进度', { mode: 'append', maxChars: 100 })
    const loaded = await store.loadForChat('group:123')
    assert.match(loaded.chat.text, /群友喜欢简短回复/)
    assert.match(loaded.chat.text, /每周五汇报进度/)
    assert.deepEqual(await store.listScopes(), ['group:123'])
    await assert.rejects(
      () => store.write('chat', 'group:123', 'x'.repeat(120), { mode: 'replace', maxChars: 100 }),
      /超出上限/,
    )
    await assert.rejects(() => store.read('chat', '../evil'), /无效的 chatKey/)

    assert.ok(SAFE_ONEBOT_TOOLS.includes(ONEBOT_MEMORY_READ_TOOL))
    assert.ok(!SAFE_ONEBOT_TOOLS.includes(ONEBOT_MEMORY_WRITE_TOOL))

    const config = normalizeConfig({ workspace: dir, context: { memoryEnabled: true, memoryMaxChars: 100 } })
    let reqCtx = { chatKey: 'group:123', isAdmin: false, approved: false }
    const tools = createOneBotTools({
      getConfig: () => config,
      getTransport: () => ({}),
      getHistory: () => new RecentHistory(5),
      getScheduler: () => ({}),
      getMemory: () => store,
      getRequestContext: () => reqCtx,
      sendRaw: async () => [],
    })
    const readTool = tools.find((t) => t.name === ONEBOT_MEMORY_READ_TOOL)
    const writeTool = tools.find((t) => t.name === ONEBOT_MEMORY_WRITE_TOOL)

    // Non-admin can read current chat memory, cannot read global or other chats.
    const own = await readTool.execute({ scope: 'chat' }, {})
    assert.equal(own.ok, true)
    assert.match(own.content, /每周五汇报进度/)
    assert.equal((await readTool.execute({ scope: 'global' }, {})).ok, false)
    assert.equal((await readTool.execute({ scope: 'chat', chatKey: 'group:999' }, {})).ok, false)
    assert.equal((await writeTool.execute({ scope: 'global', content: 'nope' }, {})).ok, false)

    // Admin can write global memory.
    reqCtx = { chatKey: 'group:123', isAdmin: true, approved: true }
    const g = await writeTool.execute({ scope: 'global', content: '机器人名叫 Atri' }, {})
    assert.equal(g.ok, true)
    assert.equal((await readTool.execute({ scope: 'global' }, {})).content, '机器人名叫 Atri')

    // Clearing via empty replace removes the file.
    const cleared = await writeTool.execute({ scope: 'global', content: '', mode: 'replace' }, {})
    assert.equal(cleared.length, 0)
    assert.equal((await store.read('global')).text, '')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('SessionBrain epoch ids stay backward-compatible and summarize() blocks all tools', async () => {
  const dir = await tempDir()
  try {
    const config = normalizeConfig({ workspace: dir, llm: { timeoutMs: 5000 } })
    const listeners = new Map()
    const on = (name, fn) => {
      const list = listeners.get(name) ?? []
      list.push(fn)
      listeners.set(name, list)
      return () => {}
    }
    const emit = (name, ...args) => {
      for (const fn of [...(listeners.get(name) ?? [])]) fn(...args)
    }
    const trackedChars = []
    let guard
    const session = { id: 'onebot-summary-test', header: { cwd: dir } }
    const agent = {
      id: session.id,
      session,
      model: { current: () => undefined, select: () => {} },
      ctx: {
        tools: {
          register: () => () => {},
          guard: (fn) => { guard = fn; return () => {} },
        },
        effect: (cb) => { cb(); return () => {} },
      },
      followup(message) {
        const blocked = guard({ name: 'onebot_send_message', agent })
        assert.equal(blocked?.info?.code, 'ONEBOT_SUMMARY_ONLY')
        emit('agent/inbox/claimed', { agent, message, turn: 1 })
        queueMicrotask(() => {
          emit('session/event', session, { type: 'user/message', data: message, seq: 1 })
          emit('session/event', session, {
            type: 'assistant/message',
            data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '交接摘要内容' }] } },
            seq: 2,
          })
          emit('session/event', session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } }, seq: 3 })
        })
      },
    }
    const ctx = {
      on,
      get: () => undefined,
      agents: {
        get: (id) => (id === session.id ? agent : undefined),
        turnBoundaryOf: () => ({ lastTurn: 1 }),
      },
      sessionController: {},
    }
    const brain = new SessionBrain({
      ctx,
      config,
      logger: quietLogger,
      onSessionChars: (_sid, n) => trackedChars.push(n),
    })
    assert.equal(brain.sessionIdFor('group:1', '10000'), brain.sessionIdFor('group:1', '10000', 0))
    assert.notEqual(brain.sessionIdFor('group:1', '10000', 0), brain.sessionIdFor('group:1', '10000', 1))

    const summary = await brain.summarize({
      sessionId: session.id,
      prompt: buildHandoffPrompt('Asia/Shanghai'),
      timeoutMs: 2000,
    })
    assert.equal(summary, '交接摘要内容')
    assert.ok(trackedChars.reduce((a, b) => a + b, 0) > 0)
    assert.equal(guard({ name: 'onebot_send_message', agent }), undefined)
    brain.dispose()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('buildApprovedPrompt includes delta messages and quote when provided', () => {
  const prompt = buildApprovedPrompt(
    {
      code: '7',
      chat: { type: 'group', id: '1', key: 'group:1' },
      requester: 'Alice (QQ 2)',
      summary: '新增天气处理器',
    },
    'Asia/Shanghai',
    {
      handoff: '之前聊到天气 API',
      history: [{ role: 'user', name: 'Bob', userId: '3', time: 1700000000000, text: '顺便支持明天预报' }],
      quote: { role: 'user', name: 'Alice', userId: '2', text: '帮我写个查天气命令' },
    },
  )
  assert.match(prompt, /\[上轮交接/)
  assert.match(prompt, /\[等待期间新增消息\]/)
  assert.match(prompt, /顺便支持明天预报/)
  assert.match(prompt, /\[引用消息\]/)
  assert.match(prompt, /帮我写个查天气命令/)
})

test('runtime preserves shared bot session across chats while rotating with handoff and delta cursors', async () => {
  const dir = await tempDir()
  try {
    const config = normalizeConfig({
      workspace: dir,
      sessionMode: 'bot',
      scaffold: false,
      admins: ['999'],
      context: {
        mode: 'delta',
        persistHistory: true,
        idleResetMinutes: 0,
        maxTurnsPerSession: 2,
        maxSessionChars: 0,
        handoffSummary: true,
        memoryEnabled: false,
      },
      llm: { timeoutMs: 5000 },
    })
    const listeners = new Map()
    const on = (name, fn) => {
      const list = listeners.get(name) ?? []
      list.push(fn)
      listeners.set(name, list)
      return () => {}
    }
    const emit = (name, ...args) => {
      for (const fn of [...(listeners.get(name) ?? [])]) fn(...args)
    }
    const liveAgents = new Map()
    const turns = []
    const makeAgent = (id) => {
      const session = { id, header: { cwd: dir } }
      const agent = {
        id,
        session,
        model: { current: () => undefined, select: () => {} },
        followup(message) {
          const text = message.content[0].text
          const isSummary = text.includes('[上下文压缩交接]')
          turns.push({ sessionId: id, text, isSummary })
          const turn = turns.length
          emit('agent/inbox/claimed', { agent, message, turn })
          queueMicrotask(() => {
            emit('session/event', session, { type: 'user/message', data: message, seq: turn * 10 })
            emit('session/event', session, {
              type: 'assistant/message',
              data: { turn, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: isSummary ? '已总结前两轮话题' : 'ok' }] } },
              seq: turn * 10 + 1,
            })
            emit('session/event', session, { type: 'turn/end', data: { turn, reason: { kind: 'completed' } }, seq: turn * 10 + 2 })
          })
        },
      }
      liveAgents.set(id, agent)
      return agent
    }
    const ctx = {
      on,
      get: () => undefined,
      agents: {
        get: (id) => liveAgents.get(id),
        turnBoundaryOf: () => ({ lastTurn: 1 }),
      },
      sessionController: {
        resolveAgent: async (id) => {
          const existing = liveAgents.get(id)
          if (existing) return { agent: existing }
          return { error: { code: 'session/not-found', message: 'missing' } }
        },
        create: async (request) => {
          makeAgent(request.sessionId)
          return { sessionId: request.sessionId }
        },
      },
    }
    const runtime = createRuntime({ ctx, config, logger: quietLogger })
    await runtime.start()
    const conn = { send() {}, readyState: 1 }

    // Turn 1: group:1 (epoch 0)
    await runtime.handleEvent({
      post_type: 'message',
      message_type: 'group',
      self_id: '10000',
      user_id: '999',
      group_id: '1',
      message_id: 1,
      time: 1700000001,
      sender: { nickname: 'Admin' },
      message: [{ type: 'text', data: { text: 'first in g1' } }],
    }, conn)
    // Turn 2: group:2 (same shared bot session, epoch 0)
    await runtime.handleEvent({
      post_type: 'message',
      message_type: 'group',
      self_id: '10000',
      user_id: '999',
      group_id: '2',
      message_id: 2,
      time: 1700000002,
      sender: { nickname: 'Admin' },
      message: [{ type: 'text', data: { text: 'second in g2' } }],
    }, conn)
    // Turn 3: group:1 triggers epoch 0 -> summary -> epoch 1 with handoff
    await runtime.handleEvent({
      post_type: 'message',
      message_type: 'group',
      self_id: '10000',
      user_id: '999',
      group_id: '1',
      message_id: 3,
      time: 1700000003,
      sender: { nickname: 'Admin' },
      message: [{ type: 'text', data: { text: 'third after rotate' } }],
    }, conn)

    assert.equal(turns.length, 4)
    assert.equal(turns[0].sessionId, turns[1].sessionId, 'group:1 and group:2 share the single bot session')
    assert.equal(turns[2].isSummary, true)
    assert.equal(turns[2].sessionId, turns[0].sessionId)
    assert.notEqual(turns[3].sessionId, turns[0].sessionId, 'epoch 1 uses a new session id')
    assert.match(turns[3].text, /已总结前两轮话题/)

    // Turn 4: group:1 again (same epoch 1, no unseen messages -> no [新增消息])
    await runtime.handleEvent({
      post_type: 'message',
      message_type: 'group',
      self_id: '10000',
      user_id: '999',
      group_id: '1',
      message_id: 4,
      time: 1700000004,
      sender: { nickname: 'Admin' },
      message: [{ type: 'text', data: { text: 'fourth same epoch' } }],
    }, conn)
    assert.equal(turns.length, 5)
    assert.equal(turns[4].sessionId, turns[3].sessionId)
    assert.doesNotMatch(turns[4].text, /\[新增消息\]/)
    assert.doesNotMatch(turns[4].text, /\[最近消息\]/)

    await runtime.stop()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
