/**
 * Unified event wake-up bus for autonomous Agent execution.
 *
 * All asynchronous triggers that wake the DSH Agent without an incoming QQ
 * message flow through this manager:
 * - Built-in schedules (cron & one-shot timers from ScheduleManager)
 * - In-process handler code (`setup(bot)` / `ctx.wake()` / `ctx.events.emit()`)
 * - Model-callable tools (`onebot_event_emit`)
 * - Standalone workspace scripts dropping JSON files into `bot/data/events/inbox/`
 *
 * Immediate events dispatch right away; delayed events (`delaySeconds` or
 * future `deliverAt`) are persisted to `bot/data/events.json` so they survive
 * restarts.
 */

import { randomUUID } from 'node:crypto'
import { watch } from 'node:fs'
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'

const MAX_TIMEOUT_MS = 60 * 1000
const DEFAULT_POLL_MS = 2000
const DEFAULT_DEDUPE_TTL_MS = 60 * 1000
const DEFAULT_MAX_RECENT = 50
const DEFAULT_MAX_EVENTS_PER_MINUTE = 60
const FILE_RETRY_AGE_MS = 500

function parseDeliverAt(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.floor(value)
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Date.parse(value.trim())
    if (Number.isFinite(parsed)) return parsed
  }
  throw new Error('deliverAt must be a valid ISO-8601 date string or epoch milliseconds')
}

function cloneJson(value) {
  if (value === undefined) return undefined
  return JSON.parse(JSON.stringify(value))
}

function normalizePayload(payload) {
  if (payload === undefined) return undefined
  try {
    return cloneJson(payload)
  } catch {
    throw new Error('event payload must be JSON-serializable')
  }
}

export class WakeEventManager {
  /**
   * @param {object} options manager options.
   * @param {string} options.file path to persisted pending events JSON (e.g. bot/data/events.json).
   * @param {string} [options.inboxDir] directory watched for JSON event drop files (e.g. bot/data/events/inbox).
   * @param {string} [options.failedDir] directory where malformed inbox JSON files are moved.
   * @param {any} [options.logger] logger instance.
   * @param {(event: any) => Promise<void> | void} options.onWake callback invoked when an event fires.
   * @param {() => number} [options.now] clock override for tests.
   * @param {number} [options.pollMs] fallback polling interval for inboxDir.
   * @param {number} [options.maxEventsPerMinute] safety rate limit for dispatched wake events.
   * @param {number} [options.dedupeTtlMs] default dedupe window when dedupeKey is provided.
   * @param {number} [options.maxRecent] number of recent event records kept in memory.
   */
  constructor({
    file,
    inboxDir,
    failedDir,
    logger,
    onWake,
    now = () => Date.now(),
    pollMs = DEFAULT_POLL_MS,
    maxEventsPerMinute = DEFAULT_MAX_EVENTS_PER_MINUTE,
    dedupeTtlMs = DEFAULT_DEDUPE_TTL_MS,
    maxRecent = DEFAULT_MAX_RECENT,
  }) {
    this.file = file
    this.inboxDir = inboxDir
    this.failedDir = failedDir ?? (inboxDir ? path.join(path.dirname(inboxDir), 'failed') : undefined)
    this.logger = logger
    this.onWake = onWake
    this.now = now
    this.pollMs = pollMs
    this.maxEventsPerMinute = maxEventsPerMinute
    this.dedupeTtlMs = dedupeTtlMs
    this.maxRecent = maxRecent

    this.pending = new Map()
    this.recentRecords = []
    this.dedupeSeen = new Map()
    this.dispatchTimestamps = []
    this.inFlightFiles = new Set()
    this.running = new Set()

    this.timer = undefined
    this.watcher = undefined
    this.watchDebounce = undefined
    this.pollTimer = undefined
    this.started = false
    this.disposed = false
    this.saveChain = Promise.resolve()
  }

  async start() {
    if (this.disposed || this.started) return
    this.started = true
    await this.#loadPending()
    if (this.inboxDir) {
      await this.#startInboxWatcher()
    }
    this.#armTimer()
  }

  stop() {
    this.disposed = true
    this.started = false
    if (this.timer !== undefined) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
    if (this.watchDebounce !== undefined) {
      clearTimeout(this.watchDebounce)
      this.watchDebounce = undefined
    }
    if (this.pollTimer !== undefined) {
      clearInterval(this.pollTimer)
      this.pollTimer = undefined
    }
    if (this.watcher !== undefined) {
      try { this.watcher.close() } catch {}
      this.watcher = undefined
    }
  }

