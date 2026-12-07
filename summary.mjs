import { execFile as execFileCallback } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFileCallback)
const SUMMARY_MAX_LENGTH = 180
const CLI_TIMEOUT_MS = 3_000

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
  // Strip ANSI escapes and common markdown noise while keeping readable prose.
  const plain = raw
    .replace(/\u001b\[[0-9;?]*[a-zA-Z]/g, ' ')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/(^|\s)#{1,6}\s+/g, ' ')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/\|/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()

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
  for (let i = lines.length - 1; i >= 0 && picked.length < 3; i -= 1) {
    const cleaned = cleanSummaryText(lines[i], 140)
    if (!cleaned || cleaned.length < 3) {
      continue
    }
    // Skip bare shell prompts and box-drawing dividers.
    if (/^[$%#>❯➜─━═\-_=~\s]+$/.test(cleaned)) {
      continue
    }
    picked.unshift(cleaned)
  }
  return cleanSummaryText(picked.join(' · '), SUMMARY_MAX_LENGTH)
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

export async function fetchRichAgentContext({
  panes,
  orca,
  execFile = execFileAsync,
  orcaCliPath = null
}) {
  const cli = orcaCliPath ?? resolveOrcaCliPath()
  const paneList = Array.isArray(panes) ? panes : []
  let agentRows = []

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

  const matched = []
  for (const pane of paneList) {
    const row = agentRows.find((candidate) => matchesPane(candidate, pane))
    if (row) {
      matched.push({ pane, row })
    }
  }

  // Pick the most recently updated matched pane as the primary summary & focus target.
  matched.sort((a, b) => (b.row.updatedAt ?? 0) - (a.row.updatedAt ?? 0))
  const primary = matched[0] ?? null

  let summary = ''
  if (primary?.row?.lastAssistantMessage) {
    summary = cleanSummaryText(primary.row.lastAssistantMessage)
  }

  const primarySessionId =
    primary?.row?.orcaSessionId ??
    paneList.find((p) => p.sessionId)?.sessionId ??
    null
  if (!summary && primarySessionId) {
    try {
      const { stdout } = await execFile(
        cli,
        ['agent', 'read', `orca_session_id:${primarySessionId}`, '--limit', '6', '--json'],
        { timeout: CLI_TIMEOUT_MS, maxBuffer: 2 * 1024 * 1024 }
      )
      summary = extractLastAssistantFromReadJson(JSON.parse(stdout))
    } catch {
      // Ignore if session transcript cannot be read.
    }
  }

  const primaryTerminalId =
    primary?.row?.terminalId ??
    paneList.find((p) => p.terminalId)?.terminalId ??
    null
  if (!summary && primaryTerminalId && orca?.host?.has?.('terminal.read')) {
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

  const repo = primary?.row?.repo ?? null
  const workspace = primary?.row?.workspace ?? null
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
    workspaceContext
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
    if (wsLabel && effectiveTabTitle && effectiveTabTitle !== wsLabel) {
      title = `${wsLabel} · ${effectiveTabTitle}`.slice(0, 120)
    } else if (wsLabel && agentLabel) {
      title = `${wsLabel} · ${agentLabel}`.slice(0, 120)
    } else if (effectiveTabTitle) {
      title = effectiveTabTitle.slice(0, 120)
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
        ? `[${paneCount}/${paneCount}] ${rich.summary}`
        : rich.summary
  }

  return {
    title: title.slice(0, 120),
    subtitle,
    body: body.slice(0, 240)
  }
}
