import { execFile as execFileCallback } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import http from 'node:http'
import { promisify } from 'node:util'
import {
  createMacOverlayManager,
  normalizeOverlayPosition,
  normalizeOverlayScreen
} from './overlay.mjs'
import { resolveOrcaCliPath } from './summary.mjs'

const execFileAsync = promisify(execFileCallback)
const ORCA_MACOS_BUNDLE_ID = 'com.stablyai.orca'
const MAX_STORED_TOKENS = 100

function shellQuote(value) {
  return `'${String(value ?? '').replace(/'/g, `'\\''`)}'`
}

/**
 * terminal-notifier parses CLI flags via Objective-C NSUserDefaults, which interprets
 * values starting with `(`, `{`, `<`, `[` or `-` as OpenStep plists / flags and drops
 * them (`command: (null)`). Prefix leading special chars safely so text stays a string.
 */
export function sanitizeTerminalNotifierText(value) {
  const str = String(value ?? '')
  if (/^[(\[{<-]/.test(str)) {
    return `\\${str}`
  }
  return str
}

export function buildCliFocusFallbackCommand(focusTarget, orcaCliPath) {
  if (!focusTarget || typeof focusTarget !== 'object' || !orcaCliPath) {
    return null
  }
  const cli = shellQuote(orcaCliPath)
  if (typeof focusTarget.terminalId === 'string' && focusTarget.terminalId.trim()) {
    return `${cli} terminal switch --terminal ${shellQuote(focusTarget.terminalId.trim())} >/dev/null 2>&1`
  }
  const rawWorktree =
    (typeof focusTarget.worktreeId === 'string' && focusTarget.worktreeId.trim()) ||
    (typeof focusTarget.workspaceId === 'string' && focusTarget.workspaceId.trim()) ||
    ''
  if (!rawWorktree || rawWorktree.startsWith('folder:')) {
    return null
  }
  const selector = rawWorktree.startsWith('identity:') ? rawWorktree : `id:${rawWorktree}`
  return `${cli} worktree activate --worktree ${shellQuote(selector)} >/dev/null 2>&1`
}

export function resolveTerminalNotifierPath(options = {}) {
  const platform = options.platform ?? process.platform
  if (platform !== 'darwin') {
    return null
  }
  const exists = options.existsSync ?? existsSync
  const candidates = [
    '/opt/homebrew/bin/terminal-notifier',
    '/usr/local/bin/terminal-notifier'
  ]
  for (const candidate of candidates) {
    if (exists(candidate)) {
      return candidate
    }
  }
  return null
}

export function createDesktopNotifier(options = {}) {
  const orca = options.orca
  const platform = options.platform ?? process.platform
  const execFile = options.execFile ?? execFileAsync
  const onFocus = options.onFocus ?? (async () => {})
  const terminalNotifierPath =
    options.terminalNotifierPath !== undefined
      ? options.terminalNotifierPath
      : resolveTerminalNotifierPath({ platform, existsSync: options.existsSync })
  const orcaCliPath =
    options.orcaCliPath !== undefined
      ? options.orcaCliPath
      : resolveOrcaCliPath({ existsSync: options.existsSync })
  const overlayManager =
    options.overlayManager !== undefined
      ? options.overlayManager
      : createMacOverlayManager({
          orca,
          platform,
          execFile,
          spawn: options.spawn,
          existsSync: options.existsSync,
          swiftcPath: options.swiftcPath,
          cacheDir: options.overlayCacheDir,
          onFocus
        })

  const targetsByToken = new Map()
  let server = null
  let serverPort = null
  let startPromise = null
  let disposed = false

  function rememberFocusTarget(target) {
    const token = randomBytes(16).toString('hex')
    targetsByToken.set(token, { ...target, createdAt: Date.now() })
    if (targetsByToken.size > MAX_STORED_TOKENS) {
      const oldestKey = targetsByToken.keys().next().value
      if (oldestKey) {
        targetsByToken.delete(oldestKey)
      }
    }
    return token
  }

  async function ensureCallbackServer() {
    if (disposed || platform !== 'darwin' || !terminalNotifierPath) {
      return null
    }
    if (serverPort !== null) {
      return serverPort
    }
    if (startPromise) {
      return startPromise
    }
    startPromise = new Promise((resolve) => {
      const srv = http.createServer((req, res) => {
        if (req.method !== 'POST' || !req.url?.startsWith('/focus/')) {
          res.statusCode = 404
          res.end('not found')
          return
        }
        const token = req.url.slice('/focus/'.length).trim()
        const target = targetsByToken.get(token)
        if (!target) {
          res.statusCode = 404
          res.end('expired')
          return
        }
        res.statusCode = 200
        res.end('ok')
        void onFocus(target).catch((err) => {
          orca?.log?.(`[workspace-all-done-notify] focus failed: ${err?.message ?? String(err)}`)
        })
      })
      srv.on('error', () => {
        server = null
        serverPort = null
        resolve(null)
      })
      srv.listen(0, '127.0.0.1', () => {
        const addr = srv.address()
        if (addr && typeof addr === 'object' && typeof addr.port === 'number') {
          server = srv
          serverPort = addr.port
          srv.unref?.()
          resolve(serverPort)
        } else {
          srv.close()
          resolve(null)
        }
      })
    }).finally(() => {
      startPromise = null
    })
    return startPromise
  }

  async function activateOrcaApp() {
    if (platform !== 'darwin') {
      return
    }
    try {
      await execFile('/usr/bin/open', ['-b', ORCA_MACOS_BUNDLE_ID], { timeout: 3_000 })
    } catch {
      // Ignore if Orca bundle is not installed under the default bundle ID.
    }
  }

  async function send({
    title,
    subtitle,
    body,
    groupId,
    focusTarget,
    deliveryMode = 'overlay',
    overlayPosition = 'top-left',
    overlayScreen = 'largest',
    overlayDurationSeconds = 0,
    accent = 'normal',
    clearAllLabel,
    moreLabelTemplate
  }) {
    const canUseOverlay =
      platform === 'darwin' &&
      deliveryMode === 'overlay' &&
      Boolean(overlayManager?.isSupported?.())

    if (canUseOverlay) {
      try {
        return await overlayManager.send({
          title,
          subtitle,
          body,
          groupId,
          position: normalizeOverlayPosition(overlayPosition),
          screen: normalizeOverlayScreen(overlayScreen),
          durationSeconds: overlayDurationSeconds,
          accent,
          sound: true,
          clearAllLabel,
          moreLabelTemplate,
          focusTarget
        })
      } catch (error) {
        orca?.log?.(
          `[workspace-all-done-notify] macOS overlay failed, falling back to system notification: ${error?.message ?? String(error)}`
        )
      }
    }

    const canUseTerminalNotifier =
      platform === 'darwin' &&
      Boolean(terminalNotifierPath) &&
      deliveryMode !== 'orca'

    if (canUseTerminalNotifier) {
      try {
        const port = focusTarget ? await ensureCallbackServer() : null
        const args = [
          '-title',
          sanitizeTerminalNotifierText(title),
          '-message',
          sanitizeTerminalNotifierText(body || title),
          '-sound',
          'default'
        ]
        if (subtitle) {
          args.push('-subtitle', sanitizeTerminalNotifierText(subtitle))
        }
        if (groupId) {
          args.push('-group', `orca-all-done:${groupId}`)
        }
        if (port !== null && focusTarget) {
          const token = rememberFocusTarget(focusTarget)
          const callbackUrl = `http://127.0.0.1:${port}/focus/${token}`
          const cliFallback = buildCliFocusFallbackCommand(focusTarget, orcaCliPath)
          // Never start -execute with `(` — NSUserDefaults treats leading `(` as a plist array and drops it!
          const focusStep = cliFallback
            ? `if ! /usr/bin/curl -fsS -m 2 -X POST ${shellQuote(callbackUrl)} >/dev/null 2>&1; then ${cliFallback}; fi`
            : `/usr/bin/curl -fsS -m 2 -X POST ${shellQuote(callbackUrl)} >/dev/null 2>&1`
          args.push(
            '-activate',
            ORCA_MACOS_BUNDLE_ID,
            '-execute',
            `${focusStep}; /usr/bin/open -b ${shellQuote(ORCA_MACOS_BUNDLE_ID)} >/dev/null 2>&1`
          )
        } else if (focusTarget) {
          const cliFallback = buildCliFocusFallbackCommand(focusTarget, orcaCliPath)
          if (cliFallback) {
            args.push(
              '-activate',
              ORCA_MACOS_BUNDLE_ID,
              '-execute',
              `${cliFallback}; /usr/bin/open -b ${shellQuote(ORCA_MACOS_BUNDLE_ID)} >/dev/null 2>&1`
            )
          } else {
            args.push('-activate', ORCA_MACOS_BUNDLE_ID)
          }
        } else {
          args.push('-activate', ORCA_MACOS_BUNDLE_ID)
        }
        await execFile(terminalNotifierPath, args, { timeout: 5_000 })
        return { delivered: true, transport: 'terminal-notifier' }
      } catch (error) {
        orca?.log?.(
          `[workspace-all-done-notify] terminal-notifier failed, falling back to Orca notifications.show: ${error?.message ?? String(error)}`
        )
      }
    }

    const combinedBody = subtitle && body && !body.startsWith(subtitle) ? `${subtitle} — ${body}` : body
    const result = await orca.host.call('notifications.show', {
      title: title.slice(0, 120),
      body: combinedBody ? combinedBody.slice(0, 1000) : undefined
    })
    return { delivered: Boolean(result?.delivered), transport: 'orca' }
  }

  function dispose() {
    disposed = true
    targetsByToken.clear()
    overlayManager?.dispose?.()
    if (server) {
      try {
        server.close()
      } catch {
        // Ignore close errors.
      }
      server = null
      serverPort = null
    }
  }

  async function focusViaCli(focusTarget) {
    if (!focusTarget || typeof focusTarget !== 'object' || !orcaCliPath) {
      return { focused: false }
    }
    if (typeof focusTarget.terminalId === 'string' && focusTarget.terminalId.trim()) {
      try {
        await execFile(
          orcaCliPath,
          ['terminal', 'switch', '--terminal', focusTarget.terminalId.trim()],
          { timeout: 4_000 }
        )
        return { focused: true, via: 'cli:terminal-switch' }
      } catch {
        // Fall through to worktree activation.
      }
    }
    const rawWorktree =
      (typeof focusTarget.worktreeId === 'string' && focusTarget.worktreeId.trim()) ||
      (typeof focusTarget.workspaceId === 'string' && focusTarget.workspaceId.trim()) ||
      ''
    if (rawWorktree && !rawWorktree.startsWith('folder:')) {
      const selector = rawWorktree.startsWith('identity:') ? rawWorktree : `id:${rawWorktree}`
      try {
        await execFile(orcaCliPath, ['worktree', 'activate', '--worktree', selector], {
          timeout: 4_000
        })
        return { focused: true, via: 'cli:worktree-activate' }
      } catch {
        // Ignore CLI fallback failures.
      }
    }
    return { focused: false }
  }

  function prewarmOverlay() {
    overlayManager?.prewarm?.()
  }

  return {
    send,
    activateOrcaApp,
    focusViaCli,
    prewarmOverlay,
    hasOverlay: () => Boolean(overlayManager?.isSupported?.()),
    hasTerminalNotifier: () => Boolean(terminalNotifierPath),
    getCallbackPort: () => serverPort,
    dispose
  }
}
