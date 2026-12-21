# Antigravity Babysit

<p align="center">
  <a href="https://github.com/Nerdy-Prince/antigravity-babysit/stargazers"><img alt="Stars" src="https://img.shields.io/github/stars/Nerdy-Prince/antigravity-babysit?style=flat-square&color=8b5cf6"></a>
  <a href="https://github.com/Nerdy-Prince/antigravity-babysit/network/members"><img alt="Forks" src="https://img.shields.io/github/forks/Nerdy-Prince/antigravity-babysit?style=flat-square&color=22d3ee"></a>
  <a href="https://github.com/Nerdy-Prince/antigravity-babysit/blob/main/LICENSE"><img alt="License" src="https://img.shields.io/github/license/Nerdy-Prince/antigravity-babysit?style=flat-square&color=f59e0b"></a>
  <img alt="Node" src="https://img.shields.io/badge/Node-%3E%3D18-10b981?style=flat-square&logo=node.js&logoColor=white">
  <a href="https://github.com/Nerdy-Prince"><img alt="Author" src="https://img.shields.io/badge/by-Nerdy%20Prince-ec4899?style=flat-square"></a>
  <a href="https://x.com/Nerdy_Prince1"><img alt="X" src="https://img.shields.io/badge/X-%40Nerdy__Prince1-0f172a?style=flat-square&logo=x&logoColor=white"></a>
</p>

