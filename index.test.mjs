import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import assert from 'node:assert/strict'
import { createAllDoneNotifyController } from './index.mjs'
import {
  buildCliFocusFallbackCommand,
  createDesktopNotifier,
  sanitizeTerminalNotifierText
} from './notifier.mjs'
import { createMacOverlayManager, normalizeOverlayPosition, normalizeOverlayScreen } from './overlay.mjs'
import {
  applyRichSummaryToNotification,
  cleanSummaryText,
  fetchRichAgentContext
} from './summary.mjs'
import { normalizeConfig } from './tracker.mjs'

function createFakeOrca(options = {}) {
  const settings = {
    uiLanguage: 'en',
    scope: 'workspace',
    settleDelaySeconds: 2,
    notifyOnAttention: true,
    suppressWhenFocused: true,
    deliveryMode: 'orca',
    paused: false,
    ...(options.settings ?? {})
  }
  const notifications = []
  const statusUpdates = []
  const panelPosts = []
  const focusCalls = []
  let workspaces = options.workspaces ?? [
    { id: 'ws-alpha', name: 'feature/auth', branch: 'feature/auth', status: { state: 'active' } },
    { id: 'ws-beta', name: 'fix/billing', branch: 'fix/billing', status: { state: 'active' } }
  ]
  const agentsByWorkspace = new Map(Object.entries(options.agentsByWorkspace ?? {}))
  const supportedMethods = new Set(
    options.supportedMethods ?? [
      'settings.get',
      'settings.set',
      'notifications.show',
      'statusBar.update',
      'workspace.list',
      'workspace.readContext',
      'workspace.open',
      'terminal.focus',
      'terminal.read',
      'agents.list'
    ]
  )

  return {
    notifications,
    statusUpdates,
    panelPosts,
    focusCalls,
    settings,
    setWorkspaces(next) {
      workspaces = next
    },
    setAgents(workspaceId, list) {
      agentsByWorkspace.set(workspaceId, list)
    },
    orca: {
      log() {},
      panels: {
        post(event, payload) {
          panelPosts.push({ event, payload })
        }
      },
      host: {
        has(name) {
          return supportedMethods.has(name)
        },
        async call(name, params) {
          if (name === 'settings.get') {
            return { settings: { ...settings } }
          }
          if (name === 'settings.set') {
            settings[params.key] = params.value
            return { ok: true }
          }
          if (name === 'notifications.show') {
            notifications.push(params)
            return { delivered: true }
          }
          if (name === 'statusBar.update') {
            statusUpdates.push(params)
            return { ok: true }
          }
          if (name === 'workspace.list') {
            return { workspaces }
          }
          if (name === 'workspace.readContext') {
            return options.focusedContext ?? null
          }
          if (name === 'agents.list') {
            const wsId =
              params?.workspaceId ??
              options.focusedContext?.workspaceListId ??
              options.focusedContext?.workspaceId
            return { agents: wsId ? (agentsByWorkspace.get(wsId) ?? []) : [] }
          }
          if (name === 'terminal.focus') {
            focusCalls.push({ method: 'terminal.focus', params })
            return { focused: true }
          }
          if (name === 'workspace.open') {
            focusCalls.push({ method: 'workspace.open', params })
            return { opened: true }
          }
          if (name === 'terminal.read') {
            return { lines: options.terminalLines ?? [], truncated: false }
          }
          throw new Error(`Unexpected host call: ${name}`)
        }
      }
    }
  }
}

function createManualTimers() {
  let nextId = 1
  const timers = new Map()
  return {
    setTimeout(fn, ms) {
      const id = nextId++
      timers.set(id, { fn, ms })
      return id
    },
    clearTimeout(id) {
      timers.delete(id)
    },
    async flushAll() {
      const entries = [...timers.entries()]
      timers.clear()
      for (const [, entry] of entries) {
        await entry.fn()
      }
    },
    get size() {
      return timers.size
    }
  }
}

test('waits until all agents in the same workspace finish before sending one batched notification', async () => {
  const timers = createManualTimers()
  const harness = createFakeOrca({
    agentsByWorkspace: {
      'ws-alpha': [
        { terminalId: 't1', paneKey: 'pane-1', title: 'Claude', state: 'working' },
        { terminalId: 't2', paneKey: 'pane-2', title: 'Codex', state: 'working' }
      ]
    }
  })
  const controller = createAllDoneNotifyController(harness.orca, {
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    terminalNotifierPath: null,
    fetchRichAgentContext: async () => null
  })
  await controller.refresh()

  await controller.handleAgentStatusChanged({
    workspaceId: 'raw-alpha',
    workspaceListId: 'ws-alpha',
    paneKey: 'pane-1',
    title: 'Claude',
    state: 'working',
    receivedAt: 1000
  })
  await controller.handleAgentStatusChanged({
    workspaceId: 'raw-alpha',
    workspaceListId: 'ws-alpha',
    paneKey: 'pane-2',
    title: 'Codex',
    state: 'working',
    receivedAt: 1005
  })

  // First agent finishes while second is still working -> must NOT schedule or notify.
  harness.setAgents('ws-alpha', [
    { terminalId: 't1', paneKey: 'pane-1', title: 'Claude', state: 'done' },
    { terminalId: 't2', paneKey: 'pane-2', title: 'Codex', state: 'working' }
  ])
  await controller.handleAgentStatusChanged({
    workspaceId: 'raw-alpha',
    workspaceListId: 'ws-alpha',
    paneKey: 'pane-1',
    title: 'Claude',
    state: 'done',
    mainAgent: { state: 'done', outcome: 'success', stateStartedAt: 2000 },
    receivedAt: 2000
  })
  assert.equal(timers.size, 0)
  assert.equal(harness.notifications.length, 0)

  // Second agent finishes -> schedules grace timer, then sends 1 batched notification.
  harness.setAgents('ws-alpha', [
    { terminalId: 't1', paneKey: 'pane-1', title: 'Claude', state: 'done' },
    { terminalId: 't2', paneKey: 'pane-2', title: 'Codex', state: 'done' }
  ])
  await controller.handleAgentStatusChanged({
    workspaceId: 'raw-alpha',
    workspaceListId: 'ws-alpha',
    paneKey: 'pane-2',
    title: 'Codex',
    state: 'done',
    mainAgent: { state: 'done', outcome: 'failure', stateStartedAt: 3000 },
    receivedAt: 3000
  })
  assert.equal(timers.size, 1)
  assert.equal(harness.notifications.length, 0)

  await timers.flushAll()
  assert.equal(harness.notifications.length, 1)
  assert.equal(harness.notifications[0].title, 'Workspace done · feature/auth')
  assert.match(harness.notifications[0].body, /All 2 agents finished/)
  assert.match(harness.notifications[0].body, /1 failed/)

  controller.dispose()
})

test('does not notify while mainAgent is done but combined state is still working (active subagents)', async () => {
  const timers = createManualTimers()
  const harness = createFakeOrca()
  const controller = createAllDoneNotifyController(harness.orca, {
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    terminalNotifierPath: null,
    fetchRichAgentContext: async () => null
  })
  await controller.refresh()

  await controller.handleAgentStatusChanged({
    workspaceId: 'ws-alpha',
    workspaceListId: 'ws-alpha',
    paneKey: 'pane-1',
    state: 'working',
    mainAgent: { state: 'done', outcome: 'success', stateStartedAt: 1000 },
    receivedAt: 1000
  })
  assert.equal(timers.size, 0)
  assert.equal(harness.notifications.length, 0)

  // Once subagents also settle, combined state becomes 'done'.
  await controller.handleAgentStatusChanged({
    workspaceId: 'ws-alpha',
    workspaceListId: 'ws-alpha',
    paneKey: 'pane-1',
    state: 'done',
    mainAgent: { state: 'done', outcome: 'success', stateStartedAt: 2000 },
    receivedAt: 2000
  })
  assert.equal(timers.size, 1)
  await timers.flushAll()
  assert.equal(harness.notifications.length, 1)

  controller.dispose()
})

test('cancels pending all-done notification if a follow-up turn starts during the settle grace window', async () => {
  const timers = createManualTimers()
  const harness = createFakeOrca()
  const controller = createAllDoneNotifyController(harness.orca, {
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    terminalNotifierPath: null,
    fetchRichAgentContext: async () => null
  })
  await controller.refresh()

  await controller.handleAgentStatusChanged({
    workspaceId: 'ws-alpha',
    workspaceListId: 'ws-alpha',
    paneKey: 'pane-1',
    state: 'working',
    receivedAt: 1000
  })
  await controller.handleAgentStatusChanged({
    workspaceId: 'ws-alpha',
    workspaceListId: 'ws-alpha',
    paneKey: 'pane-1',
    state: 'done',
    receivedAt: 2000
  })
  assert.equal(timers.size, 1)

  // Follow-up turn starts before timer fires -> pending notification is cancelled.
  await controller.handleAgentStatusChanged({
    workspaceId: 'ws-alpha',
    workspaceListId: 'ws-alpha',
    paneKey: 'pane-1',
    state: 'working',
    receivedAt: 2500
  })
  assert.equal(timers.size, 0)
  await timers.flushAll()
  assert.equal(harness.notifications.length, 0)

  controller.dispose()
})

