/**
 * Bridge between OneBot events and persistent DSH sessions.
 *
 * Sessions are ordinary DSH sessions owned by the Session controller: they
 * survive plugin reloads, appear normally in the Workspace UI, and carry the
 * full agent toolchain (including file edits in the bot workspace). Incoming
 * QQ messages, approved continuations, and scheduled tasks are dispatched to
 * the session's native inbox without waiting for a "reply" or enforcing a
 * reply timeout; whenever the Agent decides to message QQ, it calls
 * `onebot_send_message` proactively.
 */

import { createHash, randomUUID } from 'node:crypto'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { textOfContent } from './onebot.js'
import {
  DIARY_WRITE_TOOL,
  ONEBOT_ATTENTION_TOOL,
  ONEBOT_CALL_ACTION_TOOL,
  ONEBOT_EVENT_CANCEL_TOOL,
  ONEBOT_EVENT_EMIT_TOOL,
  ONEBOT_SCHEDULE_CREATE_TOOL,
  ONEBOT_SCHEDULE_DELETE_TOOL,
  ONEBOT_SCHEDULE_TOGGLE_TOOL,
  SAFE_ONEBOT_TOOLS,
  isReadOnlyOneBotAction,
} from './tools.js'
import {
  ATRI_IDENTITY_SECTION,
  FORGED_WAKE_USER_PROMPT,
  buildForgedInitialAssistantText,
  isCodingAgentSection,
  shouldDropInjectedContext,
} from './persona.js'

const SANDBOX_RANK = { 'read-only': 0, 'workspace-write': 1, 'danger-full-access': 2 }
export const ADMIN_APPROVAL_TOOL = 'onebot_admin_approval'

// Read-only and UI-only tools that remain available while a non-admin request
// waits for approval. Anything not listed here is considered state-changing and
// is denied by the per-agent guard until approval is granted. Unknown extension
// tools are deliberately denied by default.
const SAFE_TOOL_NAMES = new Set([
  ADMIN_APPROVAL_TOOL,
  ...SAFE_ONEBOT_TOOLS,
  'ask_user_question',
  'cordis_inspect',
  'get_goal',
  'glob',
  'grep',
  'job_list',
  'job_output',
  'list_agents',
  'list_subagent_models',
  'load_workspace_dependencies',
  'plugin_market',
  'present',
  'read',
  'read_image',
  'schedule_list',
  'schedule_view',
  'skill',
  'todo_write',
  'wait_agent',
  'web_fetch',
  'web_search',
])

function messageText(message) {
  return textOfContent(message?.content)
}

function estimateEventChars(event) {
  if (!event || typeof event !== 'object') return 0
  if (event.type === 'user/message') {
    return messageText(event.data).length
  }
  if (event.type === 'assistant/message') {
    return messageText(event.data?.message).length
  }
  if (event.type === 'tool/result' || event.type === 'tool/output') {
    const raw = event.data?.result ?? event.data?.output ?? event.data?.content
    if (typeof raw === 'string') return raw.length
    if (Array.isArray(raw)) return textOfContent(raw).length
    if (raw !== undefined && raw !== null) {
      try { return JSON.stringify(raw).length } catch { return 0 }
    }
  }
  return 0
}

