import { execFile as execFileCallback, spawn as spawnCallback } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFileCallback)
const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_SOURCE_PATH = path.join(PLUGIN_DIR, 'overlay-banner.swift')
const DEFAULT_ICON_PATH = path.join(PLUGIN_DIR, 'assets', 'icon.png')
const BINARY_PREFIX = 'overlay-banner-'
const MAX_STORED_TARGETS = 100
const READY_TIMEOUT_MS = 5_000
const COMPILE_TIMEOUT_MS = 35_000

export const VALID_OVERLAY_POSITIONS = new Set([
  'top-left',
  'top-right',
  'bottom-left',
  'bottom-right'
])

export const VALID_OVERLAY_SCREENS = new Set(['largest', 'mouse', 'main'])

export function normalizeOverlayPosition(value) {
  return VALID_OVERLAY_POSITIONS.has(value) ? value : 'top-left'
}

export function normalizeOverlayScreen(value) {
  return VALID_OVERLAY_SCREENS.has(value) ? value : 'largest'
}

export function resolveSwiftcPath(options = {}) {
  const platform = options.platform ?? process.platform
  if (platform !== 'darwin') {
    return null
  }
  const exists = options.existsSync ?? existsSync
  const candidates = ['/usr/bin/swiftc', '/opt/homebrew/bin/swiftc']
  for (const candidate of candidates) {
    if (exists(candidate)) {
      return candidate
    }
  }
  return null
}

export function defaultOverlayCacheDir(homedir = os.homedir()) {
  return path.join(homedir, 'Library', 'Caches', 'orca-workspace-all-done-notify')
}

export function computeOverlaySourceHash(sourcePath = DEFAULT_SOURCE_PATH) {
  const content = readFileSync(sourcePath)
  return createHash('sha256').update(content).digest('hex').slice(0, 12)
}