test('alerts on blocked/waiting after debounce without firing all-done prematurely', async () => {
  const timers = createManualTimers()
  const harness = createFakeOrca()
  const controller = createAllDoneNotifyController(harness.orca, {
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    terminalNotifierPath: null,
    fetchRichAgentContext: async () => null
  })
  await controller.refresh()

  await controller.handleAgentStatusChanged({
    workspaceId: 'ws-alpha',
    workspaceListId: 'ws-alpha',
    paneKey: 'pane-1',
    title: 'Claude Code',
    state: 'working',
    receivedAt: 1000
  })
  await controller.handleAgentStatusChanged({
    workspaceId: 'ws-alpha',
    workspaceListId: 'ws-alpha',
    paneKey: 'pane-1',
    title: 'Claude Code',
    state: 'blocked',
    receivedAt: 1500
  })

  // Debounced briefly so transient startup flickers do not spam.
  assert.equal(harness.notifications.length, 0)
  assert.equal(timers.size, 1)
  await timers.flushAll()

  assert.equal(harness.notifications.length, 1)
  assert.match(harness.notifications[0].title, /Claude Code · Needs input/)
  assert.match(harness.notifications[0].body, /feature\/auth/)
  assert.equal(timers.size, 0)

  // Duplicate blocked ping for the same pane does not spam.
  await controller.handleAgentStatusChanged({
    workspaceId: 'ws-alpha',
    workspaceListId: 'ws-alpha',
    paneKey: 'pane-1',
    title: 'Claude Code',
    state: 'blocked',
    receivedAt: 1600
  })
  await timers.flushAll()
  assert.equal(harness.notifications.length, 1)

  controller.dispose()
})

test('re-checks authoritative agents.list before notifying and holds back if another pane is still working', async () => {
  const timers = createManualTimers()
  const harness = createFakeOrca({
    agentsByWorkspace: {
      'ws-alpha': [
        { terminalId: 't1', paneKey: 'pane-1', title: 'Claude', state: 'done' },
        { terminalId: 't-hidden', paneKey: 'pane-hidden', title: 'Pre-existing agent', state: 'working' }
      ]
    }
  })
  const controller = createAllDoneNotifyController(harness.orca, {
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    terminalNotifierPath: null,
    fetchRichAgentContext: async () => null
  })
  await controller.refresh()

  await controller.handleAgentStatusChanged({
    workspaceId: 'ws-alpha',
    workspaceListId: 'ws-alpha',
    paneKey: 'pane-1',
    state: 'working',
    receivedAt: 1000
  })
  await controller.handleAgentStatusChanged({
    workspaceId: 'ws-alpha',
    workspaceListId: 'ws-alpha',
    paneKey: 'pane-1',
    state: 'done',
    receivedAt: 2000
  })

  await timers.flushAll()
  // Held back because authoritative agents.list reported pane-hidden still working.
  assert.equal(harness.notifications.length, 0)

  controller.dispose()
})

test('global scope waits across multiple workspaces before sending one notification', async () => {
  const timers = createManualTimers()
  const harness = createFakeOrca({
    settings: { scope: 'global', suppressWhenFocused: false }
  })
  const controller = createAllDoneNotifyController(harness.orca, {
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    terminalNotifierPath: null,
    fetchRichAgentContext: async () => null
  })
  await controller.refresh()

  await controller.handleAgentStatusChanged({
    workspaceId: 'ws-alpha',
    workspaceListId: 'ws-alpha',
    paneKey: 'pane-a',
    state: 'working',
    receivedAt: 1000
  })
  await controller.handleAgentStatusChanged({
    workspaceId: 'ws-beta',
    workspaceListId: 'ws-beta',
    paneKey: 'pane-b',
    state: 'working',
    receivedAt: 1100
  })

  await controller.handleAgentStatusChanged({
    workspaceId: 'ws-alpha',
    workspaceListId: 'ws-alpha',
    paneKey: 'pane-a',
    state: 'done',
    receivedAt: 2000
  })
  assert.equal(timers.size, 0)

  await controller.handleAgentStatusChanged({
    workspaceId: 'ws-beta',
    workspaceListId: 'ws-beta',
    paneKey: 'pane-b',
    state: 'done',
    receivedAt: 3000
  })
  assert.equal(timers.size, 1)
  await timers.flushAll()

  assert.equal(harness.notifications.length, 1)
  assert.equal(harness.notifications[0].title, 'All Orca workspaces done')
  assert.match(harness.notifications[0].body, /across 2 workspaces/)

  controller.dispose()
})

test('suppresses workspace completion notification when focused and suppressWhenFocused is enabled', async () => {
  const timers = createManualTimers()
  const harness = createFakeOrca({
    settings: { suppressWhenFocused: true }
  })
  const controller = createAllDoneNotifyController(harness.orca, {
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    terminalNotifierPath: null,
    fetchRichAgentContext: async () => null
  })
  await controller.refresh()
  await controller.handleWorkspaceChanged({
    context: { workspaceId: 'raw-alpha', workspaceListId: 'ws-alpha', displayName: 'feature/auth' }
  })

  await controller.handleAgentStatusChanged({
    workspaceId: 'raw-alpha',
    workspaceListId: 'ws-alpha',
    paneKey: 'pane-1',
    state: 'working',
    receivedAt: 1000
  })
  await controller.handleAgentStatusChanged({
    workspaceId: 'raw-alpha',
    workspaceListId: 'ws-alpha',
    paneKey: 'pane-1',
    state: 'done',
    receivedAt: 2000
  })
  await timers.flushAll()

  assert.equal(harness.notifications.length, 0)
  const snapshot = controller.getSnapshot()
  assert.equal(snapshot.history[0]?.status, 'suppressed-focused')

  controller.dispose()
})

test('supports Chinese localization and pause toggle', async () => {
  const timers = createManualTimers()
  const harness = createFakeOrca({
    settings: { uiLanguage: 'zh-CN', suppressWhenFocused: false }
  })
  const controller = createAllDoneNotifyController(harness.orca, {
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    terminalNotifierPath: null,
    fetchRichAgentContext: async () => null
  })
  await controller.refresh()

  await controller.togglePause()
  await controller.handleAgentStatusChanged({
    workspaceId: 'ws-alpha',
    workspaceListId: 'ws-alpha',
    paneKey: 'pane-1',
    state: 'working',
    receivedAt: 1000
  })
  await controller.handleAgentStatusChanged({
    workspaceId: 'ws-alpha',
    workspaceListId: 'ws-alpha',
    paneKey: 'pane-1',
    state: 'done',
    receivedAt: 2000
  })
  await timers.flushAll()
  assert.equal(harness.notifications.length, 0)

  await controller.togglePause()
  await controller.handleAgentStatusChanged({
    workspaceId: 'ws-alpha',
    workspaceListId: 'ws-alpha',
    paneKey: 'pane-1',
    state: 'working',
    receivedAt: 3000
  })
  await controller.handleAgentStatusChanged({
    workspaceId: 'ws-alpha',
    workspaceListId: 'ws-alpha',
    paneKey: 'pane-1',
    state: 'done',
    receivedAt: 4000
  })
  await timers.flushAll()
  assert.equal(harness.notifications.length, 1)
  assert.match(harness.notifications[0].title, /工作区已完成/)

  controller.dispose()
})

test('merges synthetic terminalId entries from agents.list with real paneKey events', async () => {
  const timers = createManualTimers()
  const harness = createFakeOrca({
    focusedContext: { workspaceId: 'ws-alpha', workspaceListId: 'ws-alpha', displayName: 'feature/auth' },
    settings: { suppressWhenFocused: false },
    agentsByWorkspace: {
      'ws-alpha': [
        // Real Orca agents.list omits paneKey and only returns terminalId/sessionId.
        { terminalId: 'term-99', title: 'Claude', agent: 'claude', state: 'working', stateStartedAt: 900 }
      ]
    }
  })
  const controller = createAllDoneNotifyController(harness.orca, {
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    terminalNotifierPath: null,
    fetchRichAgentContext: async () => null
  })
  await controller.refresh()

  harness.setAgents('ws-alpha', [
    { terminalId: 'term-99', title: 'Claude', agent: 'claude', state: 'done', stateStartedAt: 2000 }
  ])
  await controller.handleAgentStatusChanged({
    workspaceId: 'ws-alpha',
    workspaceListId: 'ws-alpha',
    paneKey: 'tab-1:leaf-1',
    terminalId: 'term-99',
    title: 'Claude',
    state: 'done',
    receivedAt: 2000
  })

  assert.equal(timers.size, 1)
  await timers.flushAll()
  assert.equal(harness.notifications.length, 1)
  const snapshot = controller.getSnapshot()
  const ws = snapshot.workspaces.find((w) => w.id === 'ws-alpha')
  assert.equal(ws.panes.length, 1)
  assert.equal(ws.panes[0].paneKey, 'tab-1:leaf-1')

  controller.dispose()
})

