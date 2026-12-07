# Workspace All-Done Notify for Orca

Batch agent completion notifications in [Orca](https://orca.dev) so you get **one notification only after every agent (including subagents and background tasks) in a workspace finishes** — instead of separate pings from each individual agent turn.

## Features

- **Per-workspace all-done batching (default)** — Tracks every agent pane in a workspace and waits until all of them settle into `done` (including combined child/subagent work) before sending one summary notification.
- **Optional global mode** — Switch `Completion scope` to `All workspaces (global)` to be notified once every running agent across all Orca workspaces finishes.
- **Settle grace period** — Configurable 0–30 second grace window (default 3 s) cancels the pending notification if a follow-up turn or subagent starts immediately.
- **Immediate input alerts** — Still notifies right away when any agent enters `blocked` or `waiting` for approval/input, so a workspace never stalls silently.
- **Authoritative double-check** — Before firing, re-checks Orca's `agents.list` / `workspace.list` status so pre-existing agents started before plugin activation are never missed.
- **Status bar & bilingual sidebar panel** — Live count of running/attention agents, per-workspace pane status breakdown, notification history, and one-click Pause/Resume (`en` and `zh-CN`, following Orca's locale).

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
| `scope` | `workspace` | `workspace` notifies per workspace; `global` waits for all workspaces. |
| `settleDelaySeconds` | `3` | Grace window (0–30 s) before sending the batched completion alert. |
| `notifyOnAttention` | `true` | Immediately notify when an agent is `blocked` or `waiting` for input. |
| `suppressWhenFocused` | `true` | Skip completion alerts for the currently focused workspace. |
| `paused` | `false` | Temporarily mute plugin notifications while keeping status tracking active. |

## Development & Tests

```bash
node --test index.test.mjs
orca plugin validate .
orca plugin check .
```

## License

MIT
