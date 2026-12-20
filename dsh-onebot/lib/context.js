/**
 * Persistent context metadata (session epochs, delta cursors, usage stats,
 * handoff summaries) and optional scoped lightweight memory files.
 *
 * This module intentionally does NOT impose session isolation: it tracks
 * metadata for whichever base sessionId the runtime chooses (per-chat or
 * single shared bot session), keeping per-chat cursors inside each session
 * entry so shared-session setups still inject accurate deltas per chat.
 */

import { createHash } from 'node:crypto'
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'

const SAVE_DEBOUNCE_MS = 300
const SAFE_CHAT_KEY = /^(private|group):([A-Za-z0-9_-]+)$/

function shortHash(text) {
  return createHash('sha256').update(String(text ?? '')).digest('hex').slice(0, 16)
}

function defaultMeta() {
  return {
    epoch: 0,
    cursors: {},
    turnCount: 0,
    approxChars: 0,
    lastTurnAt: 0,
    handoffSummary: '',
    handoffInjected: true,
    injectedMemoryHashes: {},
  }
}

function normalizeMeta(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return defaultMeta()
  const cursors = {}
  if (raw.cursors !== null && typeof raw.cursors === 'object' && !Array.isArray(raw.cursors)) {
    for (const [key, value] of Object.entries(raw.cursors)) {
      if (typeof key === 'string' && typeof value === 'number' && Number.isFinite(value) && value >= 0) {
        cursors[key] = Math.floor(value)
      }
    }
  }
  const injectedMemoryHashes = {}
  if (
    raw.injectedMemoryHashes !== null
    && typeof raw.injectedMemoryHashes === 'object'
    && !Array.isArray(raw.injectedMemoryHashes)
  ) {
    for (const [key, value] of Object.entries(raw.injectedMemoryHashes)) {
      if (typeof key === 'string' && typeof value === 'string') {
        injectedMemoryHashes[key] = value
      }
    }
  }
  const epoch = Number.isInteger(raw.epoch) && raw.epoch >= 0 ? raw.epoch : 0
  const turnCount = Number.isInteger(raw.turnCount) && raw.turnCount >= 0 ? raw.turnCount : 0
  const approxChars = typeof raw.approxChars === 'number' && Number.isFinite(raw.approxChars) && raw.approxChars >= 0
    ? Math.floor(raw.approxChars)
    : 0
  const lastTurnAt = typeof raw.lastTurnAt === 'number' && Number.isFinite(raw.lastTurnAt) && raw.lastTurnAt >= 0
    ? Math.floor(raw.lastTurnAt)
    : 0
  const handoffSummary = typeof raw.handoffSummary === 'string' ? raw.handoffSummary : ''
  const handoffInjected = handoffSummary === '' ? true : raw.handoffInjected === true
  return {
    epoch,
    cursors,
    turnCount,
    approxChars,
    lastTurnAt,
    handoffSummary,
    handoffInjected,
    injectedMemoryHashes,
  }
}