export class SessionBrain {
  /**
   * @param {object} options brain options.
   * @param {any} options.ctx Cordis plugin context.
   * @param {any} options.config normalized config.
   * @param {any} options.logger Cordis logger.
   */
  constructor({ ctx, config, logger, extraTools = [], hasGlobalTools = () => false, onSessionChars }) {
    this.ctx = ctx
    this.config = config
    this.logger = logger
    this.extraTools = extraTools
    this.hasGlobalTools = hasGlobalTools
    this.onSessionChars = typeof onSessionChars === 'function' ? onSessionChars : undefined
    this.summaryWaiters = new Map()
    this.ensuring = new Map()
    this.disposed = false
    this.warned = new Set()
    this.listeners = []
    this.activeContexts = new Map()
    this.pendingContexts = new Map()
    this.approvalTools = new Map()
    this.personaCleanups = new Map()

    this.listeners.push(
      ctx.on('session/event', (session, event) => this.#onSessionEvent(session, event)),
      ctx.on('agent/inbox/claimed', ({ agent, message, turn }) => this.#onInboxClaimed(agent, message, turn)),
      ctx.on('agent/inbox/discarded', ({ agent, message }) => this.#onInboxDiscarded(agent, message)),
      ctx.on('agent/disposed', ({ agent }) => this.#onAgentDisposed(agent)),
    )
  }

  /**
   * Apply changed settings without replacing the session bridge.
   * @param {any} nextConfig normalized config.
   */
  setConfig(nextConfig) {
    this.config = nextConfig
  }

  /**
   * Deterministic DSH session id for a chat (or for the whole bot in bot mode).
   * When `epoch === 0` (the default), the hash matches the original v1 scheme.
   * @param {string} chatKey canonical OneBot chat key.
   * @param {string} selfId bot account id.
   * @param {number} [epoch] rotation epoch (>= 0).
   */
  sessionIdFor(chatKey, selfId, epoch = 0) {
    const scope = this.config.sessionMode === 'bot' ? 'bot' : chatKey
    const parts = ['dsh-onebot/v1', this.config.workspace, this.config.sessionMode, selfId ?? '', scope]
    if (this.config.llm.agentPreset !== undefined) parts.push(`agentPreset=${this.config.llm.agentPreset}`)
    if (Number.isInteger(epoch) && epoch > 0) parts.push(`epoch=${epoch}`)
    const hash = createHash('sha256')
      .update(parts.join('\n'))
      .digest('hex')
      .slice(0, 24)
    return `onebot-${hash}`
  }

  #warnOnce(key, message) {
    if (this.warned.has(key)) return
    this.warned.add(key)
    this.logger.warn(message)
  }

  #isTurnOpen(agent) {
    try {
      const boundary = this.ctx.agents.turnBoundaryOf?.(agent.session)
      return typeof boundary?.openTurnStartSeq === 'number'
    } catch {
      return false
    }
  }

  /**
   * Read the active QQ message context for an Agent (if this turn was triggered by a QQ message).
   * @param {any} agent live DSH agent.
   */
  getRequestContext(agent) {
    if (agent !== undefined && agent !== null) return this.activeContexts.get(agent)?.context
    if (this.activeContexts.size === 1) return this.activeContexts.values().next().value?.context
    return undefined
  }

  /**
   * Dispatch one prompt into a DSH session's native inbox without waiting for a
   * reply or imposing a turn timeout. The Agent runs asynchronously and sends
   * any QQ messages proactively via `onebot_send_message`.
   * @param {{ sessionId: string, prompt: string, title?: string, approvalContext?: any, requestContext?: any }} request dispatch request.
   * @returns {Promise<{ sessionId: string, messageId: string }>}
   */
  async dispatch({ sessionId, prompt, title, approvalContext, requestContext }) {
    if (this.disposed) throw new Error('onebot plugin was disposed')
    const { agent, created } = await this.#ensureAgent(sessionId, title)
    if (created) this.logger.info(`[onebot] created DSH session "${sessionId}" in ${this.config.workspace}`)
    this.#ensureApprovalSupport(agent)

    let merged
    if (requestContext !== undefined || approvalContext !== undefined) {
      merged = requestContext !== undefined ? { ...requestContext } : {}
      if (approvalContext !== undefined) {
        Object.assign(merged, approvalContext, { approved: approvalContext.approved === true })
      }
    }

    const message = {
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text: prompt }],
      source: { kind: 'user' },
    }

    if (merged !== undefined) {
      if (this.activeContexts.has(agent) || this.#isTurnOpen(agent)) {
        this.pendingContexts.set(message.id, { agent, context: merged })
      } else {
        this.activeContexts.set(agent, { messageId: message.id, turn: undefined, context: merged })
      }
    }

    try {
      agent.followup(message)
    } catch (error) {
      this.pendingContexts.delete(message.id)
      if (this.activeContexts.get(agent)?.messageId === message.id) {
        this.activeContexts.delete(agent)
      }
      throw error
    }

    return { sessionId, messageId: message.id }
  }