  /**
   * Normalize and emit a wake event immediately or schedule it for later delivery.
   * @param {object} input raw event fields.
   * @returns {Promise<{ event: any, status: 'dispatched' | 'scheduled' | 'deduplicated' | 'rate_limited' }>}
   */
  async emit(input) {
    if (this.disposed) throw new Error('wake event manager is stopped')
    if (input === null || typeof input !== 'object' || Array.isArray(input)) {
      throw new Error('event must be an object')
    }

    const current = this.now()
    const type = typeof input.type === 'string' && input.type.trim() !== '' ? input.type.trim() : 'custom'
    const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : ''
    const payload = normalizePayload(input.payload)
    if (prompt === '' && payload === undefined) {
      throw new Error('event must provide a non-empty prompt or payload')
    }

    const id = typeof input.id === 'string' && input.id.trim() !== ''
      ? input.id.trim()
      : randomUUID().slice(0, 8)
    const name = typeof input.name === 'string' && input.name.trim() !== ''
      ? input.name.trim()
      : type
    const source = typeof input.source === 'string' && input.source.trim() !== ''
      ? input.source.trim()
      : 'code'
    const chatKey = typeof input.chatKey === 'string' && input.chatKey.trim() !== ''
      ? input.chatKey.trim()
      : undefined
    const sessionId = typeof input.sessionId === 'string' && input.sessionId.trim() !== ''
      ? input.sessionId.trim()
      : undefined
    const dedupeKey = typeof input.dedupeKey === 'string' && input.dedupeKey.trim() !== ''
      ? input.dedupeKey.trim()
      : undefined

    const hasDelay = input.delaySeconds !== undefined && input.delaySeconds !== null
    const hasDeliverAt = input.deliverAt !== undefined && input.deliverAt !== null && input.deliverAt !== ''
    if (hasDelay && hasDeliverAt) {
      throw new Error('specify at most one of: delaySeconds or deliverAt')
    }

    let deliverAt = null
    if (hasDelay) {
      const seconds = Number(input.delaySeconds)
      if (!Number.isFinite(seconds) || seconds < 0) {
        throw new Error('delaySeconds must be a number >= 0')
      }
      if (seconds > 0) deliverAt = current + Math.round(seconds * 1000)
    } else if (hasDeliverAt) {
      const target = parseDeliverAt(input.deliverAt)
      if (target > current) deliverAt = target
    }

    const event = {
      id,
      type,
      name,
      source,
      prompt,
      ...(payload !== undefined ? { payload } : {}),
      ...(chatKey !== undefined ? { chatKey } : {}),
      ...(sessionId !== undefined ? { sessionId } : {}),
      ...(dedupeKey !== undefined ? { dedupeKey } : {}),
      createdAt: typeof input.createdAt === 'number' && Number.isFinite(input.createdAt) ? input.createdAt : current,
      deliverAt,
    }

    if (dedupeKey !== undefined && this.#isDuplicate(dedupeKey, current)) {
      this.#recordRecent(event, 'deduplicated')
      return { event: cloneJson(event), status: 'deduplicated' }
    }

    if (deliverAt !== null && deliverAt > current) {
      this.pending.set(event.id, event)
      if (this.started) this.#armTimer()
      await this.#persistPending()
      this.#recordRecent(event, 'scheduled')
      return { event: cloneJson(event), status: 'scheduled' }
    }

    const result = this.#dispatchNow(event)
    return { event: cloneJson(event), status: result }
  }

  /** Cancel a pending delayed event by ID. */
  async cancel(id) {
    const key = String(id ?? '').trim()
    const existed = this.pending.delete(key)
    if (existed) {
      if (this.started) this.#armTimer()
      await this.#persistPending()
    }
    return existed
  }

  /** List pending delayed events sorted by deliverAt ascending. */
  listPending() {
    return [...this.pending.values()]
      .sort((a, b) => (a.deliverAt ?? 0) - (b.deliverAt ?? 0))
      .map((item) => cloneJson(item))
  }

  /** Get one pending delayed event by ID. */
  getPending(id) {
    const item = this.pending.get(String(id ?? '').trim())
    return item === undefined ? undefined : cloneJson(item)
  }

  /** List recent event records (newest last). */
  recent(limit = 20) {
    const cap = Number.isInteger(limit) && limit > 0 ? limit : this.recentRecords.length
    return this.recentRecords.slice(-cap).map((item) => cloneJson(item))
  }

  summary() {
    return {
      pending: this.pending.size,
      running: this.running.size,
      recent: this.recentRecords.length,
      inboxDir: this.inboxDir ?? null,
    }
  }