async function atomicWriteText(file, content) {
  const dir = path.dirname(file)
  await mkdir(dir, { recursive: true })
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`
  try {
    await writeFile(temp, content, 'utf8')
    await rename(temp, file)
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {})
    throw error
  }
}

export class ContextManager {
  /**
   * @param {{ file: string, logger?: any }} options manager options.
   */
  constructor({ file, logger }) {
    this.file = file
    this.logger = logger
    this.sessions = new Map()
    this.loaded = false
    this.dirty = false
    this.saveTimer = undefined
    this.saveChain = Promise.resolve()
  }

  async load() {
    if (this.loaded) return
    this.loaded = true
    let raw
    try {
      raw = await readFile(this.file, 'utf8')
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        this.logger?.warn?.(`[onebot] cannot read context metadata "${this.file}": ${error?.message ?? error}`)
      }
      return
    }
    try {
      const parsed = JSON.parse(raw)
      const entries = parsed?.sessions
      if (entries !== null && typeof entries === 'object' && !Array.isArray(entries)) {
        for (const [sessionKey, value] of Object.entries(entries)) {
          if (typeof sessionKey === 'string' && sessionKey !== '') {
            this.sessions.set(sessionKey, normalizeMeta(value))
          }
        }
      }
    } catch (error) {
      this.logger?.warn?.(`[onebot] context metadata "${this.file}" is invalid JSON (${error?.message ?? error}); starting fresh`)
    }
  }

  #ensure(baseSessionId) {
    let entry = this.sessions.get(baseSessionId)
    if (entry === undefined) {
      entry = defaultMeta()
      this.sessions.set(baseSessionId, entry)
    }
    return entry
  }

  /**
   * Return a detached snapshot of metadata for a base session.
   * @param {string} baseSessionId deterministic base session id (epoch 0).
   */
  get(baseSessionId) {
    const entry = this.#ensure(baseSessionId)
    return {
      epoch: entry.epoch,
      cursors: { ...entry.cursors },
      turnCount: entry.turnCount,
      approxChars: entry.approxChars,
      lastTurnAt: entry.lastTurnAt,
      handoffSummary: entry.handoffSummary,
      handoffInjected: entry.handoffInjected,
      injectedMemoryHashes: { ...entry.injectedMemoryHashes },
    }
  }

  /**
   * Check whether a base session should rotate to a new epoch before running a turn.
   * @param {string} baseSessionId deterministic base session id.
   * @param {number} now current epoch ms.
   * @param {any} contextConfig normalized config.context.
   * @returns {{ rotate: boolean, reason?: 'idle' | 'turns' | 'chars' }}
   */
  shouldRotate(baseSessionId, now, contextConfig) {
    const entry = this.#ensure(baseSessionId)
    if (entry.turnCount === 0 && entry.lastTurnAt === 0 && entry.approxChars === 0) {
      return { rotate: false }
    }
    const idleMinutes = contextConfig?.idleResetMinutes ?? 0
    if (idleMinutes > 0 && entry.lastTurnAt > 0 && now - entry.lastTurnAt >= idleMinutes * 60_000) {
      return { rotate: true, reason: 'idle' }
    }
    const maxTurns = contextConfig?.maxTurnsPerSession ?? 0
    if (maxTurns > 0 && entry.turnCount >= maxTurns) {
      return { rotate: true, reason: 'turns' }
    }
    const maxChars = contextConfig?.maxSessionChars ?? 0
    if (maxChars > 0 && entry.approxChars >= maxChars) {
      return { rotate: true, reason: 'chars' }
    }
    return { rotate: false }
  }

  /**
   * Advance a base session to its next epoch, resetting per-epoch counters and cursors.
   * @param {string} baseSessionId deterministic base session id.
   * @param {{ handoffSummary?: string, now?: number }} [options] rotation options.
   */
  rotate(baseSessionId, { handoffSummary = '', now = Date.now() } = {}) {
    const entry = this.#ensure(baseSessionId)
    const cleaned = typeof handoffSummary === 'string' ? handoffSummary.trim() : ''
    entry.epoch += 1
    entry.cursors = {}
    entry.turnCount = 0
    entry.approxChars = 0
    entry.lastTurnAt = Math.floor(now)
    entry.handoffSummary = cleaned
    entry.handoffInjected = cleaned === ''
    entry.injectedMemoryHashes = {}
    this.#markDirty()
    return this.get(baseSessionId)
  }

  getCursor(baseSessionId, chatKey) {
    if (!chatKey) return 0
    return this.#ensure(baseSessionId).cursors[chatKey] ?? 0
  }

  advanceCursor(baseSessionId, chatKey, seq) {
    if (!chatKey || typeof seq !== 'number' || !Number.isFinite(seq) || seq <= 0) return
    const entry = this.#ensure(baseSessionId)
    const current = entry.cursors[chatKey] ?? 0
    const next = Math.floor(seq)
    if (next > current) {
      entry.cursors[chatKey] = next
      this.#markDirty()
    }
  }

  recordTurn(baseSessionId, { chars = 0, now = Date.now() } = {}) {
    const entry = this.#ensure(baseSessionId)
    entry.turnCount += 1
    if (typeof chars === 'number' && Number.isFinite(chars) && chars > 0) {
      entry.approxChars += Math.floor(chars)
    }
    entry.lastTurnAt = Math.floor(now)
    this.#markDirty()
  }

  addChars(baseSessionId, chars) {
    if (typeof chars !== 'number' || !Number.isFinite(chars) || chars <= 0) return
    const entry = this.#ensure(baseSessionId)
    entry.approxChars += Math.floor(chars)
    this.#markDirty()
  }

  pendingHandoff(baseSessionId) {
    const entry = this.#ensure(baseSessionId)
    if (entry.handoffInjected || !entry.handoffSummary) return ''
    return entry.handoffSummary
  }

  markHandoffInjected(baseSessionId) {
    const entry = this.#ensure(baseSessionId)
    if (!entry.handoffInjected) {
      entry.handoffInjected = true
      this.#markDirty()
    }
  }

  getInjectedMemoryHash(baseSessionId, scopeKey) {
    return this.#ensure(baseSessionId).injectedMemoryHashes[scopeKey] ?? ''
  }

  markMemoryInjected(baseSessionId, scopeKey, hash) {
    if (!scopeKey || typeof hash !== 'string') return
    const entry = this.#ensure(baseSessionId)
    if (entry.injectedMemoryHashes[scopeKey] !== hash) {
      entry.injectedMemoryHashes[scopeKey] = hash
      this.#markDirty()
    }
  }

  summary() {
    const entries = [...this.sessions.values()]
    return {
      trackedSessions: entries.length,
      totalTurns: entries.reduce((sum, item) => sum + item.turnCount, 0),
      totalRotations: entries.reduce((sum, item) => sum + item.epoch, 0),
      maxApproxChars: entries.reduce((max, item) => Math.max(max, item.approxChars), 0),
    }
  }

  #markDirty() {
    this.dirty = true
    if (this.saveTimer !== undefined) return
    this.saveTimer = setTimeout(() => {
      this.saveTimer = undefined
      void this.flush()
    }, SAVE_DEBOUNCE_MS)
    this.saveTimer.unref?.()
  }

  flush() {
    if (this.saveTimer !== undefined) {
      clearTimeout(this.saveTimer)
      this.saveTimer = undefined
    }
    if (!this.dirty) return this.saveChain
    this.dirty = false
    const sessions = {}
    for (const [key, value] of this.sessions) {
      sessions[key] = value
    }
    const payload = `${JSON.stringify({ version: 1, sessions }, null, 2)}\n`
    this.saveChain = this.saveChain
      .then(() => atomicWriteText(this.file, payload))
      .catch((error) => {
        this.logger?.warn?.(`[onebot] failed to persist context metadata: ${error?.message ?? error}`)
      })
    return this.saveChain
  }
}

/**
 * Lightweight file-backed long-term memory store (global + per-chat markdown).
 * Stored under `bot/data/memory/` with strict path validation and size limits.
 */
export class MemoryStore {
  /**
   * @param {{ dir: string, logger?: any }} options store options.
   */
  constructor({ dir, logger }) {
    this.dir = path.resolve(dir)
    this.chatsDir = path.join(this.dir, 'chats')
    this.logger = logger
  }

  #resolveScope(scope, chatKey) {
    if (scope === 'global') {
      return { scopeKey: 'global', file: path.join(this.dir, 'global.md') }
    }
    if (scope === 'chat') {
      const match = SAFE_CHAT_KEY.exec(String(chatKey ?? '').trim())
      if (!match) throw new Error(`无效的 chatKey "${chatKey}"，格式必须为 private:<id> 或 group:<id>`)
      const fileName = `${match[1]}_${match[2]}.md`
      const resolved = path.resolve(this.chatsDir, fileName)
      const relative = path.relative(this.chatsDir, resolved)
      if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) {
        throw new Error('memory path escaped chats directory')
      }
      return { scopeKey: `${match[1]}:${match[2]}`, file: resolved }
    }
    throw new Error(`无效的 memory scope "${scope}"，必须是 "chat" 或 "global"`)
  }

  async read(scope, chatKey) {
    const { scopeKey, file } = this.#resolveScope(scope, chatKey)
    let text = ''
    try {
      text = await readFile(file, 'utf8')
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
    const trimmed = text.trim()
    return {
      scopeKey,
      text: trimmed,
      hash: trimmed === '' ? '' : shortHash(trimmed),
    }
  }

  async write(scope, chatKey, content, { mode = 'replace', maxChars = 1500 } = {}) {
    const { scopeKey, file } = this.#resolveScope(scope, chatKey)
    const incoming = typeof content === 'string' ? content.trim() : ''
    let next = incoming
    if (mode === 'append') {
      const current = await this.read(scope, chatKey)
      next = current.text === '' ? incoming : `${current.text}\n${incoming}`.trim()
    } else if (mode !== 'replace') {
      throw new Error(`无效的写入模式 "${mode}"，必须是 "replace" 或 "append"`)
    }
    if (next.length > maxChars) {
      throw new Error(`记忆内容超出上限（${next.length} / ${maxChars} 字符），请先精简合并再写入。`)
    }
    if (next === '') {
      await rm(file, { force: true }).catch(() => {})
      return { scopeKey, text: '', hash: '', length: 0 }
    }
    await atomicWriteText(file, `${next}\n`)
    return { scopeKey, text: next, hash: shortHash(next), length: next.length }
  }

  async loadForChat(chatKey) {
    const result = {}
    const global = await this.read('global')
    if (global.text !== '') result.global = global
    if (chatKey && SAFE_CHAT_KEY.test(chatKey)) {
      const chat = await this.read('chat', chatKey)
      if (chat.text !== '') result.chat = chat
    }
    return result
  }

  async listScopes() {
    const scopes = []
    const global = await this.read('global')
    if (global.text !== '') scopes.push('global')
    try {
      const files = await readdir(this.chatsDir)
      for (const name of files) {
        if (!name.endsWith('.md')) continue
        const stem = name.slice(0, -3)
        const idx = stem.indexOf('_')
        if (idx > 0) scopes.push(`${stem.slice(0, idx)}:${stem.slice(idx + 1)}`)
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        this.logger?.warn?.(`[onebot] cannot list memory dir "${this.chatsDir}": ${error?.message ?? error}`)
      }
    }
    return scopes
  }
}