test('hydrates non-focused busy workspaces with project/name labels on startup refresh', async () => {
  const timers = createManualTimers()
  const harness = createFakeOrca({
    workspaces: [
      { id: 'ws-a', name: 'main', project: 'alpha-repo', status: { state: 'working' } },
      { id: 'ws-b', name: 'main', project: 'beta-repo', status: { state: 'active' } }
    ],
    agentsByWorkspace: {
      'ws-a': [
        { terminalId: 't-a1', title: 'Codex', agent: 'codex', state: 'working', stateStartedAt: 500 }
      ]
    },
    settings: { suppressWhenFocused: false }
  })
  const controller = createAllDoneNotifyController(harness.orca, {
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    terminalNotifierPath: null,
    fetchRichAgentContext: async () => null
  })
  const snapshot = await controller.refresh()
  const wsA = snapshot.workspaces.find((w) => w.id === 'ws-a')
  assert.equal(wsA?.name, 'alpha-repo / main')
  assert.equal(wsA?.workingCount, 1)

  harness.setAgents('ws-a', [
    { terminalId: 't-a1', title: 'Codex', agent: 'codex', state: 'done', stateStartedAt: 1500 }
  ])
  harness.setWorkspaces([
    { id: 'ws-a', name: 'main', project: 'alpha-repo', status: { state: 'done' } },
    { id: 'ws-b', name: 'main', project: 'beta-repo', status: { state: 'active' } }
  ])
  await controller.handleAgentStatusChanged({
    workspaceId: 'ws-a',
    workspaceListId: 'ws-a',
    paneKey: 'tab-a:leaf-1',
    terminalId: 't-a1',
    title: 'Codex',
    state: 'done',
    receivedAt: 1500
  })
  await timers.flushAll()
  assert.equal(harness.notifications.length, 1)
  assert.equal(harness.notifications[0].title, 'Workspace done · alpha-repo / main')

  controller.dispose()
})

test('default tab scope notifies Tab A immediately even while Tab B in the same workspace is still working', async () => {
  const timers = createManualTimers()
  const harness = createFakeOrca({
    settings: { scope: undefined, suppressWhenFocused: false },
    agentsByWorkspace: {
      'ws-alpha': [
        { terminalId: 't1', paneKey: 'tab-1:11111111-1111-4111-8111-111111111111', title: 'Claude', state: 'working' },
        { terminalId: 't2', paneKey: 'tab-2:22222222-2222-4222-8222-222222222222', title: 'Codex', state: 'working' }
      ]
    }
  })
  const controller = createAllDoneNotifyController(harness.orca, {
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    terminalNotifierPath: null,
    fetchRichAgentContext: async () => null
  })
  await controller.refresh()

  await controller.handleAgentStatusChanged({
    workspaceId: 'ws-alpha',
    workspaceListId: 'ws-alpha',
    paneKey: 'tab-1:11111111-1111-4111-8111-111111111111',
    terminalId: 't1',
    title: 'Claude',
    state: 'working',
    receivedAt: 1000
  })
  await controller.handleAgentStatusChanged({
    workspaceId: 'ws-alpha',
    workspaceListId: 'ws-alpha',
    paneKey: 'tab-2:22222222-2222-4222-8222-222222222222',
    terminalId: 't2',
    title: 'Codex',
    state: 'working',
    receivedAt: 1005
  })

  // Tab 1 finishes while Tab 2 is still working -> Tab 1 MUST notify on its own.
  harness.setAgents('ws-alpha', [
    { terminalId: 't1', paneKey: 'tab-1:11111111-1111-4111-8111-111111111111', title: 'Claude', state: 'done' },
    { terminalId: 't2', paneKey: 'tab-2:22222222-2222-4222-8222-222222222222', title: 'Codex', state: 'working' }
  ])
  await controller.handleAgentStatusChanged({
    workspaceId: 'ws-alpha',
    workspaceListId: 'ws-alpha',
    paneKey: 'tab-1:11111111-1111-4111-8111-111111111111',
    terminalId: 't1',
    title: 'Claude',
    state: 'done',
    receivedAt: 2000
  })

  assert.equal(timers.size, 1)
  await timers.flushAll()
  assert.equal(harness.notifications.length, 1)
  assert.equal(harness.notifications[0].title, 'Claude · feature/auth')

  controller.dispose()
})

test('tab scope waits for all split panes and subagents inside the same tab before notifying', async () => {
  const timers = createManualTimers()
  const harness = createFakeOrca({
    settings: { scope: 'tab', suppressWhenFocused: false },
    agentsByWorkspace: {
      'ws-alpha': [
        { terminalId: 't1', paneKey: 'tab-split:11111111-1111-4111-8111-111111111111', title: 'Lead', state: 'working' },
        { terminalId: 't2', paneKey: 'tab-split:22222222-2222-4222-8222-222222222222', title: 'Worker', state: 'working' }
      ]
    }
  })
  const controller = createAllDoneNotifyController(harness.orca, {
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    terminalNotifierPath: null,
    fetchRichAgentContext: async () => null
  })
  await controller.refresh()

  await controller.handleAgentStatusChanged({
    workspaceId: 'ws-alpha',
    workspaceListId: 'ws-alpha',
    paneKey: 'tab-split:11111111-1111-4111-8111-111111111111',
    terminalId: 't1',
    title: 'Lead',
    state: 'working',
    receivedAt: 1000
  })
  await controller.handleAgentStatusChanged({
    workspaceId: 'ws-alpha',
    workspaceListId: 'ws-alpha',
    paneKey: 'tab-split:22222222-2222-4222-8222-222222222222',
    terminalId: 't2',
    title: 'Worker',
    state: 'working',
    receivedAt: 1005
  })

  // First pane in tab-split finishes -> must hold while sibling pane in same tab works.
  harness.setAgents('ws-alpha', [
    { terminalId: 't1', paneKey: 'tab-split:11111111-1111-4111-8111-111111111111', title: 'Lead', state: 'done' },
    { terminalId: 't2', paneKey: 'tab-split:22222222-2222-4222-8222-222222222222', title: 'Worker', state: 'working' }
  ])
  await controller.handleAgentStatusChanged({
    workspaceId: 'ws-alpha',
    workspaceListId: 'ws-alpha',
    paneKey: 'tab-split:11111111-1111-4111-8111-111111111111',
    terminalId: 't1',
    title: 'Lead',
    state: 'done',
    receivedAt: 2000
  })
  assert.equal(timers.size, 0)
  assert.equal(harness.notifications.length, 0)

  // Second pane in tab-split finishes (main done, subagents still running -> combined state working).
  await controller.handleAgentStatusChanged({
    workspaceId: 'ws-alpha',
    workspaceListId: 'ws-alpha',
    paneKey: 'tab-split:22222222-2222-4222-8222-222222222222',
    terminalId: 't2',
    title: 'Worker',
    state: 'working',
    mainAgent: { state: 'done', outcome: 'success', stateStartedAt: 2500 },
    receivedAt: 2500
  })
  assert.equal(timers.size, 0)

  // Subagents settle -> combined state becomes done -> one batched tab notification fires.
  harness.setAgents('ws-alpha', [
    { terminalId: 't1', paneKey: 'tab-split:11111111-1111-4111-8111-111111111111', title: 'Lead', state: 'done' },
    { terminalId: 't2', paneKey: 'tab-split:22222222-2222-4222-8222-222222222222', title: 'Worker', state: 'done' }
  ])
  await controller.handleAgentStatusChanged({
    workspaceId: 'ws-alpha',
    workspaceListId: 'ws-alpha',
    paneKey: 'tab-split:22222222-2222-4222-8222-222222222222',
    terminalId: 't2',
    title: 'Worker',
    state: 'done',
    mainAgent: { state: 'done', outcome: 'success', stateStartedAt: 3000 },
    receivedAt: 3000
  })
  assert.equal(timers.size, 1)
  await timers.flushAll()

  assert.equal(harness.notifications.length, 1)
  assert.match(harness.notifications[0].title, /^Lead \+1 · feature\/auth/)
  assert.match(harness.notifications[0].body, /All 2 agents in this tab finished/)

  controller.dispose()
})

test('extracts clean Orca-style summary from lastAssistantMessage and falls back to terminal.read', async () => {
  assert.equal(
    cleanSummaryText('**All 5 checks passed**\n`pnpm tc` ok | [PR](https://example.com)'),
    'All 5 checks passed\npnpm tc ok PR'
  )

  const richFromList = await fetchRichAgentContext({
    panes: [
      {
        paneKey: 'structured-agent-session-abc:leaf1',
        sessionId: 'abc',
        agent: 'antigravity'
      }
    ],
    orca: { host: { has: () => false } },
    orcaCliPath: 'orca',
    execFile: async () => ({
      stdout: JSON.stringify({
        ok: true,
        result: {
          agents: [
            {
              orcaSessionId: 'abc',
              kind: 'chat',
              agent: 'antigravity',
              repo: 'demo-app',
              workspace: 'main',
              paneKey: 'structured-agent-session-abc:leaf1',
              title: 'Optimize prompt tokens',
              lastAssistantMessage: '**Done!** Cut prompt tokens by 40% across all runs.',
              updatedAt: 5000
            }
          ]
        }
      })
    })
  })
  assert.equal(richFromList.summary, 'Done! Cut prompt tokens by 40% across all runs.')
  assert.equal(richFromList.workspaceContext, 'demo-app / main')

  const formatted = applyRichSummaryToNotification({
    baseTitle: 'Tab done',
    baseBody: 'fallback',
    scope: 'tab',
    workspaceName: 'main',
    tabLabel: 'Optimize prompt tokens',
    paneCount: 1,
    rich: richFromList,
    isZh: false
  })
  assert.equal(formatted.title, 'Optimize prompt tokens · demo-app / main')
  assert.equal(formatted.subtitle, 'Antigravity finished')
  assert.equal(formatted.body, 'Done! Cut prompt tokens by 40% across all runs.')

  const richFromTerminal = await fetchRichAgentContext({
    panes: [{ paneKey: 'tab-9:leaf9', terminalId: 'term-9', agent: 'claude' }],
    orca: {
      host: {
        has: (m) => m === 'terminal.read',
        call: async () => ({ lines: ['$ ', 'Build succeeded in 1.2s', 'All 12 tests passed'] })
      }
    },
    orcaCliPath: 'orca',
    execFile: async () => {
      throw new Error('cli offline')
    }
  })
  assert.equal(richFromTerminal.summary, 'Build succeeded in 1.2s\nAll 12 tests passed')
})