  /** Manually scan the inbox directory (useful in tests and after writes). */
  async scanInbox() {
    if (!this.inboxDir || this.disposed) return 0
    let entries
    try {
      entries = await readdir(this.inboxDir, { withFileTypes: true })
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        this.logger?.warn?.(`[onebot] cannot read event inbox "${this.inboxDir}": ${error?.message ?? error}`)
      }
      return 0
    }

    const files = entries
      .filter((entry) => entry.isFile() && entry.name.endsWith('.json') && !entry.name.startsWith('.') && !entry.name.startsWith('_'))
      .map((entry) => entry.name)
      .sort()

    let processed = 0
    for (const name of files) {
      const fullPath = path.join(this.inboxDir, name)
      if (this.inFlightFiles.has(fullPath)) continue
      this.inFlightFiles.add(fullPath)
      try {
        const count = await this.#processInboxFile(fullPath, name)
        processed += count
      } finally {
        this.inFlightFiles.delete(fullPath)
      }
    }
    return processed
  }

  async #processInboxFile(fullPath, fileName) {
    let raw
    try {
      raw = await readFile(fullPath, 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') return 0
      this.logger?.warn?.(`[onebot] cannot read event file "${fileName}": ${error?.message ?? error}`)
      return 0
    }

    let parsed
    try {
      parsed = JSON.parse(raw)
    } catch (error) {
      // Allow a brief grace period in case a writer hasn't finished flushing a non-atomic write.
      try {
        const info = await stat(fullPath)
        if (Date.now() - info.mtimeMs < FILE_RETRY_AGE_MS) return 0
      } catch {
        return 0
      }
      this.logger?.warn?.(`[onebot] invalid JSON in event inbox file "${fileName}": ${error?.message ?? error}`)
      await this.#quarantineFile(fullPath, fileName)
      return 0
    }

    // Remove before emitting so a slow or failing dispatch cannot re-trigger the file.
    await rm(fullPath, { force: true }).catch(() => {})

    const list = Array.isArray(parsed) ? parsed : [parsed]
    let count = 0
    for (const item of list) {
      if (item === null || typeof item !== 'object' || Array.isArray(item)) {
        this.logger?.warn?.(`[onebot] ignored non-object event entry in "${fileName}"`)
        continue
      }
      try {
        await this.emit({
          ...item,
          source: typeof item.source === 'string' && item.source.trim() !== '' ? item.source : `file:${fileName}`,
        })
        count += 1
      } catch (error) {
        this.logger?.warn?.(`[onebot] rejected event from "${fileName}": ${error?.message ?? error}`)
      }
    }
    return count
  }

  async #quarantineFile(fullPath, fileName) {
    if (this.failedDir) {
      try {
        await mkdir(this.failedDir, { recursive: true })
        await rename(fullPath, path.join(this.failedDir, `${Date.now()}-${fileName}`))
        return
      } catch {}
    }
    await rm(fullPath, { force: true }).catch(() => {})
  }

  async #startInboxWatcher() {
    try {
      await mkdir(this.inboxDir, { recursive: true })
    } catch (error) {
      this.logger?.warn?.(`[onebot] cannot create event inbox "${this.inboxDir}": ${error?.message ?? error}`)
      return
    }
    await this.scanInbox()
    try {
      this.watcher = watch(this.inboxDir, () => {
        if (this.disposed || this.watchDebounce !== undefined) return
        this.watchDebounce = setTimeout(() => {
          this.watchDebounce = undefined
          void this.scanInbox()
        }, 50)
        this.watchDebounce.unref?.()
      })
      this.watcher.on?.('error', (error) => {
        this.logger?.warn?.(`[onebot] event inbox watcher error: ${error?.message ?? error}`)
      })
      this.watcher.unref?.()
    } catch (error) {
      this.logger?.warn?.(`[onebot] could not watch event inbox "${this.inboxDir}": ${error?.message ?? error}`)
    }
    if (this.pollMs > 0) {
      this.pollTimer = setInterval(() => {
        void this.scanInbox()
      }, this.pollMs)
      this.pollTimer.unref?.()
    }
  }

  #isDuplicate(dedupeKey, current) {
    for (const [key, expiresAt] of this.dedupeSeen) {
      if (expiresAt <= current) this.dedupeSeen.delete(key)
    }
    const existing = this.dedupeSeen.get(dedupeKey)
    if (existing !== undefined && existing > current) return true
    this.dedupeSeen.set(dedupeKey, current + this.dedupeTtlMs)
    return false
  }

  #allowDispatch(current) {
    const cutoff = current - 60_000
    while (this.dispatchTimestamps.length > 0 && this.dispatchTimestamps[0] <= cutoff) {
      this.dispatchTimestamps.shift()
    }
    if (this.maxEventsPerMinute > 0 && this.dispatchTimestamps.length >= this.maxEventsPerMinute) {
      return false
    }
    this.dispatchTimestamps.push(current)
    return true
  }

  #recordRecent(event, status, error = null) {
    this.recentRecords.push({
      id: event.id,
      type: event.type,
      name: event.name,
      source: event.source,
      chatKey: event.chatKey ?? null,
      status,
      error,
      at: this.now(),
    })
    if (this.recentRecords.length > this.maxRecent) {
      this.recentRecords.splice(0, this.recentRecords.length - this.maxRecent)
    }
  }

  #dispatchNow(event) {
    const current = this.now()
    if (!this.#allowDispatch(current)) {
      this.logger?.warn?.(`[onebot] wake event "${event.name}" (${event.id}) dropped: rate limit exceeded (${this.maxEventsPerMinute}/min)`)
      this.#recordRecent(event, 'rate_limited', 'rate limit exceeded')
      return 'rate_limited'
    }

    const record = {
      id: event.id,
      type: event.type,
      name: event.name,
      source: event.source,
      chatKey: event.chatKey ?? null,
      status: 'dispatched',
      error: null,
      at: current,
    }
    this.recentRecords.push(record)
    if (this.recentRecords.length > this.maxRecent) {
      this.recentRecords.splice(0, this.recentRecords.length - this.maxRecent)
    }

    this.running.add(event.id)
    const snapshot = cloneJson(event)
    Promise.resolve()
      .then(() => this.onWake(snapshot))
      .catch((error) => {
        record.status = 'failed'
        record.error = error?.message ?? String(error)
        this.logger?.error?.(`[onebot] wake event "${event.name}" (${event.id}) failed: ${error?.stack ?? error}`)
      })
      .finally(() => {
        this.running.delete(event.id)
      })
    return 'dispatched'
  }

  async #loadPending() {
    if (!this.file) return
    let raw
    try {
      raw = await readFile(this.file, 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') return
      this.logger?.warn?.(`[onebot] cannot read wake events file "${this.file}": ${error?.message ?? error}`)
      return
    }
    let parsed
    try {
      parsed = JSON.parse(raw)
    } catch (error) {
      this.logger?.warn?.(`[onebot] wake events file "${this.file}" is invalid JSON (${error?.message ?? error}); starting empty`)
      return
    }
    const items = Array.isArray(parsed?.pending) ? parsed.pending : (Array.isArray(parsed) ? parsed : [])
    const current = this.now()
    let loaded = 0
    for (const item of items) {
      if (item === null || typeof item !== 'object' || typeof item.id !== 'string') continue
      if (typeof item.deliverAt !== 'number' || !Number.isFinite(item.deliverAt)) continue
      // Drop stale delayed events older than 24h while offline; keep recent ones to fire.
      if (item.deliverAt < current - 24 * 60 * 60 * 1000) continue
      this.pending.set(item.id, item)
      loaded += 1
    }
    if (loaded > 0) {
      this.logger?.info?.(`[onebot] loaded ${loaded} pending wake event(s) from ${this.file}`)
    }
  }

  #persistPending() {
    if (!this.file) return Promise.resolve()
    const payload = `${JSON.stringify({
      version: 1,
      pending: [...this.pending.values()],
    }, null, 2)}\n`
    const dir = path.dirname(this.file)
    const temp = `${this.file}.${process.pid}.${Date.now()}.tmp`
    this.saveChain = this.saveChain.then(async () => {
      await mkdir(dir, { recursive: true })
      await writeFile(temp, payload, 'utf8')
      await rename(temp, this.file)
    }).catch((error) => {
      this.logger?.warn?.(`[onebot] failed to persist wake events: ${error?.message ?? error}`)
    })
    return this.saveChain
  }

  #armTimer() {
    if (this.timer !== undefined) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
    if (this.disposed || !this.started) return
    let earliest = Infinity
    for (const item of this.pending.values()) {
      if (typeof item.deliverAt === 'number' && item.deliverAt < earliest) {
        earliest = item.deliverAt
      }
    }
    if (!Number.isFinite(earliest)) return
    const delay = Math.max(10, Math.min(MAX_TIMEOUT_MS, earliest - this.now()))
    this.timer = setTimeout(() => {
      this.timer = undefined
      this.#tick()
    }, delay)
    this.timer.unref?.()
  }

  #tick() {
    if (this.disposed || !this.started) return
    const current = this.now()
    let mutated = false
    for (const [id, item] of [...this.pending.entries()]) {
      if (typeof item.deliverAt !== 'number' || item.deliverAt > current) continue
      this.pending.delete(id)
      mutated = true
      this.#dispatchNow(item)
    }
    if (mutated) void this.#persistPending()
    this.#armTimer()
  }
}