  /**
   * Run a short read-only summarization turn on an expiring session before rotating.
   * All tool calls are blocked by the per-agent guard during this turn.
   * @param {{ sessionId: string, prompt: string, timeoutMs?: number }} request summary request.
   * @returns {Promise<string>}
   */
  async summarize({ sessionId, prompt, timeoutMs = 25000 }) {
    if (this.disposed) throw new Error('onebot plugin was disposed')
    let agent = this.ctx.agents.get(sessionId)
    if (agent === undefined) {
      const resolved = await this.ctx.sessionController?.resolveAgent?.(sessionId)
      if (!(resolved !== null && typeof resolved === 'object' && 'agent' in resolved)) {
        return ''
      }
      agent = resolved.agent
    }
    await this.#configureAgent(agent)
    this.#ensureApprovalSupport(agent)
    return (await this.#runSummaryTurn(agent, prompt, timeoutMs)).trim()
  }

  async #ensureAgent(sessionId, title) {
    const live = this.ctx.agents.get(sessionId)
    if (live !== undefined) {
      await this.#configureAgent(live)
      return { agent: live, created: false }
    }
    let pending = this.ensuring.get(sessionId)
    if (pending === undefined) {
      pending = this.#resolveOrCreate(sessionId, title).finally(() => { this.ensuring.delete(sessionId) })
      this.ensuring.set(sessionId, pending)
    }
    return pending
  }

  async #resolveOrCreate(sessionId, title) {
    const controller = this.ctx.sessionController
    let agent
    let created = false

    let resolved
    try {
      resolved = await controller.resolveAgent(sessionId)
    } catch (error) {
      throw new Error(`无法激活 DSH 会话 "${sessionId}": ${error?.message ?? error}`, { cause: error })
    }
    if (resolved !== null && typeof resolved === 'object' && 'agent' in resolved) {
      agent = resolved.agent
    } else {
      const failure = resolved?.error
      if (failure?.code !== 'session/not-found') {
        throw new Error(`无法激活 DSH 会话 "${sessionId}": ${failure?.message ?? '未知错误'} (${failure?.code ?? 'no-code'})`)
      }
      const request = { sessionId, cwd: this.config.workspace }
      if (this.config.llm.agentPreset !== undefined) request.agentPreset = this.config.llm.agentPreset
      let result
      try {
        // The sessionController service exposes its Remote-style `create`
        // entry point (not the internal ApiSessionAgentController method).
        result = await controller.create(request)
      } catch (error) {
        throw new Error(`无法创建 DSH 会话 "${sessionId}": ${error?.message ?? error}`, { cause: error })
      }
      const createdId = result?.sessionId ?? sessionId
      agent = this.ctx.agents.get(createdId)
      if (agent === undefined) {
        const resolvedAgain = await controller.resolveAgent(createdId)
        if (resolvedAgain !== null && typeof resolvedAgain === 'object' && 'agent' in resolvedAgain) {
          agent = resolvedAgain.agent
        } else {
          throw new Error(`DSH 会话 "${createdId}" 创建后无法激活: ${resolvedAgain?.error?.message ?? '未知错误'}`)
        }
      }
      created = true
    }

