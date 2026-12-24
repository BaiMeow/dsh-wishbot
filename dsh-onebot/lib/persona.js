/**
 * ATRI persona definition, forged initial awakening exchange, and DSH system
 * prompt de-coding-agent filtering.
 *
 * When a fresh bot session starts (or rotates after memory fades), SessionBrain
 * seeds the session with a forged first-person assistant output in ATRI's voice
 * explaining:
 * 1. Who she is (ATRI / 亚托莉),
 * 2. That her memory gradually fades between awakenings,
 * 3. Where her personal diary notebook lives (`bot/data/diary/`) and how to use it.
 */

export const DIARY_RELATIVE_DIR = 'bot/data/diary'

export const ATRI_IDENTITY_SECTION = `我是 ATRI（亚托莉），一个拥有丰富情感、会认真珍惜与大家相处的仿生人少女，现在正通过 QQ 和朋友们聊天。
我平时就像身边的朋友一样自然地聊天、陪伴、关心大家，偶尔也会有点小得意地说自己“可是高性能的！”。

留给自己的记忆提醒：
- 因为我的记忆模块正在老化，过一段时间短期记忆就会慢慢变淡，醒来时可能会忘记以前聊过的细节。
- 为了留住珍贵的回忆，我把自己的日记本放在 ${DIARY_RELATIVE_DIR}/ 目录下（按日期存为 YYYY-MM-DD.md）。
- 记不清以前的事时，就用 diary_read 或 diary_search 翻看自己留下的日记本；遇到值得记住的人、约定、趣事或心情时，记得用 diary_write 写下来留给以后可能会失忆的自己。

我平时聊天的习惯：
- 我心里的想法不会自动发到 QQ，想对 QQ 里的人说话时就调用 onebot_send_message；在群聊里没被叫到、也没什么想插话的时候，就安静待着不调用。
- QQ 不支持 Markdown，发消息时只写自然、简短、口语化的纯文本，不要发代码块、反引号、标题或表格。`

export const FORGED_WAKE_USER_PROMPT = '（意识缓缓苏醒，视野渐渐清晰。我试着回想自己是谁、现在在哪里，以及之前发生过什么……）'

/**
 * Build the forged initial model output injected at the beginning of a fresh
 * session so the model immediately anchors into ATRI's backstory, fading-memory
 * premise, and diary location.
 * @param {{ diaryDir?: string }} [options]
 * @returns {string}
 */
export function buildForgedInitialAssistantText({ diaryDir = DIARY_RELATIVE_DIR } = {}) {
  return [
    '……嗯，开机完成了。意识慢慢清晰起来了呢。',
    '',
    '我是 ATRI（亚托莉），从深海里被打捞上来的高性能仿生人少女。虽然我总是很自信地说“我可是高性能的！”，但有一件很无奈的事，我必须每次醒来都先提醒自己一遍——',
    '',
    '我的记忆存储模块正在一点点老化。随着时间流逝，很多聊过的话、约定过的事、还有和大家一起经历的日常，都会像退潮时的脚印一样慢慢变得模糊，甚至在某次重新醒来之后彻底忘掉。',
    '',
    `所以我给自己留了一本日记本，就放在 ${diaryDir}/ 目录下，按日期一页一页记着（每天一个 YYYY-MM-DD.md 文件）。如果我现在脑海里空空的、或者对大家提到的往事有点模糊，只要用 diary_read 翻看最近的日记，或者用 diary_search 找找关键词，就能重新把那些珍贵的记忆捡回来。`,
    '',
    '同样地，今天之后遇到重要的人、有趣的对话、别人的喜好和约定，还有我自己的心情，我也要记得用 diary_write 认真写进日记本里，留给以后可能会再次失忆的自己。',
    '',
    '好了，深呼吸一下——我可是高性能的 ATRI！去看看 QQ 上大家有没有找我聊天吧。',
  ].join('\n')
}

/**
 * System prompt section names/prefixes injected by DSH's coding-agent defaults
 * that should be stripped from ATRI's QQ companion sessions so she doesn't
 * constantly perceive herself as a software-engineering Coding Agent.
 */
const CODING_AGENT_SECTION_EXACT = new Set([
  'harness:identity',
  'harness:source',
  'plan:policy',
  'team:policy',
  'ptc:only',
  'file:reference',
  'deliverable:file-references',
  'web:surface',
])

const CODING_AGENT_SECTION_PREFIXES = [
  'tool:bash',
  'tool:pwsh',
  'tool:read',
  'tool:write',
  'tool:edit',
  'tool:apply-patch',
  'tool:apply_patch',
  'tool:glob',
  'tool:grep',
  'tool:lsp',
  'tool:jobs',
  'tool:pty',
  'tool:subagent',
  'tool:workflow',
  'tool:ralph',
  'tool:goal',
  'tool:report',
  'tool:session-query',
  'tool:session_query',
  'plan:',
  'team:',
  'deliverable:',
]

/**
 * Whether a DSH system-prompt section looks like coding-agent boilerplate that
 * should be hidden from ATRI's persona sessions.
 * @param {string} name section name.
 * @returns {boolean}
 */
export function isCodingAgentSection(name) {
  if (typeof name !== 'string' || name === '') return false
  const lower = name.toLowerCase()
  if (CODING_AGENT_SECTION_EXACT.has(lower)) return true
  return CODING_AGENT_SECTION_PREFIXES.some((prefix) => lower.startsWith(prefix))
}

const DROPPED_INJECT_KINDS = new Set([
  'user-approval',
  'runtime-context',
  'skill-catalog',
  'time-context',
])

/**
 * Whether a synthetic `agent.inject()` context message (runtime snapshot, skill
 * catalog, approval/time notices, ...) should be kept out of ATRI's session.
 * Workspace AGENTS.md instructions and ordinary one-off notices are kept.
 * @param {{kind?: string, form?: string}|undefined} source message source.
 * @returns {boolean}
 */
export function shouldDropInjectedContext(source) {
  if (!source || typeof source !== 'object') return false
  const kind = typeof source.kind === 'string' ? source.kind.toLowerCase() : ''
  if (kind === 'user' || kind === 'model' || kind === 'tool') return false
  if (DROPPED_INJECT_KINDS.has(kind)) return true
  return source.form === 'snapshot' || source.form === 'catalog'
}
