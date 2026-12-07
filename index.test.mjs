import test from 'node:test'
import assert from 'node:assert/strict'
import { createAllDoneNotifyController } from './index.mjs'

function createFakeOrca(options = {}) {
  const settings = {
    uiLanguage: 'en',
    scope: 'workspace',
    settleDelaySeconds: 2,
    notifyOnAttention: true,
    suppressWhenFocused: true,
    paused: false,
    ...(options.settings ?? {})
  }
  const notifications = []
  const statusUpdates = []
  const panelPosts = []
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
      'agents.list'
    ]
  )

  return {
    notifications,
    statusUpdates,
    panelPosts,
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
    clearTimeout: timers.clearTimeout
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
    clearTimeout: timers.clearTimeout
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
    clearTimeout: timers.clearTimeout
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

test('alerts immediately on blocked/waiting without firing all-done prematurely', async () => {
  const timers = createManualTimers()
  const harness = createFakeOrca()
  const controller = createAllDoneNotifyController(harness.orca, {
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout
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

  assert.equal(harness.notifications.length, 1)
  assert.match(harness.notifications[0].title, /Needs input · feature\/auth/)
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
    clearTimeout: timers.clearTimeout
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
    clearTimeout: timers.clearTimeout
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
    clearTimeout: timers.clearTimeout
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
    clearTimeout: timers.clearTimeout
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
    clearTimeout: timers.clearTimeout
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
    clearTimeout: timers.clearTimeout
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
    clearTimeout: timers.clearTimeout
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
  assert.equal(harness.notifications[0].title, 'Tab done · Claude (feature/auth)')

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
    clearTimeout: timers.clearTimeout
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
  assert.match(harness.notifications[0].title, /^Tab done · Lead \+1/)
  assert.match(harness.notifications[0].body, /All 2 agents in this tab finished/)

  controller.dispose()
})
