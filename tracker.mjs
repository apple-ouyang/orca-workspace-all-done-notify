export const ACTIVE_AGENT_STATES = new Set(['working', 'blocked', 'waiting'])
export const ATTENTION_AGENT_STATES = new Set(['blocked', 'waiting'])
export const DEFAULT_SETTLE_DELAY_SECONDS = 3
export const MAX_HISTORY_ENTRIES = 30

export function normalizeConfig(raw = {}) {
  const uiLanguage =
    raw.uiLanguage === 'en' || raw.uiLanguage === 'zh-CN' || raw.uiLanguage === 'auto'
      ? raw.uiLanguage
      : 'auto'
  const scope = raw.scope === 'global' ? 'global' : 'workspace'
  const settleDelaySeconds =
    typeof raw.settleDelaySeconds === 'number' && Number.isFinite(raw.settleDelaySeconds)
      ? Math.min(30, Math.max(0, Math.round(raw.settleDelaySeconds)))
      : DEFAULT_SETTLE_DELAY_SECONDS
  return {
    uiLanguage,
    scope,
    settleDelaySeconds,
    notifyOnAttention: raw.notifyOnAttention !== false,
    suppressWhenFocused: raw.suppressWhenFocused !== false,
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
  panes,
  workspaceCount,
  isZh
}) {
  const counts = summarizeOutcomes(panes)
  const agentCount = Math.max(1, counts.total)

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
      title: `需要你处理 · ${label}`.slice(0, 120),
      body: `${subject} 正在${action}`
    }
  }
  const action = state === 'blocked' ? 'is blocked and needs approval' : 'is waiting for input'
  return {
    title: `Needs input · ${label}`.slice(0, 120),
    body: `${subject} ${action}`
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
    // Remove workspaces that no longer exist in Orca and have no active panes.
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
    if (candidate.sessionId) {
      for (const [key, pane] of ws.panes.entries()) {
        if (pane.sessionId && pane.sessionId === candidate.sessionId) {
          return key
        }
      }
      const synthetic = `session:${candidate.sessionId}`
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
      const paneRecord = {
        paneKey,
        terminalId: item.terminalId ?? prev?.terminalId ?? null,
        sessionId: item.sessionId ?? prev?.sessionId ?? null,
        title: item.title ?? prev?.title ?? item.agent ?? null,
        agent: item.agent ?? prev?.agent ?? null,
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
      if (ACTIVE_AGENT_STATES.has(nextState)) {
        ws.batchActive = true
        ws.batchPanes.set(paneKey, paneRecord)
        globalBatchActive = true
        globalBatchPanes.set(`${canonical}::${paneKey}`, {
          workspaceId: canonical,
          ...paneRecord
        })
      } else if (ws.batchActive && ws.batchPanes.has(paneKey)) {
        ws.batchPanes.set(paneKey, paneRecord)
      }
    }
    // Drop panes that vanished (e.g., closed terminal tab) when we got a fresh authoritative list.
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

  function hasAnyActiveWorkspace() {
    for (const ws of workspaces.values()) {
      if (hasActivePanes(ws)) {
        return true
      }
    }
    return false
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
    // Merge any synthetic placeholder created earlier by agents.list (which lacks paneKey).
    const existingMatchedKey = findMatchingPaneKey(ws, payload)
    let prev = ws.panes.get(payload.paneKey)
    if (!prev && existingMatchedKey && existingMatchedKey !== payload.paneKey) {
      prev = ws.panes.get(existingMatchedKey)
      ws.panes.delete(existingMatchedKey)
      if (ws.batchPanes.has(existingMatchedKey)) {
        ws.batchPanes.delete(existingMatchedKey)
      }
      globalBatchPanes.delete(`${workspaceId}::${existingMatchedKey}`)
    }
    const nextState = payload.state
    const mainState = payload.mainAgent?.state ?? null
    const outcome = payload.mainAgent?.outcome ?? null
    const now = typeof payload.receivedAt === 'number' ? payload.receivedAt : nowFn()

    const paneRecord = {
      paneKey: payload.paneKey,
      terminalId: payload.terminalId ?? prev?.terminalId ?? null,
      sessionId: payload.sessionId ?? prev?.sessionId ?? null,
      title: payload.title ?? prev?.title ?? null,
      agent: prev?.agent ?? null,
      state: nextState,
      mainState,
      outcome,
      attentionNotifiedState: prev?.attentionNotifiedState ?? null,
      updatedAt: now
    }
    ws.panes.set(payload.paneKey, paneRecord)

    // Any pane working/monitoring/waiting/blocked keeps the workspace batch open.
    if (ACTIVE_AGENT_STATES.has(nextState)) {
      ws.batchActive = true
      ws.batchPanes.set(payload.paneKey, paneRecord)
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
            workspaceId,
            workspaceName: formatWorkspaceLabel(ws),
            paneKey: payload.paneKey,
            paneTitle: paneRecord.title,
            state: nextState
          }
        }
      } else {
        paneRecord.attentionNotifiedState = null
      }
      return { action: 'cancel-pending', workspaceId }
    }

    // Combined state is 'done' (meaning both main agent AND all child/background work settled).
    paneRecord.attentionNotifiedState = null
    if (ws.batchActive) {
      ws.batchPanes.set(payload.paneKey, paneRecord)
    }
    if (globalBatchActive) {
      globalBatchPanes.set(`${workspaceId}::${payload.paneKey}`, {
        workspaceId,
        ...paneRecord
      })
    }

    if (config.scope === 'global') {
      if (!globalBatchActive) {
        return { action: 'ignore' }
      }
      if (hasAnyActiveWorkspace()) {
        return { action: 'cancel-pending', workspaceId: '__global__' }
      }
      return { action: 'schedule-all-done', workspaceId: '__global__' }
    }

    if (!ws.batchActive) {
      return { action: 'ignore' }
    }
    if (hasActivePanes(ws)) {
      return { action: 'cancel-pending', workspaceId }
    }
    return { action: 'schedule-all-done', workspaceId }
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

  function consumeAllDoneBatch(targetKey, config, optionsForConsume = {}) {
    const isZh = optionsForConsume.isZh === true
    const verifiedBusy = optionsForConsume.verifiedBusy === true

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
      }
      const msg = formatAllDoneMessage({
        scope: 'global',
        workspaceName: null,
        panes,
        workspaceCount: touchedWorkspaces.size,
        isZh
      })
      return {
        targetKey,
        workspaceId: null,
        workspaceName: isZh ? '全部工作区' : 'All workspaces',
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

    const suppressed = config.suppressWhenFocused && isWorkspaceFocused(targetKey)
    const workspaceLabel = formatWorkspaceLabel(ws)
    const msg = formatAllDoneMessage({
      scope: 'workspace',
      workspaceName: workspaceLabel,
      panes,
      workspaceCount: 1,
      isZh
    })
    return {
      targetKey,
      workspaceId: ws.id,
      workspaceName: workspaceLabel,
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
      // Show workspaces that have tracked panes, active batch, or recent completion.
      if (panes.length > 0 || ws.batchActive || ws.lastCompletedAt !== null) {
        let aggregateState = 'idle'
        if (attentionCount > 0) {
          aggregateState = 'attention'
        } else if (workingCount > 0) {
          aggregateState = 'working'
        } else if (pendingSet.has(ws.id) || pendingSet.has('__global__')) {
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
    consumeAllDoneBatch,
    recordHistory,
    clearHistory,
    getSnapshot,
    isWorkspaceFocused,
    getWorkspace: (id) => workspaces.get(aliasToCanonical.get(id) ?? id) ?? null
  }
}
