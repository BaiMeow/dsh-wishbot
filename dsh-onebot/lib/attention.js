/**
 * Self-paced "person with their own life" phone-checking manager.
 *
 * Instead of reacting to group chat velocity or maintaining brittle hot-chat /
 * burst heuristics, the Agent follows its OWN rhythm:
 *
 * 1. Direct notifications (instant, handled in runtime.js):
 *    Private chats, @-mentions, quote-replies to the bot's own messages, and
 *    configured wake keywords wake immediately and clear that group's unread
 *    badge.
 * 2. Personal check-in rhythm (global, single timer):
 *    Unaddressed group messages silently increment per-group unread badges
 *    without resetting timers or triggering per-group wakes. On its own
 *    schedule (`checkMinMinutes`..`checkMaxMinutes`, default 30–90 min with
 *    random jitter, skipping `quietHours`), the Agent glances at its phone
 *    ONCE:
 *    - No unread non-muted groups -> skip (zero tokens) and schedule next.
 *    - One or more unread groups -> emit ONE `chat.phone_check` wake event
 *      summarizing all unread groups together, just like opening the QQ chat
 *      list.
 * 3. AI self-control (`onebot_attention`):
 *    - `check_in`: schedule a one-off earlier check (e.g. "check back in 3 min
 *      to see if they replied"), then resume normal rhythm automatically.
 *    - `mute` / `unmute`: fold noisy groups so their badges don't wake the AI.
 *    - `status`: inspect unread badges, muted groups, and next check time.
 */

const QUIET_RECHECK_MS = 10 * 60_000
const QUIET_RANGE_RE = /^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/

/**
 * Parse a "HH:MM-HH:MM" quiet-hours string into minute offsets [0, 1440).
 * Returns null for empty input; throws for malformed strings.
 * @param {string} raw quiet hours spec.
 */
export function parseQuietHours(raw) {
  const text = typeof raw === 'string' ? raw.trim() : ''
  if (text === '') return null
  const match = QUIET_RANGE_RE.exec(text)
  if (!match) {
    throw new Error('quietHours must be empty or in "HH:MM-HH:MM" format (for example "01:00-07:30")')
  }
  const sh = Number(match[1])
  const sm = Number(match[2])
  const eh = Number(match[3])
  const em = Number(match[4])
  if (sh > 23 || eh > 23 || sm > 59 || em > 59) {
    throw new Error(`quietHours "${text}" contains out-of-range hour or minute`)
  }
  const startMin = sh * 60 + sm
  const endMin = eh * 60 + em
  if (startMin === endMin) return null
  return {
    raw: `${String(sh).padStart(2, '0')}:${String(sm).padStart(2, '0')}-${String(eh).padStart(2, '0')}:${String(em).padStart(2, '0')}`,
    startMin,
    endMin,
  }
}

function minutesInTimeZone(ms, timeZone) {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hour: 'numeric',
      minute: 'numeric',
      hourCycle: 'h23',
    }).formatToParts(new Date(ms))
    let hour = 0
    let minute = 0
    for (const part of parts) {
      if (part.type === 'hour') hour = Number(part.value) % 24
      else if (part.type === 'minute') minute = Number(part.value)
    }
    return hour * 60 + minute
  } catch {
    const d = new Date(ms)
    return d.getUTCHours() * 60 + d.getUTCMinutes()
  }
}

export function isInQuietHours(quietRange, ms, timeZone) {
  if (!quietRange) return false
  const cur = minutesInTimeZone(ms, timeZone)
  if (quietRange.startMin < quietRange.endMin) {
    return cur >= quietRange.startMin && cur < quietRange.endMin
  }
  return cur >= quietRange.startMin || cur < quietRange.endMin
}

export class PhoneCheckManager {
  /**
   * @param {object} options manager options.
   * @param {() => any} options.getConfig returns current normalized config.
   * @param {(check: { reason: 'rhythm' | 'check_in', groups: Array<{ chatKey: string, unreadCount: number, latestSeq: number | undefined }> }) => Promise<void> | void} options.onCheck invoked when it is time to glance at unread groups.
   * @param {() => number} [options.now] clock override for tests.
   * @param {() => number} [options.random] RNG [0, 1) override for tests.
   * @param {any} [options.logger] logger.
   */
  constructor({
    getConfig,
    onCheck,
    now = () => Date.now(),
    random = () => Math.random(),
    logger,
  }) {
    this.getConfig = getConfig
    this.onCheck = onCheck
    this.now = now
    this.random = random
    this.logger = logger
    this.unread = new Map()
    this.muted = new Map()
    this.timer = undefined
    this.nextCheckAt = 0
    this.nextReason = 'rhythm'
    this.lastCheckAt = 0
    this.started = false
    this.disposed = false
  }

