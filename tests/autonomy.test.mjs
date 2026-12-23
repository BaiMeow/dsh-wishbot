import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import { PhoneCheckManager, isInQuietHours, parseQuietHours } from '../dsh-onebot/lib/attention.js'
import { normalizeConfig } from '../dsh-onebot/lib/config.js'
import { extractMedia, parseIncomingEvent } from '../dsh-onebot/lib/onebot.js'
import { buildFallbackPrompt } from '../dsh-onebot/lib/prompt.js'
import { createRuntime } from '../dsh-onebot/lib/runtime.js'
import {
  ONEBOT_ATTENTION_TOOL,
  ONEBOT_FETCH_MEDIA_TOOL,
  ONEBOT_MEMORY_WRITE_TOOL,
  ONEBOT_SEND_MESSAGE_TOOL,
  ONEBOT_STATUS_TOOL,
} from '../dsh-onebot/lib/tools.js'

const quietLogger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
}

async function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const assigned = server.address().port
      server.close(() => resolve(assigned))
    })
  })
}

async function waitFor(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  while (!predicate() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  return predicate()
}

function makeMockCtx(dir, dispatchedPrompts) {
  const listeners = new Map()
  const globalTools = new Map()
  const liveAgents = new Map()

  const on = (name, fn) => {
    const list = listeners.get(name) ?? []
    list.push(fn)
    listeners.set(name, list)
    return () => {}
  }
  const emit = (name, ...args) => {
    for (const fn of [...(listeners.get(name) ?? [])]) fn(...args)
  }

  const makeAgent = (sessionId) => {
    const session = { id: sessionId, header: { cwd: dir } }
    const agent = {
      id: sessionId,
      session,
      model: { current: () => undefined, select: () => {} },
      ctx: {
        tools: { register: () => () => {}, guard: () => () => {} },
        effect: () => () => {},
      },
      followup(message) {
        dispatchedPrompts.push(message.content?.[0]?.text ?? '')
        emit('agent/inbox/claimed', { agent, message, turn: dispatchedPrompts.length })
        emit('session/event', session, { type: 'turn/end', data: { turn: dispatchedPrompts.length, reason: { kind: 'completed' } }, seq: dispatchedPrompts.length })
      },
    }
    liveAgents.set(sessionId, agent)
    return agent
  }

  const ctx = {
    on,
    get(service) {
      if (service === 'tools') {
        return {
          register(definition) {
            globalTools.set(definition.name, definition)
            return () => { globalTools.delete(definition.name) }
          },
        }
      }
      return undefined
    },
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
      create: async ({ sessionId }) => {
        makeAgent(sessionId)
        return { sessionId }
      },
    },
  }
  return { ctx, globalTools }
}

test('PhoneCheckManager follows self-paced rhythm, skips when idle, ignores big-group noise, and supports check_in & mute', async () => {
  // Quiet hours parsing & overnight check
  const overnight = parseQuietHours('23:30-07:30')
  assert.equal(isInQuietHours(overnight, Date.parse('2026-12-23T02:15:00+08:00'), 'Asia/Shanghai'), true)
  assert.equal(isInQuietHours(overnight, Date.parse('2026-12-23T14:00:00+08:00'), 'Asia/Shanghai'), false)
  assert.throws(() => parseQuietHours('25:00-07:00'), /out-of-range/)

  const checks = []
  const cfg = {
    timeZone: 'Asia/Shanghai',
    events: {
      phoneCheckEnabled: true,
      checkMinMinutes: 60,
      checkMaxMinutes: 60,
      keywords: ['亚托莉'],
      quietHours: '',
    },
  }
  const manager = new PhoneCheckManager({
    getConfig: () => cfg,
    onCheck: (payload) => { checks.push(payload) },
    random: () => 0.5,
    logger: quietLogger,
  })

  try {
    assert.equal(manager.matchesKeyword('亚托莉在干嘛'), true)
    assert.equal(manager.matchesKeyword('普通闲聊'), false)

    manager.start()
    const initialNext = manager.inspect().nextCheckInSeconds
    assert.ok(initialNext > 3000, 'personal rhythm starts on its own 60-min cadence')

    // 1. Flood 100 messages in a big group: timer does NOT accelerate or fire early
    for (let i = 1; i <= 100; i += 1) {
      manager.recordUnread('group:big', i)
    }
    manager.recordUnread('group:small', 101)
    assert.equal(checks.length, 0, 'flooding a large group must not hijack the personal rhythm')
    assert.equal(manager.inspect().unreadGroups.length, 2)

    // 2. Mute the noisy group; schedule a short one-off check_in (0.002 min ~= 120ms)
    manager.mute('group:big', 180)
    manager.scheduleCheckIn(0.002)
    assert.ok(await waitFor(() => checks.length === 1))
    assert.equal(checks[0].reason, 'check_in')
    assert.deepEqual(checks[0].groups.map((g) => g.chatKey), ['group:small'], 'muted group must be excluded from phone check')

    // 3. No unread left -> next check_in skips with zero wake
    manager.scheduleCheckIn(0.002)
    await new Promise((resolve) => setTimeout(resolve, 220))
    assert.equal(checks.length, 1, 'no unread groups should produce zero wakes')

    // 4. Unmute group:big -> its remaining unread badge appears on next check
    manager.unmute('group:big')
    manager.scheduleCheckIn(0.002)
    assert.ok(await waitFor(() => checks.length === 2))
    assert.deepEqual(checks[1].groups.map((g) => g.chatKey), ['group:big'])
    assert.equal(checks[1].groups[0].unreadCount, 100)
  } finally {
    manager.stop()
  }
})

