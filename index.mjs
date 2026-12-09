import { execFile as execFileCallback } from 'node:child_process'
import { promisify } from 'node:util'
import { createDesktopNotifier } from './notifier.mjs'
import { applyRichSummaryToNotification, fetchRichAgentContext } from './summary.mjs'
import {
  ACTIVE_AGENT_STATES,
  ATTENTION_AGENT_STATES,
  OVERLAY_POSITIONS,
  createWorkspaceCompletionTracker,
  formatAttentionMessage,
  isChineseLanguage,
  normalizeConfig,
  parseTabTargetKey
} from './tracker.mjs'

const execFileAsync = promisify(execFileCallback)
const STATUS_BAR_ITEM_ID = 'all-done-pill'
const RECONCILE_INTERVAL_MS = 15_000
const DEFAULT_ATTENTION_DEBOUNCE_MS = 1_800
const MAX_KNOWN_AI_PANES = 500
const GENERIC_AGENT_TITLES = new Set(['agy', 'antigravity', 'codex', 'claude', 'pi', 'grok', 'droid', 'dsh'])

function detectSystemLocaleSync() {
  const envLocale = process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG || ''
  if (envLocale && !/^c(\.|$)|^posix(\.|$)/i.test(envLocale)) {
    return envLocale.split('.')[0].replace('_', '-')
  }
  try {
    return Intl.DateTimeFormat().resolvedOptions().locale || ''
  } catch {
    return ''
  }
}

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
  const fetchRichContextFn = options.fetchRichAgentContext ?? fetchRichAgentContext
  const attentionDebounceMs =
    typeof options.attentionDebounceMs === 'number' && Number.isFinite(options.attentionDebounceMs)
      ? Math.max(0, options.attentionDebounceMs)
      : DEFAULT_ATTENTION_DEBOUNCE_MS
  const probeOnWorking = options.probeOnWorking !== false
  const tracker = createWorkspaceCompletionTracker({ now: options.now })

  let config = normalizeConfig()
  let hostLocale =
    typeof options.hostLocale === 'string'
      ? options.hostLocale
      : options.detectSystemLocale === false
        ? ''
        : detectSystemLocaleSync()
  let hostLocaleExplicit = typeof options.hostLocale === 'string' && options.hostLocale.trim().length > 0
  const pendingTimers = new Map()
  const pendingAttentionTimers = new Map()
  const heldTargetChildren = new Map()
  const childToHeldTargets = new Map()
  const knownAiWorkspaces = new Set()
  const knownAiPanes = new Set()
  const probedPanes = new Set()
  let reconcileTimer = null
  let disposed = false

  async function detectMacOsLocaleIfNeeded() {
    if (hostLocaleExplicit || options.detectSystemLocale === false) {
      return
    }
    if ((options.platform ?? process.platform) !== 'darwin') {
      return
    }
    if (hostLocale.toLowerCase().startsWith('zh')) {
      return
    }
    try {
      const { stdout } = await (options.execFile ?? execFileAsync)(
        '/usr/bin/defaults',
        ['read', '-g', 'AppleLanguages'],
        { timeout: 1_500 }
      )
      const match = /"([A-Za-z0-9_-]+)"/.exec(stdout || '')
      if (match && !hostLocaleExplicit) {
        hostLocale = match[1]
      }
    } catch {
      // Keep sync locale fallback.
    }
  }

  function clearHeldTarget(targetKey) {
    const children = heldTargetChildren.get(targetKey)
    if (!children) {
      return
    }
    for (const childKey of children) {
      const parents = childToHeldTargets.get(childKey)
      if (parents) {
        parents.delete(targetKey)
        if (parents.size === 0) {
          childToHeldTargets.delete(childKey)
        }
      }
    }
    heldTargetChildren.delete(targetKey)
  }

  function holdTargetForChildren(targetKey, childPaneKeys = []) {
    clearHeldTarget(targetKey)
    const keySet = new Set(
      Array.isArray(childPaneKeys)
        ? childPaneKeys.filter((k) => typeof k === 'string' && k.trim().length > 0)
        : []
    )
    heldTargetChildren.set(targetKey, keySet)
    for (const childKey of keySet) {
      let parents = childToHeldTargets.get(childKey)
      if (!parents) {
        parents = new Set()
        childToHeldTargets.set(childKey, parents)
      }
      parents.add(targetKey)
    }
  }

  function isChatSurfaceTarget(target) {
    if (!target || typeof target !== 'object') {
      return false
    }
    if (target.surfaceKind === 'chat') {
      return true
    }
    if (typeof target.paneKey === 'string') {
      return (
        target.paneKey.startsWith('structured-agent-session-') ||
        target.paneKey.startsWith('chat:')
      )
    }
    return false
  }

  async function resolveTerminalIdForFocus(target) {
    if (target.terminalId) {
      return target.terminalId
    }
    // Never look up a terminal tab for a Native Chat session; fuzzy title lookup would jump to an unrelated terminal tab.
    if (isChatSurfaceTarget(target)) {
      return null
    }
    const workspaceId = target.workspaceId
    if (!workspaceId || (!target.sessionId && !target.paneKey)) {
      return null
    }
    if (orca.host?.has?.('agents.list')) {
      try {
        const res = await orca.host.call('agents.list', { workspaceId })
        if (res && Array.isArray(res.agents)) {
          const matched = res.agents.find(
            (a) =>
              a?.terminalId &&
              ((target.sessionId && a.sessionId === target.sessionId) ||
                (target.paneKey && a.paneKey === target.paneKey))
          )
          if (matched?.terminalId) {
            return matched.terminalId
          }
        }
      } catch {
        // Fall back to workspace.open when agents.list is unavailable.
      }
    }
    return null
  }

  async function focusTarget(target) {
    if (!target || typeof target !== 'object') {
      return { focused: false }
    }
    await notifier.activateOrcaApp()
    const resolvedTerminalId = await resolveTerminalIdForFocus(target)
    if (resolvedTerminalId && orca.host?.has?.('terminal.focus')) {
      try {
        const res = await orca.host.call('terminal.focus', { terminalId: resolvedTerminalId })
        if (res?.focused) {
          orca.log?.(`[workspace-all-done-notify] focused via terminal.focus (${resolvedTerminalId})`)
          return { focused: true, via: 'terminal.focus' }
        }
      } catch (err) {
        orca.log?.(
          `[workspace-all-done-notify] terminal.focus failed (${resolvedTerminalId}): ${err?.message ?? String(err)}`
        )
      }
    }
    if (target.workspaceId && orca.host?.has?.('workspace.open')) {
      try {
        const res = await orca.host.call('workspace.open', { workspaceId: target.workspaceId })
        if (res?.opened) {
          orca.log?.(`[workspace-all-done-notify] focused via workspace.open (${target.workspaceId})`)
          return { focused: true, via: 'workspace.open' }
        }
      } catch (err) {
        orca.log?.(
          `[workspace-all-done-notify] workspace.open failed (${target.workspaceId}): ${err?.message ?? String(err)}`
        )
      }
      // Retry with canonical workspace.list id whenever initial workspace.open throws or returns opened=false.
      if (orca.host?.has?.('workspace.list')) {
        try {
          const listed = await orca.host.call('workspace.list')
          const ws = listed?.workspaces?.find(
            (item) =>
              item?.id === target.workspaceId ||
              (target.worktreeId &&
                (item?.id === target.worktreeId ||
                  (item?.path && target.worktreeId.endsWith(`::${item.path}`))))
          )
          if (ws?.id && ws.id !== target.workspaceId) {
            const retry = await orca.host.call('workspace.open', { workspaceId: ws.id })
            if (retry?.opened) {
              orca.log?.(`[workspace-all-done-notify] focused via workspace.open retry (${ws.id})`)
              return { focused: true, via: 'workspace.open' }
            }
          }
        } catch {
          // Ignore retry failures.
        }
      }
    }
    if (typeof notifier.focusViaCli === 'function') {
      const cliResult = await notifier.focusViaCli({
        ...target,
        terminalId: resolvedTerminalId ?? target.terminalId ?? null
      })
      if (cliResult?.focused) {
        orca.log?.(`[workspace-all-done-notify] focused via ${cliResult.via}`)
        return cliResult
      }
    }
    orca.log?.(
      `[workspace-all-done-notify] focusTarget did not match any target (ws=${target.workspaceId ?? 'null'}, term=${resolvedTerminalId ?? 'null'}, surface=${target.surfaceKind ?? 'unknown'})`
    )
    return { focused: false }
  }

  const notifier =
    options.notifier ??
    createDesktopNotifier({
      orca,
      onFocus: focusTarget,
      platform: options.platform,
      terminalNotifierPath: options.terminalNotifierPath,
      swiftcPath: options.swiftcPath,
      overlayManager: options.overlayManager,
      overlayCacheDir: options.overlayCacheDir,
      spawn: options.spawn,
      execFile: options.execFile
    })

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
    if (config.deliveryMode === 'overlay') {
      notifier.prewarmOverlay?.()
    }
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

  function cancelPendingAttention(paneKey) {
    if (!paneKey) {
      return
    }
    const timer = pendingAttentionTimers.get(paneKey)
    if (timer !== undefined) {
      clearTimeoutFn(timer)
      pendingAttentionTimers.delete(paneKey)
    }
  }

  function cancelAllPendingAttention() {
    for (const timer of pendingAttentionTimers.values()) {
      clearTimeoutFn(timer)
    }
    pendingAttentionTimers.clear()
  }

  function addKnownAiPaneKey(key) {
    if (typeof key !== 'string' || key.trim().length === 0) {
      return
    }
    if (knownAiPanes.size >= MAX_KNOWN_AI_PANES) {
      const oldest = knownAiPanes.values().next().value
      if (oldest !== undefined) {
        knownAiPanes.delete(oldest)
      }
    }
    knownAiPanes.add(key.trim())
  }

  function isPaneKnownAi(pane) {
    if (!pane || typeof pane !== 'object') {
      return false
    }
    if (pane.isDispatchedTask === true) {
      return true
    }
    if (pane.paneKey && knownAiPanes.has(pane.paneKey)) {
      return true
    }
    if (pane.sessionId && knownAiPanes.has(`session:${pane.sessionId}`)) {
      return true
    }
    if (pane.terminalId && knownAiPanes.has(`terminal:${pane.terminalId}`)) {
      return true
    }
    return false
  }

  function rememberAiProvenance(panes, workspaceId, rich) {
    if (!rich?.isAiSpawned) {
      return
    }
    if (Array.isArray(panes)) {
      for (const pane of panes) {
        if (!pane || typeof pane !== 'object') {
          continue
        }
        if (pane.paneKey) {
          addKnownAiPaneKey(pane.paneKey)
        }
        if (pane.sessionId) {
          addKnownAiPaneKey(`session:${pane.sessionId}`)
        }
        if (pane.terminalId) {
          addKnownAiPaneKey(`terminal:${pane.terminalId}`)
        }
      }
    }
    if (rich.paneKey) {
      addKnownAiPaneKey(rich.paneKey)
    }
    if (rich.orcaSessionId) {
      addKnownAiPaneKey(`session:${rich.orcaSessionId}`)
    }
    if (rich.terminalId) {
      addKnownAiPaneKey(`terminal:${rich.terminalId}`)
    }
    if (rich.isWorktreeAiOwned === true && workspaceId) {
      knownAiWorkspaces.add(workspaceId)
    }
  }

  function probePaneProvenanceIfNeeded(payload, workspaceId) {
    if (!probeOnWorking || !config.manualOnly || disposed) {
      return
    }
    const paneKey = payload?.paneKey
    if (typeof paneKey !== 'string' || !paneKey || probedPanes.has(paneKey)) {
      return
    }
    if (knownAiPanes.has(paneKey) || (workspaceId && knownAiWorkspaces.has(workspaceId))) {
      return
    }
    if (probedPanes.size >= MAX_KNOWN_AI_PANES) {
      const oldest = probedPanes.values().next().value
      if (oldest !== undefined) {
        probedPanes.delete(oldest)
      }
    }
    probedPanes.add(paneKey)
    const ws = workspaceId ? tracker.getWorkspace(workspaceId) : null
    const livePane = ws?.panes?.get(paneKey) ?? {
      paneKey,
      terminalId: payload.terminalId ?? null,
      sessionId: payload.sessionId ?? null
    }
    void Promise.resolve()
      .then(() =>
        fetchRichContextFn({
          panes: [livePane],
          workspaceId,
          orca
        })
      )
      .then((rich) => {
        if (!disposed && rich) {
          rememberAiProvenance([livePane], workspaceId, rich)
        }
      })
      .catch(() => {})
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

  async function deliverNotification({
    kind,
    workspaceId,
    worktreeId = null,
    workspaceName,
    terminalId = null,
    sessionId = null,
    paneKey = null,
    paneTitle = null,
    surfaceKind = null,
    groupId = null,
    title,
    subtitle,
    body,
    suppressed,
    suppressStatus = 'suppressed-focused'
  }) {
    const focusInfo =
      workspaceId || worktreeId || terminalId
        ? {
            workspaceId: workspaceId ?? null,
            worktreeId: worktreeId ?? null,
            terminalId: terminalId ?? null,
            sessionId: sessionId ?? null,
            paneKey: paneKey ?? null,
            title: paneTitle ?? null,
            surfaceKind: surfaceKind ?? null
          }
        : null
    if (config.paused) {
      tracker.recordHistory({
        kind,
        workspaceId,
        workspaceName,
        terminalId,
        title,
        subtitle,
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
        terminalId,
        title,
        subtitle,
        body,
        status: suppressStatus
      })
      await pushUiState()
      return { delivered: false, reason: suppressStatus }
    }
    try {
      const zh = isZh()
      const result = await notifier.send({
        title,
        subtitle,
        body,
        groupId: groupId ?? workspaceId ?? kind,
        focusTarget: focusInfo,
        deliveryMode: config.deliveryMode,
        overlayPosition: config.overlayPosition,
        overlayScreen: config.overlayScreen,
        overlayDurationSeconds: config.overlayDurationSeconds,
        accent: kind === 'attention' ? 'attention' : 'normal',
        clearAllLabel: zh ? '清空全部' : 'Clear all',
        moreLabelTemplate: zh ? '+{n} 条' : '+{n}'
      })
      tracker.recordHistory({
        kind,
        workspaceId,
        workspaceName,
        terminalId,
        title,
        subtitle,
        body,
        transport: result?.transport ?? 'orca',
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
        terminalId,
        title,
        subtitle,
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
    const peeked = tracker.peekAllDoneBatch(targetKey, config, {
      verifiedBusy: !idleVerified
    })
    if (!peeked) {
      clearHeldTarget(targetKey)
      await pushUiState()
      return
    }
    let rich = null
    if (!config.paused) {
      try {
        rich = await fetchRichContextFn({
          panes: peeked.panes,
          workspaceId: peeked.workspaceId,
          orca
        })
      } catch {
        rich = null
      }
    }
    // Hold parent completion notifications while any orchestrated child/descendant worker is still running.
    if (rich && rich.activeChildCount > 0) {
      const prevHeld = heldTargetChildren.get(targetKey)
      const changed = !prevHeld || prevHeld.size !== rich.activeChildCount
      holdTargetForChildren(targetKey, rich.activeChildPaneKeys)
      if (changed) {
        orca.log?.(
          `[workspace-all-done-notify] holding ${targetKey}: ${rich.activeChildCount} child agent(s) still active`
        )
      }
      await pushUiState()
      return
    }
    clearHeldTarget(targetKey)
    const batch = tracker.consumeAllDoneBatch(targetKey, config, {
      isZh: isZh(),
      verifiedBusy: false
    })
    if (!batch) {
      await pushUiState()
      return
    }
    const allKnownAiLocally =
      Array.isArray(batch.panes) &&
      batch.panes.length > 0 &&
      batch.panes.every((pane) => isPaneKnownAi(pane))
    rememberAiProvenance(batch.panes, batch.workspaceId, rich)
    const suppressedByManualOnly =
      config.manualOnly &&
      (rich?.isAiSpawned === true ||
        allKnownAiLocally ||
        (rich === null && batch.workspaceId && knownAiWorkspaces.has(batch.workspaceId)))
    const content = applyRichSummaryToNotification({
      baseTitle: batch.title,
      baseBody: batch.body,
      scope: config.scope,
      workspaceName: batch.workspaceName,
      tabLabel: batch.tabLabel ?? null,
      paneCount: batch.paneCount,
      rich,
      isZh: isZh()
    })
    const primaryTerminalId =
      rich?.terminalId ?? batch.panes?.find((pane) => pane.terminalId)?.terminalId ?? null
    const primarySessionId =
      rich?.orcaSessionId ?? batch.panes?.find((pane) => pane.sessionId)?.sessionId ?? null
    const primaryPaneKey = rich?.paneKey ?? batch.panes?.[0]?.paneKey ?? null
    await deliverNotification({
      kind: 'all-done',
      workspaceId: batch.workspaceId,
      worktreeId: rich?.worktreeId ?? null,
      workspaceName: batch.workspaceName,
      terminalId: primaryTerminalId,
      sessionId: primarySessionId,
      paneKey: primaryPaneKey,
      paneTitle: rich?.title ?? batch.tabLabel ?? null,
      surfaceKind: rich?.kind ?? (primaryTerminalId ? 'terminal' : null),
      groupId: targetKey,
      title: content.title,
      subtitle: content.subtitle,
      body: content.body,
      suppressed: batch.suppressed || suppressedByManualOnly,
      suppressStatus: batch.suppressed ? 'suppressed-focused' : 'suppressed-ai'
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

  async function flushAttention(effect) {
    if (effect.paneKey) {
      pendingAttentionTimers.delete(effect.paneKey)
    }
    if (disposed) {
      return
    }
    const ws = effect.workspaceId ? tracker.getWorkspace(effect.workspaceId) : null
    const livePane = effect.paneKey ? ws?.panes?.get(effect.paneKey) ?? null : null
    // Drop transient blocked/waiting flickers if the pane already resumed working or finished.
    if (livePane && !ATTENTION_AGENT_STATES.has(livePane.state)) {
      await pushUiState()
      return
    }
    const paneSnapshot = livePane ?? {
      paneKey: effect.paneKey ?? null,
      terminalId: effect.terminalId ?? null,
      sessionId: effect.sessionId ?? null,
      title: effect.paneTitle ?? null,
      isDispatchedTask: false
    }
    let rich = null
    let suppressedByManualOnly = false
    if (config.manualOnly && !config.paused) {
      const knownAiBeforeFetch =
        isPaneKnownAi(paneSnapshot) ||
        Boolean(effect.workspaceId && knownAiWorkspaces.has(effect.workspaceId))
      if (knownAiBeforeFetch) {
        suppressedByManualOnly = true
      } else {
        try {
          rich = await fetchRichContextFn({
            panes: [paneSnapshot],
            workspaceId: effect.workspaceId,
            orca
          })
        } catch {
          rich = null
        }
        rememberAiProvenance([paneSnapshot], effect.workspaceId, rich)
        suppressedByManualOnly =
          rich?.isAiSpawned === true ||
          isPaneKnownAi(paneSnapshot) ||
          (rich === null && Boolean(effect.workspaceId && knownAiWorkspaces.has(effect.workspaceId)))
      }
    }
    const rawPaneTitle = (effect.paneTitle || livePane?.title || '').trim()
    const resolvedPaneTitle =
      rich?.title && (!rawPaneTitle || GENERIC_AGENT_TITLES.has(rawPaneTitle.toLowerCase()))
        ? rich.title
        : rawPaneTitle || rich?.title || null
    const msg = formatAttentionMessage({
      workspaceName: rich?.workspaceContext || effect.workspaceName,
      paneTitle: resolvedPaneTitle,
      state: livePane?.state ?? effect.state,
      isZh: isZh()
    })
    await deliverNotification({
      kind: 'attention',
      workspaceId: effect.workspaceId,
      worktreeId: rich?.worktreeId ?? null,
      workspaceName: rich?.workspaceContext || effect.workspaceName,
      terminalId: rich?.terminalId ?? effect.terminalId ?? null,
      sessionId: rich?.orcaSessionId ?? effect.sessionId ?? null,
      paneKey: effect.paneKey ?? null,
      paneTitle: resolvedPaneTitle,
      surfaceKind: rich?.kind ?? (effect.terminalId ? 'terminal' : null),
      groupId: `${effect.targetKey ?? effect.workspaceId}:attention`,
      title: msg.title,
      body: msg.body,
      suppressed: suppressedByManualOnly,
      suppressStatus: 'suppressed-ai'
    })
  }

  function scheduleAttention(effect) {
    if (effect.paneKey) {
      cancelPendingAttention(effect.paneKey)
    }
    if (attentionDebounceMs <= 0) {
      return flushAttention(effect)
    }
    const timer = setTimeoutFn(() => {
      return flushAttention(effect).catch((error) => {
        orca.log?.(
          `[workspace-all-done-notify] attention flush failed: ${error?.message ?? String(error)}`
        )
      })
    }, attentionDebounceMs)
    if (timer && typeof timer.unref === 'function') {
      timer.unref()
    }
    if (effect.paneKey) {
      pendingAttentionTimers.set(effect.paneKey, timer)
    }
    return Promise.resolve()
  }

  async function handleAgentStatusChanged(payload) {
    if (disposed) {
      return
    }
    const effect = tracker.observeAgentStatus(payload, config)
    const targetKey = effect.targetKey ?? effect.workspaceId
    if (effect.action === 'cancel-pending') {
      cancelPending(targetKey)
      cancelPendingAttention(payload?.paneKey)
      clearHeldTarget(targetKey)
      if (payload?.state === 'working') {
        probePaneProvenanceIfNeeded(payload, effect.workspaceId)
      }
      await pushUiState()
      return
    }
    if (effect.action === 'notify-attention') {
      cancelPending(targetKey)
      cancelPending(effect.workspaceId)
      cancelPending('__global__')
      clearHeldTarget(targetKey)
      await scheduleAttention(effect)
      await pushUiState()
      return
    }
    if (payload?.state === 'done' && typeof payload.paneKey === 'string') {
      cancelPendingAttention(payload.paneKey)
      const waitingParents = childToHeldTargets.get(payload.paneKey)
      if (waitingParents && waitingParents.size > 0) {
        for (const parentTargetKey of [...waitingParents]) {
          scheduleAllDone(parentTargetKey)
        }
      }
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
    const rawId = payload?.workspaceId ?? payload?.worktreeId ?? payload?.workspaceListId ?? null
    const existingWs = rawId ? tracker.getWorkspace(rawId) : null
    if (existingWs) {
      for (const paneKey of existingWs.panes.keys()) {
        cancelPendingAttention(paneKey)
      }
    }
    const removedId = tracker.removeWorkspace(payload)
    if (removedId) {
      cancelPending(removedId)
      clearHeldTarget(removedId)
      for (const key of [...pendingTimers.keys()]) {
        if (key.startsWith(`tabtarget::${removedId}::`)) {
          cancelPending(key)
        }
      }
      for (const key of [...heldTargetChildren.keys()]) {
        if (key.startsWith(`tabtarget::${removedId}::`)) {
          clearHeldTarget(key)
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
    await detectMacOsLocaleIfNeeded()
    await loadConfig()
    await syncCatalogAndAgents()
    return pushUiState()
  }

  async function toggleManualOnly() {
    const nextManualOnly = !config.manualOnly
    config = { ...config, manualOnly: nextManualOnly }
    try {
      await orca.host.call('settings.set', { key: 'manualOnly', value: nextManualOnly })
    } catch {
      // Keep local toggle even if settings persistence fails.
    }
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

  async function toggleDeliveryMode() {
    const nextMode = config.deliveryMode === 'overlay' ? 'auto' : 'overlay'
    config = { ...config, deliveryMode: nextMode }
    if (nextMode === 'overlay') {
      notifier.prewarmOverlay?.()
    }
    try {
      await orca.host.call('settings.set', { key: 'deliveryMode', value: nextMode })
    } catch {
      // Keep local toggle even if settings persistence fails.
    }
    return pushUiState()
  }

  async function cycleOverlayPosition() {
    const currentIndex = OVERLAY_POSITIONS.indexOf(config.overlayPosition)
    const nextPosition =
      OVERLAY_POSITIONS[(currentIndex >= 0 ? currentIndex + 1 : 0) % OVERLAY_POSITIONS.length]
    config = { ...config, overlayPosition: nextPosition }
    try {
      await orca.host.call('settings.set', { key: 'overlayPosition', value: nextPosition })
    } catch {
      // Keep local toggle even if settings persistence fails.
    }
    return pushUiState()
  }

  async function sendTestNotification() {
    const zh = isZh()
    const snapshot = tracker.getSnapshot(config, [...pendingTimers.keys()])
    const sampleWs = snapshot.workspaces.find((ws) => ws.focused) ?? snapshot.workspaces[0] ?? null
    return deliverNotification({
      kind: 'test',
      workspaceId: sampleWs?.id ?? null,
      workspaceName: sampleWs?.name ?? (zh ? '示例工作区' : 'sample-workspace'),
      terminalId: null,
      groupId: 'test',
      title: zh
        ? `测试标签页 · ${sampleWs?.name ?? '示例项目 / main'}`
        : `Test Tab · ${sampleWs?.name ?? 'sample-repo / main'}`,
      subtitle: zh ? '全部 2 个 Agent 已完成' : 'All 2 agents finished',
      body: zh
        ? '已完成测试并修复边界问题（点击此通知可跳转回 Orca 对应工作区/Tab）。'
        : 'Finished checks and fixed edge cases (click this notification to jump back to Orca).',
      suppressed: false
    })
  }

  function startReconcileLoop() {
    if (reconcileTimer !== null) {
      clearIntervalFn(reconcileTimer)
    }
    reconcileTimer = setIntervalFn(() => {
      void syncCatalogAndAgents()
        .then(() => {
          for (const heldKey of [...heldTargetChildren.keys()]) {
            if (!pendingTimers.has(heldKey)) {
              scheduleAllDone(heldKey)
            }
          }
          return pushUiState()
        })
        .catch(() => {})
    }, RECONCILE_INTERVAL_MS)
    if (reconcileTimer && typeof reconcileTimer.unref === 'function') {
      reconcileTimer.unref()
    }
  }

  function setHostLocale(locale) {
    if (typeof locale === 'string' && locale.trim().length > 0) {
      hostLocale = locale.trim()
      hostLocaleExplicit = true
    }
  }

  function clearHistory() {
    tracker.clearHistory()
    return pushUiState()
  }

  function dispose() {
    disposed = true
    cancelAllPending()
    cancelAllPendingAttention()
    heldTargetChildren.clear()
    childToHeldTargets.clear()
    notifier.dispose()
    if (reconcileTimer !== null) {
      clearIntervalFn(reconcileTimer)
      reconcileTimer = null
    }
  }

  return {
    loadConfig,
    refresh,
    toggleManualOnly,
    togglePause,
    toggleDeliveryMode,
    cycleOverlayPosition,
    sendTestNotification,
    focusTarget,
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
      orca.panels.handle('state.toggleManualOnly', () => activeController.toggleManualOnly())
    )
    activeDisposables.push(
      orca.panels.handle('state.togglePause', () => activeController.togglePause())
    )
    activeDisposables.push(
      orca.panels.handle('state.toggleDeliveryMode', () => activeController.toggleDeliveryMode())
    )
    activeDisposables.push(
      orca.panels.handle('state.cycleOverlayPosition', () => activeController.cycleOverlayPosition())
    )
    activeDisposables.push(
      orca.panels.handle('state.testNotify', () => activeController.sendTestNotification())
    )
    activeDisposables.push(
      orca.panels.handle('state.clearHistory', () => activeController.clearHistory())
    )
    activeDisposables.push(
      orca.panels.handle('state.focus', (input) => activeController.focusTarget(input))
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
