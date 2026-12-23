/**
 * Native DSH Config schema (Schemastery) for the plugin row.
 *
 * Fields edited from the Settings page are `.volatile()`: the DSH settings
 * service projects them into a live form, and the Host plugin reconciles its
 * runtime when they change. `enabled` and `scaffold` remain ordinary fields.
 */

import Schema from '@deepseek-ai/schemastery'

export const Config = Schema.object({
  enabled: Schema.boolean().description('Turn the OneBot bridge on or off.'),
  workspace: Schema.string().description('Workspace the bot session may edit. Defaults to ~/dsh-onebot-workspace.').volatile(),
  handlersDir: Schema.string().description('Handler directory inside the workspace, relative to it.').volatile(),
  dataFile: Schema.string().description('JSON state file inside the workspace, relative to it.').volatile(),
  allowedChats: Schema.array(Schema.string()).description('Allowed chat keys such as private:123 or group:456. Empty allows all.').volatile(),
  admins: Schema.array(Schema.union([Schema.string(), Schema.number()])).description('QQ ids treated as admins: handlers see ctx.isAdmin, and non-admin fallback requests need their approval for risky operations.').volatile(),
  approval: Schema.object({
    mode: Schema.union(['standard', 'strict', 'off']).description('Approval strictness for non-admin requests: standard (high-risk ops only), strict (all state-changing tools), or off (disabled).'),
    ttlMinutes: Schema.number().min(1).max(1440).step(1).description('How many minutes a pending approval request stays valid before expiring (default 30).'),
    grantMinutes: Schema.number().min(0).max(1440).step(1).description('Temporary trust window in minutes automatically granted to the requester in the same chat after approval (default 15; 0 for one-shot only).'),
  }).description('Admin approval behavior for non-admin QQ requests.').volatile(),
  sessionMode: Schema.union(['chat', 'bot']).description('One persistent DSH session per chat or one shared session per bot.').volatile(),
  groupRequireAt: Schema.boolean().description('Only process group messages that mention the bot.').volatile(),
  quoteReply: Schema.boolean().description('Quote the triggering message in group replies. Private replies are never quoted. Off by default because some OneBot implementations show the quote as an expired message.').volatile(),
  mentionInGroup: Schema.boolean().description('Mention the sender on group replies.').volatile(),
  maxMessageChars: Schema.number().min(50).max(20000).step(1).description('Maximum characters per outgoing text message.').volatile(),
  historyLimit: Schema.number().min(0).max(200).step(1).description('Recent chat messages kept in the local buffer per chat.').volatile(),
  context: Schema.object({
    persistHistory: Schema.boolean().description('Persist the recent message buffer to bot/data/history.json across restarts.'),
    maxChats: Schema.number().min(1).max(5000).step(1).description('Maximum number of chats kept in the LRU recent-message cache.'),
    bootstrapMessages: Schema.number().min(0).max(100).step(1).description('Recent messages injected when a session starts or rotates.'),
    deltaMessages: Schema.number().min(0).max(100).step(1).description('Maximum unseen messages injected on a warm continuation turn.'),
    filterHandlerNoise: Schema.boolean().description('Collapse consecutive code-handler command interactions when injecting context.'),
    resolveQuote: Schema.boolean().description('Inline quoted message content when a user replies to an earlier message.'),
    idleResetMinutes: Schema.number().min(0).max(10080).step(1).description('Rotate to a fresh session epoch after this many idle minutes (0 disables).'),
    maxTurnsPerSession: Schema.number().min(0).max(1000).step(1).description('Rotate to a fresh session epoch after this many turns (0 disables).'),
    maxSessionChars: Schema.number().min(0).max(2000000).step(1).description('Rotate to a fresh session epoch after this many estimated characters (0 disables).'),
    handoffSummary: Schema.boolean().description('Try generating a short handoff summary before rotating to a new session epoch.'),
    memoryEnabled: Schema.boolean().description('Enable scoped lightweight long-term memory files under bot/data/memory/.'),
    memoryMaxChars: Schema.number().min(100).max(20000).step(1).description('Maximum characters allowed in each memory file.'),
  }).description('Context buffering, delta injection, rotation, and optional memory settings.').volatile(),
  events: Schema.object({
    selfHealHandlers: Schema.boolean().description('Automatically emit a wake event when background handler hot-reload encounters load/setup errors.'),
    bridgeNotice: Schema.boolean().description('Bridge incoming OneBot notice events (pokes, recalls, member join/leave, etc.) into the wake-up event bus.'),
    bridgeRequest: Schema.boolean().description('Bridge incoming OneBot friend/group request events into the wake-up event bus.'),
    phoneCheckEnabled: Schema.boolean().description('Follow a self-paced personal rhythm: ignore routine group noise and glance at unread group messages together once every checkMinMinutes..checkMaxMinutes (zero tokens when nothing is unread).'),
    checkMinMinutes: Schema.number().min(1).max(720).step(1).description('Minimum minutes between self-paced phone checks (default 30).'),
    checkMaxMinutes: Schema.number().min(1).max(1440).step(1).description('Maximum minutes between self-paced phone checks (default 180).'),
    keywords: Schema.array(Schema.string()).description('Extra wake keywords (e.g. bot nickname) in group messages treated like a phone notification.'),
    quietHours: Schema.string().description('Optional overnight quiet window in "HH:MM-HH:MM" (configured timeZone), e.g. "01:00-07:30", pausing routine phone checks.'),
  }).description('Event wake-up, self-healing, OneBot notice/request bridging, and self-paced phone-checking settings.').volatile(),
  timeZone: Schema.string().description('IANA time zone used in model prompts (for example Asia/Shanghai).').volatile(),
  scaffold: Schema.boolean().description('Initialize missing bot docs and example handlers on first run.'),
  onebot: Schema.object({
    mode: Schema.union(['reverse', 'forward']).description('reverse: OneBot connects to DSH; forward: DSH connects to OneBot.'),
    host: Schema.string().description('Reverse WebSocket listen host.'),
    port: Schema.number().min(1).max(65535).step(1).description('Reverse WebSocket listen port.'),
    path: Schema.string().description('Reverse WebSocket URL path.'),
    url: Schema.string().description('Forward WebSocket URL.'),
    accessToken: Schema.string().role('secret').description('OneBot access token. Prefer accessTokenEnv for secrets.'),
    accessTokenEnv: Schema.string().description('Environment variable holding the OneBot access token.'),
    allowedOrigins: Schema.array(Schema.string()).description('Browser Origins allowed to open the reverse WebSocket. Empty rejects all Origin-bearing upgrades.'),
    actionTimeoutMs: Schema.number().min(100).max(600000).step(1).description('OneBot action response timeout in milliseconds.'),
    heartbeatMs: Schema.number().min(1000).max(3600000).step(1).description('WebSocket ping interval in milliseconds.'),
  }).description('OneBot v11 connection settings.').volatile(),
  llm: Schema.object({
    enabled: Schema.boolean().description('Enable the DSH session fallback.'),
    allowedChats: Schema.array(Schema.string()).description('Chats allowed to trigger the LLM fallback. Empty inherits allowedChats.'),
    allowedUsers: Schema.array(Schema.union([Schema.string(), Schema.number()])).description('QQ ids allowed to trigger the LLM fallback. Empty allows every sender in an allowed chat. Risky operations from non-admin senders require approval from configured admins.'),
    provider: Schema.string().description('Provider route for bot sessions; set together with model or leave both empty.'),
    model: Schema.string().description('Model id for bot sessions; set together with provider.'),
    reasoningEffort: Schema.string().description('Reasoning effort for bot sessions.'),
    agentPreset: Schema.string().description('Agent preset for bot sessions. Changing this selects a new bot session.'),
    permissionPreset: Schema.union([Schema.string(), Schema.const(null)]).description('Permission preset enforced for bot sessions.'),
    approvalPolicy: Schema.union(['never', 'ask']).description('Approval policy applied to bot sessions.'),
    fallbackErrorMessage: Schema.string().description('Text sent when dispatching to the DSH session fails or a handler throws while LLM is disabled.'),
  }).description('DSH fallback session settings.').volatile(),
})