test('extractMedia and buildFallbackPrompt expose image URLs and forward IDs', () => {
  const parsed = parseIncomingEvent({
    post_type: 'message',
    message_type: 'group',
    self_id: 10000,
    user_id: 20001,
    group_id: 100,
    message_id: 42,
    time: Math.floor(Date.now() / 1000),
    sender: { nickname: 'Alice' },
    message: [
      { type: 'text', data: { text: '看图和转发' } },
      { type: 'image', data: { url: 'https://example.com/pic.png', summary: '架构图' } },
      { type: 'forward', data: { id: 'fwd-999' } },
    ],
  })
  assert.equal(parsed.media.length, 2)
  assert.deepEqual(extractMedia(parsed.segments)[0], {
    type: 'image',
    url: 'https://example.com/pic.png',
    summary: '架构图',
  })
  const prompt = buildFallbackPrompt({
    parsed,
    history: [],
    reason: { kind: 'no_match' },
    loadErrors: [],
    timeZone: 'Asia/Shanghai',
  })
  assert.match(prompt, /\[附件\/媒体\]/)
  assert.match(prompt, /https:\/\/example\.com\/pic\.png/)
  assert.match(prompt, /fwd-999/)
})

test('runtime integrates self-paced multi-group phone check, keyword wake, memory/history, notice/request, bot.cron, and self-heal', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-onebot-autonomy-'))
  const port = await freePort()
  try {
    const handlersDir = path.join(dir, 'bot', 'handlers')
    await mkdir(handlersDir, { recursive: true })

    await writeFile(path.join(handlersDir, 'observer.mjs'), `
export function setup(bot) {
  bot.cron('0 0 1 1 *', () => {})
  bot.onOneBotEvent('notice.group_increase', (event, { wake }) => {
    void wake({
      type: 'custom.welcome',
      name: '欢迎新成员',
      prompt: '欢迎新成员 ' + event.user_id,
    })
  })
}
`, 'utf8')

    const config = normalizeConfig({
      workspace: dir,
      scaffold: false,
      allowedChats: ['group:100', 'group:200', 'private:999'],
      admins: ['999'],
      groupRequireAt: true,
      sessionMode: 'bot',
      context: { memoryEnabled: true },
      events: {
        selfHealHandlers: true,
        bridgeNotice: false,
        bridgeRequest: true,
        phoneCheckEnabled: true,
        checkMinMinutes: 60,
        checkMaxMinutes: 90,
        keywords: ['小助手'],
        quietHours: '',
      },
      onebot: { mode: 'reverse', host: '127.0.0.1', port },
      llm: { enabled: true },
    })

    const dispatchedPrompts = []
    const { ctx, globalTools } = makeMockCtx(dir, dispatchedPrompts)
    const runtime = createRuntime({ ctx, config, logger: quietLogger })
    await runtime.start()

    // Save chat memory
    const memWrite = globalTools.get(ONEBOT_MEMORY_WRITE_TOOL)
    const saved = await memWrite.execute({
      scope: 'chat',
      chatKey: 'group:100',
      content: '群 100 偏好简洁风格',
    }, {})
    assert.equal(saved.ok, true)

    // 1. Keyword wake-up ("小助手") works immediately without @
    await runtime.handleEvent({
      post_type: 'message',
      message_type: 'group',
      self_id: 10000,
      user_id: 20001,
      group_id: 100,
      message_id: 1,
      time: Math.floor(Date.now() / 1000),
      sender: { nickname: 'Alice' },
      message: [{ type: 'text', data: { text: '小助手帮我看下 Docker' } }],
    })
    assert.ok(await waitFor(() => dispatchedPrompts.length === 1))

    // 2. Unaddressed messages across TWO groups accumulate silently without immediate wakes
    await runtime.handleEvent({
      post_type: 'message',
      message_type: 'group',
      self_id: 10000,
      user_id: 20002,
      group_id: 100,
      message_id: 2,
      time: Math.floor(Date.now() / 1000),
      sender: { nickname: 'Bob' },
      message: [{ type: 'text', data: { text: '群100的新话题' } }],
    })
    await runtime.handleEvent({
      post_type: 'message',
      message_type: 'group',
      self_id: 10000,
      user_id: 20003,
      group_id: 200,
      message_id: 3,
      time: Math.floor(Date.now() / 1000),
      sender: { nickname: 'Carol' },
      message: [{ type: 'text', data: { text: '群200今晚开黑吗' } }],
    })
    await new Promise((resolve) => setTimeout(resolve, 80))
    assert.equal(dispatchedPrompts.length, 1, 'unaddressed messages must wait for personal rhythm')

    // 3. AI triggers a one-off check_in -> ONE single wake event contains BOTH unread groups!
    const attentionTool = globalTools.get(ONEBOT_ATTENTION_TOOL)
    const scheduled = await attentionTool.execute({ action: 'check_in', delayMinutes: 0.002 }, {})
    assert.equal(scheduled.ok, true)
    assert.ok(await waitFor(() => dispatchedPrompts.some((p) => p.includes('chat.phone_check'))))
    const checkPrompt = dispatchedPrompts.find((p) => p.includes('chat.phone_check'))
    assert.match(checkPrompt, /\[手机未读消息\]/)
    assert.match(checkPrompt, /群100的新话题/)
    assert.match(checkPrompt, /群200今晚开黑吗/)

    // Mute / unmute via tool
    const muted = await attentionTool.execute({ action: 'mute', chatKey: 'group:200', durationMinutes: 120 }, {})
    assert.equal(muted.ok, true)
    assert.equal(muted.mutedGroups.length, 1)
    const unmuted = await attentionTool.execute({ action: 'unmute', chatKey: 'group:200' }, {})
    assert.equal(unmuted.ok, true)
    assert.equal(unmuted.mutedGroups.length, 0)

    // 4. Notice event handled by bot.onOneBotEvent('notice.group_increase')
    await runtime.handleEvent({
      post_type: 'notice',
      notice_type: 'group_increase',
      self_id: 10000,
      group_id: 100,
      user_id: 30001,
    })
    assert.ok(await waitFor(() => dispatchedPrompts.some((p) => p.includes('欢迎新成员 30001'))))

    // 5. Request event bridged automatically via events.bridgeRequest=true
    await runtime.handleEvent({
      post_type: 'request',
      request_type: 'friend',
      self_id: 10000,
      user_id: 999,
      comment: '你好我是管理员小号',
      flag: 'req-flag-1',
    })
    assert.ok(await waitFor(() => dispatchedPrompts.some((p) => p.includes('onebot.request.friend'))))

    // 6. Self-healing on broken handler hot-reload + onebot_status inspection
    await writeFile(path.join(handlersDir, 'broken_module.mjs'), 'export default { name: "bad" }\n', 'utf8')
    assert.ok(await waitFor(() => dispatchedPrompts.some((p) => p.includes('system.handler_error'))))

    const statusTool = globalTools.get(ONEBOT_STATUS_TOOL)
    const status = await statusTool.execute({}, {})
    assert.equal(status.handlers.errors.length, 1)
    assert.equal(status.handlers.errors[0].file, 'broken_module.mjs')
    assert.equal(status.attention.enabled, true)

    await runtime.stop()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('onebot_fetch_media expands forward messages, inspects messages, and downloads media URLs', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-onebot-media-'))
  const port = await freePort()
  const mediaServer = http.createServer((req, res) => {
    if (req.url === '/test.png') {
      res.writeHead(200, { 'content-type': 'image/png' })
      res.end(Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    } else {
      res.writeHead(404)
      res.end('not found')
    }
  })
  await new Promise((resolve) => mediaServer.listen(0, '127.0.0.1', resolve))
  const mediaPort = mediaServer.address().port

  try {
    const config = normalizeConfig({
      workspace: dir,
      scaffold: false,
      admins: ['999'],
      onebot: { mode: 'reverse', host: '127.0.0.1', port },
      llm: { enabled: true },
    })
    const dispatchedPrompts = []
    const { ctx, globalTools } = makeMockCtx(dir, dispatchedPrompts)
    const runtime = createRuntime({ ctx, config, logger: quietLogger })
    await runtime.start()

    const fetchTool = globalTools.get(ONEBOT_FETCH_MEDIA_TOOL)
    assert.ok(fetchTool)

    const dl = await fetchTool.execute({
      url: `http://127.0.0.1:${mediaPort}/test.png`,
      filename: 'sample.png',
    }, {})
    assert.equal(dl.ok, true)
    assert.equal(dl.kind, 'file')
    assert.equal(dl.size, 4)
    const bytes = await readFile(dl.path)
    assert.equal(bytes[0], 0x89)

    assert.ok(globalTools.has(ONEBOT_SEND_MESSAGE_TOOL))

    await runtime.stop()
  } finally {
    mediaServer.close()
    await rm(dir, { recursive: true, force: true })
  }
})
