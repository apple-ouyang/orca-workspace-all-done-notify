import { execFile as execFileCallback } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFileCallback)
const SUMMARY_MAX_LENGTH = 500
const PS_TRUNCATION_THRESHOLD = 195
const CLI_TIMEOUT_MS = 8_000
const PROCESS_INSPECT_TIMEOUT_MS = 2_000

const ORCHESTRATION_PROMPT_PATTERNS = [
  /^You are working inside Orca,\s*a multi-agent IDE\.\s*Your task ID is:\s*task_/i,
  /^────\s*From:\s*ORCA_SESSION_ID:/i
]

const AUTOMATED_CLI_ARGV_PATTERN =
  /(?:--prompt-interactive\b|--dangerously-skip-permissions\b|--dangerously-bypass-approvals-and-sandbox\b|\bcodex\s+exec\b|\bclaude\b[^\n]*(?:\s-p\s|\s--print\b))/i

const AGENT_DISPLAY_LABELS = {
  claude: 'Claude Code',
  'claude-agent-teams': 'Claude Code',
  codex: 'Codex',
  antigravity: 'Antigravity',
  pi: 'Pi',
  omp: 'OMP',
  grok: 'Grok',
  droid: 'Droid',
  dsh: 'DSH',
  dsb: 'DSB',
  gemini: 'Gemini CLI',
  cursor: 'Cursor',
  opencode: 'OpenCode',
  opencode2: 'OpenCode',
  devin: 'Devin',
  aider: 'Aider',
  copilot: 'Copilot'
}

export function formatAgentDisplayLabel(agent) {
  if (typeof agent !== 'string' || !agent.trim()) {
    return null
  }
  const key = agent.trim().toLowerCase()
  return AGENT_DISPLAY_LABELS[key] ?? agent.trim()
}

export function resolveOrcaCliPath(options = {}) {
  const exists = options.existsSync ?? existsSync
  const home = options.home ?? homedir()
  const candidates = [
    join(home, '.local', 'bin', 'orca'),
    '/opt/homebrew/bin/orca',
    '/usr/local/bin/orca',
    '/Applications/Orca.app/Contents/Resources/app/bin/orca'
  ]
  for (const candidate of candidates) {
    if (exists(candidate)) {
      return candidate
    }
  }
  return 'orca'
}

