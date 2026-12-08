export const ACTIVE_AGENT_STATES = new Set(['working', 'blocked', 'waiting'])
export const ATTENTION_AGENT_STATES = new Set(['blocked', 'waiting'])
export const DEFAULT_SETTLE_DELAY_SECONDS = 3
export const DEFAULT_OVERLAY_DURATION_SECONDS = 0
export const OVERLAY_POSITIONS = ['top-left', 'top-right', 'bottom-right', 'bottom-left']
export const OVERLAY_SCREENS = ['largest', 'mouse', 'main']
export const MAX_HISTORY_ENTRIES = 30

const SYNTHETIC_PANE_PREFIXES = new Set(['session', 'chat', 'terminal', 'agent'])

export function normalizeConfig(raw = {}) {
  const uiLanguage =
    raw.uiLanguage === 'en' || raw.uiLanguage === 'zh-CN' || raw.uiLanguage === 'auto'
      ? raw.uiLanguage
      : 'auto'
  const scope =
    raw.scope === 'workspace' || raw.scope === 'global' || raw.scope === 'tab'
      ? raw.scope
      : 'tab'
  const settleDelaySeconds =
    typeof raw.settleDelaySeconds === 'number' && Number.isFinite(raw.settleDelaySeconds)
      ? Math.min(30, Math.max(0, Math.round(raw.settleDelaySeconds)))
      : DEFAULT_SETTLE_DELAY_SECONDS
  const deliveryMode =
    raw.deliveryMode === 'orca' || raw.deliveryMode === 'auto' || raw.deliveryMode === 'overlay'
      ? raw.deliveryMode
      : 'overlay'
  const overlayPosition = OVERLAY_POSITIONS.includes(raw.overlayPosition)
    ? raw.overlayPosition
    : 'top-left'
  const overlayScreen = OVERLAY_SCREENS.includes(raw.overlayScreen)
    ? raw.overlayScreen
    : 'largest'
  const overlayDurationSeconds =
    typeof raw.overlayDurationSeconds === 'number' && Number.isFinite(raw.overlayDurationSeconds)
      ? Math.min(60, Math.max(0, Math.round(raw.overlayDurationSeconds)))
      : DEFAULT_OVERLAY_DURATION_SECONDS
  return {
    uiLanguage,
    scope,
    settleDelaySeconds,
    manualOnly: raw.manualOnly !== false,
    notifyOnAttention: raw.notifyOnAttention !== false,
    suppressWhenFocused: raw.suppressWhenFocused !== false,
    deliveryMode,
    overlayPosition,
    overlayScreen,
    overlayDurationSeconds,
    paused: raw.paused === true
  }
}

export function isChineseLanguage(uiLanguage, hostLocale = '') {
  if (uiLanguage === 'zh-CN') {
    return true
  }
  if (uiLanguage === 'en') {
    return false
  }
  return typeof hostLocale === 'string' && hostLocale.toLowerCase().startsWith('zh')
}

export function normalizeWorkspaceKey(payload) {
  if (!payload || typeof payload !== 'object') {
    return null
  }
  const candidates = [
    payload.workspaceListId,
    payload.workspaceId,
    payload.worktreeId,
    payload.id
  ]
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim().length > 0) {
      return candidate.trim()
    }
  }
  return null
}

export function extractSessionIdFromPaneKey(paneKey) {
  if (typeof paneKey !== 'string' || !paneKey) {
    return null
  }
  const structuredMatch = /^structured-agent-session-([^:]+):/.exec(paneKey)
  if (structuredMatch) {
    return structuredMatch[1]
  }
  if (paneKey.startsWith('session:') && paneKey.length > 'session:'.length) {
    return paneKey.slice('session:'.length)
  }
  if (paneKey.startsWith('chat:') && paneKey.length > 'chat:'.length) {
    return paneKey.slice('chat:'.length)
  }
  return null
}

/**
 * Derive a stable tab-level grouping key for a pane inside a workspace.
 * - Split terminal panes share `<tabId>:<leafId>` -> grouped by `tab:<tabId>`.
 * - Native chats (`chat:<sessionId>` / `session:<sessionId>`) or standalone panes stay scoped to
 *   that single tab (whose combined `state` already folds in all subagents and background tasks).
 */
export function resolveTabGroupId(paneKey) {
  if (typeof paneKey !== 'string' || paneKey.length === 0) {
    return 'pane:unknown'
  }
  const firstColon = paneKey.indexOf(':')
  if (firstColon > 0 && firstColon === paneKey.lastIndexOf(':') && firstColon < paneKey.length - 1) {
    const prefix = paneKey.slice(0, firstColon)
    if (!SYNTHETIC_PANE_PREFIXES.has(prefix)) {
      return `tab:${prefix}`
    }
  }
  return `pane:${paneKey}`
}