export function createMacOverlayManager(options = {}) {
  const orca = options.orca
  const platform = options.platform ?? process.platform
  const execFile = options.execFile ?? execFileAsync
  const spawn = options.spawn ?? spawnCallback
  const exists = options.existsSync ?? existsSync
  const onFocus = options.onFocus ?? (async () => {})
  const sourcePath = options.sourcePath ?? DEFAULT_SOURCE_PATH
  const iconPath = options.iconPath ?? (exists(DEFAULT_ICON_PATH) ? DEFAULT_ICON_PATH : null)
  const cacheDir = options.cacheDir ?? defaultOverlayCacheDir()
  const swiftcPath =
    options.swiftcPath !== undefined
      ? options.swiftcPath
      : resolveSwiftcPath({ platform, existsSync: exists })

  const targetsById = new Map()
  let compilePromise = null
  let cachedBinaryPath = null
  let child = null
  let readyPromise = null
  let stdoutBuffer = ''
  let disposed = false

  function isSupported() {
    return platform === 'darwin' && Boolean(swiftcPath) && exists(sourcePath)
  }

  function rememberTarget(target) {
    const id = randomBytes(12).toString('hex')
    if (target) {
      targetsById.set(id, target)
      if (targetsById.size > MAX_STORED_TARGETS) {
        const oldestKey = targetsById.keys().next().value
        if (oldestKey) {
          targetsById.delete(oldestKey)
        }
      }
    }
    return id
  }

  function pruneOldBinaries(keepFilename) {
    try {
      for (const name of readdirSync(cacheDir)) {
        if (name.startsWith(BINARY_PREFIX) && name !== keepFilename) {
          try {
            unlinkSync(path.join(cacheDir, name))
          } catch {
            // Ignore cleanup races.
          }
        }
      }
    } catch {
      // Ignore missing cache dir.
    }
  }

  async function ensureBinary() {
    if (disposed || !isSupported()) {
      return null
    }
    if (cachedBinaryPath && exists(cachedBinaryPath)) {
      return cachedBinaryPath
    }
    if (compilePromise) {
      return compilePromise
    }

    compilePromise = (async () => {
      const hash = computeOverlaySourceHash(sourcePath)
      const filename = `${BINARY_PREFIX}${hash}`
      const targetPath = path.join(cacheDir, filename)
      if (exists(targetPath)) {
        cachedBinaryPath = targetPath
        return targetPath
      }

      mkdirSync(cacheDir, { recursive: true })
      const tmpPath = path.join(cacheDir, `${filename}.tmp-${process.pid}-${Date.now()}`)
      try {
        await execFile(
          swiftcPath,
          ['-O', '-framework', 'AppKit', sourcePath, '-o', tmpPath],
          { timeout: COMPILE_TIMEOUT_MS }
        )
        renameSync(tmpPath, targetPath)
        cachedBinaryPath = targetPath
        pruneOldBinaries(filename)
        return targetPath
      } catch (error) {
        try {
          if (exists(tmpPath)) {
            unlinkSync(tmpPath)
          }
        } catch {
          // Ignore temp cleanup failure.
        }
        throw error
      }
    })().finally(() => {
      compilePromise = null
    })

    return compilePromise
  }

  function handleStdoutChunk(chunk) {
    stdoutBuffer += chunk.toString('utf8')
    let newlineIndex = stdoutBuffer.indexOf('\n')
    while (newlineIndex !== -1) {
      const line = stdoutBuffer.slice(0, newlineIndex).trim()
      stdoutBuffer = stdoutBuffer.slice(newlineIndex + 1)
      if (line) {
        try {
          const event = JSON.parse(line)
          if (event?.type === 'click' && typeof event.id === 'string') {
            const target = targetsById.get(event.id)
            targetsById.delete(event.id)
            if (target) {
              void onFocus(target).catch((err) => {
                orca?.log?.(
                  `[workspace-all-done-notify] overlay focus failed: ${err?.message ?? String(err)}`
                )
              })
            }
          } else if (event?.type === 'dismiss' && typeof event.id === 'string') {
            targetsById.delete(event.id)
          }
        } catch {
          // Ignore non-JSON lines.
        }
      }
      newlineIndex = stdoutBuffer.indexOf('\n')
    }
  }

  async function ensureProcess() {
    if (disposed) {
      throw new Error('overlay manager disposed')
    }
    if (child && !child.killed && child.exitCode === null && child.stdin?.writable) {
      return child
    }
    if (readyPromise) {
      return readyPromise
    }

    readyPromise = (async () => {
      const binaryPath = await ensureBinary()
      if (!binaryPath || disposed) {
        throw new Error('macOS overlay binary unavailable')
      }

      const proc = spawn(binaryPath, ['--daemon'], {
        stdio: ['pipe', 'pipe', 'pipe']
      })
      proc.unref?.()
      stdoutBuffer = ''

      await new Promise((resolve, reject) => {
        let settled = false
        let initialBuf = ''
        const timer = setTimeout(() => {
          if (!settled) {
            settled = true
            cleanupListeners()
            reject(new Error('overlay helper startup timeout'))
          }
        }, READY_TIMEOUT_MS)
        timer.unref?.()

        const onData = (chunk) => {
          initialBuf += chunk.toString('utf8')
          let idx = initialBuf.indexOf('\n')
          while (idx !== -1) {
            const line = initialBuf.slice(0, idx).trim()
            initialBuf = initialBuf.slice(idx + 1)
            if (line) {
              try {
                const evt = JSON.parse(line)
                if (evt?.type === 'ready') {
                  if (!settled) {
                    settled = true
                    clearTimeout(timer)
                    cleanupListeners()
                    if (initialBuf) {
                      handleStdoutChunk(Buffer.from(initialBuf, 'utf8'))
                    }
                    resolve()
                    return
                  }
                }
              } catch {
                // Keep waiting for ready line.
              }
            }
            idx = initialBuf.indexOf('\n')
          }
        }

        const onError = (err) => {
          if (!settled) {
            settled = true
            clearTimeout(timer)
            cleanupListeners()
            reject(err)
          }
        }

        const onExit = (code, signal) => {
          if (!settled) {
            settled = true
            clearTimeout(timer)
            cleanupListeners()
            reject(new Error(`overlay helper exited before ready (code=${code}, signal=${signal})`))
          }
        }

        function cleanupListeners() {
          proc.stdout?.off('data', onData)
          proc.off('error', onError)
          proc.off('exit', onExit)
        }

        proc.stdout?.on('data', onData)
        proc.on('error', onError)
        proc.on('exit', onExit)
      })

      child = proc
      proc.stdout?.on('data', handleStdoutChunk)
      proc.stderr?.on('data', (chunk) => {
        const text = chunk.toString('utf8').trim()
        if (text) {
          orca?.log?.(`[workspace-all-done-notify] overlay stderr: ${text}`)
        }
      })
      proc.on('exit', () => {
        if (child === proc) {
          child = null
        }
      })
      proc.on('error', (err) => {
        orca?.log?.(`[workspace-all-done-notify] overlay process error: ${err?.message ?? String(err)}`)
        if (child === proc) {
          child = null
        }
      })

      return proc
    })().finally(() => {
      readyPromise = null
    })

    return readyPromise
  }

  function prewarm() {
    if (!isSupported() || disposed) {
      return
    }
    void ensureBinary().catch((err) => {
      orca?.log?.(
        `[workspace-all-done-notify] overlay prewarm failed (will fall back to system notifications): ${err?.message ?? String(err)}`
      )
    })
  }

  async function send({
    title,
    subtitle,
    body,
    groupId,
    position = 'top-left',
    screen = 'largest',
    durationSeconds = 0,
    accent = 'normal',
    sound = true,
    clearAllLabel,
    moreLabelTemplate,
    focusTarget = null
  }) {
    if (!isSupported()) {
      throw new Error('macOS overlay is not supported in this environment')
    }
    const proc = await ensureProcess()
    const id = rememberTarget(focusTarget)
    const payload = {
      type: 'show',
      id,
      groupId: groupId ? String(groupId) : undefined,
      title: String(title ?? ''),
      subtitle: subtitle ? String(subtitle) : undefined,
      body: body ? String(body) : undefined,
      position: normalizeOverlayPosition(position),
      screen: normalizeOverlayScreen(screen),
      durationSeconds:
        typeof durationSeconds === 'number' && Number.isFinite(durationSeconds)
          ? Math.max(0, Math.min(60, durationSeconds))
          : 0,
      accent: accent === 'attention' ? 'attention' : 'normal',
      sound: sound !== false,
      iconPath: iconPath ?? undefined,
      clearAllLabel: clearAllLabel ? String(clearAllLabel) : undefined,
      moreLabelTemplate: moreLabelTemplate ? String(moreLabelTemplate) : undefined
    }
    const line = `${JSON.stringify(payload)}\n`
    await new Promise((resolve, reject) => {
      proc.stdin.write(line, 'utf8', (err) => {
        if (err) {
          reject(err)
        } else {
          resolve()
        }
      })
    })
    return { delivered: true, transport: 'macos-overlay' }
  }

  function dispose() {
    disposed = true
    targetsById.clear()
    if (child) {
      const proc = child
      child = null
      try {
        proc.stdin?.end()
      } catch {
        // Ignore pipe close error.
      }
      try {
        proc.kill('SIGTERM')
      } catch {
        // Ignore already-exited process.
      }
    }
  }

  return {
    isSupported,
    ensureBinary,
    prewarm,
    send,
    dispose
  }
}