**Made by [Nerdy Prince](https://github.com/Nerdy-Prince)** · **X: [@Nerdy_Prince1](https://x.com/Nerdy_Prince1)** · **Repo: [antigravity-babysit](https://github.com/Nerdy-Prince/antigravity-babysit)**

Keep your Google Antigravity sessions alive through **network drops, power cuts, proxy failures, upstream 429/503 rate limits, and sudden model outages**.

Select any session to **babysit**. Babysit watches it continuously, detects interruptions instantly (via Antigravity plugin hooks + conversation SQLite telemetry + boot-crash recovery), waits until connectivity is back, and **resumes the exact conversation in-place** — **always prioritizing your original primary model first**, failing over only when necessary and automatically restoring the primary as soon as it recovers.

---

## فارسی

### چرا Antigravity Babysit؟
اگر از منطقه‌ای با اینترنت ناپایدار، قطعی مکرر برق، افتادن پروکسی/فیلترشکن یا محدودیت‌های سقف مدل‌های رایگان (`429` / `503`) کار می‌کنید، سشن‌های طولانی ناگهان وسط کار متوقف می‌شوند.

Babysit دقیقاً همین را در **سطح سشن** حل می‌کند:

- **حالت Babysit روی سشن انتخابی** — فقط سشن‌های مهم شما محافظت می‌شوند.
- **اولویت مطلق مدل اصلی (Primary-First)** — همیشه ابتدا مدل پایه‌ای که خودتان انتخاب کردید امتحان می‌شود.
- **Failover خودکار مدل** — در صورت دریافت `429` / `503` / سقف مصرف، مدل کول‌داون می‌شود (حتی با خواندن `reset after ...`) و به لیست fallback می‌رود.
- **بازگشت خودکار به مدل اصلی** — وقتی مدل اصلی دوباره سالم شد، خودکار از fallback برمی‌گردد.
- **مقاوم در برابر قطعی اینترنت و برق** — Health Probe مداوم روی گیت‌وی محلی و اینترنت؛ در زمان قطعی متوقف می‌شود و به محض بازگشت ادامه می‌دهد. بازیابی پس از قطع برق/کرش هم با فلگ `shutdownClean` و صف دیسکی `spool` انجام می‌شود.
- **ادامهٔ درجا با حفظ کامل تاریخچه** — با `agy --app_data_dir <target> --conversation <id> --model <model> -p "..."` همان سشن اصلی ادامه پیدا می‌کند.
- **داشبورد وب حرفه‌ای** — داشبورد دارک با استریم زندهٔ SSE، انتخاب سشن، تست زندهٔ مدل‌ها و تنظیمات کامل.

### راه‌اندازی سریع (تک‌دستوری از گیت‌هاب)

```bash
git clone https://github.com/Nerdy-Prince/antigravity-babysit
cd antigravity-babysit
./scripts/install.sh
```

اسکریپت نصب خودش کارهای زیر را با **صفر وابستگی npm** انجام می‌دهد:
- لینک کردن دستور `agy-babysit` در `~/.local/bin`
- نصب پلاگین Antigravity (هوک‌های `Stop`/`PostInvocation`، اسکیل `babysit`، و **MCP App رسمی** با UI داخل خود اپ در سایدبار، پنل کناری و داخل چت)
- نصب و فعال‌سازی سرویس systemd کاربری برای بالا آمدن خودکار بعد از قطع برق

> **یک بار آنتی‌گرویتی باز را ری‌استارت کن** تا پلاگین، پنل سایدبار و MCP App جدید بارگذاری شوند.

#### استفاده داخل خود اپ آنتی‌گرویتی
- از **سایدبار اصلی اپ** یا منوی `+` در پنل کناری، گزینهٔ **Babysit** را باز کن.
- یا در چت بگو `babysit this session` / از ابزار MCP با نام `babysit_panel` استفاده کن.
- لیست همهٔ سشن‌ها داخل خود اپ لود می‌شود و با یک کلیک روی **⚡ Enable Babysit** هر سشن وارد حالت خودکار بازیابی می‌شود.

#### پنل وب تکمیلی (اختیاری)
```bash
agy-babysit dashboard   # http://127.0.0.1:4789
```

افزودن سشن از خط فرمان:

```bash
agy-babysit add <conversationId> \
  --title "Aron Trading Bot Overnight" \
  --primary "deepseekV4.1flash/deepseek-v4.1-flash:free" \
  --fallbacks "SD/deepseek/deepseek-v4.1-flash-1214:free, SD/deepseek/deepseek-v4.1-flash" \
  --app antigravity
```

آدرس داشبورد: **http://127.0.0.1:4789**

### صف سشن‌ها (Queue) — شروع خودکار سشن یا ارسال پیام بعد از پایان سشن‌ها

با Queue می‌توانید پیام یا سشن جدیدی را طوری زمان‌بندی کنید که **بعد از idle/تمام شدن یک یا چند سشن** (حالت `all` یا `any`)، بعد از تأخیر، در زمان مشخص، یا بعد از آیتم‌های قبلی صف اجرا شود. ارسال پیام از طریق Language Server آنتی‌گرویتی (`SendUserCascadeMessage`) و ساخت سشن از طریق (`CreateConversation`) انجام می‌شود و در صورت نیاز به CLI برمی‌گردد.

```bash
# After sessions A and B finish, send a message to session C
agy-babysit queue add --title "Follow-up analysis" \
  --after <convIdA>,<convIdB> --after-mode all \
  --action send_message --target <convIdC> \
  --message "Both sessions finished — write the final summary."

# After A finishes, create a new session with prompt and enable Babysit
agy-babysit queue add --title "Phase 2" --after <convIdA> \
  --action create_session --session-title "Phase 2" --babysit \
  --message "Start phase 2 using phase 1's outputs."

agy-babysit queue list
agy-babysit queue run <id>
agy-babysit queue cancel <id | --all>
```

- **Agent access:** MCP tools `queue_add`, `queue_list`, `queue_cancel`, `queue_run_now`, `queue_update`, `queue_remove` — any agent inside a session can schedule or inspect queues directly.
- **UI:** Dashboard → **Queue** tab, and the in-app Babysit panel → **Queue** tab / **Queue Message** quick form.
- **Reliability:** crash-safe step progress, retry with backoff, network gating via the Babysit prober, and dependency chaining between queue items.

---

## English

### Why Antigravity Babysit?

If you work from a region with unstable connectivity, frequent proxy/VPN drops, power cuts, or upstream free-tier limits, long agent sessions silently break mid-turn.

Babysit solves this at the **session level**:

- **Per-session Babysit mode** — pick exactly which conversations are critical; everything else stays untouched.
- **Primary-first policy** — Babysit always tries the base model you originally selected first.
- **Automatic model failover** — if the primary returns `429` / `503` / quota / expired window, Babysit cools down that model (honoring `reset after ...` hints), moves to your fallback list, and continues.
- **Automatic primary restoration** — while on fallback, Babysit probes the primary periodically and switches back as soon as it is healthy.
- **Network & power-cut survival** — probes local gateway + internet; holds recovery while offline and resumes automatically when connectivity returns. Survives daemon restart after power loss via `shutdownClean` flag and disk `spool`.
- **Seamless in-place resume** — uses `agy --app_data_dir <target> --conversation <id> --model <model> -p "..."` so full conversation history stays intact.
- **Antigravity plugin hooks & MCP App panel** — ships with lifecycle hooks (`Stop` / `PostInvocation`), a `babysit` skill, and a native **MCP App** (`babysit_panel`) that opens inside Antigravity's left sidebar, side pane, and inline chat — one click to enable or pause Babysit for any session.
- **Live Control Dashboard** — modern dark glassmorphic web UI with live SSE event stream, session discovery, model probing, failover controls, and configuration.

### 1. Requirements

- Node.js **>= 18** (Node 22+ enables zero-dependency SQLite telemetry via `node:sqlite`; older Node falls back to directory scanning).
- Antigravity CLI (`agy`) installed and authenticated.

### 2. One-Command Install (from GitHub, zero npm dependencies)

```bash
git clone https://github.com/Nerdy-Prince/antigravity-babysit
cd antigravity-babysit
./scripts/install.sh
```

This installs:
1. The `agy-babysit` CLI symlink in `~/.local/bin`
2. The Antigravity plugin at `~/.gemini/config/plugins/antigravity-babysit` containing:
   - Lifecycle hooks (`Stop` / `PostInvocation`) with disk spool fallback
   - `babysit` skill
   - Native **MCP App** (`babysit_panel`) with interactive in-app UI in the left sidebar, aux pane, and inline chat — **no npm install required**
3. The `agy-babysit.service` systemd user unit enabled and started

> Restart Antigravity once if it was already running so it picks up the new plugin and MCP App.

Inside the Antigravity app, open **Babysit** from the left sidebar or the side-pane `+` menu, then click **⚡ Enable Babysit** on any session — one click.

### 2b. Run the Web Dashboard / Daemon

```bash
git clone https://github.com/Nerdy-Prince/antigravity-babysit
cd antigravity-babysit

# Open the dashboard (auto-starts the daemon in background if needed)
node bin/agy-babysit.mjs dashboard

# Or run daemon directly
node bin/agy-babysit.mjs daemon
```

Dashboard URL: **http://127.0.0.1:4789**

Optional global link:

```bash
npm link
agy-babysit dashboard
```

### 3. Babysit a Session

**From the Dashboard:**
1. Go to **Babysat Sessions** → choose **Antigravity 2.0**, **CLI**, or **IDE**.
2. Find your conversation and click **Babysit**.
3. Choose your **Primary Base Model**, add fallback models in order, and save.

**From the CLI:**

```bash
agy-babysit add <conversationId> \
  --title "Aron Trading Bot Overnight" \
  --primary "deepseekV4.1flash/deepseek-v4.1-flash:free" \
  --fallbacks "SD/deepseek/deepseek-v4.1-flash-1214:free, SD/deepseek/deepseek-v4.1-flash" \
  --app antigravity
```

### 4. Auto-Start on Boot (systemd user service)

```bash
agy-babysit install-service --yes
systemctl --user daemon-reload
systemctl --user enable --now agy-babysit.service
```

### 5. Install Antigravity Plugin (Hooks + Skill)

```bash
agy-babysit install-plugin
```

Installs into `~/.gemini/config/plugins/antigravity-babysit` and provides:
- `Stop` / `PostInvocation` hooks detecting abnormal terminations and alerting the daemon (or spooling to disk if daemon is down).
- A `babysit` skill so you can tell the agent: *"babysit this session"*.

---

## How Recovery Works

1. **Detection**
   - Hook signal (`POST /api/signal` from `Stop`/`PostInvocation`).
   - SQLite telemetry watcher on `conversations/<id>.db` (detects new `ERROR_MESSAGE` steps).
   - Daemon boot recovery (`shutdownClean === false` after crash/power loss).
   - Spool file replay (hooks firing while daemon was down).
   - Manual trigger via UI or CLI.

2. **Gating**
   - Offline probe → `waiting_network`, zero model quota wasted.
   - Exponential backoff with jitter protects against flapping networks.
   - Per-session hourly recovery cap (default `20/hour`) protects quota.

3. **Primary-First Resume**
   - Always tries `primaryModel` first.
   - On `429 / free_tier_limit_reached`: parses reset duration (`(reset after 1m 35s)`), sets cooldown, and tries the next model in `fallbackModels` → default fallbacks → discovered gateway models.
   - On success: status returns to `watching`, outputs live event, updates recovery stats.

4. **Automatic Primary Restoration**
   - While on fallback, Babysit re-probes primary every `primaryReprobeMs` (default 60s) and restores it without interrupting the session once healthy.

---

## CLI Reference

```text
agy-babysit daemon [--port 4789] [--host 127.0.0.1]   Start watchdog + web dashboard
agy-babysit dashboard [--no-open]                     Open dashboard (starts daemon if needed)
agy-babysit status                                    Show daemon, network, and sessions
agy-babysit add <conversationId> [--title ...] [--primary ...] [--fallbacks ...] [--app ...]
agy-babysit list                                      List babysat sessions
agy-babysit pause <sessionId>                         Pause babysitting
agy-babysit resume <sessionId>                        Resume babysitting
agy-babysit recover <sessionId> [--cause manual]     Trigger recovery immediately
agy-babysit remove <sessionId>                        Remove session from babysitting
agy-babysit conversations [--app antigravity]         List discovered conversations
agy-babysit models [--refresh]                        List models and cooldowns
agy-babysit probe                                     Run immediate network/gateway probe
agy-babysit install-service [--yes]                   Install systemd user unit
agy-babysit install-plugin                            Install Antigravity plugin hooks + skill
agy-babysit signal <conversationId> --cause <reason>  Send interruption signal
```

---

## REST & SSE API

| Endpoint | Method | Description |
| --- | --- | --- |
| `/api/status` | GET | Daemon stats, network probe, sessions, models, events, config |
| `/events` | GET | Live Server-Sent Events stream |
| `/api/sessions` | GET / POST | List or create babysat sessions |
| `/api/sessions/:id` | GET / PATCH / DELETE | Inspect, update, or remove session |
| `/api/sessions/:id/pause` | POST | Pause session |
| `/api/sessions/:id/resume` | POST | Resume session |
| `/api/sessions/:id/recover` | POST | Force immediate recovery |
| `/api/sessions/:id/restore-primary` | POST | Switch back to primary model |
| `/api/conversations?app=antigravity` | GET | Discover Antigravity/CLI/IDE sessions |
| `/api/models?refresh=1` | GET | List gateway models & cooldowns |
| `/api/models/probe` | POST | Probe a single model live |
| `/api/probe/run` | POST | Run immediate connectivity probe |
| `/api/signal` | POST | Signal interruption (hooks/external scripts) |
| `/api/config` | GET / PUT | Read or update configuration |
| `/api/export` | GET | Export configuration + sessions (no secrets) |

---

## Configuration

Stored at `~/.config/agy-babysit/config.json` (override with `AGY_BABYSIT_HOME`).
State stored at `~/.local/state/agy-babysit/state.json`.

Key settings (editable from Settings UI):

- `engine.checkIntervalMs` — watchdog tick frequency (default `3000`).
- `engine.baseBackoffMs` / `engine.maxBackoffMs` — exponential retry backoff (`5000` / `120000`).
- `engine.maxConcurrency` — concurrent recovery runs (default `2`).
- `engine.primaryReprobeMs` — how often to check primary health while on fallback (`60000`).
- `probe.gatewayUrl` — local gateway health target (default `http://127.0.0.1:20128`).
- `probe.requireInternet` — wait for external internet probes too (default `false`).
- `recovery.primaryFirst` / `recovery.autoRestorePrimary` — both `true` by default.
- `recovery.defaultFallbacks` — model list applied to sessions without custom fallbacks.
- `recovery.defaultContinuationPrompt` — prompt injected on recovery (supports `{cause}` and `{model}` placeholders).

---

## Testing

```bash
npm run lint
npm test
```

Runs syntax checks and 10 automated unit tests covering model priority, 429/503 failover, primary restoration, offline gating, rate limits, and stream parsing.

---

## Security & Privacy

- Binds to `127.0.0.1` by default — never exposed to the network.
- Config and state files are created with `0600` permissions.
- No API keys are hardcoded; gateway keys are read at runtime from your local Antigravity/9Router config and never logged.
- `/api/export` strips proxy credentials.

---

## License

MIT.

---

<!-- np-star -->
## ⭐ Like this project?

If this project saved your session, please consider leaving a **⭐ star** on GitHub.
It costs you nothing, but it helps others in unstable-network regions discover it — and it's a huge motivation to keep improving.

- ⭐ **Star on GitHub:** [https://github.com/Nerdy-Prince/antigravity-babysit](https://github.com/Nerdy-Prince/antigravity-babysit)
- 🐦 **Follow on X:** [@Nerdy_Prince1](https://x.com/Nerdy_Prince1)
- 💻 **More of my projects:** [github.com/Nerdy-Prince](https://github.com/Nerdy-Prince)
