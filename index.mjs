import {
  ACTIVE_AGENT_STATES,
  createWorkspaceCompletionTracker,
  formatAttentionMessage,
  isChineseLanguage,
  normalizeConfig,
  parseTabTargetKey
} from './tracker.mjs'

const STATUS_BAR_ITEM_ID = 'all-done-pill'
const RECONCILE_INTERVAL_MS = 15_000

export function formatStatusBarPill(snapshot, isZh) {
  const { config, summary } = snapshot
  if (config.paused) {
    return {
      text: isZh ? '通知: 已暂停' : 'Notify: Paused',
      icon: 'pause',
      tone: 'neutral',
      tooltip: isZh
        ? 'Workspace All-Done Notify 已暂停，点击侧栏面板恢复'
        : 'Workspace All-Done Notify is paused. Open the sidebar panel to resume.'
    }
  }
  if (summary.totalAttention > 0) {
    return {
      text: isZh
        ? `${summary.totalAttention} 待处理`
        : `${summary.totalAttention} needs input`,
      icon: 'warning',
      tone: 'danger',
      tooltip: isZh
        ? `${summary.totalAttention} 个 Agent 正在等待授权或回复`
        : `${summary.totalAttention} agent(s) waiting for approval or input`
    }
  }
  if (summary.totalWorking > 0) {
    const scopeHintZh =
      config.scope === 'tab'
        ? '每个 Tab 下所有 Agent 完成后分别通知'
        : '全部结束后统一通知'
    const scopeHintEn =
      config.scope === 'tab'
        ? 'will notify each tab once all of its agents finish'
        : 'will notify once all finish'
    return {
      text: isZh
        ? `${summary.totalWorking} 运行中`
        : `${summary.totalWorking} running`,
      icon: 'activity',
      tone: 'warning',
      tooltip: isZh
        ? `${summary.activeWorkspaces} 个工作区共 ${summary.totalWorking} 个 Agent 运行中，${scopeHintZh}`
        : `${summary.totalWorking} agent(s) running across ${summary.activeWorkspaces} workspace(s); ${scopeHintEn}`
    }
  }
  if (summary.pendingNotifications > 0) {
    return {
      text: isZh ? '确认完成中…' : 'Settling…',
      icon: 'bell',
      tone: 'accent',
      tooltip: isZh
        ? '所有任务已停下，等待缓冲期结束后发送汇总通知'
        : 'All agents settled; waiting for grace period before sending summary notification'
    }
  }
  return {
    text: isZh ? '聚合通知: 就绪' : 'Notify: Ready',
    icon: 'bell',
    tone: 'neutral',
    tooltip: isZh
      ? '等待工作区所有 Agent 全部完成后统一发送通知（建议在 Orca 设置中关闭原生单条完成通知）'
      : 'Waits until every agent in a workspace finishes before notifying. Disable native Agent Task Complete notifications in Orca Settings to avoid duplicates.'
  }
}

