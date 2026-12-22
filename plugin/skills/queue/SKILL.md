---
name: queue
description: >
  Schedule and manage Antigravity session queues — send a message to a session
  after one or more sessions finish, create a new session on a trigger, or chain
  queued tasks. Use when the user asks to queue a message/session for later,
  run something after another conversation completes, or inspect/cancel queued
  tasks. Built by Nerdy Prince.
---

# Queue — Session Chaining & Scheduled Messages

Babysit includes a durable queue engine that lives in the same local daemon.
You (the agent) can use the `queue_*` MCP tools directly from any conversation,
or use the `agy-babysit queue` CLI / Dashboard **Queue** tab.

## What it can do

- **Wait for sessions to finish** (`after_sessions` / `after_session` / `after_any_session`) — wait until all (or any) listed conversation IDs become idle, then act.
- **Send a message to an existing session** (`send_message`) — delivered directly to Antigravity via `SendUserCascadeMessage` (or `agy --conversation` CLI fallback).
- **Create a new session with a prompt** (`create_session`) — via `CreateConversation` (optionally auto-enable Babysit on it).
- **Chain queue items** (`after_queue_item` / `dependsOn`).
- **Timed triggers**: `after_delay` (`--delay 30s`, `--delay 10m`) or `at_time` (`--at "2026-12-23 09:00"`).
- **Multiple messages in order** with `stepDelaySec` between them.
- **Retries & backoff**, network gating via the Babysit prober, and crash recovery.

## MCP tools (agent-facing)

- `queue_list` — list items (optional `status` filter).
- `queue_add` — schedule a new item. Common patterns:
  - Send message after sessions finish:
    `queue_add({ title: "Continue report", triggerType: "after_sessions", afterSessions: ["<convA>", "<convB>"], afterMode: "all", actionType: "send_message", targetConversationId: "<target>", messages: ["Please summarize the results."] })`
  - Create new session after one session finishes:
    `queue_add({ title: "Follow-up build", triggerType: "after_session", afterSessions: ["<convA>"], actionType: "create_session", newSessionTitle: "Next phase", messages: ["Start phase 2 using the outputs above."], babysit: true })`
  - Delay / scheduled time:
    `queue_add({ title: "Nightly check", triggerType: "at_time", atTime: "+2h", actionType: "send_message", targetConversationId: "<conv>", messages: ["Run the nightly checks."] })`
- `queue_cancel` — cancel one (`id`) or all (`all: true`).
- `queue_run_now` — force immediate execution.
- `queue_update` — edit title/trigger/action/priority.
- `queue_remove` — delete an item.

## CLI

```sh
agy-babysit queue list
agy-babysit queue add --title "..." --after <convIdA>,<convIdB> --after-mode all \
  --action send_message --target <convId> --message "Continue from where the previous sessions stopped."
agy-babysit queue run <id>
agy-babysit queue cancel <id | --all>
agy-babysit queue remove <id>
```

## Notes

- The current conversation ID is available in `ANTIGRAVITY_CONVERSATION_ID`.
- Target session IDs can be discovered with `babysit_panel_state` or `agy-babysit conversations --live`.
- The daemon listens on `http://127.0.0.1:4789` (Dashboard → **Queue** tab).
- Built by **Nerdy Prince** — https://github.com/Nerdy-Prince/antigravity-babysit · X: https://x.com/Nerdy_Prince1