  #cfg() {
    const cfg = this.getConfig()
    return {
      timeZone: cfg.timeZone ?? 'Asia/Shanghai',
      events: cfg.events ?? {},
    }
  }

  #randBetween(minMs, maxMs) {
    const lo = Math.max(20, Math.floor(minMs))
    const hi = Math.max(lo, Math.floor(maxMs))
    if (hi === lo) return lo
    const r = Math.max(0, Math.min(0.999999, this.random()))
    return Math.round(lo + (hi - lo) * r)
  }

  #clearTimer() {
    if (this.timer !== undefined) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
    this.nextCheckAt = 0
  }

  #scheduleNext(delayMs, reason = 'rhythm') {
    this.#clearTimer()
    if (this.disposed || !this.started) return
    if (!this.#cfg().events.phoneCheckEnabled) return
    const wait = Math.max(20, Math.round(delayMs))
    this.nextCheckAt = this.now() + wait
    this.nextReason = reason
    this.timer = setTimeout(() => {
      this.timer = undefined
      this.nextCheckAt = 0
      this.#tick(reason)
    }, wait)
    this.timer.unref?.()
  }

  #scheduleRhythm() {
    const { events } = this.#cfg()
    if (!events.phoneCheckEnabled) {
      this.#clearTimer()
      return
    }
    const minMs = Math.max(0.01, events.checkMinMinutes ?? 30) * 60_000
    const maxMs = Math.max(minMs, (events.checkMaxMinutes ?? 180) * 60_000)
    this.#scheduleNext(this.#randBetween(minMs, maxMs), 'rhythm')
  }

  start() {
    if (this.disposed || this.started) return
    this.started = true
    this.#scheduleRhythm()
  }

  reconfigure() {
    if (this.disposed || !this.started) return
    if (!this.#cfg().events.phoneCheckEnabled) {
      this.#clearTimer()
      return
    }
    if (this.timer === undefined) {
      this.#scheduleRhythm()
    }
  }

  stop() {
    this.disposed = true
    this.started = false
    this.#clearTimer()
    this.unread.clear()
    this.muted.clear()
  }

  /**
   * Whether a group message text matches any configured wake keyword.
   * @param {string} text plain message text.
   */
  matchesKeyword(text) {
    if (typeof text !== 'string' || text.trim() === '') return false
    const keywords = this.#cfg().events.keywords
    if (!Array.isArray(keywords) || keywords.length === 0) return false
    const lower = text.toLowerCase()
    return keywords.some((kw) => typeof kw === 'string' && kw.trim() !== '' && lower.includes(kw.trim().toLowerCase()))
  }

  /**
   * Record an unaddressed group message as an unread badge. Does NOT reset or
   * accelerate the personal rhythm timer — noisy large groups never hijack it.
   * @param {string} chatKey canonical group chat key.
   * @param {number | undefined} seq RecentHistory sequence number.
   */
  recordUnread(chatKey, seq) {
    if (this.disposed || !chatKey || !chatKey.startsWith('group:')) return
    const current = this.now()
    let entry = this.unread.get(chatKey)
    if (entry === undefined) {
      entry = { chatKey, count: 0, firstAt: current, lastAt: current, latestSeq: seq }
      this.unread.set(chatKey, entry)
    }
    entry.count += 1
    entry.lastAt = current
    if (seq !== undefined) entry.latestSeq = seq
    if (this.started && this.timer === undefined && this.#cfg().events.phoneCheckEnabled) {
      this.#scheduleRhythm()
    }
  }

  /**
   * Clear a group's unread badge when the bot interacts with that group directly
   * (e.g. via @-mention, quote-reply, keyword, or outgoing message).
   * @param {string} chatKey canonical group chat key.
   */
  markRead(chatKey) {
    if (!chatKey) return
    this.unread.delete(chatKey)
  }

  /**
   * Schedule a one-off earlier phone check (for example when the AI just replied
   * in a group and wants to check back in a few minutes on its own terms).
   * @param {number} delayMinutes minutes from now (0.05..720).
   */
  scheduleCheckIn(delayMinutes) {
    const minutes = Number(delayMinutes)
    if (!Number.isFinite(minutes) || minutes <= 0 || minutes > 720) {
      throw new Error('delayMinutes must be a number between 0 and 720')
    }
    const waitMs = Math.round(minutes * 60_000)
    if (this.started) {
      this.#scheduleNext(waitMs, 'check_in')
    }
    return this.inspect()
  }

  /**
   * Fold/mute a noisy group for durationMinutes (default 180 min) so its unread
   * messages do not appear in routine phone checks (direct @ still wakes).
   * @param {string} chatKey canonical group chat key.
   * @param {number} [durationMinutes] mute duration in minutes (default 180, max 10080).
   */
  mute(chatKey, durationMinutes = 180) {
    if (!chatKey || !chatKey.startsWith('group:')) {
      throw new Error('chatKey must be a group chat key (group:<id>)')
    }
    const minutes = Number(durationMinutes)
    if (!Number.isFinite(minutes) || minutes <= 0 || minutes > 10080) {
      throw new Error('durationMinutes must be a number between 1 and 10080')
    }
    this.muted.set(chatKey, this.now() + Math.round(minutes * 60_000))
    return this.inspect()
  }

  /** Unmute a previously folded group. */
  unmute(chatKey) {
    if (!chatKey || !chatKey.startsWith('group:')) {
      throw new Error('chatKey must be a group chat key (group:<id>)')
    }
    this.muted.delete(chatKey)
    return this.inspect()
  }

  #isMuted(chatKey, current) {
    const until = this.muted.get(chatKey)
    if (until === undefined) return false
    if (until <= current) {
      this.muted.delete(chatKey)
      return false
    }
    return true
  }

  #tick(reason) {
    if (this.disposed || !this.started) return
    const current = this.now()
    const { events, timeZone } = this.#cfg()
    if (!events.phoneCheckEnabled) return

    // Respect quiet hours for routine rhythm checks (explicit AI check_in still runs).
    const quietRange = parseQuietHours(events.quietHours ?? '')
    if (reason === 'rhythm' && isInQuietHours(quietRange, current, timeZone)) {
      this.#scheduleNext(QUIET_RECHECK_MS, 'rhythm')
      return
    }

    const readyGroups = []
    for (const [chatKey, entry] of [...this.unread.entries()]) {
      if (entry.count <= 0) {
        this.unread.delete(chatKey)
        continue
      }
      if (this.#isMuted(chatKey, current)) continue
      readyGroups.push({
        chatKey,
        unreadCount: entry.count,
        latestSeq: entry.latestSeq,
      })
      this.unread.delete(chatKey)
    }

    // Always schedule the next personal rhythm check first.
    this.#scheduleRhythm()

    if (readyGroups.length === 0) return

    this.lastCheckAt = current
    readyGroups.sort((a, b) => b.unreadCount - a.unreadCount)
    Promise.resolve()
      .then(() => this.onCheck({ reason, groups: readyGroups }))
      .catch((error) => {
        this.logger?.warn?.(`[onebot] phone check wake failed: ${error?.message ?? error}`)
      })
  }

  inspect(filterChatKey) {
    const current = this.now()
    const { events } = this.#cfg()
    const unreadList = []
    for (const entry of this.unread.values()) {
      if (filterChatKey && entry.chatKey !== filterChatKey) continue
      unreadList.push({
        chatKey: entry.chatKey,
        unreadCount: entry.count,
        muted: this.#isMuted(entry.chatKey, current),
      })
    }
    const mutedList = []
    for (const [chatKey, until] of [...this.muted.entries()]) {
      if (until <= current) {
        this.muted.delete(chatKey)
        continue
      }
      if (filterChatKey && chatKey !== filterChatKey) continue
      mutedList.push({
        chatKey,
        remainingMinutes: Math.ceil((until - current) / 60_000),
      })
    }
    return {
      enabled: Boolean(events.phoneCheckEnabled),
      nextCheckInSeconds: this.nextCheckAt > current ? Math.ceil((this.nextCheckAt - current) / 1000) : null,
      nextCheckReason: this.nextCheckAt > current ? this.nextReason : null,
      unreadGroups: unreadList,
      mutedGroups: mutedList,
    }
  }

  summary() {
    const current = this.now()
    let mutedCount = 0
    for (const [chatKey, until] of [...this.muted.entries()]) {
      if (until <= current) this.muted.delete(chatKey)
      else mutedCount += 1
    }
    return {
      enabled: Boolean(this.#cfg().events.phoneCheckEnabled),
      unreadGroups: this.unread.size,
      mutedGroups: mutedCount,
      nextCheckInSeconds: this.nextCheckAt > current ? Math.ceil((this.nextCheckAt - current) / 1000) : null,
    }
  }
}
