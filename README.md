# Workspace All-Done Notify for Orca

Batch agent completion notifications in [Orca](https://orca.dev) so you get **one notification per tab only after every agent, split pane, and subagent inside that tab finishes** — instead of separate pings from each individual turn.

## Features

- **Per-tab all-done batching (default)** — Tracks every split pane, in-process subagent, and orchestrated child/descendant worker (`parentPaneKey` across tabs or worktrees) inside each tab independently: Tab 1 waits until all of its child workers also finish before notifying, without being blocked by unrelated Tab 2.
- **Manual-only filter (default on)** — Silences both completion and blocked/waiting alerts from AI-dispatched orchestration workers (including settled `foldedChild` / `activity.childOf` panes), CLI/automation-created worktrees, CLI-launched automated terminals, and Bot workspaces.
- **Optional workspace & global modes** — Switch `Completion scope` to `Per workspace` or `All workspaces (global)` if you want broader aggregation.
- **Settle grace period** — Configurable 0–30 second grace window (default 3 s) cancels the pending notification if a follow-up turn or subagent starts immediately.
- **Immediate input alerts** — Still notifies right away when any agent enters `blocked` or `waiting` for approval/input, so a workspace never stalls silently.
- **Authoritative double-check** — Before firing, re-checks Orca's `agents.list` / `workspace.list` / `orca worktree ps` status so pre-existing agents and active child workers across worktrees are never missed.
- **Orca-style assistant summary & tab-first titles** — Automatically extracts the agent's latest reply (`lastAssistantMessage` via `orca worktree ps` / `orca agent read`, with `terminal.read` fallback) and puts the Tab title on the left (`<Tab Title> · <repo / workspace>`) so macOS banners never clip what finished.
- **Persistent collapsible macOS floating stack (default top-left)** — Renders a native non-activating AppKit HUD banner (`NSPanel`) pinned in your chosen screen corner (`top-left`, `top-right`, `bottom-left`, or `bottom-right`) without stealing keyboard focus or appearing in Cmd+Tab. Multiple alerts automatically collapse into a stacked deck showing the latest card plus a `+N` badge, smoothly expand when you hover your mouse over them (with a one-click `Clear all` bar), and support left-click jump-to-tab, `×` / right-click dismiss, and optional auto-dismiss (`overlayDurationSeconds`). Automatically falls back to `terminal-notifier` / Orca built-in notifications on non-macOS systems or if `swiftc` is unavailable.
- **Click-to-focus routing (macOS + panel)** — Clicking a floating banner or [`terminal-notifier`](https://github.com/julienXX/terminal-notifier) notification brings Orca to the front and focuses the exact terminal tab/pane (`terminal.focus`, resolving missing `terminalId` dynamically) or workspace (`workspace.open`), with a stateless `orca` CLI fallback (`orca terminal switch` / `orca worktree activate`) so clicks keep working even after plugin restarts. Note: Orca's Plugin Host API does not yet expose switching between Native Chat tabs inside the same worktree (`stablyai/orca#42069`).
- **Status bar & bilingual sidebar panel** — Live count of running/attention agents, clickable workspace & notification history cards, and one-click Pause/Resume (`en` and `zh-CN`, following Orca's locale).

## Recommended Setup

1. Install this plugin from the Orca Plugin Directory or via CLI:
   ```bash
   orca plugin install apple-ouyang/orca-workspace-all-done-notify
   ```
2. Open **Orca Settings → Notifications** and turn off native **Agent Task Complete** notifications if you want to avoid duplicate per-agent alerts while using this plugin.

## Settings

| Setting | Default | Description |
| --- | --- | --- |
| `uiLanguage` | `auto` | Panel and notification language (`auto`, `en`, `zh-CN`). |
| `scope` | `tab` | `tab` notifies per tab (all split panes + subagents in that tab); `workspace` waits per workspace; `global` waits for all workspaces. |
| `settleDelaySeconds` | `3` | Grace window (0–30 s) before sending the batched completion alert. |
| `manualOnly` | `true` | Skip both completion and blocked/waiting alerts for AI-dispatched workers, CLI/automation worktrees, CLI-launched automated terminals, and Bot workspaces. |
| `notifyOnAttention` | `true` | Immediately notify when an agent is `blocked` or `waiting` for input. |
| `suppressWhenFocused` | `true` | Skip completion alerts for the currently focused workspace. |
| `deliveryMode` | `overlay` | `overlay` renders a non-activating macOS floating banner in a custom corner (with automatic fallback to `terminal-notifier` / Orca built-in); `auto` uses clickable macOS system notifications via `terminal-notifier` with fallback; `orca` always uses Orca built-in `notifications.show`. |
| `overlayPosition` | `top-left` | Screen corner for the floating banner (`top-left`, `top-right`, `bottom-left`, `bottom-right`). |
| `overlayScreen` | `largest` | Which monitor to show the floating banner on (`largest` display by default, `mouse` cursor display, or `main` primary display). |
| `overlayDurationSeconds` | `0` | `0` (default) pins banners in the corner until clicked or closed (collapsing multiple alerts into a hover-to-expand deck); set `1`–`60` to auto-dismiss (hovering pauses the timer). |
| `paused` | `false` | Temporarily mute plugin notifications while keeping status tracking active. |

## Development & Tests

```bash
node --test index.test.mjs
orca plugin validate .
orca plugin check .
```

## License

MIT