export function makeTabTargetKey(workspaceId, tabGroupId) {
  return `tabtarget::${workspaceId}::${tabGroupId}`
}

export function parseTabTargetKey(targetKey) {
  if (typeof targetKey !== 'string' || !targetKey.startsWith('tabtarget::')) {
    return null
  }
  const rest = targetKey.slice('tabtarget::'.length)
  const sep = rest.indexOf('::')
  if (sep <= 0) {
    return null
  }
  return {
    workspaceId: rest.slice(0, sep),
    tabGroupId: rest.slice(sep + 2)
  }
}

export function formatWorkspaceLabel(ws) {
  if (!ws) {
    return null
  }
  const name = typeof ws.name === 'string' ? ws.name.trim() : ''
  const project = typeof ws.project === 'string' ? ws.project.trim() : ''
  if (project && name && project !== name) {
    return `${project} / ${name}`
  }
  return name || project || ws.id || null
}

export function formatTabLabel(panes, fallbackWorkspaceName, isZh) {
  const titles = []
  for (const pane of panes) {
    const label = (pane.title || pane.agent || '').trim()
    if (label && !titles.includes(label)) {
      titles.push(label)
    }
  }
  if (titles.length === 1) {
    return titles[0]
  }
  if (titles.length > 1) {
    return `${titles[0]} +${titles.length - 1}`
  }
  return fallbackWorkspaceName || (isZh ? '标签页' : 'Tab')
}

function summarizeOutcomes(panes) {
  let total = 0
  let failed = 0
  let interrupted = 0
  let done = 0
  for (const pane of panes) {
    total += 1
    if (pane.outcome === 'failure') {
      failed += 1
    } else if (pane.outcome === 'cancellation') {
      interrupted += 1
    } else {
      done += 1
    }
  }
  return { total, done, failed, interrupted }
}

export function formatAllDoneMessage({
  scope,
  workspaceName,
  tabLabel,
  panes,
  workspaceCount,
  isZh
}) {
  const counts = summarizeOutcomes(panes)
  const agentCount = Math.max(1, counts.total)

  if (scope === 'tab') {
    const subject = tabLabel || (isZh ? '标签页' : 'Tab')
    const title =
      workspaceName && workspaceName !== subject
        ? `${subject} · ${workspaceName}`
        : isZh
          ? `${subject} · 已完成`
          : `${subject} · Done`
    if (isZh) {
      const parts = [
        agentCount === 1
          ? '该 Tab 下所有任务与子 Agent 已完成'
          : `该 Tab 下全部 ${agentCount} 个 Agent 已完成`
      ]
      if (counts.failed > 0) {
        parts.push(`${counts.failed} 个失败`)
      }
      if (counts.interrupted > 0) {
        parts.push(`${counts.interrupted} 个已中断`)
      }
      return { title: title.slice(0, 120), body: parts.join(' · ') }
    }
    const parts = [
      agentCount === 1
        ? 'All agent work in this tab finished'
        : `All ${agentCount} agents in this tab finished`
    ]
    if (counts.failed > 0) {
      parts.push(`${counts.failed} failed`)
    }
    if (counts.interrupted > 0) {
      parts.push(`${counts.interrupted} stopped`)
    }
    return { title: title.slice(0, 120), body: parts.join(' · ') }
  }

  if (scope === 'global') {
    const title = isZh ? '所有工作区任务已完成' : 'All Orca workspaces done'
    if (isZh) {
      const parts = [`共 ${agentCount} 个 Agent 全部结束`]
      if (workspaceCount > 1) {
        parts.push(`涉及 ${workspaceCount} 个工作区`)
      }
      if (counts.failed > 0) {
        parts.push(`${counts.failed} 个失败`)
      }
      if (counts.interrupted > 0) {
        parts.push(`${counts.interrupted} 个已中断`)
      }
      return { title, body: parts.join(' · ') }
    }
    const parts = [
      agentCount === 1 ? '1 agent finished' : `All ${agentCount} agents finished`
    ]
    if (workspaceCount > 1) {
      parts.push(`across ${workspaceCount} workspaces`)
    }
    if (counts.failed > 0) {
      parts.push(`${counts.failed} failed`)
    }
    if (counts.interrupted > 0) {
      parts.push(`${counts.interrupted} stopped`)
    }
    return { title, body: parts.join(' · ') }
  }

  const label = workspaceName || (isZh ? '当前工作区' : 'Workspace')
  const title = isZh ? `工作区已完成 · ${label}` : `Workspace done · ${label}`
  if (isZh) {
    const parts = [
      agentCount === 1
        ? '1 个 Agent 已完成'
        : `全部 ${agentCount} 个 Agent 已完成`
    ]
    if (counts.failed > 0) {
      parts.push(`${counts.failed} 个失败`)
    }
    if (counts.interrupted > 0) {
      parts.push(`${counts.interrupted} 个已中断`)
    }
    return { title: title.slice(0, 120), body: parts.join(' · ') }
  }
  const parts = [
    agentCount === 1
      ? '1 agent finished'
      : `All ${agentCount} agents finished`
  ]
  if (counts.failed > 0) {
    parts.push(`${counts.failed} failed`)
  }
  if (counts.interrupted > 0) {
    parts.push(`${counts.interrupted} stopped`)
  }
  return { title: title.slice(0, 120), body: parts.join(' · ') }
}