test('clickable macOS notifier invokes local callback to focus exact terminal tab or workspace', async () => {
  const execCalls = []
  const focused = []
  const notifier = createDesktopNotifier({
    platform: 'darwin',
    terminalNotifierPath: '/opt/homebrew/bin/terminal-notifier',
    execFile: async (cmd, args) => {
      execCalls.push({ cmd, args })
      return { stdout: '', stderr: '' }
    },
    onFocus: async (target) => {
      focused.push(target)
    }
  })

  try {
    const res = await notifier.send({
      title: 'repo / main · Claude',
      subtitle: 'Claude Code finished',
      body: 'Fixed the race condition and added regression tests.',
      groupId: 'tab-1',
      focusTarget: { workspaceId: 'ws-alpha', terminalId: 'term-42' },
      deliveryMode: 'auto'
    })
    assert.equal(res.delivered, true)
    assert.equal(res.transport, 'terminal-notifier')
    assert.equal(execCalls.length, 1)

    const executeIdx = execCalls[0].args.indexOf('-execute')
    assert.ok(executeIdx >= 0)
    const executeCmd = execCalls[0].args[executeIdx + 1]
    assert.ok(
      !/^[(\[{<-]/.test(executeCmd),
      `-execute must not start with NSUserDefaults plist delimiter: ${executeCmd}`
    )
    assert.ok(execCalls[0].args.includes('-activate'))
    assert.equal(sanitizeTerminalNotifierText('(hello)'), '\\(hello)')
    assert.equal(sanitizeTerminalNotifierText('hello'), 'hello')
    const urlMatch = executeCmd.match(/http:\/\/127\.0\.0\.1:\d+\/focus\/[a-f0-9]+/)
    assert.ok(urlMatch, `Expected callback URL in -execute: ${executeCmd}`)

    const response = await fetch(urlMatch[0], { method: 'POST' })
    assert.equal(response.status, 200)
    // Allow microtask to flush onFocus handler.
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.deepEqual(focused.map((t) => ({ workspaceId: t.workspaceId, terminalId: t.terminalId })), [
      { workspaceId: 'ws-alpha', terminalId: 'term-42' }
    ])
  } finally {
    notifier.dispose()
  }
})

test('controller attaches rich assistant summary and routes focusTarget to terminal.focus / workspace.open', async () => {
  const timers = createManualTimers()
  const sent = []
  const harness = createFakeOrca({
    settings: { scope: 'tab', suppressWhenFocused: false },
    agentsByWorkspace: {
      'ws-alpha': [
        { terminalId: 'term-7', paneKey: 'tab-7:11111111-1111-4111-8111-111111111111', title: 'Claude', state: 'working' }
      ]
    }
  })
  const controller = createAllDoneNotifyController(harness.orca, {
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    fetchRichAgentContext: async () => ({
      summary: 'Refactored auth middleware and verified 14 tests.',
      title: 'Auth refactor',
      agent: 'claude',
      kind: 'terminal',
      terminalId: 'term-7',
      orcaSessionId: 'sess-7',
      paneKey: 'tab-7:11111111-1111-4111-8111-111111111111',
      workspaceContext: 'my-app / feature-auth'
    }),
    notifier: {
      async send(payload) {
        sent.push(payload)
        return { delivered: true, transport: 'terminal-notifier' }
      },
      async activateOrcaApp() {},
      dispose() {}
    }
  })
  await controller.refresh()

  await controller.handleAgentStatusChanged({
    workspaceId: 'ws-alpha',
    workspaceListId: 'ws-alpha',
    paneKey: 'tab-7:11111111-1111-4111-8111-111111111111',
    terminalId: 'term-7',
    title: 'Claude',
    state: 'working',
    receivedAt: 1000
  })
  harness.setAgents('ws-alpha', [
    { terminalId: 'term-7', paneKey: 'tab-7:11111111-1111-4111-8111-111111111111', title: 'Claude', state: 'done' }
  ])
  await controller.handleAgentStatusChanged({
    workspaceId: 'ws-alpha',
    workspaceListId: 'ws-alpha',
    paneKey: 'tab-7:11111111-1111-4111-8111-111111111111',
    terminalId: 'term-7',
    title: 'Claude',
    state: 'done',
    receivedAt: 2000
  })
  await timers.flushAll()

  assert.equal(sent.length, 1)
  assert.equal(sent[0].title, 'Auth refactor · my-app / feature-auth')
  assert.equal(sent[0].subtitle, 'Claude Code finished')
  assert.equal(sent[0].body, 'Refactored auth middleware and verified 14 tests.')
  assert.equal(sent[0].focusTarget.workspaceId, 'ws-alpha')
  assert.equal(sent[0].focusTarget.terminalId, 'term-7')

  await controller.focusTarget({ workspaceId: 'ws-alpha', terminalId: 'term-7' })
  await controller.focusTarget({ workspaceId: 'ws-alpha', terminalId: null })
  assert.deepEqual(harness.focusCalls, [
    { method: 'terminal.focus', params: { terminalId: 'term-7' } },
    { method: 'workspace.open', params: { workspaceId: 'ws-alpha' } }
  ])

  controller.dispose()
})

test('fetchRichAgentContext parses orca worktree ps --json for provenance and summary', async () => {
  const psPayload = {
    ok: true,
    result: {
      worktrees: [
        {
          worktreeId: 'repo1::/tmp/demo/main',
          repo: 'demo-repo',
          branch: 'refs/heads/main',
          cliCreated: null,
          bot: null,
          botHome: null,
          agents: [
            {
              paneKey: 'structured-agent-session-manual1:leaf1',
              orcaSessionId: 'manual1',
              agentType: 'antigravity',
              conversationName: 'Fix login redirect',
              displayName: null,
              parentPaneKey: null,
              taskTitle: null,
              lastAssistantMessage: 'Fixed OAuth callback redirect and verified tests.',
              updatedAt: 9000
            },
            {
              paneKey: 'structured-agent-session-worker1:leaf2',
              orcaSessionId: 'worker1',
              agentType: 'codex',
              conversationName: 'Worker task A',
              displayName: 'Worker task A',
              parentPaneKey: 'structured-agent-session-manual1:leaf1',
              taskTitle: 'Worker task A',
              lastAssistantMessage: 'I sent worker_done to the coordinator.',
              updatedAt: 9500
            }
          ]
        },
        {
          worktreeId: 'repo1::/tmp/demo/cli-wt',
          repo: 'demo-repo',
          branch: 'refs/heads/cli-batch',
          cliCreated: true,
          bot: null,
          botHome: null,
          agents: [
            {
              paneKey: 'structured-agent-session-cli1:leaf3',
              orcaSessionId: 'cli1',
              agentType: 'antigravity',
              conversationName: 'Auto batch runner',
              parentPaneKey: null,
              taskTitle: null,
              lastAssistantMessage: 'Batch finished.',
              updatedAt: 9600
            }
          ]
        },
        {
          worktreeId: 'folder:bot-home-1',
          repo: 'Bots',
          displayName: 'Ops Bot',
          bot: 'Ops Bot',
          botHome: true,
          agents: [
            {
              paneKey: 'structured-agent-session-bot1:leaf4',
              orcaSessionId: 'bot1',
              agentType: 'pi',
              conversationName: 'Ops Bot',
              parentPaneKey: null,
              taskTitle: null,
              lastAssistantMessage: 'Daily patrol complete.',
              updatedAt: 9700
            }
          ]
        }
      ]
    }
  }

  const fakeExec = async () => ({ stdout: JSON.stringify(psPayload) })
  const dummyOrca = { host: { has: () => false } }

  const manual = await fetchRichAgentContext({
    panes: [{ paneKey: 'structured-agent-session-manual1:leaf1', sessionId: 'manual1' }],
    workspaceId: 'repo1::/tmp/demo/main',
    orca: dummyOrca,
    orcaCliPath: 'orca',
    execFile: fakeExec
  })
  assert.equal(manual.isAiSpawned, false)
  assert.equal(manual.aiSpawnReason, null)
  assert.equal(manual.title, 'Fix login redirect')
  assert.equal(manual.workspaceContext, 'demo-repo / main')
  assert.equal(manual.summary, 'Fixed OAuth callback redirect and verified tests.')

  const worker = await fetchRichAgentContext({
    panes: [{ paneKey: 'structured-agent-session-worker1:leaf2', sessionId: 'worker1' }],
    workspaceId: 'repo1::/tmp/demo/main',
    orca: dummyOrca,
    orcaCliPath: 'orca',
    execFile: fakeExec
  })
  assert.equal(worker.isAiSpawned, true)
  assert.equal(worker.aiSpawnReason, 'dispatched-worker')

  const cliWt = await fetchRichAgentContext({
    panes: [{ paneKey: 'structured-agent-session-cli1:leaf3', sessionId: 'cli1' }],
    workspaceId: 'repo1::/tmp/demo/cli-wt',
    orca: dummyOrca,
    orcaCliPath: 'orca',
    execFile: fakeExec
  })
  assert.equal(cliWt.isAiSpawned, true)
  assert.equal(cliWt.aiSpawnReason, 'cli-worktree')

  const bot = await fetchRichAgentContext({
    panes: [{ paneKey: 'structured-agent-session-bot1:leaf4', sessionId: 'bot1' }],
    workspaceId: 'folder:bot-home-1',
    orca: dummyOrca,
    orcaCliPath: 'orca',
    execFile: fakeExec
  })
  assert.equal(bot.isAiSpawned, true)
  assert.equal(bot.aiSpawnReason, 'bot-workspace')
})

test('manualOnly (default) silences AI/Bot completion and blocked alerts while still alerting manual tabs', async () => {
  const timers = createManualTimers()
  const harness = createFakeOrca({
    settings: { scope: 'tab', suppressWhenFocused: false, manualOnly: true }
  })
  const controller = createAllDoneNotifyController(harness.orca, {
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    terminalNotifierPath: null,
    fetchRichAgentContext: async ({ panes }) => {
      const paneKey = panes[0]?.paneKey ?? ''
      if (paneKey.includes('worker') || paneKey.includes('bot')) {
        return {
          summary: 'Finished automated step.',
          title: paneKey.includes('bot') ? 'Ops Bot' : 'Dispatched worker',
          agent: 'codex',
          kind: 'chat',
          terminalId: null,
          orcaSessionId: null,
          paneKey,
          workspaceContext: 'demo-repo / auto-wt',
          isAiSpawned: true,
          aiSpawnReason: paneKey.includes('bot') ? 'bot-workspace' : 'dispatched-worker'
        }
      }
      return {
        summary: 'Implemented manual feature cleanly.',
        title: 'Manual Tab',
        agent: 'antigravity',
        kind: 'chat',
        terminalId: null,
        orcaSessionId: null,
        paneKey,
        workspaceContext: 'demo-repo / main',
        isAiSpawned: false,
        aiSpawnReason: null
      }
    }
  })
  await controller.refresh()

  // 1. Dispatched worker finishes -> silenced by manualOnly, recorded in history as suppressed-ai.
  await controller.handleAgentStatusChanged({
    workspaceId: 'ws-alpha',
    workspaceListId: 'ws-alpha',
    paneKey: 'worker-pane:leaf1',
    title: 'Dispatched worker',
    state: 'working',
    receivedAt: 1000
  })
  await controller.handleAgentStatusChanged({
    workspaceId: 'ws-alpha',
    workspaceListId: 'ws-alpha',
    paneKey: 'worker-pane:leaf1',
    title: 'Dispatched worker',
    state: 'done',
    receivedAt: 2000
  })
  await timers.flushAll()
  assert.equal(harness.notifications.length, 0)
  assert.equal(controller.getSnapshot().history[0]?.status, 'suppressed-ai')

  // 2. Bot workspace finishes -> also silenced by manualOnly.
  await controller.handleAgentStatusChanged({
    workspaceId: 'ws-beta',
    workspaceListId: 'ws-beta',
    paneKey: 'bot-pane:leaf2',
    title: 'Ops Bot',
    state: 'working',
    receivedAt: 2500
  })
  await controller.handleAgentStatusChanged({
    workspaceId: 'ws-beta',
    workspaceListId: 'ws-beta',
    paneKey: 'bot-pane:leaf2',
    title: 'Ops Bot',
    state: 'done',
    receivedAt: 3000
  })
  await timers.flushAll()
  assert.equal(harness.notifications.length, 0)
  assert.equal(controller.getSnapshot().history[0]?.status, 'suppressed-ai')

  // 3. AI worker gets blocked -> ALSO silenced by manualOnly (recorded as suppressed-ai)!
  await controller.handleAgentStatusChanged({
    workspaceId: 'ws-alpha',
    workspaceListId: 'ws-alpha',
    paneKey: 'worker-pane:leaf1',
    title: 'Dispatched worker',
    state: 'blocked',
    receivedAt: 3500
  })
  await timers.flushAll()
  assert.equal(harness.notifications.length, 0)
  assert.equal(controller.getSnapshot().history[0]?.status, 'suppressed-ai')

  // 4. Manual tab gets blocked -> notifies after debounce!
  await controller.handleAgentStatusChanged({
    workspaceId: 'ws-alpha',
    workspaceListId: 'ws-alpha',
    paneKey: 'manual-pane:leaf3',
    title: 'Manual Tab',
    state: 'blocked',
    receivedAt: 3800
  })
  await timers.flushAll()
  assert.equal(harness.notifications.length, 1)
  assert.equal(harness.notifications[0].title, 'Manual Tab · Needs input')

  // 5. Manual tab finishes -> notifies with Tab title on the LEFT.
  await controller.handleAgentStatusChanged({
    workspaceId: 'ws-alpha',
    workspaceListId: 'ws-alpha',
    paneKey: 'manual-pane:leaf3',
    title: 'Manual Tab',
    state: 'working',
    receivedAt: 4000
  })
  await controller.handleAgentStatusChanged({
    workspaceId: 'ws-alpha',
    workspaceListId: 'ws-alpha',
    paneKey: 'manual-pane:leaf3',
    title: 'Manual Tab',
    state: 'done',
    receivedAt: 5000
  })
  await timers.flushAll()
  assert.equal(harness.notifications.length, 2)
  assert.equal(harness.notifications[1].title, 'Manual Tab · demo-repo / main')

  // 6. Turning manualOnly OFF allows AI worker completion notifications again.
  await controller.toggleManualOnly()
  await controller.handleAgentStatusChanged({
    workspaceId: 'ws-alpha',
    workspaceListId: 'ws-alpha',
    paneKey: 'worker-pane:leaf1',
    title: 'Dispatched worker',
    state: 'working',
    receivedAt: 6000
  })
  await controller.handleAgentStatusChanged({
    workspaceId: 'ws-alpha',
    workspaceListId: 'ws-alpha',
    paneKey: 'worker-pane:leaf1',
    title: 'Dispatched worker',
    state: 'done',
    receivedAt: 7000
  })
  await timers.flushAll()
  assert.equal(harness.notifications.length, 3)
  assert.equal(harness.notifications[2].title, 'Dispatched worker · demo-repo / auto-wt')

  controller.dispose()
})

test('holds parent tab notification while orchestrated child or grandchild workers in any worktree are still running, then notifies when all finish', async () => {
  const timers = createManualTimers()
  let child1State = 'working'
  let grandchildState = 'working'

  const makePsPayload = () => ({
    ok: true,
    result: {
      worktrees: [
        {
          worktreeId: 'repo1::/tmp/demo/main',
          repo: 'demo-repo',
          branch: 'refs/heads/main',
          agents: [
            {
              paneKey: 'parent-pane:leaf0',
              orcaSessionId: 'sess-parent',
              agentType: 'antigravity',
              conversationName: 'Coordinator Tab',
              state: 'done',
              parentPaneKey: null,
              taskTitle: null,
              lastAssistantMessage: 'Waiting for workers to report back.',
              updatedAt: 5000
            }
          ]
        },
        {
          worktreeId: 'repo2::/tmp/demo/worker-wt',
          repo: 'worker-repo',
          branch: 'refs/heads/batch-1',
          cliCreated: true,
          agents: [
            {
              paneKey: 'child-pane-1:leaf1',
              orcaSessionId: 'sess-c1',
              agentType: 'codex',
              displayName: 'Worker 1',
              state: child1State,
              parentPaneKey: 'parent-pane:leaf0',
              taskTitle: 'Worker 1',
              updatedAt: 5100
            },
            {
              paneKey: 'grandchild-pane-2:leaf2',
              orcaSessionId: 'sess-gc2',
              agentType: 'antigravity',
              displayName: 'Grandchild Worker 2',
              state: grandchildState,
              parentPaneKey: 'child-pane-1:leaf1',
              taskTitle: 'Grandchild Worker 2',
              updatedAt: 5200
            }
          ]
        }
      ]
    }
  })

  const harness = createFakeOrca({
    settings: { scope: 'tab', suppressWhenFocused: false, manualOnly: true }
  })
  const controller = createAllDoneNotifyController(harness.orca, {
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    terminalNotifierPath: null,
    fetchRichAgentContext: (args) =>
      fetchRichAgentContext({
        ...args,
        orcaCliPath: 'orca',
        execFile: async () => ({ stdout: JSON.stringify(makePsPayload()) })
      })
  })
  await controller.refresh()

  // Coordinator starts working and then ends its own turn ("waiting for wakeup") while 2 descendant workers still run.
  await controller.handleAgentStatusChanged({
    workspaceId: 'ws-alpha',
    workspaceListId: 'ws-alpha',
    paneKey: 'parent-pane:leaf0',
    sessionId: 'sess-parent',
    title: 'Coordinator Tab',
    state: 'working',
    receivedAt: 1000
  })
  await controller.handleAgentStatusChanged({
    workspaceId: 'ws-alpha',
    workspaceListId: 'ws-alpha',
    paneKey: 'parent-pane:leaf0',
    sessionId: 'sess-parent',
    title: 'Coordinator Tab',
    state: 'done',
    receivedAt: 2000
  })
  await timers.flushAll()
  // MUST NOT notify while child-pane-1 and grandchild-pane-2 are working!
  assert.equal(harness.notifications.length, 0)

  // First child finishes, but grandchild is still working -> still MUST NOT notify!
  child1State = 'done'
  await controller.handleAgentStatusChanged({
    workspaceId: 'ws-beta',
    workspaceListId: 'ws-beta',
    paneKey: 'child-pane-1:leaf1',
    sessionId: 'sess-c1',
    state: 'done',
    receivedAt: 3000
  })
  await timers.flushAll()
  assert.equal(harness.notifications.length, 0)

  // Grandchild finishes -> parent target re-schedules and notifies once all descendants settled!
  grandchildState = 'done'
  await controller.handleAgentStatusChanged({
    workspaceId: 'ws-beta',
    workspaceListId: 'ws-beta',
    paneKey: 'grandchild-pane-2:leaf2',
    sessionId: 'sess-gc2',
    state: 'done',
    receivedAt: 4000
  })
  await timers.flushAll()
  assert.equal(harness.notifications.length, 1)
  assert.equal(harness.notifications[0].title, 'Coordinator Tab · demo-repo / main')

  controller.dispose()
})

test('focusTarget resolves missing terminalId via agents.list and notifier embeds stateless CLI fallback', async () => {
  const cliCmdTerm = buildCliFocusFallbackCommand(
    { terminalId: 'term-55', workspaceId: 'ws-alpha' },
    '/usr/local/bin/orca'
  )
  assert.match(cliCmdTerm, /terminal switch --terminal 'term-55'/)

  const cliCmdWt = buildCliFocusFallbackCommand(
    { terminalId: null, worktreeId: 'repo1::/tmp/demo/main', workspaceId: 'ws-alpha' },
    '/usr/local/bin/orca'
  )
  assert.match(cliCmdWt, /worktree activate --worktree 'id:repo1::\/tmp\/demo\/main'/)

  const cliCmdFolder = buildCliFocusFallbackCommand(
    { terminalId: null, workspaceId: 'folder:abc' },
    '/usr/local/bin/orca'
  )
  assert.equal(cliCmdFolder, null)

  const harness = createFakeOrca({
    agentsByWorkspace: {
      'ws-alpha': [
        { terminalId: 'term-resolved-88', sessionId: 'sess-88', title: 'Claude TUI', state: 'done' }
      ]
    }
  })
  const controller = createAllDoneNotifyController(harness.orca, {
    terminalNotifierPath: null,
    fetchRichAgentContext: async () => null
  })
  const res = await controller.focusTarget({
    workspaceId: 'ws-alpha',
    terminalId: null,
    sessionId: 'sess-88',
    title: 'Claude TUI'
  })
  assert.equal(res.focused, true)
  assert.equal(res.via, 'terminal.focus')
  assert.deepEqual(harness.focusCalls, [
    { method: 'terminal.focus', params: { terminalId: 'term-resolved-88' } }
  ])

  // Native chat session must NEVER fuzzy-match an unrelated terminal tab in the same worktree.
  const chatRes = await controller.focusTarget({
    workspaceId: 'ws-alpha',
    terminalId: null,
    sessionId: 'sess-chat-99',
    paneKey: 'structured-agent-session-chat99:leaf1',
    title: 'Claude TUI',
    surfaceKind: 'chat'
  })
  assert.equal(chatRes.focused, true)
  assert.equal(chatRes.via, 'workspace.open')
  assert.deepEqual(harness.focusCalls[1], {
    method: 'workspace.open',
    params: { workspaceId: 'ws-alpha' }
  })

  controller.dispose()
})

test('normalizeConfig defaults to top-left floating banner and clamps overlay settings', () => {
  const defaults = normalizeConfig()
  assert.equal(defaults.deliveryMode, 'overlay')
  assert.equal(defaults.overlayPosition, 'top-left')
  assert.equal(defaults.overlayScreen, 'largest')
  assert.equal(defaults.overlayDurationSeconds, 0)

  const custom = normalizeConfig({
    deliveryMode: 'auto',
    overlayPosition: 'bottom-right',
    overlayScreen: 'mouse',
    overlayDurationSeconds: 12
  })
  assert.equal(custom.deliveryMode, 'auto')
  assert.equal(custom.overlayPosition, 'bottom-right')
  assert.equal(custom.overlayScreen, 'mouse')
  assert.equal(custom.overlayDurationSeconds, 12)

  const clamped = normalizeConfig({
    deliveryMode: 'invalid',
    overlayPosition: 'center',
    overlayScreen: 'external-only',
    overlayDurationSeconds: 999
  })
  assert.equal(clamped.deliveryMode, 'overlay')
  assert.equal(clamped.overlayPosition, 'top-left')
  assert.equal(clamped.overlayScreen, 'largest')
  assert.equal(clamped.overlayDurationSeconds, 60)
  assert.equal(normalizeOverlayPosition('bogus'), 'top-left')
  assert.equal(normalizeOverlayScreen('bogus'), 'largest')
})

test('macOS overlay manager sends JSON commands and routes click events back to onFocus', async () => {
  const written = []
  const focused = []
  const fakeChild = new EventEmitter()
  fakeChild.killed = false
  fakeChild.exitCode = null
  fakeChild.stdout = new PassThrough()
  fakeChild.stderr = new PassThrough()
  fakeChild.stdin = new PassThrough()
  fakeChild.stdin.on('data', (chunk) => {
    written.push(chunk.toString('utf8'))
  })
  fakeChild.kill = () => {
    fakeChild.killed = true
    fakeChild.exitCode = 0
  }
  fakeChild.unref = () => {}

  const manager = createMacOverlayManager({
    platform: 'darwin',
    swiftcPath: '/usr/bin/swiftc',
    existsSync: () => true,
    cacheDir: '/tmp/fake-overlay-cache',
    spawn: () => {
      queueMicrotask(() => {
        fakeChild.stdout.write('{"type":"ready"}\n')
      })
      return fakeChild
    },
    onFocus: async (target) => {
      focused.push(target)
    }
  })

  try {
    const res = await manager.send({
      title: 'Fix login · my-app / main',
      subtitle: 'Claude Code finished',
      body: 'All tests passed.',
      groupId: 'tab-top-left',
      position: 'top-left',
      durationSeconds: 0,
      accent: 'normal',
      clearAllLabel: '清空全部',
      moreLabelTemplate: '+{n} 条',
      focusTarget: { workspaceId: 'ws-alpha', terminalId: 'term-99' }
    })
    assert.equal(res.delivered, true)
    assert.equal(res.transport, 'macos-overlay')
    assert.equal(written.length, 1)

    const sentPayload = JSON.parse(written[0].trim())
    assert.equal(sentPayload.type, 'show')
    assert.equal(sentPayload.position, 'top-left')
    assert.equal(sentPayload.screen, 'largest')
    assert.equal(sentPayload.durationSeconds, 0)
    assert.equal(sentPayload.clearAllLabel, '清空全部')
    assert.equal(sentPayload.moreLabelTemplate, '+{n} 条')
    assert.equal(sentPayload.title, 'Fix login · my-app / main')
    assert.ok(typeof sentPayload.id === 'string' && sentPayload.id.length > 0)

    fakeChild.stdout.write(`${JSON.stringify({ type: 'click', id: sentPayload.id })}\n`)
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.deepEqual(focused, [{ workspaceId: 'ws-alpha', terminalId: 'term-99' }])
  } finally {
    manager.dispose()
  }
})

test('desktop notifier uses macOS overlay when deliveryMode=overlay and falls back cleanly on error', async () => {
  const overlayCalls = []
  const execCalls = []
  let failOverlay = false

  const notifier = createDesktopNotifier({
    platform: 'darwin',
    terminalNotifierPath: '/opt/homebrew/bin/terminal-notifier',
    execFile: async (cmd, args) => {
      execCalls.push({ cmd, args })
      return { stdout: '', stderr: '' }
    },
    overlayManager: {
      isSupported: () => true,
      prewarm() {},
      dispose() {},
      async send(payload) {
        if (failOverlay) {
          throw new Error('swiftc failed')
        }
        overlayCalls.push(payload)
        return { delivered: true, transport: 'macos-overlay' }
      }
    }
  })

  try {
    const ok = await notifier.send({
      title: 'Tab A · repo / main',
      body: 'Done',
      deliveryMode: 'overlay',
      overlayPosition: 'top-left',
      overlayDurationSeconds: 6,
      accent: 'attention'
    })
    assert.equal(ok.transport, 'macos-overlay')
    assert.equal(overlayCalls.length, 1)
    assert.equal(overlayCalls[0].position, 'top-left')
    assert.equal(overlayCalls[0].durationSeconds, 6)
    assert.equal(overlayCalls[0].accent, 'attention')
    assert.equal(execCalls.length, 0)

    failOverlay = true
    const fallback = await notifier.send({
      title: 'Tab B · repo / main',
      body: 'Fallback check',
      deliveryMode: 'overlay',
      overlayPosition: 'top-left'
    })
    assert.equal(fallback.transport, 'terminal-notifier')
    assert.equal(execCalls.length, 1)
  } finally {
    notifier.dispose()
  }
})

test('controller toggles delivery mode and cycles overlay corner through settings.set', async () => {
  const harness = createFakeOrca({
    settings: { deliveryMode: 'overlay', overlayPosition: 'top-left' }
  })
  const controller = createAllDoneNotifyController(harness.orca, {
    notifier: {
      async send() {
        return { delivered: true, transport: 'macos-overlay' }
      },
      async activateOrcaApp() {},
      prewarmOverlay() {},
      dispose() {}
    }
  })
  await controller.refresh()

  let snap = await controller.cycleOverlayPosition()
  assert.equal(snap.config.overlayPosition, 'top-right')
  assert.equal(harness.settings.overlayPosition, 'top-right')

  snap = await controller.cycleOverlayPosition()
  assert.equal(snap.config.overlayPosition, 'bottom-right')

  snap = await controller.toggleDeliveryMode()
  assert.equal(snap.config.deliveryMode, 'auto')
  assert.equal(harness.settings.deliveryMode, 'auto')

  snap = await controller.toggleDeliveryMode()
  assert.equal(snap.config.deliveryMode, 'overlay')
  controller.dispose()
})

test('cleanSummaryText preserves line breaks up to 500 chars and fetchRichAgentContext expands 200-char truncated ps summaries', async () => {
  const multiLine = '## Summary\n\n- Fixed **wrapping** bug\n---\n- Added exact sizing\n\nNext steps ready.'
  assert.equal(
    cleanSummaryText(multiLine),
    'Summary\n- Fixed wrapping bug\n- Added exact sizing\nNext steps ready.'
  )

  const longInput = 'a'.repeat(550)
  const truncated = cleanSummaryText(longInput)
  assert.equal(truncated.length, 500)
  assert.ok(truncated.endsWith('…'))

  const cliCalls = []
  const truncated200 = 'x'.repeat(200)
  const fullReply = 'Completed refactor:\n1. Widened banner to 440pt.\n2. Fixed AppKit word wrapping.\n3. Expanded full summary beyond 200 characters cleanly.' + ' More context here.'.repeat(8)

  const rich = await fetchRichAgentContext({
    panes: [{ paneKey: 'structured-agent-session-long1:leaf1', sessionId: 'long1' }],
    workspaceId: 'repo1::/tmp/demo/main',
    orca: { host: { has: () => false } },
    orcaCliPath: 'orca',
    execFile: async (_cmd, args) => {
      cliCalls.push(args)
      if (args[0] === 'worktree') {
        return {
          stdout: JSON.stringify({
            ok: true,
            result: {
              worktrees: [
                {
                  worktreeId: 'repo1::/tmp/demo/main',
                  repo: 'demo',
                  branch: 'refs/heads/main',
                  agents: [
                    {
                      paneKey: 'structured-agent-session-long1:leaf1',
                      orcaSessionId: 'long1',
                      agentType: 'claude',
                      conversationName: 'Long summary test',
                      lastAssistantMessage: truncated200,
                      updatedAt: 9000
                    }
                  ]
                }
              ]
            }
          })
        }
      }
      if (args[0] === 'agent' && args[1] === 'read') {
        return {
          stdout: JSON.stringify({
            ok: true,
            result: {
              entries: [
                { kind: 'message', role: 'assistant', text: fullReply }
              ]
            }
          })
        }
      }
      throw new Error(`unexpected cli call: ${args.join(' ')}`)
    }
  })

  assert.equal(cliCalls.length, 2)
  assert.equal(cliCalls[1][0], 'agent')
  assert.equal(cliCalls[1][1], 'read')
  assert.ok(rich.summary.includes('\n1. Widened banner to 440pt.'))
  assert.ok(rich.summary.length > 200)
})

test('focusTarget falls back to orca CLI when host API focus methods fail', async () => {
  const cliCalls = []
  const harness = createFakeOrca({
    supportedMethods: ['settings.get', 'statusBar.update']
  })
  const controller = createAllDoneNotifyController(harness.orca, {
    platform: 'darwin',
    terminalNotifierPath: null,
    swiftcPath: null,
    execFile: async (cmd, args) => {
      cliCalls.push({ cmd, args })
      return { stdout: '', stderr: '' }
    }
  })

  const termRes = await controller.focusTarget({
    workspaceId: 'ws-alpha',
    terminalId: 'term-fallback-7'
  })
  assert.equal(termRes.focused, true)
  assert.equal(termRes.via, 'cli:terminal-switch')
  assert.ok(
    cliCalls.some(
      (c) => c.args.join(' ') === 'terminal switch --terminal term-fallback-7'
    )
  )

  const wtRes = await controller.focusTarget({
    workspaceId: 'identity:wt2:local:abc',
    worktreeId: 'identity:wt2:local:abc',
    terminalId: null,
    surfaceKind: 'chat'
  })
  assert.equal(wtRes.focused, true)
  assert.equal(wtRes.via, 'cli:worktree-activate')
  assert.ok(
    cliCalls.some(
      (c) => c.args.join(' ') === 'worktree activate --worktree identity:wt2:local:abc'
    )
  )

  controller.dispose()
})

test('suppresses AI-dispatched native chat worker even when worktree ps fails and event omits sessionId', async () => {
  const timers = createManualTimers()
  const harness = createFakeOrca({
    settings: {
      uiLanguage: 'auto',
      scope: 'tab',
      manualOnly: true,
      suppressWhenFocused: false,
      deliveryMode: 'orca'
    },
    agentsByWorkspace: {
      'identity:wt2:local:424a2e1d-dbe6-4e58-b194-c683b4891d03': [
        {
          terminalId: null,
          sessionId: 'aa7a1c78-9623-4604-b412-851de65c4d48',
          title: 'Track S62 Phase 2',
          agent: 'antigravity',
          state: 'done',
          task: { title: 'Track S62 Phase 2 Derivation, Gate & Lean' }
        }
      ]
    }
  })

  const controller = createAllDoneNotifyController(harness.orca, {
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    detectSystemLocale: false,
    fetchRichAgentContext: async () => null
  })
  await controller.refresh()

  await controller.handleAgentStatusChanged({
    workspaceId: 'identity:wt2:local:424a2e1d-dbe6-4e58-b194-c683b4891d03',
    workspaceListId: 'identity:wt2:local:424a2e1d-dbe6-4e58-b194-c683b4891d03',
    paneKey: 'structured-agent-session-aa7a1c78-9623-4604-b412-851de65c4d48:6fdd459a-0ece-4942-af64-d8f47eb3b318',
    state: 'working',
    receivedAt: 1000
  })
  await controller.handleAgentStatusChanged({
    workspaceId: 'identity:wt2:local:424a2e1d-dbe6-4e58-b194-c683b4891d03',
    workspaceListId: 'identity:wt2:local:424a2e1d-dbe6-4e58-b194-c683b4891d03',
    paneKey: 'structured-agent-session-aa7a1c78-9623-4604-b412-851de65c4d48:6fdd459a-0ece-4942-af64-d8f47eb3b318',
    state: 'done',
    receivedAt: 2000
  })
  await timers.flushAll()

  assert.equal(harness.notifications.length, 0)
  const history = controller.getSnapshot().history
  assert.equal(history[0]?.status, 'suppressed-ai')
  controller.dispose()
})

test('fetchRichAgentContext indexes identity:wt2 keys and flags child/lineage/all-worker worktrees as AI-spawned', async () => {
  const psPayload = {
    ok: true,
    result: {
      worktrees: [
        {
          worktreeId: '691aff32::/tmp/research/s62',
          identity: { key: 'wt2:local:424a2e1d-dbe6-4e58-b194-c683b4891d03' },
          repo: 'research',
          displayName: 's62',
          agents: [
            {
              paneKey: 'structured-agent-session-aa7a1c78:leaf1',
              orcaSessionId: 'aa7a1c78',
              agentType: 'antigravity',
              state: 'working',
              parentPaneKey: 'structured-agent-session-parent:leaf0',
              taskTitle: 'Track S62'
            }
          ]
        },
        {
          worktreeId: '691aff32::/tmp/research/child-lineage',
          identity: { key: 'wt2:local:lineage-wt' },
          repo: 'research',
          displayName: 'child-lineage',
          workspaceLineage: { parentWorkspaceKey: 'folder:bot-1' },
          agents: []
        }
      ]
    }
  }

  const fakeExec = async () => ({ stdout: JSON.stringify(psPayload) })
  const dummyOrca = { host: { has: () => false } }

  // Even if the completed transient pane is no longer in ps.agents, identity lookup finds the AI-owned worktree.
  const inferred = await fetchRichAgentContext({
    panes: [{ paneKey: 'structured-agent-session-transient:leaf9' }],
    workspaceId: 'identity:wt2:local:424a2e1d-dbe6-4e58-b194-c683b4891d03',
    orca: dummyOrca,
    orcaCliPath: 'orca',
    execFile: fakeExec
  })
  assert.equal(inferred.isAiSpawned, true)

  const lineage = await fetchRichAgentContext({
    panes: [{ paneKey: 'structured-agent-session-other:leaf2' }],
    workspaceId: 'identity:wt2:local:lineage-wt',
    orca: dummyOrca,
    orcaCliPath: 'orca',
    execFile: fakeExec
  })
  assert.equal(lineage.isAiSpawned, true)
  assert.equal(lineage.aiSpawnReason, 'child-worktree')
})

test('controller detects macOS system Chinese locale before panel opens when uiLanguage=auto', async () => {
  const timers = createManualTimers()
  const harness = createFakeOrca({
    settings: {
      uiLanguage: 'auto',
      scope: 'tab',
      manualOnly: false,
      suppressWhenFocused: false,
      deliveryMode: 'orca'
    }
  })

  const controller = createAllDoneNotifyController(harness.orca, {
    platform: 'darwin',
    hostLocale: '',
    detectSystemLocale: true,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    fetchRichAgentContext: async () => null,
    execFile: async (cmd, args) => {
      if (cmd === '/usr/bin/defaults' && args.includes('AppleLanguages')) {
        return { stdout: '(\n    "zh-Hans-CN",\n    "en-US"\n)\n', stderr: '' }
      }
      return { stdout: '', stderr: '' }
    }
  })
  await controller.refresh()

  await controller.handleAgentStatusChanged({
    workspaceId: 'ws-alpha',
    paneKey: 'tab-zh:leaf1',
    state: 'working',
    receivedAt: 1000
  })
  await controller.handleAgentStatusChanged({
    workspaceId: 'ws-alpha',
    paneKey: 'tab-zh:leaf1',
    state: 'done',
    receivedAt: 2000
  })
  await timers.flushAll()

  assert.equal(harness.notifications.length, 1)
  assert.match(harness.notifications[0].body, /该 Tab 下所有任务与子 Agent 已完成/)
  controller.dispose()
})

test('cancels transient blocked startup flicker when pane transitions back to working within debounce', async () => {
  const timers = createManualTimers()
  const harness = createFakeOrca({
    settings: { scope: 'tab', manualOnly: false, suppressWhenFocused: false, deliveryMode: 'orca' }
  })
  const controller = createAllDoneNotifyController(harness.orca, {
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    fetchRichAgentContext: async () => null
  })
  await controller.refresh()

  await controller.handleAgentStatusChanged({
    workspaceId: 'ws-alpha',
    paneKey: 'tab-boot:leaf1',
    title: 'agy',
    state: 'blocked',
    receivedAt: 1000
  })
  assert.equal(timers.size, 1)

  // Pane transitions to working before debounce elapses -> no noisy "agy · Needs input".
  await controller.handleAgentStatusChanged({
    workspaceId: 'ws-alpha',
    paneKey: 'tab-boot:leaf1',
    title: 'Real Tab',
    state: 'working',
    receivedAt: 1200
  })
  assert.equal(timers.size, 0)
  await timers.flushAll()
  assert.equal(harness.notifications.length, 0)

  controller.dispose()
})

test('fetchRichAgentContext flags foldedChild, activity.childOf, terminal cliCreated, and CLI-launched automated PTYs', async () => {
  const psPayload = {
    ok: true,
    result: {
      worktrees: [
        {
          worktreeId: 'repo-main::/tmp/research',
          repo: 'research',
          displayName: 'main',
          isMainWorktree: true,
          agents: [
            {
              paneKey: 'structured-agent-session-folded:leaf1',
              orcaSessionId: 'folded',
              agentType: 'codex',
              conversationName: 'Settled Blind Audit',
              state: 'done',
              parentPaneKey: null,
              taskTitle: null,
              activity: {
                childOf: 'structured-agent-session-coord:leaf0',
                foldedChild: true
              }
            },
            {
              paneKey: 'tab-cli-flag:leaf2',
              agentType: 'antigravity',
              conversationName: 'CLI Flagged Terminal',
              state: 'done',
              hasLivePty: true,
              cliCreated: true,
              parentPaneKey: null,
              taskTitle: null
            },
            {
              paneKey: 'tab-cli-pty:leaf3',
              agentType: 'antigravity',
              conversationName: 'W6-R2-CN-Carbon-Fix',
              state: 'working',
              hasLivePty: true,
              parentPaneKey: null,
              taskTitle: null,
              prompt: 'Read and execute all instructions in /tmp/spec.md completely. Reply DONE when finished.'
            },
            {
              paneKey: 'tab-manual-pty:leaf4',
              agentType: 'antigravity',
              conversationName: 'Manual Interactive Session',
              state: 'working',
              hasLivePty: true,
              parentPaneKey: null,
              taskTitle: null,
              prompt: 'Please help me check my local git branch status'
            }
          ]
        }
      ]
    }
  }

  const fakeExec = async (cmd, args) => {
    if (cmd === 'orca') {
      return { stdout: JSON.stringify(psPayload) }
    }
    if (cmd === '/bin/ps') {
      return {
        stdout: [
          'agy --dangerously-skip-permissions --model gemini-4-carbon-medium --prompt-interactive Read and execute all instructions in /tmp/spec.md completely. Reply DONE when finished.',
          'agy'
        ].join('\n')
      }
    }
    throw new Error(`unexpected exec: ${cmd} ${args.join(' ')}`)
  }
  const dummyOrca = { host: { has: () => false } }

  const folded = await fetchRichAgentContext({
    panes: [{ paneKey: 'structured-agent-session-folded:leaf1' }],
    workspaceId: 'repo-main::/tmp/research',
    orca: dummyOrca,
    orcaCliPath: 'orca',
    execFile: fakeExec
  })
  assert.equal(folded.isAiSpawned, true)
  assert.equal(folded.aiSpawnReason, 'dispatched-worker')
  assert.equal(folded.isWorktreeAiOwned, false)

  const cliFlagged = await fetchRichAgentContext({
    panes: [{ paneKey: 'tab-cli-flag:leaf2' }],
    workspaceId: 'repo-main::/tmp/research',
    orca: dummyOrca,
    orcaCliPath: 'orca',
    execFile: fakeExec
  })
  assert.equal(cliFlagged.isAiSpawned, true)
  assert.equal(cliFlagged.aiSpawnReason, 'cli-terminal')

  const cliPty = await fetchRichAgentContext({
    panes: [{ paneKey: 'tab-cli-pty:leaf3' }],
    workspaceId: 'repo-main::/tmp/research',
    orca: dummyOrca,
    orcaCliPath: 'orca',
    platform: 'darwin',
    execFile: fakeExec
  })
  assert.equal(cliPty.isAiSpawned, true)
  assert.equal(cliPty.aiSpawnReason, 'cli-automated-pty')
  assert.equal(cliPty.isWorktreeAiOwned, false)

  const manualPty = await fetchRichAgentContext({
    panes: [{ paneKey: 'tab-manual-pty:leaf4' }],
    workspaceId: 'repo-main::/tmp/research',
    orca: dummyOrca,
    orcaCliPath: 'orca',
    platform: 'darwin',
    execFile: fakeExec
  })
  assert.equal(manualPty.isAiSpawned, false)
  assert.equal(manualPty.aiSpawnReason, null)
})

test('probes CLI-launched automated PTY while working so completion stays suppressed after tab closes without poisoning manual tabs in main worktree', async () => {
  const timers = createManualTimers()
  let ptyAlive = true

  const harness = createFakeOrca({
    settings: {
      scope: 'tab',
      manualOnly: true,
      suppressWhenFocused: false,
      deliveryMode: 'orca'
    }
  })
  const controller = createAllDoneNotifyController(harness.orca, {
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    fetchRichAgentContext: async ({ panes }) => {
      const pk = panes?.[0]?.paneKey
      if (pk === 'tab-cli-pty:leaf3') {
        if (ptyAlive) {
          return {
            summary: '',
            title: 'W6-R2-CN-Carbon-Fix',
            agent: 'antigravity',
            kind: 'terminal',
            paneKey: pk,
            workspaceContext: 'research / main',
            isAiSpawned: true,
            isWorktreeAiOwned: false,
            aiSpawnReason: 'cli-automated-pty',
            activeChildCount: 0,
            activeChildPaneKeys: [],
            activeChildTitles: []
          }
        }
        // Tab was closed right after completion so ps no longer finds the row.
        return null
      }
      // Manual tab in the same main worktree, even if ps transiently fails.
      return null
    }
  })
  await controller.refresh()

  // 1. Automated PTY starts working -> background probe records paneKey in knownAiPanes while alive.
  await controller.handleAgentStatusChanged({
    workspaceId: 'ws-alpha',
    workspaceListId: 'ws-alpha',
    paneKey: 'tab-cli-pty:leaf3',
    title: 'W6-R2-CN-Carbon-Fix',
    state: 'working',
    receivedAt: 1000
  })
  await new Promise((resolve) => setImmediate(resolve))

  // 2. Automated PTY finishes and is immediately closed by its coordinator.
  ptyAlive = false
  await controller.handleAgentStatusChanged({
    workspaceId: 'ws-alpha',
    workspaceListId: 'ws-alpha',
    paneKey: 'tab-cli-pty:leaf3',
    title: 'W6-R2-CN-Carbon-Fix',
    state: 'done',
    receivedAt: 2000
  })
  await timers.flushAll()
  assert.equal(harness.notifications.length, 0)
  assert.equal(controller.getSnapshot().history[0]?.status, 'suppressed-ai')

  // 3. A manual tab in the exact same main worktree is NOT poisoned and still notifies!
  await controller.handleAgentStatusChanged({
    workspaceId: 'ws-alpha',
    workspaceListId: 'ws-alpha',
    paneKey: 'tab-manual:leaf9',
    title: 'My Manual Chat',
    state: 'working',
    receivedAt: 3000
  })
  await controller.handleAgentStatusChanged({
    workspaceId: 'ws-alpha',
    workspaceListId: 'ws-alpha',
    paneKey: 'tab-manual:leaf9',
    title: 'My Manual Chat',
    state: 'done',
    receivedAt: 4000
  })
  await timers.flushAll()
  assert.equal(harness.notifications.length, 1)
  assert.match(harness.notifications[0].title, /My Manual Chat/)

  controller.dispose()
})
