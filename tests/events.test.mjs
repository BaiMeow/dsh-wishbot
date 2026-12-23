import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import { normalizeConfig } from '../dsh-onebot/lib/config.js'
import { WakeEventManager } from '../dsh-onebot/lib/events.js'
import { RecentHistory, buildWakeEventPrompt } from '../dsh-onebot/lib/prompt.js'
import { createRuntime } from '../dsh-onebot/lib/runtime.js'
import { ScheduleManager } from '../dsh-onebot/lib/scheduler.js'
import {
  ONEBOT_EVENT_CANCEL_TOOL,
  ONEBOT_EVENT_EMIT_TOOL,
  ONEBOT_EVENT_LIST_TOOL,
  ONEBOT_SCHEDULE_CREATE_TOOL,
  createOneBotTools,
} from '../dsh-onebot/lib/tools.js'

const quietLogger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
}

async function waitFor(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  while (!predicate() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 30))
  }
  return predicate()
}

test('WakeEventManager dispatches immediate, delayed/persisted, deduplicated, rate-limited, and file-inbox events', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-onebot-events-'))
  const file = path.join(dir, 'events.json')
  const inboxDir = path.join(dir, 'events', 'inbox')
  const failedDir = path.join(dir, 'events', 'failed')
  try {
    const woken = []
    const manager = new WakeEventManager({
      file,
      inboxDir,
      failedDir,
      logger: quietLogger,
      pollMs: 100,
      maxEventsPerMinute: 10,
      onWake: async (event) => { woken.push(event) },
    })
    await manager.start()

    // 1. Immediate emit
    const imm = await manager.emit({
      type: 'custom.ping',
      name: 'immediate-ping',
      prompt: '立即唤醒检查',
      payload: { step: 1 },
      chatKey: 'group:100',
      dedupeKey: 'ping-1',
    })
    assert.equal(imm.status, 'dispatched')
    assert.ok(await waitFor(() => woken.length === 1))
    assert.equal(woken[0].type, 'custom.ping')
    assert.deepEqual(woken[0].payload, { step: 1 })

    // 2. Deduplication with same dedupeKey
    const dup = await manager.emit({
      type: 'custom.ping',
      prompt: '重复事件',
      dedupeKey: 'ping-1',
    })
    assert.equal(dup.status, 'deduplicated')
    assert.equal(woken.length, 1)

    // 3. Delayed emit + cancel
    const toCancel = await manager.emit({
      type: 'custom.later',
      prompt: '会被取消',
      delaySeconds: 60,
    })
    assert.equal(toCancel.status, 'scheduled')
    assert.equal(manager.listPending().length, 1)
    assert.equal(await manager.cancel(toCancel.event.id), true)
    assert.equal(manager.listPending().length, 0)

    // 4. Delayed emit persisted and reloaded across restart
    const delayed = await manager.emit({
      type: 'custom.delayed',
      name: 'after-restart',
      prompt: '重启后触发',
      delaySeconds: 0.3,
      chatKey: 'private:999',
    })
    assert.equal(delayed.status, 'scheduled')
    manager.stop()

    const reloaded = new WakeEventManager({
      file,
      inboxDir,
      failedDir,
      logger: quietLogger,
      pollMs: 80,
      maxEventsPerMinute: 3,
      onWake: async (event) => { woken.push(event) },
    })
    await reloaded.start()
    assert.ok(await waitFor(() => woken.some((e) => e.id === delayed.event.id)))
    assert.equal(reloaded.listPending().length, 0)

    // 5. File-drop inbox (ignoring dotfiles, processing valid JSON, quarantining invalid JSON)
    await writeFile(path.join(inboxDir, '.ignored.json'), JSON.stringify({ prompt: 'ignore me' }), 'utf8')
    await writeFile(path.join(inboxDir, 'job-1.json'), JSON.stringify({
      type: 'script.done',
      name: 'script-event',
      prompt: '脚本执行完毕',
      payload: { ok: true },
      chatKey: 'group:100',
    }), 'utf8')
    assert.ok(await waitFor(() => woken.some((e) => e.type === 'script.done')))
    const scriptEvt = woken.find((e) => e.type === 'script.done')
    assert.equal(scriptEvt.source, 'file:job-1.json')
    assert.deepEqual(scriptEvt.payload, { ok: true })

    // Invalid JSON older than retry grace window gets quarantined
    const badPath = path.join(inboxDir, 'broken.json')
    await writeFile(badPath, '{not-valid-json', 'utf8')
    await new Promise((resolve) => setTimeout(resolve, 600))
    await reloaded.scanInbox()
    const failedFiles = await readdir(failedDir)
    assert.ok(failedFiles.some((name) => name.endsWith('broken.json')))

    // 6. Rate limiting
    const r1 = await reloaded.emit({ prompt: 'r1' })
    const r2 = await reloaded.emit({ prompt: 'r2' })
    assert.equal(r1.status, 'dispatched')
    assert.equal(r2.status, 'rate_limited')

    reloaded.stop()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('Event tools enforce non-admin chat isolation and support emit/list/cancel', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-onebot-evt-tools-'))
  try {
    const config = normalizeConfig({
      workspace: dir,
      allowedChats: ['group:100', 'group:200', 'private:999'],
      admins: ['999'],
    })
    const woken = []
    const events = new WakeEventManager({
      file: path.join(dir, 'events.json'),
      logger: quietLogger,
      onWake: async (event) => { woken.push(event) },
    })
    await events.start()
    const scheduler = new ScheduleManager({
      file: path.join(dir, 'schedules.json'),
      timeZone: config.timeZone,
      logger: quietLogger,
      onTrigger: async () => {},
    })

    let activeContext
    const tools = createOneBotTools({
      getConfig: () => config,
      getTransport: () => ({ hasConnection: () => true, request: async () => ({}) }),
      getHistory: () => new RecentHistory(10),
      getScheduler: () => scheduler,
      getEvents: () => events,
      getRequestContext: () => activeContext,
      sendRaw: async () => [{ message_id: 'm1' }],
    })
    const byName = new Map(tools.map((t) => [t.name, t]))

    // Non-admin in group:100
    activeContext = { chatKey: 'group:100', isAdmin: false, approved: false }
    const sameChat = await byName.get(ONEBOT_EVENT_EMIT_TOOL).execute({
      type: 'reminder',
      name: '喝水',
      prompt: '提醒喝水',
      delaySeconds: 120,
    }, {})
    assert.equal(sameChat.ok, true)
    assert.equal(sameChat.status, 'scheduled')
    assert.equal(sameChat.event.chatKey, 'group:100')

    const crossChat = await byName.get(ONEBOT_EVENT_EMIT_TOOL).execute({
      chatKey: 'group:200',
      prompt: '跨群唤醒',
    }, {})
    assert.equal(crossChat.ok, false)
    assert.match(crossChat.error, /非管理员/)

    // Autonomous turn creates an event in group:200
    activeContext = undefined
    const adminEvt = await byName.get(ONEBOT_EVENT_EMIT_TOOL).execute({
      chatKey: 'group:200',
      prompt: '群200任务',
      delaySeconds: 120,
    }, {})
    assert.equal(adminEvt.ok, true)

    // Non-admin list only sees group:100, cannot cancel group:200 event
    activeContext = { chatKey: 'group:100', isAdmin: false, approved: false }
    const restrictedList = await byName.get(ONEBOT_EVENT_LIST_TOOL).execute({}, {})
    assert.deepEqual(restrictedList.pending.map((e) => e.chatKey), ['group:100'])
    const blockedCancel = await byName.get(ONEBOT_EVENT_CANCEL_TOOL).execute({ id: adminEvt.event.id }, {})
    assert.equal(blockedCancel.cancelled, false)

    // Non-admin can cancel own chat's pending event
    const okCancel = await byName.get(ONEBOT_EVENT_CANCEL_TOOL).execute({ id: sameChat.event.id }, {})
    assert.equal(okCancel.cancelled, true)

    // Prompt rendering
    const rendered = buildWakeEventPrompt({
      id: 'abc12345',
      type: 'schedule.triggered',
      name: '早报',
      source: 'scheduler',
      chatKey: 'group:100',
      prompt: '发送早报',
      payload: { scheduleId: 's1', kind: 'cron', cron: '0 8 * * *', runCount: 2 },
    }, 'Asia/Shanghai')
    assert.match(rendered, /\[事件唤醒\]/)
    assert.match(rendered, /schedule\.triggered/)
    assert.match(rendered, /周期任务 \(0 8 \* \* \*\)/)
    assert.match(rendered, /发送早报/)

    events.stop()
    scheduler.stop()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('runtime supports code-triggered wake events via handler setup(), ctx.wake(), file inbox, and schedules', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-onebot-wake-e2e-'))
  const port = await new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const assigned = server.address().port
      server.close(() => resolve(assigned))
    })
  })
  try {
    const handlersDir = path.join(dir, 'bot', 'handlers')
    await mkdir(handlersDir, { recursive: true })

    // 1. Pure background setup(bot) module that implements its own timer via bot.wake()
    await writeFile(path.join(handlersDir, 'custom_timer.mjs'), `
export function setup(bot) {
  const timer = setTimeout(() => {
    void bot.wake({
      type: 'code.timer',
      name: '自编程定时器',
      chatKey: 'group:100',
      prompt: '这是代码通过 setup(bot) 自己触发的定时唤醒',
      payload: { from: 'custom_timer' },
    })
  }, 60)
  return () => clearTimeout(timer)
}
`, 'utf8')

    // 2. Message handler that uses ctx.wake()
    await writeFile(path.join(handlersDir, 'trigger_wake.mjs'), `
export default {
  name: 'trigger-wake',
  match(ctx) {
    return ctx.text === '唤醒自己'
  },
  async handle(ctx) {
    await ctx.wake({
      type: 'handler.followup',
      name: '处理器跟进',
      prompt: '由消息处理器触发的异步事件',
    })
    return '已安排异步处理'
  },
}
`, 'utf8')

    const config = normalizeConfig({
      workspace: dir,
      scaffold: false,
      allowedChats: ['group:100', 'private:999'],
      admins: ['999'],
      sessionMode: 'bot',
      onebot: { mode: 'reverse', host: '127.0.0.1', port },
      llm: { enabled: true },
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

    const globalTools = new Map()
    const liveAgents = new Map()
    const dispatchedPrompts = []
    const sentActions = []
    const fakeConnection = {
      isOpen: true,
      request: async (action, params) => {
        sentActions.push({ action, params })
        return { message_id: `msg-${sentActions.length}` }
      },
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

    const runtime = createRuntime({ ctx, config, logger: quietLogger })
    await runtime.start()

    // Verify setup(bot) custom timer woke the Agent
    assert.ok(await waitFor(() => dispatchedPrompts.some((p) => p.includes('自编程定时器'))))
    assert.ok(dispatchedPrompts.some((p) => p.includes('handler:custom_timer.mjs')))

    // Verify message handler ctx.wake() woke the Agent AND replied via code
    await runtime.handleEvent({
      post_type: 'message',
      message_type: 'group',
      self_id: 10000,
      user_id: 20001,
      group_id: 100,
      message_id: 1,
      time: Math.floor(Date.now() / 1000),
      sender: { nickname: 'Alice' },
      message: [{ type: 'text', data: { text: '唤醒自己' } }],
    }, fakeConnection)
    assert.ok(await waitFor(() => dispatchedPrompts.some((p) => p.includes('处理器跟进'))))
    assert.equal(sentActions.length, 1)

    // Verify file-drop inbox wakes the Agent
    const inboxDir = path.join(dir, 'bot', 'data', 'events', 'inbox')
    await writeFile(path.join(inboxDir, 'external-1.json'), JSON.stringify({
      type: 'external.webhook',
      name: '外部脚本唤醒',
      chatKey: 'private:999',
      prompt: '来自独立脚本的事件',
    }), 'utf8')
    assert.ok(await waitFor(() => dispatchedPrompts.some((p) => p.includes('外部脚本唤醒'))))

    // Verify ScheduleManager routes through WakeEventManager
    const createSchedule = globalTools.get(ONEBOT_SCHEDULE_CREATE_TOOL)
    const sched = await createSchedule.execute({
      name: 'sched-via-events',
      prompt: '通过事件总线触发的定时任务',
      delaySeconds: 1,
      chatKey: 'private:999',
    }, {})
    assert.equal(sched.ok, true)
    assert.ok(await waitFor(() => dispatchedPrompts.some((p) => p.includes('通过事件总线触发的定时任务'))))
    const schedPrompt = dispatchedPrompts.find((p) => p.includes('通过事件总线触发的定时任务'))
    assert.match(schedPrompt, /\[事件唤醒\]/)
    assert.match(schedPrompt, /schedule\.triggered/)
    assert.ok(runtime.events.recent().some((r) => r.type === 'schedule.triggered'))

    await runtime.stop()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
