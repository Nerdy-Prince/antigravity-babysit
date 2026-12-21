---
name: babysit
description: >
  Enable or control the Antigravity Babysit watchdog for the current conversation.
  Use when the user asks to babysit a session, survive network/power outages,
  auto-recover from model rate-limits (429/503), or fail over while prioritizing
  the original primary model.
---

# Babysit — Session Auto-Recovery Skill

When the user asks to "babysit" the current session or enable automatic recovery / failover:

1. Determine the current `conversationId` (usually `ANTIGRAVITY_CONVERSATION_ID` env var or conversation metadata).
2. Determine the user's selected primary model (from `--model`, `/model`, or current context).
3. Run the CLI to register the session with the local Babysit daemon:

```sh
agy-babysit add <conversationId> \
  --title "<short title>" \
  --primary "<primary-model-id>" \
  --fallbacks "<fallback1>,<fallback2>" \
  --app antigravity
```

Or simply open the **Babysit** panel inside Antigravity (from the left sidebar, the side-pane `+` menu, or by asking the agent to open `babysit_panel`) and click **Enable Babysit** on any session — one click.

4. Ensure the daemon is running (`agy-babysit status`, or start it with `agy-babysit daemon` / systemd user service).
5. Tell the user:
   - The session is now protected by Babysit.
   - Their primary model always has #1 priority.
   - If a network drop, power cut, or 429/503 occurs, Babysit waits for connectivity and automatically resumes this conversation with their original prompt context.
   - Dashboard URL: `http://127.0.0.1:4789`