export function cleanSummaryText(raw, maxLength = SUMMARY_MAX_LENGTH) {
  if (typeof raw !== 'string') {
    return ''
  }
  // Strip ANSI escapes and markdown noise while preserving paragraph & bullet line breaks.
  const stripped = raw
    .replace(/\r\n?/g, '\n')
    .replace(/\u001b\[[0-9;?]*[a-zA-Z]/g, ' ')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/```[a-zA-Z0-9_-]*/g, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')

  const lines = []
  for (const rawLine of stripped.split('\n')) {
    const cleanedLine = rawLine
      .replace(/^\s*#{1,6}\s+/, '')
      .replace(/\|/g, ' ')
      .replace(/[ \t]+/g, ' ')
      .trim()
    if (!cleanedLine) {
      continue
    }
    if (/^[-_=─━═*]{3,}$/.test(cleanedLine)) {
      continue
    }
    lines.push(cleanedLine)
  }

  const plain = lines.join('\n').trim()
  if (!plain) {
    return ''
  }
  if (plain.length <= maxLength) {
    return plain
  }
  return `${plain.slice(0, Math.max(1, maxLength - 1)).trimEnd()}…`
}

function extractTerminalSummary(lines) {
  if (!Array.isArray(lines)) {
    return ''
  }
  const picked = []
  for (let i = lines.length - 1; i >= 0 && picked.length < 6; i -= 1) {
    const cleaned = cleanSummaryText(lines[i], 180)
    if (!cleaned || cleaned.length < 3) {
      continue
    }
    // Skip bare shell prompts and box-drawing dividers.
    if (/^[$%#>❯➜─━═\-_=~\s]+$/.test(cleaned)) {
      continue
    }
    picked.unshift(cleaned)
  }
  return cleanSummaryText(picked.join('\n'), SUMMARY_MAX_LENGTH)
}

function extractLastAssistantFromReadJson(parsed) {
  const entries =
    parsed?.result?.entries ??
    parsed?.result?.messages ??
    parsed?.entries ??
    parsed?.messages ??
    []
  if (!Array.isArray(entries)) {
    return ''
  }
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i]
    if (!entry || typeof entry !== 'object') {
      continue
    }
    const role = entry.role ?? entry.messageRole ?? entry.author
    if (role !== 'assistant' && entry.kind !== 'assistant_message') {
      continue
    }
    const candidate =
      typeof entry.text === 'string'
        ? entry.text
        : typeof entry.content === 'string'
          ? entry.content
          : typeof entry.message === 'string'
            ? entry.message
            : ''
    const cleaned = cleanSummaryText(candidate)
    if (cleaned) {
      return cleaned
    }
  }
  return ''
}

function matchesPane(agentRow, pane) {
  if (!agentRow || !pane) {
    return false
  }
  if (pane.paneKey && agentRow.paneKey && agentRow.paneKey === pane.paneKey) {
    return true
  }
  if (pane.terminalId && agentRow.terminalId && agentRow.terminalId === pane.terminalId) {
    return true
  }
  if (pane.sessionId && agentRow.orcaSessionId && agentRow.orcaSessionId === pane.sessionId) {
    return true
  }
  if (
    typeof pane.paneKey === 'string' &&
    agentRow.orcaSessionId &&
    (pane.paneKey === `session:${agentRow.orcaSessionId}` ||
      pane.paneKey === `chat:${agentRow.orcaSessionId}` ||
      pane.paneKey.startsWith(`structured-agent-session-${agentRow.orcaSessionId}:`))
  ) {
    return true
  }
  return false
}

function stripRefsHeads(branch) {
  if (typeof branch !== 'string') {
    return ''
  }
  return branch.replace(/^refs\/heads\//, '').trim()
}

export function classifyWorktreeAutoReason(worktree) {
  if (!worktree || typeof worktree !== 'object') {
    return null
  }
  if (worktree.botHome === true || (typeof worktree.bot === 'string' && worktree.bot.trim().length > 0)) {
    return 'bot-workspace'
  }
  if (worktree.automationCreated === true) {
    return 'automation-worktree'
  }
  if (worktree.cliCreated === true) {
    return 'cli-worktree'
  }
  const provenanceKind =
    typeof worktree.creatorProvenance?.kind === 'string'
      ? worktree.creatorProvenance.kind.trim().toLowerCase()
      : ''
  if (
    provenanceKind === 'cli' ||
    provenanceKind === 'agent' ||
    provenanceKind === 'automation' ||
    provenanceKind === 'bot'
  ) {
    return `${provenanceKind}-worktree`
  }
  if (
    (typeof worktree.parentWorktreeId === 'string' && worktree.parentWorktreeId.trim().length > 0) ||
    (typeof worktree.workspaceLineage?.parentWorkspaceKey === 'string' &&
      worktree.workspaceLineage.parentWorkspaceKey.trim().length > 0) ||
    (typeof worktree.workspaceLineage?.parentInstanceId === 'string' &&
      worktree.workspaceLineage.parentInstanceId.trim().length > 0)
  ) {
    return 'child-worktree'
  }
  return null
}

export function classifyAgentAutoReason(agentRow, worktreeReason = null) {
  if (agentRow && typeof agentRow === 'object') {
    if (
      (typeof agentRow.parentPaneKey === 'string' && agentRow.parentPaneKey.trim().length > 0) ||
      (typeof agentRow.taskTitle === 'string' && agentRow.taskTitle.trim().length > 0) ||
      (typeof agentRow.activity?.childOf === 'string' && agentRow.activity.childOf.trim().length > 0) ||
      agentRow.activity?.foldedChild === true
    ) {
      return 'dispatched-worker'
    }
    if (agentRow.cliCreated === true || agentRow.runtimeSessionOwned === true) {
      return 'cli-terminal'
    }
    const provenanceKind =
      typeof agentRow.creatorProvenance?.kind === 'string'
        ? agentRow.creatorProvenance.kind.trim().toLowerCase()
        : ''
    if (
      provenanceKind === 'cli' ||
      provenanceKind === 'agent' ||
      provenanceKind === 'automation' ||
      provenanceKind === 'bot'
    ) {
      return `${provenanceKind}-terminal`
    }
    if (typeof agentRow.prompt === 'string') {
      const trimmedPrompt = agentRow.prompt.trim()
      if (ORCHESTRATION_PROMPT_PATTERNS.some((pattern) => pattern.test(trimmedPrompt))) {
        return 'dispatched-worker'
      }
    }
  }
  return worktreeReason
}

function normalizePromptNeedle(prompt) {
  if (typeof prompt !== 'string') {
    return ''
  }
  const collapsed = prompt.replace(/\s+/g, ' ').trim()
  if (collapsed.length < 12) {
    return ''
  }
  return collapsed.slice(0, Math.min(collapsed.length, 48))
}

export async function detectAutomatedCliPtyRows(rows, options = {}) {
  const candidates = (Array.isArray(rows) ? rows : []).filter(
    (row) => row && row.hasLivePty === true && !row.autoReason && normalizePromptNeedle(row.prompt)
  )
  const matchedKeys = new Set()
  if (candidates.length === 0) {
    return matchedKeys
  }
  const platform = options.platform ?? process.platform
  if (platform !== 'darwin' && platform !== 'linux') {
    return matchedKeys
  }
  const execFile = options.execFile ?? execFileAsync
  let stdout = ''
  try {
    // Only inspect process argv (`args=`), never environment variables.
    const res = await execFile('/bin/ps', ['-ww', '-eo', 'args='], {
      timeout: PROCESS_INSPECT_TIMEOUT_MS,
      maxBuffer: 2 * 1024 * 1024
    })
    stdout = typeof res?.stdout === 'string' ? res.stdout : ''
  } catch {
    return matchedKeys
  }
  if (!stdout) {
    return matchedKeys
  }
  const automatedLines = stdout
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter((line) => line.length > 0 && AUTOMATED_CLI_ARGV_PATTERN.test(line))
  if (automatedLines.length === 0) {
    return matchedKeys
  }
  for (const row of candidates) {
    const needle = normalizePromptNeedle(row.prompt)
    if (!needle) {
      continue
    }
    if (automatedLines.some((line) => line.includes(needle))) {
      if (row.paneKey) {
        matchedKeys.add(row.paneKey)
      }
    }
  }
  return matchedKeys
}

const ACTIVE_CHILD_STATES = new Set(['working', 'running', 'blocked', 'waiting', 'in_progress'])

function isActiveChildState(state) {
  return typeof state === 'string' && ACTIVE_CHILD_STATES.has(state.toLowerCase())
}

function collectActiveDescendantWorkers(seedPaneKeys, matchedRows, allAgentRows) {
  const childrenByParent = new Map()
  for (const row of allAgentRows) {
    const parentKey =
      (typeof row?.parentPaneKey === 'string' && row.parentPaneKey.trim()) ||
      (typeof row?.childOf === 'string' && row.childOf.trim()) ||
      ''
    if (!parentKey) {
      continue
    }
    let list = childrenByParent.get(parentKey)
    if (!list) {
      list = []
      childrenByParent.set(parentKey, list)
    }
    list.push(row)
  }

  const queue = []
  const visited = new Set()
  for (const pk of seedPaneKeys) {
    if (typeof pk === 'string' && pk.trim() && !visited.has(pk.trim())) {
      visited.add(pk.trim())
      queue.push(pk.trim())
    }
  }

  const activeChildPaneKeys = []
  const activeChildTitles = []
  let activeInProcessCount = 0

  for (const row of matchedRows) {
    if (Array.isArray(row?.children)) {
      for (const child of row.children) {
        if (child && typeof child === 'object' && isActiveChildState(child.state ?? child.status)) {
          activeInProcessCount += 1
          const title = child.title || child.name || child.agent || child.role
          if (typeof title === 'string' && title.trim()) {
            activeChildTitles.push(title.trim())
          }
        }
      }
    }
  }

  while (queue.length > 0) {
    const currentKey = queue.shift()
    const kids = childrenByParent.get(currentKey)
    if (!kids) {
      continue
    }
    for (const child of kids) {
      const childKey = typeof child.paneKey === 'string' ? child.paneKey.trim() : ''
      if (isActiveChildState(child.state)) {
        if (childKey && !activeChildPaneKeys.includes(childKey)) {
          activeChildPaneKeys.push(childKey)
        }
        const label = child.title || child.taskTitle || child.agent || childKey
        if (label) {
          activeChildTitles.push(String(label))
        }
      }
      if (childKey && !visited.has(childKey)) {
        visited.add(childKey)
        queue.push(childKey)
      }
    }
  }

  return {
    activeChildCount: activeChildPaneKeys.length + activeInProcessCount,
    activeChildPaneKeys,
    activeChildTitles
  }
}

function normalizeWorktreePsRows(parsed) {
  const worktrees = parsed?.result?.worktrees ?? parsed?.worktrees
  if (!Array.isArray(worktrees)) {
    return null
  }
  const agentRows = []
  const worktreeById = new Map()
  for (const wt of worktrees) {
    if (!wt || typeof wt !== 'object') {
      continue
    }
    const worktreeId = wt.worktreeId ?? wt.id ?? null
    const repo = typeof wt.repo === 'string' ? wt.repo.trim() : null
    const workspace =
      (typeof wt.displayName === 'string' && wt.displayName.trim()) ||
      stripRefsHeads(wt.branch) ||
      worktreeId ||
      null
    const worktreeAutoReason = classifyWorktreeAutoReason(wt)
    const agents = Array.isArray(wt.agents) ? wt.agents : []
    const classifiedAgents = agents
      .filter((agent) => agent && typeof agent === 'object')
      .map((agent) => ({
        agent,
        autoReason: classifyAgentAutoReason(agent, worktreeAutoReason)
      }))
    // If every tracked agent in a non-main worktree is an orchestrated child worker, treat the worktree as AI-owned even if a transient pane drops out of ps.
    const inferredWorktreeAutoReason =
      worktreeAutoReason ??
      (wt.isMainWorktree !== true &&
      classifiedAgents.length > 0 &&
      classifiedAgents.every((entry) => entry.autoReason !== null)
        ? classifiedAgents[0].autoReason
        : null)
    const identityKey =
      typeof wt.identity?.key === 'string' && wt.identity.key.trim().length > 0
        ? wt.identity.key.trim()
        : null
    const wtInfo = {
      worktreeId,
      identityKey,
      repo,
      workspace,
      autoReason: inferredWorktreeAutoReason,
      isWorktreeAiOwned: inferredWorktreeAutoReason !== null
    }
    if (worktreeId) {
      worktreeById.set(worktreeId, wtInfo)
    }
    if (identityKey) {
      worktreeById.set(identityKey, wtInfo)
      worktreeById.set(`identity:${identityKey}`, wtInfo)
    }
    if (typeof wt.path === 'string' && wt.path.trim()) {
      worktreeById.set(wt.path.trim(), wtInfo)
    }
    for (const { agent, autoReason } of classifiedAgents) {
      agentRows.push({
        paneKey: agent.paneKey ?? null,
        orcaSessionId: agent.orcaSessionId ?? null,
        terminalId: agent.terminalId ?? null,
        agent: agent.agentType ?? agent.agent ?? null,
        kind: agent.kind ?? (agent.terminalId || agent.hasLivePty ? 'terminal' : 'chat'),
        hasLivePty: agent.hasLivePty === true,
        prompt: typeof agent.prompt === 'string' ? agent.prompt : null,
        state: agent.state ?? null,
        children: Array.isArray(agent.children) ? agent.children : [],
        title: agent.displayName || agent.conversationName || agent.title || null,
        lastAssistantMessage: agent.lastAssistantMessage ?? null,
        updatedAt: agent.updatedAt ?? 0,
        parentPaneKey: agent.parentPaneKey ?? null,
        childOf: typeof agent.activity?.childOf === 'string' ? agent.activity.childOf : null,
        foldedChild: agent.activity?.foldedChild === true,
        cliCreated: agent.cliCreated === true,
        runtimeSessionOwned: agent.runtimeSessionOwned === true,
        creatorProvenance: agent.creatorProvenance ?? null,
        taskTitle: agent.taskTitle ?? null,
        repo,
        workspace,
        worktreeId,
        autoReason
      })
    }
  }
  return { agentRows, worktreeById }
}

function findWorktreeInfo(worktreeById, workspaceId) {
  if (!worktreeById || !workspaceId) {
    return null
  }
  if (worktreeById.has(workspaceId)) {
    return worktreeById.get(workspaceId)
  }
  const sep = workspaceId.indexOf('::')
  if (sep > 0) {
    const pathPart = workspaceId.slice(sep + 2)
    if (worktreeById.has(pathPart)) {
      return worktreeById.get(pathPart)
    }
  }
  return null
}

export async function fetchRichAgentContext({
  panes,
  workspaceId = null,
  orca,
  execFile = execFileAsync,
  orcaCliPath = null,
  checkProcessArgs = true,
  platform = process.platform
}) {
  const cli = orcaCliPath ?? resolveOrcaCliPath()
  const paneList = Array.isArray(panes) ? panes : []
  let agentRows = []
  let worktreeById = null

  try {
    const { stdout } = await execFile(cli, ['worktree', 'ps', '--json'], {
      timeout: CLI_TIMEOUT_MS,
      maxBuffer: 8 * 1024 * 1024
    })
    const parsed = JSON.parse(stdout)
    const fromPs = normalizeWorktreePsRows(parsed)
    if (fromPs) {
      agentRows = fromPs.agentRows
      worktreeById = fromPs.worktreeById
    } else if (Array.isArray(parsed?.result?.agents)) {
      agentRows = parsed.result.agents
    }
  } catch (err) {
    orca?.log?.(
      `[workspace-all-done-notify] orca worktree ps failed, falling back to agent list: ${err?.message ?? String(err)}`
    )
    // Fall back to `orca agent list --json` on older CLI builds.
    try {
      const { stdout } = await execFile(cli, ['agent', 'list', '--json'], {
        timeout: CLI_TIMEOUT_MS,
        maxBuffer: 4 * 1024 * 1024
      })
      const parsed = JSON.parse(stdout)
      if (Array.isArray(parsed?.result?.agents)) {
        agentRows = parsed.result.agents
      }
    } catch {
      // CLI unavailable or timed out: continue with terminal.read fallback.
    }
  }

  const worktreeInfo = findWorktreeInfo(worktreeById, workspaceId)
  const matched = []
  const paneReasons = []
  for (const pane of paneList) {
    const row = agentRows.find((candidate) => matchesPane(candidate, pane))
    const autoReason =
      row?.autoReason ??
      (pane.isDispatchedTask ? 'dispatched-worker' : null) ??
      worktreeInfo?.autoReason ??
      null
    paneReasons.push({ pane, row: row ?? null, autoReason })
    if (row) {
      matched.push({ pane, row, autoReason })
    }
  }

  // Fallback for CLI-launched automated PTY terminals (`orca terminal create --command "agy ... --prompt-interactive ..."`)
  // created inside a manual worktree where Orca does not yet expose terminal-level cliCreated provenance.
  if (checkProcessArgs !== false) {
    const unresolvedPtyRows = paneReasons
      .filter((entry) => entry.autoReason === null && entry.row?.hasLivePty === true)
      .map((entry) => entry.row)
    if (unresolvedPtyRows.length > 0) {
      const automatedPtyKeys = await detectAutomatedCliPtyRows(unresolvedPtyRows, {
        execFile,
        platform
      })
      if (automatedPtyKeys.size > 0) {
        for (const entry of paneReasons) {
          if (entry.autoReason === null && entry.row?.paneKey && automatedPtyKeys.has(entry.row.paneKey)) {
            entry.autoReason = 'cli-automated-pty'
            entry.row.autoReason = 'cli-automated-pty'
          }
        }
        for (const entry of matched) {
          if (entry.autoReason === null && entry.row?.paneKey && automatedPtyKeys.has(entry.row.paneKey)) {
            entry.autoReason = 'cli-automated-pty'
          }
        }
      }
    }
  }

  // When a batch contains both manual and AI-spawned panes, prefer manual panes for summary.
  matched.sort((a, b) => {
    const aAuto = a.autoReason ? 1 : 0
    const bAuto = b.autoReason ? 1 : 0
    if (aAuto !== bAuto) {
      return aAuto - bAuto
    }
    return (b.row.updatedAt ?? 0) - (a.row.updatedAt ?? 0)
  })
  const primary = matched[0] ?? null

  let allNonManual = false
  let nonManualReason = null
  if (paneReasons.length > 0) {
    allNonManual = paneReasons.every((entry) => entry.autoReason !== null)
    if (allNonManual) {
      nonManualReason = paneReasons[0].autoReason
    }
  } else if (worktreeInfo?.autoReason) {
    allNonManual = true
    nonManualReason = worktreeInfo.autoReason
  }

  const rawPsMessage =
    typeof primary?.row?.lastAssistantMessage === 'string' ? primary.row.lastAssistantMessage : ''
  let summary = rawPsMessage ? cleanSummaryText(rawPsMessage) : ''

  const primarySessionId =
    primary?.row?.orcaSessionId ??
    paneList.find((p) => p.sessionId)?.sessionId ??
    null
  // `orca worktree ps` truncates lastAssistantMessage at ~200 chars and flattens newlines;
  // fetch the full last assistant message when ps looks truncated or empty.
  const psLikelyTruncated = rawPsMessage.trim().length >= PS_TRUNCATION_THRESHOLD
  if ((!summary || psLikelyTruncated) && !allNonManual && primarySessionId) {
    try {
      const { stdout } = await execFile(
        cli,
        ['agent', 'read', `orca_session_id:${primarySessionId}`, '--limit', '6', '--json'],
        { timeout: CLI_TIMEOUT_MS, maxBuffer: 2 * 1024 * 1024 }
      )
      const fullSummary = extractLastAssistantFromReadJson(JSON.parse(stdout))
      if (fullSummary && (fullSummary.length > summary.length || fullSummary.includes('\n'))) {
        summary = fullSummary
      }
    } catch {
      // Ignore if session transcript cannot be read; keep ps summary when available.
    }
  }

  const primaryTerminalId =
    primary?.row?.terminalId ??
    paneList.find((p) => p.terminalId)?.terminalId ??
    null
  if (!summary && !allNonManual && primaryTerminalId && orca?.host?.has?.('terminal.read')) {
    try {
      const res = await orca.host.call('terminal.read', {
        terminalId: primaryTerminalId,
        maxLines: 30
      })
      summary = extractTerminalSummary(res?.lines)
    } catch {
      // Ignore if terminal output is unavailable.
    }
  }

  const seedPaneKeys = new Set()
  for (const pane of paneList) {
    if (pane?.paneKey) {
      seedPaneKeys.add(pane.paneKey)
    }
  }
  for (const entry of matched) {
    if (entry.row?.paneKey) {
      seedPaneKeys.add(entry.row.paneKey)
    }
  }
  const descendants = collectActiveDescendantWorkers(
    seedPaneKeys,
    matched.map((entry) => entry.row),
    agentRows
  )

  const repo = primary?.row?.repo ?? worktreeInfo?.repo ?? null
  const workspace = primary?.row?.workspace ?? worktreeInfo?.workspace ?? null
  const workspaceContext =
    repo && workspace && repo !== workspace
      ? `${repo} / ${workspace}`
      : workspace || repo || null

  return {
    summary,
    title: primary?.row?.title ?? null,
    agent: primary?.row?.agent ?? paneList.find((p) => p.agent)?.agent ?? null,
    kind: primary?.row?.kind ?? (primaryTerminalId ? 'terminal' : 'chat'),
    terminalId: primaryTerminalId,
    orcaSessionId: primarySessionId,
    paneKey: primary?.row?.paneKey ?? paneList[0]?.paneKey ?? null,
    worktreeId: primary?.row?.worktreeId ?? worktreeInfo?.worktreeId ?? null,
    workspaceContext,
    isAiSpawned: allNonManual,
    isWorktreeAiOwned: Boolean(worktreeInfo?.isWorktreeAiOwned),
    aiSpawnReason: nonManualReason,
    activeChildCount: descendants.activeChildCount,
    activeChildPaneKeys: descendants.activeChildPaneKeys,
    activeChildTitles: descendants.activeChildTitles
  }
}

export function applyRichSummaryToNotification({
  baseTitle,
  baseBody,
  scope,
  workspaceName,
  tabLabel,
  paneCount,
  rich,
  isZh
}) {
  if (!rich) {
    return { title: baseTitle, subtitle: undefined, body: baseBody }
  }

  const wsLabel = rich.workspaceContext || workspaceName || ''
  const agentLabel = formatAgentDisplayLabel(rich.agent)
  const effectiveTabTitle =
    rich.title && rich.title !== wsLabel ? rich.title : tabLabel || ''

  let title = baseTitle
  let subtitle

  if (scope === 'tab') {
    if (effectiveTabTitle && wsLabel && effectiveTabTitle !== wsLabel) {
      title = `${effectiveTabTitle} · ${wsLabel}`.slice(0, 120)
    } else if (agentLabel && wsLabel) {
      title = `${agentLabel} · ${wsLabel}`.slice(0, 120)
    } else if (effectiveTabTitle) {
      title = effectiveTabTitle.slice(0, 120)
    } else if (wsLabel) {
      title = wsLabel.slice(0, 120)
    }
    const statusLine = isZh
      ? paneCount > 1
        ? `全部 ${paneCount} 个 Agent 已完成`
        : `${agentLabel ?? 'Agent'} 已完成`
      : paneCount > 1
        ? `All ${paneCount} agents finished`
        : `${agentLabel ?? 'Agent'} finished`
    subtitle = statusLine
  } else {
    subtitle = baseBody
  }

  let body = baseBody
  if (rich.summary) {
    body =
      paneCount > 1
        ? `${paneCount}/${paneCount} · ${rich.summary}`
        : rich.summary
  }

  return {
    title: title.slice(0, 120),
    subtitle,
    body: body.slice(0, 240)
  }
}
