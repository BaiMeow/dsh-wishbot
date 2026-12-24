/**
 * Long-term personal diary store for ATRI (`bot/data/diary/YYYY-MM-DD.md`).
 *
 * Each day is stored as a UTF-8 Markdown/plain-text file named by its calendar
 * date in the configured time zone. Supports reading by date or keyword
 * ("today", "yesterday", "latest"), appending timestamped entries, listing
 * available days, searching across all entries, and generating a compact
 * recent-days digest for cold-start session wake-ups.
 */

import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/
const DEFAULT_MAX_DAY_CHARS = 20_000
const DEFAULT_DIGEST_DAYS = 3
const DEFAULT_DIGEST_MAX_CHARS = 2400

function formatDateInTimeZone(ms, timeZone) {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(new Date(ms))
    const byType = Object.fromEntries(parts.map((part) => [part.type, part.value]))
    if (byType.year && byType.month && byType.day) {
      return `${byType.year}-${byType.month}-${byType.day}`
    }
  } catch {}
  return new Date(ms).toISOString().slice(0, 10)
}

function formatClockInTimeZone(ms, timeZone) {
  try {
    return new Intl.DateTimeFormat('zh-CN', {
      timeZone,
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).format(new Date(ms))
  } catch {
    return new Date(ms).toISOString().slice(11, 16)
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

function firstMeaningfulLine(text) {
  for (const rawLine of String(text ?? '').split('\n')) {
    const line = rawLine.trim()
    if (line === '' || line.startsWith('#')) continue
    return line.length <= 80 ? line : `${line.slice(0, 79)}…`
  }
  return ''
}

function clipTail(text, maxChars) {
  const source = String(text ?? '').trim()
  if (source.length <= maxChars) return source
  return `…${source.slice(source.length - (maxChars - 1))}`
}

export class DiaryStore {
  /**
   * @param {{ dir: string, timeZone?: string, maxDayChars?: number, logger?: any }} options store options.
   */
  constructor({ dir, timeZone = 'Asia/Shanghai', maxDayChars = DEFAULT_MAX_DAY_CHARS, logger } = {}) {
    this.dir = path.resolve(dir)
    this.timeZone = timeZone
    this.maxDayChars = Number.isInteger(maxDayChars) && maxDayChars > 0 ? maxDayChars : DEFAULT_MAX_DAY_CHARS
    this.logger = logger
  }

  setTimeZone(timeZone) {
    if (typeof timeZone === 'string' && timeZone.trim() !== '') {
      this.timeZone = timeZone.trim()
    }
  }

  todayDate(now = Date.now()) {
    return formatDateInTimeZone(now, this.timeZone)
  }

  yesterdayDate(now = Date.now()) {
    return formatDateInTimeZone(now - 86_400_000, this.timeZone)
  }

  #resolveDateFile(dateStr) {
    const cleaned = String(dateStr ?? '').trim()
    if (!DATE_PATTERN.test(cleaned)) {
      throw new Error(`无效的日记日期 "${dateStr}"，请使用 YYYY-MM-DD 格式（或 today / yesterday / latest）`)
    }
    const file = path.resolve(this.dir, `${cleaned}.md`)
    const relative = path.relative(this.dir, file)
    if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) {
      throw new Error('diary path escaped diary directory')
    }
    return { date: cleaned, file }
  }

  /**
   * List available diary dates, newest first.
   * @param {{ limit?: number }} [options]
   * @returns {Promise<Array<{ date: string, filename: string, length: number, preview: string }>>}
   */
  async list({ limit = 30 } = {}) {
    let entries = []
    try {
      entries = await readdir(this.dir)
    } catch (error) {
      if (error?.code === 'ENOENT') return []
      throw error
    }
    const dates = entries
      .filter((name) => name.endsWith('.md') && DATE_PATTERN.test(name.slice(0, -3)))
      .map((name) => name.slice(0, -3))
      .sort()
      .reverse()
    const cap = Number.isInteger(limit) && limit > 0 ? limit : dates.length
    const selected = dates.slice(0, cap)
    const results = []
    for (const date of selected) {
      const { file } = this.#resolveDateFile(date)
      try {
        const text = await readFile(file, 'utf8')
        const trimmed = text.trim()
        results.push({
          date,
          filename: `${date}.md`,
          length: trimmed.length,
          preview: firstMeaningfulLine(trimmed),
        })
      } catch (error) {
        if (error?.code !== 'ENOENT') {
          this.logger?.warn?.(`[onebot] cannot read diary file "${file}": ${error?.message ?? error}`)
        }
      }
    }
    return results
  }

  /**
   * Read one day's diary. Supports "today", "yesterday", "latest", or "YYYY-MM-DD".
   * @param {string} [dateRef]
   * @returns {Promise<{ date: string | null, content: string, exists: boolean }>}
   */
  async read(dateRef = 'today', now = Date.now()) {
    const raw = typeof dateRef === 'string' ? dateRef.trim().toLowerCase() : ''
    let resolvedDate
    if (raw === '' || raw === 'today' || raw === '今天') {
      resolvedDate = this.todayDate(now)
    } else if (raw === 'yesterday' || raw === '昨天') {
      resolvedDate = this.yesterdayDate(now)
    } else if (raw === 'latest' || raw === '最近') {
      const items = await this.list({ limit: 1 })
      if (items.length === 0) {
        return { date: null, content: '', exists: false }
      }
      resolvedDate = items[0].date
    } else {
      resolvedDate = dateRef.trim()
    }
    const { date, file } = this.#resolveDateFile(resolvedDate)
    try {
      const text = await readFile(file, 'utf8')
      const trimmed = text.trim()
      return { date, content: trimmed, exists: trimmed !== '' }
    } catch (error) {
      if (error?.code === 'ENOENT') {
        return { date, content: '', exists: false }
      }
      throw error
    }
  }

  /**
   * Write or append an entry to a day's diary file.
   * @param {{ date?: string, content: string, mode?: 'append' | 'replace', mood?: string, tags?: string[], now?: number }} input
   */
  async write({ date, content, mode = 'append', mood, tags, now = Date.now() }) {
    const rawDate = typeof date === 'string' ? date.trim().toLowerCase() : ''
    let resolvedDate
    if (rawDate === '' || rawDate === 'today' || rawDate === '今天') {
      resolvedDate = this.todayDate(now)
    } else if (rawDate === 'yesterday' || rawDate === '昨天') {
      resolvedDate = this.yesterdayDate(now)
    } else {
      resolvedDate = date.trim()
    }
    const { date: canonicalDate, file } = this.#resolveDateFile(resolvedDate)
    const body = typeof content === 'string' ? content.trim() : ''
    if (mode !== 'append' && mode !== 'replace') {
      throw new Error(`无效的写入模式 "${mode}"，必须是 "append" 或 "replace"`)
    }
    if (mode === 'append' && body === '') {
      throw new Error('日记内容不能为空')
    }

    let next = ''
    if (mode === 'replace') {
      if (body === '') {
        await rm(file, { force: true }).catch(() => {})
        return { date: canonicalDate, filename: `${canonicalDate}.md`, length: 0, file }
      }
      next = body.startsWith('#') ? body : `# ${canonicalDate} 日记\n\n${body}`
    } else {
      const existing = await this.read(canonicalDate, now)
      const clock = formatClockInTimeZone(now, this.timeZone)
      const metaParts = []
      if (typeof mood === 'string' && mood.trim() !== '') metaParts.push(`心情：${mood.trim()}`)
      if (Array.isArray(tags) && tags.length > 0) {
        const cleanTags = tags.map((item) => String(item ?? '').trim()).filter(Boolean).slice(0, 8)
        if (cleanTags.length > 0) metaParts.push(`标签：${cleanTags.join('、')}`)
      }
      const header = metaParts.length > 0 ? `## ${clock}（${metaParts.join(' | ')}）` : `## ${clock}`
      const block = `${header}\n${body}`
      next = existing.exists
        ? `${existing.content}\n\n${block}`
        : `# ${canonicalDate} 日记\n\n${block}`
    }

    if (next.length > this.maxDayChars) {
      throw new Error(`当天日记字数超出上限（${next.length} / ${this.maxDayChars} 字符），请先精简再写。`)
    }
    await atomicWriteText(file, `${next}\n`)
    return {
      date: canonicalDate,
      filename: `${canonicalDate}.md`,
      length: next.length,
      file,
    }
  }

  /**
   * Search across all diary files for a keyword (case-insensitive).
   * @param {string} query
   * @param {{ limit?: number }} [options]
   */
  async search(query, { limit = 10 } = {}) {
    const needle = typeof query === 'string' ? query.trim() : ''
    if (needle === '') throw new Error('搜索关键词不能为空')
    const lowerNeedle = needle.toLowerCase()
    const days = await this.list({ limit: 365 })
    const cap = Number.isInteger(limit) && limit > 0 ? limit : 10
    const matches = []
    for (const day of days) {
      if (matches.length >= cap) break
      const { content } = await this.read(day.date)
      if (!content) continue
      const lines = content.split('\n')
      const hitSnippets = []
      for (let i = 0; i < lines.length; i += 1) {
        if (lines[i].toLowerCase().includes(lowerNeedle)) {
          const start = Math.max(0, i - 1)
          const end = Math.min(lines.length, i + 2)
          const snippet = lines.slice(start, end).join('\n').trim()
          if (snippet !== '') hitSnippets.push(snippet)
          if (hitSnippets.length >= 3) break
        }
      }
      if (hitSnippets.length > 0) {
        matches.push({
          date: day.date,
          filename: day.filename,
          snippets: hitSnippets,
        })
      }
    }
    return matches
  }

  /**
   * Build a compact digest of the most recent diary days for cold-start wake-up.
   * @param {{ days?: number, maxChars?: number }} [options]
   * @returns {Promise<{ text: string, dates: string[] }>}
   */
  async recentDigest({ days = DEFAULT_DIGEST_DAYS, maxChars = DEFAULT_DIGEST_MAX_CHARS } = {}) {
    const items = await this.list({ limit: days })
    if (items.length === 0) return { text: '', dates: [] }
    const perDayBudget = Math.max(300, Math.floor(maxChars / items.length))
    const sections = []
    const dates = []
    let remaining = maxChars
    for (const item of items) {
      if (remaining <= 80) break
      const { content } = await this.read(item.date)
      if (!content) continue
      const clipped = clipTail(content, Math.min(perDayBudget, remaining))
      sections.push(clipped)
      dates.push(item.date)
      remaining -= clipped.length + 2
    }
    return {
      text: sections.join('\n\n'),
      dates,
    }
  }
}