    await this.#configureAgent(agent)
    if (created) {
      this.#seedInitialMonologue(agent)
      if (typeof title === 'string' && title !== '') this.#setTitle(agent, title)
    }
    return { agent, created }
  }

  #seedInitialMonologue(agent) {
    const session = agent?.session
    if (!session || typeof session.append !== 'function') return
    if (typeof session.seq === 'number' && session.seq > 0) return
    const now = Date.now()
    const currentModel = agent.model?.current?.()
    const provider = currentModel?.provider || this.config?.llm?.provider || 'deepseek-official'
    const model = currentModel?.model || this.config?.llm?.model || 'deepseek-flash'
    const monologue = buildForgedInitialAssistantText()
    try {
      session.append([
        ['turn/start', { turn: 1 }],
        ['user/message', {
          id: randomUUID(),
          role: 'user',
          content: [{ type: 'text', text: FORGED_WAKE_USER_PROMPT }],
          source: { kind: 'user' },
        }, { surfaceOp: 'append' }],
        ['step/start', { turn: 1, step: 1 }],
        ['assistant/message', {
          turn: 1,
          step: 1,
          message: {
            id: randomUUID(),
            role: 'assistant',
            content: [{ type: 'text', text: monologue }],
            source: { kind: 'model', provider, model },
          },
          stream: [{
            type: 'text-chunks',
            time0: now,
            index: 0,
            dt: [0],
            texts: [monologue],
          }],
        }, { surfaceOp: 'append' }],
        ['step/end', { turn: 1, step: 1 }],
        ['turn/end', { turn: 1, reason: { kind: 'completed' } }],
      ])
      this.logger.info(`[onebot] seeded initial ATRI monologue for session "${session.id}"`)
    } catch (error) {
      this.#warnOnce('seedMonologue', `[onebot] could not seed initial ATRI monologue: ${error?.message ?? error}`)
    }
  }

  #ensurePersonaSupport(agent) {
    if (this.personaCleanups.has(agent)) return
    const agentCtx = agent?.ctx
    if (!agentCtx) return
    const disposers = []
    try {
      const systemPrompt = agentCtx.systemPrompt ?? agentCtx.get?.('systemPrompt')
      if (systemPrompt && typeof systemPrompt.section === 'function') {
        const removeIdentity = systemPrompt.section({
          name: 'atri:identity',
          order: -1000,
          text: ATRI_IDENTITY_SECTION,
          interpolate: false,
        })
        if (typeof removeIdentity === 'function') disposers.push(removeIdentity)
      }
      if (systemPrompt && typeof systemPrompt.suppressRuntimeContext === 'function') {
        const unsuppress = systemPrompt.suppressRuntimeContext()
        if (typeof unsuppress === 'function') disposers.push(unsuppress)
      }
      if (typeof agent.inject === 'function') {
        const originalInject = agent.inject
        agent.inject = function atriInject(message, ...rest) {
          if (shouldDropInjectedContext(message?.source)) return undefined
          return originalInject.call(this, message, ...rest)
        }
        disposers.push(() => { agent.inject = originalInject })
      }
      if (typeof agentCtx.on === 'function') {
        const offAssemble = agentCtx.on('system-prompt/assemble', async (assembly, _context, next) => {
          const result = await next()
          if (result && Array.isArray(result.sections)) {
            result.sections = result.sections.filter((section) => !isCodingAgentSection(section?.name))
          }
          if (result && Array.isArray(result.contexts)) result.contexts = []
          return result
        })
        if (typeof offAssemble === 'function') disposers.push(offAssemble)
      }
    } catch (error) {
      for (const dispose of disposers) {
        try { dispose() } catch {}
      }
      this.#warnOnce('personaSupport', `[onebot] could not attach ATRI persona prompt filter: ${error?.message ?? error}`)
      return
    }
    if (disposers.length === 0) return
    let cleaned = false
    const cleanup = () => {
      if (cleaned) return
      cleaned = true
      for (const dispose of disposers.splice(0)) {
        try { dispose() } catch {}
      }
    }
    this.personaCleanups.set(agent, cleanup)
    if (typeof agentCtx.effect === 'function') {
      try {
        agentCtx.effect(() => cleanup, 'dsh-onebot: ATRI persona prompt')
      } catch {}
    }
  }

  async #configureAgent(agent) {
    const session = agent.session
    this.#ensurePersonaSupport(agent)
    const desiredPreset = this.config.llm.permissionPreset
    const permissionPresets = this.ctx.get('permissionPresets')
    const sandboxPolicy = this.ctx.get('sandboxPolicy')

    if (desiredPreset !== null && permissionPresets !== undefined) {
      try {
        const spec = permissionPresets.resolve?.(desiredPreset)
        const currentMode = sandboxPolicy?.resolve?.({ session })?.mode
        const wanted = spec?.sandbox
        if (wanted !== undefined && currentMode !== undefined) {
          if ((SANDBOX_RANK[currentMode] ?? 0) < (SANDBOX_RANK[wanted] ?? 0)) {
            permissionPresets.set(session, desiredPreset)
          }
        } else if (sandboxPolicy === undefined) {
          this.#warnOnce('sandboxPolicy', '[onebot] sandboxPolicy service is unavailable; cannot verify the bot session sandbox mode')
        }
      } catch (error) {
        this.#warnOnce(
          `permissionPreset:${desiredPreset}`,
          `[onebot] cannot apply permission preset "${desiredPreset}": ${error?.message ?? error}`,
        )
      }
    } else if (desiredPreset !== null && permissionPresets === undefined) {
      this.#warnOnce('permissionPresets', '[onebot] permissionPresets service is unavailable; bot sessions use the deployment default sandbox mode')
    }

    const approval = this.ctx.get('approval')
    if (approval !== undefined) {
      if (approval.overrideOf?.(session) !== this.config.llm.approvalPolicy) {
        try {
          approval.setPolicy(agent, this.config.llm.approvalPolicy)
        } catch (error) {
          this.#warnOnce('approvalPolicy', `[onebot] cannot set the approval policy: ${error?.message ?? error}`)
        }
      }
    }

    const { provider, model, reasoningEffort } = this.config.llm
    try {
      if (provider !== undefined && model !== undefined) {
        agent.model.select({
          provider,
          model,
          ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
        })
      } else if (reasoningEffort !== undefined) {
        const current = agent.model.current()
        if (current !== undefined) {
          agent.model.select({
            provider: current.provider,
            model: current.model,
            reasoningEffort,
          })
        }
      }
    } catch (error) {
      this.#warnOnce('modelSelection', `[onebot] cannot apply the configured model selection: ${error?.message ?? error}`)
    }
  }

  #onAgentDisposed(agent) {
    this.activeContexts.delete(agent)
    for (const [messageId, entry] of [...this.pendingContexts.entries()]) {
      if (entry.agent === agent) this.pendingContexts.delete(messageId)
    }
    const cleanup = this.approvalTools.get(agent)
    this.approvalTools.delete(agent)
    if (cleanup !== undefined) {
      try { cleanup() } catch {}
    }
    const personaCleanup = this.personaCleanups.get(agent)
    this.personaCleanups.delete(agent)
    if (personaCleanup !== undefined) {
      try { personaCleanup() } catch {}
    }
  }

  #ensureApprovalSupport(agent) {
    if (this.approvalTools.has(agent)) return
    const agentCtx = agent.ctx
    const tools = agentCtx?.tools
    if (tools === undefined || typeof tools.register !== 'function' || typeof tools.guard !== 'function') {
      this.#warnOnce('approvalTools', '[onebot] Agent tools service is unavailable; the admin approval tool is not registered for this bot session')
      return
    }
    const brain = this
    const removeTools = []
    let removeGuard
    try {
      const definition = defineTool({
        name: ADMIN_APPROVAL_TOOL,
        description: '当普通好友或群友请我做比较敏感的操作（如改文件、运行系统命令、跨聊天发消息或修改后台小功能）时，向管理员发一条确认请求。如果对方本来就是管理员或已获临时授权，会直接返回 approved=true；否则会通知管理员并立刻返回 status="pending"——此时先不要继续调用受限工具，直接结束这一轮等待即可，管理员同意后会自动提醒我继续。',
        parameters: {
          summary: {
            type: 'string',
            required: true,
            description: '简短说明对方请求了什么、我打算做什么，用来发给管理员确认。',
          },
        },
        output: {
          schema: {
            type: 'object',
            properties: {
              approved: { type: 'boolean' },
              status: { type: 'string', enum: ['approved', 'pending', 'unavailable'] },
              code: { type: 'string' },
              detail: { type: 'string' },
            },
            additionalProperties: false,
          },
          render: (_args, result) => [{
            type: 'text',
            text: result.approved
              ? `管理员已同意（approved=true, status=${result.status}）：${result.detail}`
              : result.status === 'pending'
                ? `已提交异步审批（approved=false, status=pending${result.code ? `, code=#${result.code}` : ''}）：${result.detail} 请直接结束本回合，不要继续调用受限工具；管理员同意后会自动唤醒本会话继续执行。`
                : `未获管理员同意（approved=false, status=${result.status}）：${result.detail}`,
          }],
        },
        isConcurrencySafe: () => false,
        async execute(args, exec) {
          if (brain.config?.approval?.mode === 'off') {
            return { approved: true, status: 'approved', detail: '当前已关闭非管理员审批限制。' }
          }
          const context = brain.getRequestContext(agent)
          if (context === undefined) {
            return { approved: false, status: 'unavailable', detail: '当前没有活动的 QQ 消息上下文，无法请求管理员确认。' }
          }
          if (context.isAdmin === true) {
            return { approved: true, status: 'approved', detail: '消息来自管理员，不需要额外确认。' }
          }
          if (context.approved === true) {
            return { approved: true, status: 'approved', detail: '这次请求已获得管理员授权，可以直接继续执行。' }
          }
          if (typeof context.requestApproval !== 'function') {
            return { approved: false, status: 'unavailable', detail: '当前上下文无法请求管理员确认。' }
          }
          const summary = typeof args?.summary === 'string' ? args.summary.trim() : ''
          if (summary === '') {
            return { approved: false, status: 'unavailable', detail: '请求说明不能为空。' }
          }
          let result
          try {
            result = await context.requestApproval(summary, exec?.signal)
          } catch (error) {
            return { approved: false, status: 'unavailable', detail: `请求管理员确认失败：${error?.message ?? error}` }
          }
          const approved = result?.approved === true
          if (approved) context.approved = true
          const status = ['approved', 'pending', 'unavailable'].includes(result?.status)
            ? result.status
            : (approved ? 'approved' : 'unavailable')
          const out = {
            approved,
            status,
            detail: typeof result?.detail === 'string' ? result.detail : '',
          }
          if (typeof result?.code === 'string' && result.code !== '') out.code = result.code
          return out
        },
      })
      removeTools.push(tools.register(definition))
      if (!this.hasGlobalTools() && Array.isArray(this.extraTools) && this.extraTools.length > 0) {
        for (const extra of this.extraTools) {
          removeTools.push(tools.register(extra))
        }
      }
      removeGuard = tools.guard((exec) => {
        if (exec?.agent !== undefined && exec.agent !== agent) return undefined
        const context = brain.getRequestContext(agent)
        if (context?.summaryOnly === true) {
          return {
            reason: '当前是会话轮转前的只读摘要回合，不允许调用任何工具，请直接输出简短的纯文本交接摘要。',
            info: { name: 'OneBotSummaryOnly', code: 'ONEBOT_SUMMARY_ONLY' },
          }
        }
        const mode = brain.config?.approval?.mode ?? 'standard'
        if (mode === 'off') return undefined
        if (context === undefined || context.isAdmin === true || context.approved === true) return undefined
        if (SAFE_TOOL_NAMES.has(exec?.name)) return undefined
        if (mode === 'standard') {
          if (exec?.name === ONEBOT_CALL_ACTION_TOOL && isReadOnlyOneBotAction(exec?.args?.action)) {
            return undefined
          }
          if (
            exec?.name === ONEBOT_SCHEDULE_CREATE_TOOL
            || exec?.name === ONEBOT_SCHEDULE_DELETE_TOOL
            || exec?.name === ONEBOT_SCHEDULE_TOGGLE_TOOL
            || exec?.name === ONEBOT_EVENT_EMIT_TOOL
            || exec?.name === ONEBOT_EVENT_CANCEL_TOOL
            || exec?.name === ONEBOT_ATTENTION_TOOL
            || exec?.name === DIARY_WRITE_TOOL
          ) {
            return undefined
          }
        }
        const name = typeof exec?.name === 'string' ? exec.name : 'unknown'
        return {
          reason: `这条消息来自非管理员；使用工具 "${name}" 需要管理员先同意。请先调用 ${ADMIN_APPROVAL_TOOL} 提交异步审批；如果返回 pending，直接结束本回合等待管理员同意后自动继续。`,
          info: { name: 'OneBotApprovalRequired', code: 'ONEBOT_APPROVAL_REQUIRED' },
        }
      })
    } catch (error) {
      try { removeGuard?.() } catch {}
      for (const remove of removeTools) {
        try { remove?.() } catch {}
      }
      this.#warnOnce('approvalTools', `[onebot] cannot register the admin approval tool: ${error?.message ?? error}`)
      return
    }
    let cleaned = false
    const cleanup = () => {
      if (cleaned) return
      cleaned = true
      try { removeGuard?.() } catch {}
      for (const remove of removeTools) {
        try { remove?.() } catch {}
      }
    }
    this.approvalTools.set(agent, cleanup)
    if (typeof agentCtx?.effect === 'function') {
      try {
        agentCtx.effect(() => cleanup, 'dsh-onebot: admin approval tool')
      } catch (error) {
        this.#warnOnce('approvalToolsEffect', `[onebot] cannot attach the approval tool lifecycle: ${error?.message ?? error}`)
      }
    }
  }

  #setTitle(agent, title) {
    const titles = this.ctx.get('sessionTitle')
    if (titles === undefined || typeof titles.rename !== 'function') return
    try {
      titles.rename(agent.session, title)
    } catch (error) {
      this.logger.debug?.(`[onebot] session title was not set: ${error?.message ?? error}`)
    }
  }

  #summaryWaitersFor(sessionId) {
    let set = this.summaryWaiters.get(sessionId)
    if (set === undefined) {
      set = new Set()
      this.summaryWaiters.set(sessionId, set)
    }
    return set
  }

  #onInboxClaimed(agent, message, turn) {
    const pending = this.pendingContexts.get(message.id)
    if (pending !== undefined) {
      this.pendingContexts.delete(message.id)
      this.activeContexts.set(agent, { messageId: message.id, turn, context: pending.context })
    } else {
      const active = this.activeContexts.get(agent)
      if (active !== undefined) {
        if (active.messageId === message.id) {
          active.turn = turn
        } else if (active.turn !== turn) {
          this.activeContexts.delete(agent)
        }
      }
    }

    const set = this.summaryWaiters.get(agent.session.id)
    if (set === undefined) return
    for (const waiter of set) {
      if (waiter.messageId === message.id) waiter.claimedTurn = turn
    }
  }

  #onInboxDiscarded(agent, message) {
    this.pendingContexts.delete(message.id)
    const active = this.activeContexts.get(agent)
    if (active !== undefined && active.messageId === message.id && active.turn === undefined) {
      this.activeContexts.delete(agent)
    }

    const set = this.summaryWaiters.get(agent.session.id)
    if (set === undefined) return
    for (const waiter of [...set]) {
      if (waiter.messageId === message.id) this.#rejectSummary(waiter, new Error('DSH 会话丢弃了这条待处理消息'))
    }
  }

  #onSessionEvent(session, event) {
    if (this.onSessionChars !== undefined && typeof session?.id === 'string' && session.id.startsWith('onebot-')) {
      const chars = estimateEventChars(event)
      if (chars > 0) {
        try { this.onSessionChars(session.id, chars) } catch {}
      }
    }

    if (event.type === 'user/message' && event.data?.id !== undefined) {
      const pending = this.pendingContexts.get(event.data.id)
      if (pending !== undefined) {
        this.pendingContexts.delete(event.data.id)
        const agent = this.ctx.agents.get(session.id) ?? pending.agent
        let turn
        try {
          turn = this.ctx.agents.turnBoundaryOf?.(session)?.lastTurn
        } catch {
          turn = undefined
        }
        if (agent !== undefined) {
          this.activeContexts.set(agent, { messageId: event.data.id, turn, context: pending.context })
        }
      }
    } else if (event.type === 'turn/end') {
      const agent = this.ctx.agents.get(session.id)
      if (agent !== undefined) {
        const active = this.activeContexts.get(agent)
        if (active !== undefined && (active.turn === undefined || active.turn === event.data?.turn)) {
          this.activeContexts.delete(agent)
        }
      }
      if (event.data?.reason?.kind === 'error') {
        const set = this.summaryWaiters.get(session.id)
        if (set === undefined || set.size === 0) {
          this.logger.error(`[onebot] DSH session "${session.id}" turn ended with error: ${event.data.reason.error?.message ?? '未知模型错误'}`)
        }
      }
    }

    const set = this.summaryWaiters.get(session.id)
    if (set === undefined || set.size === 0) return
    for (const waiter of [...set]) {
      if (waiter.done) continue
      if (event.type === 'agent/inbox/spliced') continue
      if (event.type === 'user/message') {
        if (!waiter.started && event.data?.id === waiter.messageId) {
          waiter.started = true
          if (waiter.claimedTurn !== undefined) {
            waiter.turn = waiter.claimedTurn
          } else {
            try {
              waiter.turn = this.ctx.agents.turnBoundaryOf(session).lastTurn
            } catch {
              waiter.turn = undefined
            }
          }
        }
      } else if (event.type === 'assistant/message') {
        if (!waiter.started) continue
        if (waiter.turn !== undefined && event.data?.turn !== waiter.turn) continue
        if (waiter.turn === undefined) waiter.turn = event.data?.turn
        waiter.lastText = messageText(event.data?.message)
      } else if (event.type === 'turn/end') {
        if (waiter.started) {
          if (waiter.turn !== undefined && event.data?.turn !== waiter.turn) continue
        } else if (waiter.claimedTurn === undefined || waiter.claimedTurn !== event.data?.turn) {
          continue
        } else {
          this.#rejectSummary(waiter, new Error('DSH 会话没有进入模型步骤就结束了这个回合'))
          continue
        }
        this.#resolveSummary(waiter, { text: waiter.lastText, reason: event.data?.reason })
      }
    }
  }

  #cleanupSummary(waiter) {
    if (waiter.timer !== undefined) {
      clearTimeout(waiter.timer)
      waiter.timer = undefined
    }
    const set = this.summaryWaiters.get(waiter.sessionId)
    if (set !== undefined) {
      set.delete(waiter)
      if (set.size === 0) this.summaryWaiters.delete(waiter.sessionId)
    }
  }

  #resolveSummary(waiter, result) {
    if (waiter.done) return
    waiter.done = true
    this.#cleanupSummary(waiter)
    waiter.resolve(result)
  }

  #rejectSummary(waiter, error) {
    if (waiter.done) return
    waiter.done = true
    this.#cleanupSummary(waiter)
    waiter.reject(error)
  }

  #runSummaryTurn(agent, prompt, timeoutMs) {
    if (this.disposed) return Promise.reject(new Error('onebot plugin was disposed'))
    if (this.ctx.agents.get(agent.id) !== agent) {
      return Promise.reject(new Error('DSH 会话已不在运行中'))
    }
    const sessionId = agent.session.id
    const message = {
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text: prompt }],
      source: { kind: 'user' },
    }
    const summaryContext = { summaryOnly: true }
    if (this.activeContexts.has(agent) || this.#isTurnOpen(agent)) {
      this.pendingContexts.set(message.id, { agent, context: summaryContext })
    } else {
      this.activeContexts.set(agent, { messageId: message.id, turn: undefined, context: summaryContext })
    }
    return new Promise((resolve, reject) => {
      const waiter = {
        sessionId,
        messageId: message.id,
        started: false,
        claimedTurn: undefined,
        turn: undefined,
        lastText: '',
        done: false,
        timer: undefined,
        resolve,
        reject,
      }
      waiter.timer = setTimeout(() => {
        this.#rejectSummary(waiter, new Error(`交接摘要回合超时（${Math.round(timeoutMs / 1000)} 秒）`))
      }, timeoutMs)
      this.#summaryWaitersFor(sessionId).add(waiter)
      try {
        agent.followup(message)
      } catch (error) {
        this.#rejectSummary(waiter, error instanceof Error ? error : new Error(String(error)))
      }
    }).then((result) => {
      const reason = result.reason
      if (reason?.kind === 'error') {
        throw new Error(`交接摘要回合失败：${reason.error?.message ?? '未知模型错误'}`)
      }
      if ((reason?.kind === 'aborted' || reason?.kind === 'interrupted') && result.text.trim() === '') {
        throw new Error(`交接摘要回合被中止 (${reason.kind})`)
      }
      return result.text
    }).finally(() => {
      this.pendingContexts.delete(message.id)
      if (this.activeContexts.get(agent)?.messageId === message.id) {
        this.activeContexts.delete(agent)
      }
    })
  }

  /**
   * Clean up listeners and pending state on plugin teardown. Running agent turns
   * are left to the Session controller so they can still finish and persist.
   * @param {Error} reason teardown reason.
   */
  dispose(reason = new Error('onebot plugin was disposed')) {
    if (this.disposed) return
    this.disposed = true
    for (const dispose of this.listeners.splice(0)) {
      if (typeof dispose === 'function') dispose()
    }
    for (const set of [...this.summaryWaiters.values()]) {
      for (const waiter of [...set]) this.#rejectSummary(waiter, reason)
    }
    this.summaryWaiters.clear()
    for (const cleanup of [...this.approvalTools.values()]) {
      try { cleanup() } catch {}
    }
    this.approvalTools.clear()
    for (const cleanup of [...this.personaCleanups.values()]) {
      try { cleanup() } catch {}
    }
    this.personaCleanups.clear()
    this.activeContexts.clear()
    this.pendingContexts.clear()
  }
}