export function createAllDoneNotifyController(orca, options = {}) {
  const setTimeoutFn = options.setTimeout ?? setTimeout
  const clearTimeoutFn = options.clearTimeout ?? clearTimeout
  const setIntervalFn = options.setInterval ?? setInterval
  const clearIntervalFn = options.clearInterval ?? clearInterval
  const tracker = createWorkspaceCompletionTracker({ now: options.now })

  let config = normalizeConfig()
  let hostLocale = typeof options.hostLocale === 'string' ? options.hostLocale : ''
  const pendingTimers = new Map()
  let reconcileTimer = null
  let disposed = false

  function isZh() {
    return isChineseLanguage(config.uiLanguage, hostLocale)
  }

  async function loadConfig() {
    let raw = {}
    try {
      const response = await orca.host.call('settings.get')
      if (response && typeof response.settings === 'object' && response.settings !== null) {
        raw = response.settings
      }
    } catch {
      // Fall back to defaults when settings are unavailable.
    }
    config = normalizeConfig(raw)
    return config
  }

  function cancelPending(targetKey) {
    const timer = pendingTimers.get(targetKey)
    if (timer !== undefined) {
      clearTimeoutFn(timer)
      pendingTimers.delete(targetKey)
    }
  }

  function cancelAllPending() {
    for (const timer of pendingTimers.values()) {
      clearTimeoutFn(timer)
    }
    pendingTimers.clear()
  }

  async function syncCatalogAndAgents(targetWorkspaceId = null) {
    let busyWorkspaceIds = []
    if (orca.host?.has?.('workspace.list')) {
      try {
        const res = await orca.host.call('workspace.list', { includeStatus: true })
        if (res && Array.isArray(res.workspaces)) {
          tracker.syncWorkspaceCatalog(res.workspaces)
          busyWorkspaceIds = res.workspaces
            .filter(
              (ws) =>
                ws &&
                typeof ws.id === 'string' &&
                (ws.status?.state === 'working' || ws.status?.state === 'permission')
            )
            .slice(0, 15)
            .map((ws) => ws.id)
        }
      } catch {
        // Older hosts or unavailable runtime: keep event-tracked state.
      }
    }

    if (orca.host?.has?.('agents.list')) {
      try {
        if (targetWorkspaceId && targetWorkspaceId !== '__global__') {
          const res = await orca.host.call('agents.list', { workspaceId: targetWorkspaceId })
          if (res && Array.isArray(res.agents)) {
            tracker.reconcileWorkspaceAgents(targetWorkspaceId, res.agents)
          }
        } else {
          const syncedIds = new Set()
          const context = await orca.host.call('workspace.readContext').catch(() => null)
          if (context) {
            tracker.setFocusedContext(context)
            const focusedId = context.workspaceListId ?? context.workspaceId ?? context.worktreeId
            const res = focusedId
              ? await orca.host
                  .call('agents.list', { workspaceId: focusedId })
                  .catch(() => orca.host.call('agents.list').catch(() => null))
              : await orca.host.call('agents.list').catch(() => null)
            if (focusedId && res && Array.isArray(res.agents)) {
              tracker.reconcileWorkspaceAgents(focusedId, res.agents)
              syncedIds.add(focusedId)
            }
          }
          for (const wsId of busyWorkspaceIds) {
            if (syncedIds.has(wsId)) {
              continue
            }
            const res = await orca.host
              .call('agents.list', { workspaceId: wsId })
              .catch(() => null)
            if (res && Array.isArray(res.agents)) {
              tracker.reconcileWorkspaceAgents(wsId, res.agents)
              syncedIds.add(wsId)
            }
          }
        }
      } catch {
        // Ignore if host rejects workspaceId on older API (<1.10).
      }
    }
  }

  async function verifyHostIdle(targetKey) {
    const parsedTab = parseTabTargetKey(targetKey)
    if (parsedTab) {
      if (orca.host?.has?.('agents.list')) {
        try {
          const res = await orca.host.call('agents.list', {
            workspaceId: parsedTab.workspaceId
          })
          if (res && Array.isArray(res.agents)) {
            tracker.reconcileWorkspaceAgents(parsedTab.workspaceId, res.agents)
            return !tracker.hasActivePanesInTab(parsedTab.workspaceId, parsedTab.tabGroupId)
          }
        } catch {
          // Fall back to event-tracked tab state on older Host API (<1.10).
        }
      }
      return !tracker.hasActivePanesInTab(parsedTab.workspaceId, parsedTab.tabGroupId)
    }

    if (targetKey === '__global__') {
      if (orca.host?.has?.('workspace.list')) {
        try {
          const res = await orca.host.call('workspace.list', { includeStatus: true })
          if (res && Array.isArray(res.workspaces)) {
            tracker.syncWorkspaceCatalog(res.workspaces)
            const busy = res.workspaces.some(
              (ws) => ws.status?.state === 'working' || ws.status?.state === 'permission'
            )
            return !busy
          }
        } catch {
          // Fall back to local event state.
        }
      }
      return true
    }

    // Prefer per-workspace authoritative agent listing (Host API >= 1.10).
    if (orca.host?.has?.('agents.list')) {
      try {
        const res = await orca.host.call('agents.list', { workspaceId: targetKey })
        if (res && Array.isArray(res.agents)) {
          tracker.reconcileWorkspaceAgents(targetKey, res.agents)
          const stillBusy = res.agents.some((agent) => ACTIVE_AGENT_STATES.has(agent.state))
          if (stillBusy) {
            return false
          }
        }
      } catch {
        // Fall through to workspace.list status check on older Host API.
      }
    }

    if (orca.host?.has?.('workspace.list')) {
      try {
        const res = await orca.host.call('workspace.list', { includeStatus: true })
        if (res && Array.isArray(res.workspaces)) {
          tracker.syncWorkspaceCatalog(res.workspaces)
          const matched = res.workspaces.find((ws) => ws.id === targetKey)
          if (
            matched &&
            (matched.status?.state === 'working' || matched.status?.state === 'permission')
          ) {
            return false
          }
        }
      } catch {
        // Fall back to local event state.
      }
    }

    return true
  }

  async function pushUiState() {
    const snapshot = tracker.getSnapshot(config, [...pendingTimers.keys()])
    if (orca.host?.has?.('statusBar.update')) {
      const pill = formatStatusBarPill(snapshot, isZh())
      await orca.host
        .call('statusBar.update', {
          id: STATUS_BAR_ITEM_ID,
          ...pill
        })
        .catch(() => {})
    }
    try {
      orca.panels?.post('state.updated', snapshot)
    } catch {
      // Ignore if no panel is open.
    }
    return snapshot
  }

  async function deliverNotification({ kind, workspaceId, workspaceName, title, body, suppressed }) {
    if (config.paused) {
      tracker.recordHistory({
        kind,
        workspaceId,
        workspaceName,
        title,
        body,
        status: 'paused'
      })
      await pushUiState()
      return { delivered: false, reason: 'paused' }
    }
    if (suppressed) {
      tracker.recordHistory({
        kind,
        workspaceId,
        workspaceName,
        title,
        body,
        status: 'suppressed-focused'
      })
      await pushUiState()
      return { delivered: false, reason: 'suppressed-focused' }
    }
    try {
      const result = await orca.host.call('notifications.show', { title, body })
      tracker.recordHistory({
        kind,
        workspaceId,
        workspaceName,
        title,
        body,
        status: result?.delivered ? 'delivered' : 'skipped'
      })
      await pushUiState()
      return result ?? { delivered: false }
    } catch (error) {
      orca.log?.(`[workspace-all-done-notify] notification failed: ${error?.message ?? String(error)}`)
      tracker.recordHistory({
        kind,
        workspaceId,
        workspaceName,
        title,
        body,
        status: 'failed'
      })
      await pushUiState()
      return { delivered: false }
    }
  }

  async function flushAllDone(targetKey) {
    pendingTimers.delete(targetKey)
    if (disposed) {
      return
    }
    const idleVerified = await verifyHostIdle(targetKey)
    const batch = tracker.consumeAllDoneBatch(targetKey, config, {
      isZh: isZh(),
      verifiedBusy: !idleVerified
    })
    if (!batch) {
      await pushUiState()
      return
    }
    await deliverNotification({
      kind: 'all-done',
      workspaceId: batch.workspaceId,
      workspaceName: batch.workspaceName,
      title: batch.title,
      body: batch.body,
      suppressed: batch.suppressed
    })
  }

  function scheduleAllDone(targetKey) {
    cancelPending(targetKey)
    const delayMs = config.settleDelaySeconds * 1000
    if (delayMs <= 0) {
      void flushAllDone(targetKey)
      return
    }
    const timer = setTimeoutFn(() => {
      return flushAllDone(targetKey).catch((error) => {
        orca.log?.(
          `[workspace-all-done-notify] flush failed: ${error?.message ?? String(error)}`
        )
      })
    }, delayMs)
    if (timer && typeof timer.unref === 'function') {
      timer.unref()
    }
    pendingTimers.set(targetKey, timer)
  }

  async function handleAgentStatusChanged(payload) {
    if (disposed) {
      return
    }
    const effect = tracker.observeAgentStatus(payload, config)
    const targetKey = effect.targetKey ?? effect.workspaceId
    if (effect.action === 'cancel-pending') {
      cancelPending(targetKey)
      await pushUiState()
      return
    }
    if (effect.action === 'notify-attention') {
      cancelPending(targetKey)
      cancelPending(effect.workspaceId)
      cancelPending('__global__')
      const msg = formatAttentionMessage({
        workspaceName: effect.workspaceName,
        paneTitle: effect.paneTitle,
        state: effect.state,
        isZh: isZh()
      })
      await deliverNotification({
        kind: 'attention',
        workspaceId: effect.workspaceId,
        workspaceName: effect.workspaceName,
        title: msg.title,
        body: msg.body,
        suppressed: false
      })
      return
    }
    if (effect.action === 'schedule-all-done') {
      scheduleAllDone(targetKey)
      await pushUiState()
      return
    }
    await pushUiState()
  }

  async function handleWorkspaceChanged(payload) {
    if (disposed) {
      return
    }
    tracker.setFocusedContext(payload?.context ?? null)
    await pushUiState()
  }

  async function handleWorkspaceRemoved(payload) {
    if (disposed) {
      return
    }
    const removedId = tracker.removeWorkspace(payload)
    if (removedId) {
      cancelPending(removedId)
      for (const key of [...pendingTimers.keys()]) {
        if (key.startsWith(`tabtarget::${removedId}::`)) {
          cancelPending(key)
        }
      }
    }
    await pushUiState()
  }

  async function handleSettingsChanged() {
    await loadConfig()
    await pushUiState()
  }

  async function refresh() {
    await loadConfig()
    await syncCatalogAndAgents()
    return pushUiState()
  }

  async function togglePause() {
    const nextPaused = !config.paused
    config = { ...config, paused: nextPaused }
    try {
      await orca.host.call('settings.set', { key: 'paused', value: nextPaused })
    } catch {
      // Keep local toggle even if settings persistence fails.
    }
    return pushUiState()
  }

  async function sendTestNotification() {
    const zh = isZh()
    return deliverNotification({
      kind: 'test',
      workspaceId: null,
      workspaceName: zh ? '测试' : 'Test',
      title: zh ? '工作区已完成 · 示例工作区' : 'Workspace done · sample-workspace',
      body: zh
        ? '全部 3 个 Agent 已完成（测试通知）'
        : 'All 3 agents finished (test notification)',
      suppressed: false
    })
  }

  function startReconcileLoop() {
    if (reconcileTimer !== null) {
      clearIntervalFn(reconcileTimer)
    }
    reconcileTimer = setIntervalFn(() => {
      void syncCatalogAndAgents().then(() => pushUiState()).catch(() => {})
    }, RECONCILE_INTERVAL_MS)
    if (reconcileTimer && typeof reconcileTimer.unref === 'function') {
      reconcileTimer.unref()
    }
  }

  function setHostLocale(locale) {
    if (typeof locale === 'string' && locale.trim().length > 0) {
      hostLocale = locale.trim()
    }
  }

  function clearHistory() {
    tracker.clearHistory()
    return pushUiState()
  }

  function dispose() {
    disposed = true
    cancelAllPending()
    if (reconcileTimer !== null) {
      clearIntervalFn(reconcileTimer)
      reconcileTimer = null
    }
  }

  return {
    loadConfig,
    refresh,
    togglePause,
    sendTestNotification,
    clearHistory,
    setHostLocale,
    startReconcileLoop,
    handleAgentStatusChanged,
    handleWorkspaceChanged,
    handleWorkspaceRemoved,
    handleSettingsChanged,
    getSnapshot: () => tracker.getSnapshot(config, [...pendingTimers.keys()]),
    dispose
  }
}

