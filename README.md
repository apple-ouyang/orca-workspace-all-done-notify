# Workspace All-Done Notify for Orca

Batch agent completion notifications in [Orca](https://orca.dev) so you get **one notification per tab only after every agent, split pane, and subagent inside that tab finishes** — instead of separate pings from each individual turn.

## Features

- **Per-tab all-done batching (default)** — Tracks every split pane, in-process subagent, and orchestrated child/descendant worker (`parentPaneKey` across tabs or worktrees) inside each tab independently: Tab 1 waits until all of its child workers also finish before notifying, without being blocked by unrelated Tab 2.
- **Manual-only completion filter (default on)** — Silences completion alerts from AI-dispatched orchestration workers, CLI/automation-created worktrees, and Bot workspaces, while still alerting immediately if any of them gets `blocked` or `waiting` for approval.
- **Optional workspace & global modes** — Switch `Completion scope` to `Per workspace` or `All workspaces (global)` if you want broader aggregation.
- **Settle grace period** — Configurable 0–30 second grace window (default 3 s) cancels the pending notification if a follow-up turn or subagent starts immediately.
- **Immediate input alerts** — Still notifies right away when any agent enters `blocked` or `waiting` for approval/input, so a workspace never stalls silently.
- **Authoritative double-check** — Before firing, re-checks Orca's `agents.list` / `workspace.list` / `orca worktree ps` status so pre-existing agents and active child workers across worktrees are never missed.
- **Orca-style assistant summary & tab-first titles** — Automatically extracts the agent's latest reply (`lastAssistantMessage` via `orca worktree ps` / `orca agent read`, with `terminal.read` fallback) and puts the Tab title on the left (`<Tab Title> · <repo / workspace>`) so macOS banners never clip what finished.
- **Click-to-focus routing (macOS + panel)** — When [`terminal-notifier`](https://github.com/julienXX/terminal-notifier) is installed on macOS, clicking a notification brings Orca to the front and focuses the exact terminal tab/pane (`terminal.focus`, resolving missing `terminalId` dynamically) or workspace (`workspace.open`), with a stateless `orca` CLI fallback (`orca terminal switch` / `orca worktree activate`) so clicks keep working even after plugin restarts. Note: Orca's Plugin Host API does not yet expose switching between Native Chat tabs inside the same worktree (`stablyai/orca#42069`).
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
| `manualOnly` | `true` | Skip completion alerts for AI-dispatched workers, CLI/automation worktrees, and Bot workspaces (blocked/waiting alerts still fire). |
| `notifyOnAttention` | `true` | Immediately notify when an agent is `blocked` or `waiting` for input. |
| `suppressWhenFocused` | `true` | Skip completion alerts for the currently focused workspace. |
| `deliveryMode` | `auto` | `auto` uses clickable macOS notifications via `terminal-notifier` when installed (with fallback to Orca built-in); `orca` always uses Orca built-in `notifications.show`. |
| `paused` | `false` | Temporarily mute plugin notifications while keeping status tracking active. |

## Development & Tests

```bash
node --test index.test.mjs
orca plugin validate .
orca plugin check .
```

## License

MIT
