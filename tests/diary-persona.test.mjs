import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { validateSessionEventData } from '../dsh-onebot/node_modules/@deepseek-ai/dsh-session/lib/index.js'
import { normalizeConfig } from '../dsh-onebot/lib/config.js'
import { DiaryStore } from '../dsh-onebot/lib/diary.js'
import { SessionBrain } from '../dsh-onebot/lib/llm.js'
import { parseIncomingEvent } from '../dsh-onebot/lib/onebot.js'
import {
  ATRI_IDENTITY_SECTION,
  DIARY_RELATIVE_DIR,
  buildForgedInitialAssistantText,
  isCodingAgentSection,
} from '../dsh-onebot/lib/persona.js'
import { buildFallbackPrompt, buildHandoffPrompt } from '../dsh-onebot/lib/prompt.js'
import {
  DIARY_READ_TOOL,
  DIARY_SEARCH_TOOL,
  DIARY_WRITE_TOOL,
  createOneBotTools,
} from '../dsh-onebot/lib/tools.js'

const quietLogger = { debug() {}, info() {}, warn() {}, error() {} }

function tempDir() {
  return mkdtemp(path.join(os.tmpdir(), 'dsh-onebot-diary-'))
}

test('DiaryStore writes, reads, lists, searches, validates dates, and builds recent digests', async () => {
  const dir = await tempDir()
  try {
    const store = new DiaryStore({ dir, timeZone: 'Asia/Shanghai', logger: quietLogger })

    const saved1 = await store.write({
      date: '2026-12-20',
      content: '今天和夏生一起去海边捡贝壳，超级开心。',
      mood: '开心',
      tags: ['海边', '夏生'],
      now: Date.UTC(2026, 11, 20, 4, 30, 0),
    })
    assert.equal(saved1.date, '2026-12-20')
    assert.equal(saved1.filename, '2026-12-20.md')

    await store.write({
      date: '2026-12-20',
      content: '晚上吃了蟹肉盖饭，我可是高性能的！',
      now: Date.UTC(2026, 11, 20, 11, 15, 0),
    })

    await store.write({
      date: '2026-12-22',
      content: '群里的大家聊了好多游戏，我记住了小明喜欢玩音游。',
      mood: '得意',
      now: Date.UTC(2026, 11, 22, 6, 0, 0),
    })

    const day20 = await store.read('2026-12-20')
    assert.equal(day20.exists, true)
    assert.match(day20.content, /海边捡贝壳/)
    assert.match(day20.content, /蟹肉盖饭/)
    assert.match(day20.content, /心情：开心/)
    assert.match(day20.content, /标签：海边、夏生/)

    const latest = await store.read('latest')
    assert.equal(latest.date, '2026-12-22')
    assert.match(latest.content, /小明喜欢玩音游/)

    const listed = await store.list()
    assert.deepEqual(listed.map((item) => item.date), ['2026-12-22', '2026-12-20'])

    const hits = await store.search('音游')
    assert.equal(hits.length, 1)
    assert.equal(hits[0].date, '2026-12-22')
    assert.match(hits[0].snippets[0], /小明喜欢玩音游/)

    const digest = await store.recentDigest({ days: 2, maxChars: 1000 })
    assert.deepEqual(digest.dates, ['2026-12-22', '2026-12-20'])
    assert.match(digest.text, /小明喜欢玩音游/)
    assert.match(digest.text, /蟹肉盖饭/)

    await assert.rejects(() => store.read('../secret'), /无效的日记日期/)
    await assert.rejects(() => store.write({ date: '2026-12-23', content: '   ' }), /不能为空/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('diary tools read, write, list, search, and stay accessible without admin approval in standard mode', async () => {
  const dir = await tempDir()
  try {
    const config = normalizeConfig({ workspace: dir })
    const diary = new DiaryStore({ dir: path.join(dir, 'bot', 'data', 'diary'), timeZone: config.timeZone, logger: quietLogger })
    const tools = createOneBotTools({
      getConfig: () => config,
      getTransport: () => ({ hasConnection: () => true }),
      getHistory: () => ({ listChats: () => [], snapshot: () => [] }),
      getScheduler: () => ({ list: () => [] }),
      getEvents: () => ({ listPending: () => [], recent: () => [] }),
      getAttention: () => undefined,
      getMemory: () => undefined,
      getDiary: () => diary,
      getHandlersSummary: () => ({ files: 0, handlers: [], errors: [], loadedAt: 0 }),
      getLastError: () => undefined,
      getRequestContext: () => ({ chatKey: 'group:100', isAdmin: false, approved: false }),
      sendRaw: async () => [],
    })

    const writeTool = tools.find((tool) => tool.name === DIARY_WRITE_TOOL)
    const readTool = tools.find((tool) => tool.name === DIARY_READ_TOOL)
    const searchTool = tools.find((tool) => tool.name === DIARY_SEARCH_TOOL)
    assert.ok(writeTool && readTool && searchTool)

    const w = await writeTool.execute({ date: '2026-12-24', content: '和大家约定明天一起看星星。', mood: '期待', tags: ['约定'] }, {})
    assert.equal(w.ok, true)
    assert.equal(w.date, '2026-12-24')

    const r = await readTool.execute({ date: '2026-12-24' }, {})
    assert.equal(r.ok, true)
    assert.equal(r.exists, true)
    assert.match(r.content, /一起看星星/)

    const l = await readTool.execute({ action: 'list' }, {})
    assert.equal(l.ok, true)
    assert.equal(l.entries.length, 1)

    const s = await searchTool.execute({ query: '星星' }, {})
    assert.equal(s.ok, true)
    assert.equal(s.matches.length, 1)
    assert.equal(s.matches[0].date, '2026-12-24')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('SessionBrain seeds forged ATRI initial output on new sessions and strips coding-agent prompt sections', async () => {
  const dir = await tempDir()
  try {
    const config = normalizeConfig({
      workspace: dir,
      llm: { provider: 'deepseek-official', model: 'deepseek-flash' },
    })
    const appendedBatches = []
    const registeredSections = []
    let assembleHandler
    let guardFn
    const liveAgents = new Map()
    const session = {
      id: 'pending',
      seq: 0,
      header: { cwd: dir },
      append(inputs) {
        appendedBatches.push(inputs)
        let seq = this.seq
        for (const [type, data, opts] of inputs) {
          const event = {
            type,
            seq,
            time: Date.now(),
            data,
            ...(opts ?? {}),
          }
          validateSessionEventData(event, `test ${type}`)
          seq += 1
        }
        this.seq = seq
        return []
      },
    }
    const agent = {
      id: 'pending',
      session,
      model: {
        current: () => ({ provider: 'deepseek-official', model: 'deepseek-flash' }),
        select: () => {},
      },
      ctx: {
        systemPrompt: {
          section(def) {
            registeredSections.push(def)
            return () => {}
          },
        },
        tools: {
          register: () => () => {},
          guard: (fn) => {
            guardFn = fn
            return () => {}
          },
        },
        on(eventName, handler) {
          if (eventName === 'system-prompt/assemble') assembleHandler = handler
          return () => {}
        },
        effect: () => {},
      },
      followup: () => {},
    }
    const ctx = {
      on: () => () => {},
      get: () => undefined,
      agents: { get: (id) => liveAgents.get(id) },
      sessionController: {
        resolveAgent: async (id) => (liveAgents.has(id)
          ? { agent: liveAgents.get(id) }
          : { error: { code: 'session/not-found', message: 'not found' } }),
        create: async (req) => {
          agent.id = req.sessionId
          session.id = req.sessionId
          liveAgents.set(req.sessionId, agent)
          return { sessionId: req.sessionId }
        },
      },
    }

    const brain = new SessionBrain({ ctx, config, logger: quietLogger })
    const sessionId = brain.sessionIdFor('group:100', '999')
    await brain.dispatch({
      sessionId,
      prompt: 'hello',
      approvalContext: { isAdmin: false, approved: false },
      requestContext: { chatKey: 'group:100' },
    })

    // Forged initial turn was seeded and passed @deepseek-ai/dsh-session validation
    assert.equal(appendedBatches.length, 1)
    const batch = appendedBatches[0]
    const userMsg = batch.find(([type]) => type === 'user/message')
    const assistantMsg = batch.find(([type]) => type === 'assistant/message')
    assert.ok(userMsg && assistantMsg)
    const forgedText = assistantMsg[1].message.content[0].text
    assert.match(forgedText, /我是 ATRI/)
    assert.match(forgedText, /老化|模糊|失忆/)
    assert.ok(forgedText.includes(DIARY_RELATIVE_DIR))

    // Persona section registered and coding-agent sections filtered out
    assert.equal(registeredSections.length, 1)
    assert.equal(registeredSections[0].name, 'atri:identity')
    assert.equal(registeredSections[0].text, ATRI_IDENTITY_SECTION)
    assert.equal(typeof assembleHandler, 'function')
    const filtered = await assembleHandler(
      {},
      {},
      async () => ({
        sections: [
          { name: 'harness:identity', text: 'You are an AI agent powered by DeepSeek Harness.' },
          { name: 'atri:identity', text: ATRI_IDENTITY_SECTION },
          { name: 'tool:bash', text: 'Run bash commands' },
          { name: 'plan:policy', text: 'Make coding plans' },
          { name: 'workspace:agents', text: 'ATRI 的备忘手册' },
        ],
      }),
    )
    assert.deepEqual(
      filtered.sections.map((s) => s.name),
      ['atri:identity', 'workspace:agents'],
    )
    assert.equal(isCodingAgentSection('tool:edit'), true)
    assert.equal(isCodingAgentSection('atri:identity'), false)

    // Standard mode allows diary_write for non-admin without approval
    assert.equal(typeof guardFn, 'function')
    assert.equal(guardFn({ agent, name: DIARY_WRITE_TOOL, args: {} }), undefined)

    // Subsequent dispatch on the same session does NOT re-seed
    await brain.dispatch({ sessionId, prompt: 'second message' })
    assert.equal(appendedBatches.length, 1)
    brain.dispose()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('prompts include recent diary digest and avoid coding-agent framing', () => {
  const parsed = parseIncomingEvent({
    post_type: 'message',
    message_type: 'private',
    self_id: 999,
    user_id: 123,
    message_id: 42,
    sender: { nickname: '夏生' },
    message: [{ type: 'text', data: { text: '亚托莉，早上好！' } }],
  })
  const prompt = buildFallbackPrompt({
    parsed,
    history: [],
    reason: { kind: 'no_match' },
    timeZone: 'Asia/Shanghai',
    diaryDigest: '# 2026-12-23 日记\n\n## 21:00\n今天和夏生聊得很开心。',
  })
  assert.ok(prompt.startsWith('[QQ 消息]\n'))
  assert.match(prompt, /\[最近几天的日记/)
  assert.match(prompt, /今天和夏生聊得很开心/)
  assert.doesNotMatch(prompt, /没有代码处理器匹配/)

  const handoff = buildHandoffPrompt('Asia/Shanghai')
  assert.match(handoff, /记忆淡去前的便签/)
  assert.doesNotMatch(handoff, /处理器文件/)

  const forged = buildForgedInitialAssistantText()
  assert.match(forged, /ATRI/)
  assert.match(forged, /bot\/data\/diary/)
})