let activeController = null
let activeDisposables = []

export default async function activate(orca) {
  activeController = createAllDoneNotifyController(orca)
  activeDisposables = []

  activeDisposables.push(
    orca.events.on('agent.status.changed', (payload) => {
      void activeController?.handleAgentStatusChanged(payload)
    })
  )
  activeDisposables.push(
    orca.events.on('workspace.changed', (payload) => {
      void activeController?.handleWorkspaceChanged(payload)
    })
  )
  activeDisposables.push(
    orca.events.on('workspace.removed', (payload) => {
      void activeController?.handleWorkspaceRemoved(payload)
    })
  )

  activeDisposables.push(
    orca.commands.register('refresh', async () => {
      const snapshot = await activeController.refresh()
      return `Active workspaces: ${snapshot.summary.activeWorkspaces}, running agents: ${snapshot.summary.totalWorking}`
    })
  )
  activeDisposables.push(
    orca.commands.register('togglePause', async () => {
      const snapshot = await activeController.togglePause()
      return snapshot.config.paused ? 'Notifications paused' : 'Notifications resumed'
    })
  )
  activeDisposables.push(
    orca.commands.register('testNotification', async () => {
      const result = await activeController.sendTestNotification()
      return result?.delivered ? 'Test notification sent' : 'Test notification skipped'
    })
  )

  if (orca.panels && typeof orca.panels.handle === 'function') {
    activeDisposables.push(
      orca.panels.handle('state.get', async (input) => {
        if (input && typeof input.locale === 'string') {
          activeController.setHostLocale(input.locale)
        }
        return activeController.getSnapshot()
      })
    )
    activeDisposables.push(
      orca.panels.handle('state.refresh', async (input) => {
        if (input && typeof input.locale === 'string') {
          activeController.setHostLocale(input.locale)
        }
        return activeController.refresh()
      })
    )
    activeDisposables.push(
      orca.panels.handle('state.togglePause', () => activeController.togglePause())
    )
    activeDisposables.push(
      orca.panels.handle('state.testNotify', () => activeController.sendTestNotification())
    )
    activeDisposables.push(
      orca.panels.handle('state.clearHistory', () => activeController.clearHistory())
    )
  }

  if (orca.settings && typeof orca.settings.onDidChange === 'function') {
    activeDisposables.push(
      orca.settings.onDidChange(() => {
        void activeController?.handleSettingsChanged()
      })
    )
  }

  await activeController.refresh()
  activeController.startReconcileLoop()
  orca.log?.('[workspace-all-done-notify] ready')
}

export function deactivate() {
  for (const disposable of activeDisposables) {
    try {
      disposable?.dispose?.()
    } catch {
      // Ignore cleanup errors.
    }
  }
  activeDisposables = []
  activeController?.dispose()
  activeController = null
}