export function formatAttentionMessage({
  workspaceName,
  paneTitle,
  state,
  isZh
}) {
  const label = workspaceName || (isZh ? '工作区' : 'Workspace')
  const subject = paneTitle || (isZh ? 'Agent' : 'An agent')
  if (isZh) {
    const action = state === 'blocked' ? '等待授权或处理' : '等待你的回复'
    return {
      title: (paneTitle ? `${paneTitle} · 需要你处理` : `需要你处理 · ${label}`).slice(0, 120),
      body: paneTitle ? `${label} · 正在${action}` : `${subject} 正在${action}`
    }
  }
  const action = state === 'blocked' ? 'is blocked and needs approval' : 'is waiting for input'
  return {
    title: (paneTitle ? `${paneTitle} · Needs input` : `Needs input · ${label}`).slice(0, 120),
    body: paneTitle ? `${label} · ${action}` : `${subject} ${action}`
  }
}

export function createWorkspaceCompletionTracker(options = {}) {
  const nowFn = options.now ?? (() => Date.now())
  const workspaces = new Map()
  const aliasToCanonical = new Map()
  const history = []
  let focusedWorkspaceIds = new Set()
  let globalBatchActive = false
  let globalBatchPanes = new Map()

  function resolveCanonicalId(id, listId) {
    if (listId && id && listId !== id) {
      aliasToCanonical.set(id, listId)
      if (workspaces.has(id) && !workspaces.has(listId)) {
        const existing = workspaces.get(id)
        existing.id = listId
        workspaces.delete(id)
        workspaces.set(listId, existing)
      }
      return listId
    }
    const candidate = listId || id
    if (!candidate) {
      return null
    }
    return aliasToCanonical.get(candidate) ?? candidate
  }

  function ensureWorkspace(id, meta = {}) {
    let record = workspaces.get(id)
    if (!record) {
      record = {
        id,
        rawIds: new Set([id]),
        name: meta.name || id,
        branch: meta.branch ?? null,
        project: meta.project ?? null,
        hostId: meta.hostId ?? null,
        hostReportedState: null,
        panes: new Map(),
        batchActive: false,
        batchPanes: new Map(),
        tabBatches: new Map(),
        lastCompletedAt: null,
        lastUpdatedAt: nowFn()
      }
      workspaces.set(id, record)
    }
    if (meta.rawId) {
      record.rawIds.add(meta.rawId)
      if (meta.rawId !== id) {
        aliasToCanonical.set(meta.rawId, id)
      }
    }
    if (typeof meta.name === 'string' && meta.name.trim().length > 0) {
      record.name = meta.name.trim()
    }
    if (meta.branch !== undefined) {
      record.branch = meta.branch
    }
    if (meta.project !== undefined) {
      record.project = meta.project
    }
    if (meta.hostId !== undefined) {
      record.hostId = meta.hostId
    }
    if (meta.hostReportedState !== undefined) {
      record.hostReportedState = meta.hostReportedState
    }
    record.lastUpdatedAt = nowFn()
    return record
  }

  function ensureTabBatch(ws, tabGroupId) {
    let batch = ws.tabBatches.get(tabGroupId)
    if (!batch) {
      batch = {
        tabGroupId,
        active: false,
        panes: new Map(),
        lastCompletedAt: null
      }
      ws.tabBatches.set(tabGroupId, batch)
    }
    return batch
  }

  function setFocusedContext(context) {
    const next = new Set()
    if (context && typeof context === 'object') {
      for (const id of [context.workspaceListId, context.workspaceId, context.worktreeId]) {
        if (typeof id === 'string' && id.trim().length > 0) {
          const canonical = aliasToCanonical.get(id.trim()) ?? id.trim()
          next.add(id.trim())
          next.add(canonical)
        }
      }
      const canonical = resolveCanonicalId(
        context.workspaceId ?? context.worktreeId ?? null,
        context.workspaceListId ?? null
      )
      if (canonical) {
        ensureWorkspace(canonical, {
          rawId: context.workspaceId ?? context.worktreeId ?? undefined,
          name: context.displayName || context.branch || undefined,
          branch: context.branch ?? null
        })
      }
    }
    focusedWorkspaceIds = next
  }

  function isWorkspaceFocused(workspaceId) {
    if (focusedWorkspaceIds.has(workspaceId)) {
      return true
    }
    const ws = workspaces.get(workspaceId)
    if (!ws) {
      return false
    }
    for (const rawId of ws.rawIds) {
      if (focusedWorkspaceIds.has(rawId)) {
        return true
      }
    }
    return false
  }

  function syncWorkspaceCatalog(workspaceList) {
    if (!Array.isArray(workspaceList)) {
      return
    }
    const seenIds = new Set()
    for (const item of workspaceList) {
      if (!item || typeof item.id !== 'string' || item.id.length === 0) {
        continue
      }
      const canonical = resolveCanonicalId(item.id, item.id)
      seenIds.add(canonical)
      const name = item.name || item.branch || item.id
      const record = ensureWorkspace(canonical, {
        name,
        branch: item.branch ?? null,
        project: item.project ?? null,
        hostId: item.hostId ?? null,
        hostReportedState: item.status?.state ?? null
      })
      if (item.status?.state === 'working' || item.status?.state === 'permission') {
        record.batchActive = true
        globalBatchActive = true
      }
    }
    for (const [id, ws] of workspaces.entries()) {
      if (!seenIds.has(id) && !hasActivePanes(ws)) {
        workspaces.delete(id)
      }
    }
  }

  function findMatchingPaneKey(ws, candidate) {
    if (candidate.paneKey && ws.panes.has(candidate.paneKey)) {
      return candidate.paneKey
    }
    if (candidate.terminalId) {
      for (const [key, pane] of ws.panes.entries()) {
        if (pane.terminalId && pane.terminalId === candidate.terminalId) {
          return key
        }
      }
      const synthetic = `terminal:${candidate.terminalId}`
      if (ws.panes.has(synthetic)) {
        return synthetic
      }
    }
    const candidateSessionId =
      candidate.sessionId || extractSessionIdFromPaneKey(candidate.paneKey)
    if (candidateSessionId) {
      for (const [key, pane] of ws.panes.entries()) {
        const paneSessionId = pane.sessionId || extractSessionIdFromPaneKey(key)
        if (paneSessionId && paneSessionId === candidateSessionId) {
          return key
        }
      }
      const synthetic = `session:${candidateSessionId}`
      if (ws.panes.has(synthetic)) {
        return synthetic
      }
    }
    return null
  }

  function reconcileWorkspaceAgents(workspaceId, agents) {
    const canonical = aliasToCanonical.get(workspaceId) ?? workspaceId
    const ws = ensureWorkspace(canonical)
    if (!Array.isArray(agents)) {
      return ws
    }
    const liveKeys = new Set()
    for (let i = 0; i < agents.length; i += 1) {
      const item = agents[i]
      if (!item || typeof item !== 'object') {
        continue
      }
      const matchedKey = findMatchingPaneKey(ws, item)
      const paneKey =
        matchedKey ||
        item.paneKey ||
        (item.terminalId ? `terminal:${item.terminalId}` : null) ||
        (item.sessionId ? `session:${item.sessionId}` : null) ||
        `agent:${i}`
      liveKeys.add(paneKey)
      const prev = ws.panes.get(paneKey)
      const nextState = typeof item.state === 'string' ? item.state : 'done'
      const tabGroupId = resolveTabGroupId(paneKey)
      const paneRecord = {
        paneKey,
        tabGroupId,
        terminalId: item.terminalId ?? prev?.terminalId ?? null,
        sessionId: item.sessionId ?? prev?.sessionId ?? extractSessionIdFromPaneKey(paneKey),
        title: item.title ?? prev?.title ?? item.agent ?? null,
        agent: item.agent ?? prev?.agent ?? null,
        isDispatchedTask: Boolean(item.task) || prev?.isDispatchedTask === true,
        state: nextState,
        mainState: prev?.mainState ?? null,
        outcome: prev?.outcome ?? null,
        attentionNotifiedState:
          ATTENTION_AGENT_STATES.has(nextState) && prev?.attentionNotifiedState === nextState
            ? prev.attentionNotifiedState
            : null,
        updatedAt: item.stateStartedAt ?? nowFn()
      }
      ws.panes.set(paneKey, paneRecord)
      const tabBatch = ensureTabBatch(ws, tabGroupId)
      if (ACTIVE_AGENT_STATES.has(nextState)) {
        ws.batchActive = true
        ws.batchPanes.set(paneKey, paneRecord)
        tabBatch.active = true
        tabBatch.panes.set(paneKey, paneRecord)
        globalBatchActive = true
        globalBatchPanes.set(`${canonical}::${paneKey}`, {
          workspaceId: canonical,
          ...paneRecord
        })
      } else {
        if (ws.batchActive && ws.batchPanes.has(paneKey)) {
          ws.batchPanes.set(paneKey, paneRecord)
        }
        if (tabBatch.active && tabBatch.panes.has(paneKey)) {
          tabBatch.panes.set(paneKey, paneRecord)
        }
      }
    }
    for (const [paneKey] of ws.panes.entries()) {
      if (!liveKeys.has(paneKey)) {
        ws.panes.delete(paneKey)
      }
    }
    return ws
  }

  function hasActivePanes(ws) {
    for (const pane of ws.panes.values()) {
      if (ACTIVE_AGENT_STATES.has(pane.state)) {
        return true
      }
    }
    return false
  }

  function hasActivePanesInTab(ws, tabGroupId) {
    for (const pane of ws.panes.values()) {
      if (pane.tabGroupId === tabGroupId && ACTIVE_AGENT_STATES.has(pane.state)) {
        return true
      }
    }
    return false
  }

  function hasAnyActiveWorkspace() {
    for (const ws of workspaces.values()) {
      if (hasActivePanes(ws)) {
        return true
      }
    }
    return false
  }

  function migrateSyntheticPane(ws, workspaceId, oldKey, newPaneKey, newTabGroupId) {
    const oldPane = ws.panes.get(oldKey)
    if (!oldPane) {
      return null
    }
    ws.panes.delete(oldKey)
    if (ws.batchPanes.has(oldKey)) {
      ws.batchPanes.delete(oldKey)
    }
    globalBatchPanes.delete(`${workspaceId}::${oldKey}`)

    const oldTabBatch = ws.tabBatches.get(oldPane.tabGroupId)
    if (oldTabBatch) {
      const wasActive = oldTabBatch.active
      oldTabBatch.panes.delete(oldKey)
      if (oldPane.tabGroupId !== newTabGroupId) {
        if (wasActive) {
          const nextTabBatch = ensureTabBatch(ws, newTabGroupId)
          nextTabBatch.active = true
          nextTabBatch.panes.set(newPaneKey, oldPane)
        }
        if (oldTabBatch.panes.size === 0) {
          ws.tabBatches.delete(oldPane.tabGroupId)
        }
      }
    }
    return oldPane
  }

  function observeAgentStatus(payload, config) {
    if (!payload || typeof payload !== 'object' || typeof payload.paneKey !== 'string') {
      return { action: 'ignore' }
    }
    const rawId = payload.workspaceId ?? payload.worktreeId ?? null
    const listId = payload.workspaceListId ?? null
    const workspaceId = resolveCanonicalId(rawId, listId)
    if (!workspaceId) {
      return { action: 'ignore' }
    }

    const ws = ensureWorkspace(workspaceId, { rawId: rawId ?? undefined })
    const tabGroupId = resolveTabGroupId(payload.paneKey)
    const tabTargetKey = makeTabTargetKey(workspaceId, tabGroupId)

    const existingMatchedKey = findMatchingPaneKey(ws, payload)
    let prev = ws.panes.get(payload.paneKey)
    if (!prev && existingMatchedKey && existingMatchedKey !== payload.paneKey) {
      prev = migrateSyntheticPane(ws, workspaceId, existingMatchedKey, payload.paneKey, tabGroupId)
    }

    const nextState = payload.state
    const mainState = payload.mainAgent?.state ?? null
    const outcome = payload.mainAgent?.outcome ?? null
    const now = typeof payload.receivedAt === 'number' ? payload.receivedAt : nowFn()

    const paneRecord = {
      paneKey: payload.paneKey,
      tabGroupId,
      terminalId: payload.terminalId ?? prev?.terminalId ?? null,
      sessionId: payload.sessionId ?? prev?.sessionId ?? extractSessionIdFromPaneKey(payload.paneKey),
      title: payload.title ?? prev?.title ?? null,
      agent: prev?.agent ?? null,
      isDispatchedTask:
        Boolean(payload.task) ||
        Boolean(payload.parentPaneKey) ||
        prev?.isDispatchedTask === true,
      state: nextState,
      mainState,
      outcome,
      attentionNotifiedState: prev?.attentionNotifiedState ?? null,
      updatedAt: now
    }
    ws.panes.set(payload.paneKey, paneRecord)

    const tabBatch = ensureTabBatch(ws, tabGroupId)

    if (ACTIVE_AGENT_STATES.has(nextState)) {
      ws.batchActive = true
      ws.batchPanes.set(payload.paneKey, paneRecord)
      tabBatch.active = true
      tabBatch.panes.set(payload.paneKey, paneRecord)
      globalBatchActive = true
      globalBatchPanes.set(`${workspaceId}::${payload.paneKey}`, {
        workspaceId,
        ...paneRecord
      })

      if (ATTENTION_AGENT_STATES.has(nextState)) {
        const alreadyAlerted = prev?.attentionNotifiedState === nextState
        if (config.notifyOnAttention && !alreadyAlerted) {
          paneRecord.attentionNotifiedState = nextState
          return {
            action: 'notify-attention',
            targetKey: config.scope === 'tab' ? tabTargetKey : workspaceId,
            workspaceId,
            workspaceName: formatWorkspaceLabel(ws),
            paneKey: payload.paneKey,
            terminalId: paneRecord.terminalId,
            sessionId: paneRecord.sessionId,
            paneTitle: paneRecord.title,
            state: nextState
          }
        }
      } else {
        paneRecord.attentionNotifiedState = null
      }
      return {
        action: 'cancel-pending',
        targetKey: config.scope === 'tab' ? tabTargetKey : config.scope === 'global' ? '__global__' : workspaceId,
        workspaceId
      }
    }

    // Combined state is 'done' (main agent AND all subagents/background tasks in this pane settled).
    paneRecord.attentionNotifiedState = null
    if (ws.batchActive) {
      ws.batchPanes.set(payload.paneKey, paneRecord)
    }
    if (tabBatch.active) {
      tabBatch.panes.set(payload.paneKey, paneRecord)
    }
    if (globalBatchActive) {
      globalBatchPanes.set(`${workspaceId}::${payload.paneKey}`, {
        workspaceId,
        ...paneRecord
      })
    }

    if (config.scope === 'tab') {
      if (!tabBatch.active) {
        return { action: 'ignore' }
      }
      if (hasActivePanesInTab(ws, tabGroupId)) {
        return { action: 'cancel-pending', targetKey: tabTargetKey, workspaceId }
      }
      return { action: 'schedule-all-done', targetKey: tabTargetKey, workspaceId }
    }

    if (config.scope === 'global') {
      if (!globalBatchActive) {
        return { action: 'ignore' }
      }
      if (hasAnyActiveWorkspace()) {
        return { action: 'cancel-pending', targetKey: '__global__', workspaceId }
      }
      return { action: 'schedule-all-done', targetKey: '__global__', workspaceId }
    }

    if (!ws.batchActive) {
      return { action: 'ignore' }
    }
    if (hasActivePanes(ws)) {
      return { action: 'cancel-pending', targetKey: workspaceId, workspaceId }
    }
    return { action: 'schedule-all-done', targetKey: workspaceId, workspaceId }
  }

  function removeWorkspace(payload) {
    const rawId = payload?.workspaceId ?? payload?.worktreeId ?? null
    const listId = payload?.workspaceListId ?? null
    const canonical = resolveCanonicalId(rawId, listId)
    if (!canonical) {
      return null
    }
    workspaces.delete(canonical)
    if (rawId) {
      workspaces.delete(rawId)
      aliasToCanonical.delete(rawId)
    }
    return canonical
  }

  function peekAllDoneBatch(targetKey, config, optionsForConsume = {}) {
    const verifiedBusy = optionsForConsume.verifiedBusy === true
    const parsedTab = parseTabTargetKey(targetKey)
    if (parsedTab) {
      const ws = workspaces.get(parsedTab.workspaceId)
      if (!ws) {
        return null
      }
      const tabBatch = ws.tabBatches.get(parsedTab.tabGroupId)
      if (
        !tabBatch ||
        !tabBatch.active ||
        verifiedBusy ||
        hasActivePanesInTab(ws, parsedTab.tabGroupId)
      ) {
        return null
      }
      return {
        targetKey,
        workspaceId: ws.id,
        panes: [...tabBatch.panes.values()],
        suppressed: config.suppressWhenFocused && isWorkspaceFocused(ws.id)
      }
    }

    if (targetKey === '__global__') {
      if (!globalBatchActive || verifiedBusy || hasAnyActiveWorkspace()) {
        return null
      }
      return {
        targetKey,
        workspaceId: null,
        panes: [...globalBatchPanes.values()],
        suppressed: false
      }
    }

    const ws = workspaces.get(targetKey)
    if (!ws || !ws.batchActive || verifiedBusy || hasActivePanes(ws)) {
      return null
    }
    return {
      targetKey,
      workspaceId: ws.id,
      panes: [...ws.batchPanes.values()],
      suppressed: config.suppressWhenFocused && isWorkspaceFocused(targetKey)
    }
  }

  function consumeAllDoneBatch(targetKey, config, optionsForConsume = {}) {
    const isZh = optionsForConsume.isZh === true
    const verifiedBusy = optionsForConsume.verifiedBusy === true

    const parsedTab = parseTabTargetKey(targetKey)
    if (parsedTab) {
      const ws = workspaces.get(parsedTab.workspaceId)
      if (!ws) {
        return null
      }
      const tabBatch = ws.tabBatches.get(parsedTab.tabGroupId)
      if (
        !tabBatch ||
        !tabBatch.active ||
        verifiedBusy ||
        hasActivePanesInTab(ws, parsedTab.tabGroupId)
      ) {
        return null
      }
      const panes = [...tabBatch.panes.values()]
      tabBatch.active = false
      tabBatch.panes = new Map()
      tabBatch.lastCompletedAt = nowFn()
      ws.lastCompletedAt = tabBatch.lastCompletedAt
      if (!hasActivePanes(ws)) {
        ws.batchActive = false
        ws.batchPanes = new Map()
      }

      const workspaceLabel = formatWorkspaceLabel(ws)
      const tabLabel = formatTabLabel(panes, workspaceLabel, isZh)
      const suppressed = config.suppressWhenFocused && isWorkspaceFocused(ws.id)
      const msg = formatAllDoneMessage({
        scope: 'tab',
        workspaceName: workspaceLabel,
        tabLabel,
        panes,
        workspaceCount: 1,
        isZh
      })
      return {
        targetKey,
        workspaceId: ws.id,
        workspaceName: workspaceLabel,
        tabLabel,
        panes,
        paneCount: Math.max(1, panes.length),
        suppressed,
        ...msg
      }
    }

    if (targetKey === '__global__') {
      if (!globalBatchActive || verifiedBusy || hasAnyActiveWorkspace()) {
        return null
      }
      const panes = [...globalBatchPanes.values()]
      const touchedWorkspaces = new Set(panes.map((p) => p.workspaceId))
      globalBatchActive = false
      globalBatchPanes = new Map()
      for (const ws of workspaces.values()) {
        if (ws.batchActive && !hasActivePanes(ws)) {
          ws.batchActive = false
          ws.batchPanes = new Map()
          ws.lastCompletedAt = nowFn()
        }
        for (const tabBatch of ws.tabBatches.values()) {
          if (tabBatch.active && !hasActivePanesInTab(ws, tabBatch.tabGroupId)) {
            tabBatch.active = false
            tabBatch.panes = new Map()
            tabBatch.lastCompletedAt = nowFn()
          }
        }
      }
      const msg = formatAllDoneMessage({
        scope: 'global',
        workspaceName: null,
        tabLabel: null,
        panes,
        workspaceCount: touchedWorkspaces.size,
        isZh
      })
      return {
        targetKey,
        workspaceId: null,
        workspaceName: isZh ? '全部工作区' : 'All workspaces',
        panes,
        paneCount: Math.max(1, panes.length),
        suppressed: false,
        ...msg
      }
    }

    const ws = workspaces.get(targetKey)
    if (!ws || !ws.batchActive || verifiedBusy || hasActivePanes(ws)) {
      return null
    }
    const panes = [...ws.batchPanes.values()]
    ws.batchActive = false
    ws.batchPanes = new Map()
    ws.lastCompletedAt = nowFn()
    for (const tabBatch of ws.tabBatches.values()) {
      if (tabBatch.active && !hasActivePanesInTab(ws, tabBatch.tabGroupId)) {
        tabBatch.active = false
        tabBatch.panes = new Map()
        tabBatch.lastCompletedAt = ws.lastCompletedAt
      }
    }

    const suppressed = config.suppressWhenFocused && isWorkspaceFocused(targetKey)
    const workspaceLabel = formatWorkspaceLabel(ws)
    const msg = formatAllDoneMessage({
      scope: 'workspace',
      workspaceName: workspaceLabel,
      tabLabel: null,
      panes,
      workspaceCount: 1,
      isZh
    })
    return {
      targetKey,
      workspaceId: ws.id,
      workspaceName: workspaceLabel,
      panes,
      paneCount: Math.max(1, panes.length),
      suppressed,
      ...msg
    }
  }

  function recordHistory(entry) {
    history.unshift({
      id: `${nowFn()}-${Math.random().toString(36).slice(2, 7)}`,
      timestamp: nowFn(),
      ...entry
    })
    if (history.length > MAX_HISTORY_ENTRIES) {
      history.length = MAX_HISTORY_ENTRIES
    }
  }

  function clearHistory() {
    history.length = 0
  }

  function getSnapshot(config, pendingKeys = []) {
    const pendingSet = new Set(pendingKeys)
    const workspaceList = []
    let totalWorking = 0
    let totalAttention = 0
    let activeWorkspaces = 0

    for (const ws of workspaces.values()) {
      const panes = [...ws.panes.values()]
      const workingCount = panes.filter((p) => p.state === 'working').length
      const attentionCount = panes.filter((p) => ATTENTION_AGENT_STATES.has(p.state)).length
      const doneCount = panes.filter((p) => p.state === 'done').length
      totalWorking += workingCount
      totalAttention += attentionCount
      if (workingCount > 0 || attentionCount > 0) {
        activeWorkspaces += 1
      }
      const hasPendingInWorkspace =
        pendingSet.has(ws.id) ||
        pendingSet.has('__global__') ||
        [...pendingSet].some((k) => k.startsWith(`tabtarget::${ws.id}::`))

      if (panes.length > 0 || ws.batchActive || ws.lastCompletedAt !== null) {
        let aggregateState = 'idle'
        if (attentionCount > 0) {
          aggregateState = 'attention'
        } else if (workingCount > 0) {
          aggregateState = 'working'
        } else if (hasPendingInWorkspace) {
          aggregateState = 'settling'
        } else if (doneCount > 0 || ws.lastCompletedAt !== null) {
          aggregateState = 'done'
        }
        workspaceList.push({
          id: ws.id,
          name: formatWorkspaceLabel(ws),
          branch: ws.branch,
          project: ws.project,
          focused: isWorkspaceFocused(ws.id),
          aggregateState,
          workingCount,
          attentionCount,
          doneCount,
          batchActive: ws.batchActive,
          lastCompletedAt: ws.lastCompletedAt,
          lastUpdatedAt: ws.lastUpdatedAt,
          panes: panes.map((p) => ({
            paneKey: p.paneKey,
            tabGroupId: p.tabGroupId,
            title: p.title,
            agent: p.agent,
            state: p.state,
            mainState: p.mainState,
            outcome: p.outcome,
            updatedAt: p.updatedAt
          }))
        })
      }
    }

    const stateOrder = { attention: 0, working: 1, settling: 2, done: 3, idle: 4 }
    workspaceList.sort(
      (a, b) =>
        (stateOrder[a.aggregateState] ?? 9) - (stateOrder[b.aggregateState] ?? 9) ||
        b.lastUpdatedAt - a.lastUpdatedAt
    )

    return {
      config: { ...config },
      summary: {
        activeWorkspaces,
        totalWorking,
        totalAttention,
        pendingNotifications: pendingSet.size,
        trackedWorkspaces: workspaceList.length
      },
      workspaces: workspaceList,
      history: [...history]
    }
  }

  return {
    setFocusedContext,
    syncWorkspaceCatalog,
    reconcileWorkspaceAgents,
    observeAgentStatus,
    removeWorkspace,
    peekAllDoneBatch,
    consumeAllDoneBatch,
    recordHistory,
    clearHistory,
    getSnapshot,
    isWorkspaceFocused,
    hasActivePanesInTab: (workspaceId, tabGroupId) => {
      const ws = workspaces.get(aliasToCanonical.get(workspaceId) ?? workspaceId)
      return ws ? hasActivePanesInTab(ws, tabGroupId) : false
    },
    getWorkspace: (id) => workspaces.get(aliasToCanonical.get(id) ?? id) ?? null
  }
}
