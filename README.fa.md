# antigravity-babysit

<p align="center">
  <a href="https://github.com/Nerdy-Prince/antigravity-babysit/stargazers"><img alt="Stars" src="https://img.shields.io/github/stars/Nerdy-Prince/antigravity-babysit?style=flat-square&color=8b5cf6"></a>
  <a href="https://github.com/Nerdy-Prince/antigravity-babysit/network/members"><img alt="Forks" src="https://img.shields.io/github/forks/Nerdy-Prince/antigravity-babysit?style=flat-square&color=22d3ee"></a>
  <a href="https://github.com/Nerdy-Prince/antigravity-babysit/blob/main/LICENSE"><img alt="License" src="https://img.shields.io/github/license/Nerdy-Prince/antigravity-babysit?style=flat-square&color=f59e0b"></a>
  <a href="https://github.com/Nerdy-Prince"><img alt="Author" src="https://img.shields.io/badge/by-Nerdy%20Prince-ec4899?style=flat-square"></a>
  <a href="https://x.com/Nerdy_Prince1"><img alt="X" src="https://img.shields.io/badge/X-%40Nerdy__Prince1-0f172a?style=flat-square&logo=x&logoColor=white"></a>
</p>

**ساختهٔ [Nerdy Prince](https://github.com/Nerdy-Prince)** · **X: [@Nerdy_Prince1](https://x.com/Nerdy_Prince1)** · **مخزن: [antigravity-babysit](https://github.com/Nerdy-Prince/antigravity-babysit)**

نگهبان خودکار برای سشن‌های **آنتی‌گرویتی** — وقتی وسط کار نت قطع می‌شود، برق می‌رود، فیلترشکن می‌افتد یا مدل‌ها `429` / `503` می‌دهند، به محض بازگشت شرایط همان سشن را **در جای خودش** ادامه می‌دهد.

- **سشن خاص را به حالت Babysit ببرید**
- **صف و زنجیرهٔ سشن‌ها (Queue)** — پیام یا سشن جدید را زمان‌بندی کنید تا بعد از تمام شدن یک یا چند سشن (ALL/ANY)، بعد از تأخیر، در زمان مقرر، یا پس از آیتم‌های دیگر صف اجرا شود — هم از داشبورد، هم از CLI و هم مستقیم توسط ایجنت داخل سشن با ابزارهای `queue_*` MCP
- **اولویت مطلق مدل اولیهٔ خودتان (Primary-First)**
- **Failover خودکار در صورت خطای مدل + بازگشت خودکار به مدل اصلی پس از سلامت**
- **ادامهٔ درجا با حفظ کامل تاریخچه (`agy --conversation`)**
- **داشبورد وب دارک و حرفه‌ای با SSE زنده و پیکربندی کامل**
- **پلاگین رسمی Antigravity** — شامل هوک‌های `Stop`/`PostInvocation`، اسکیل `babysit`، و **پنل کناری (Sidecar Panel) با فعال‌سازی تک‌کلیکی (One-Click)** که لیست همهٔ سشن‌ها را نمایش می‌دهد و با یک کلیک هر سشن را وارد حالت Babysit می‌کند.
- **داشبورد وب دارک و حرفه‌ای با SSE زنده و پیکربندی کامل**
- **سرویس systemd برای بالا آمدن خودکار بعد از قطع برق**

## نصب و اجرا (تک‌دستوری از گیت‌هاب)

```sh
git clone https://github.com/Nerdy-Prince/antigravity-babysit
cd antigravity-babysit
./scripts/install.sh
```

این اسکریپت با **صفر وابستگی npm** همه‌چیز را نصب و سرویس systemd را فعال می‌کند:
- دستور `agy-babysit` در `~/.local/bin`
- پلاگین Antigravity (هوک‌ها، اسکیل `babysit`، و **MCP App** برای UI تعاملی داخل خود اپ در سایدبار، پنل کناری و داخل چت)
- سرویس `agy-babysit.service` برای بالا آمدن بعد از قطع برق

> اگر آنتی‌گرویتی از قبل باز است، یک بار ری‌استارتش کن تا پلاگین و پنل داخل اپ جدید بارگذاری شوند.

داخل خود اپ از **سایدبار اصلی** یا منوی `+` پنل کناری، گزینهٔ **Babysit** را باز کن و با یک کلیک روی هر سشن **⚡ Enable Babysit** را بزن.

برای داشبورد وب تکمیلی هم: `agy-babysit dashboard` (آدرس `http://127.0.0.1:4789`).

## افزودن سشن از ترمینال

```sh
agy-babysit add <conversationId> \
  --title "Aron Trading Bot Overnight" \
  --primary "deepseekV4.1flash/deepseek-v4.1-flash:free" \
  --fallbacks "SD/deepseek/deepseek-v4.1-flash-1214:free, SD/deepseek/deepseek-v4.1-flash" \
  --app antigravity
```

برای مستندات کامل انگلیسی و فارسی به [README.md](./README.md) مراجعه کنید.

## صف سشن‌ها (Queue)

می‌توانید به یک سشن پیام بفرستید یا یک سشن جدید بسازید تا **بعد از تمام شدن سشن(های) دیگر**، بعد از تأخیر، یا در یک ساعت مشخص شروع شود:

```sh
# بعد از تمام شدن سشن A و B، پیام به سشن C فرستاده شود
agy-babysit queue add --title "Follow-up analysis" \
  --after <convIdA>,<convIdB> --after-mode all \
  --action send_message --target <convIdC> \
  --message "هر دو سشن تمام شدند؛ حالا خلاصهٔ نهایی را بنویس."

# بعد از تمام شدن سشن A، یک سشن جدید با پیام اول ساخته و Babysit روی آن فعال شود
agy-babysit queue add --title "Phase 2" --after <convIdA> \
  --action create_session --session-title "Phase 2" --babysit \
  --message "فاز دوم را با خروجی فاز قبل شروع کن."

# بعد از ۱۰ دقیقه / در زمان مشخص
agy-babysit queue add --title "Check later" --delay 10m --target <convId> --message "وضعیت را چک کن."
agy-babysit queue list
agy-babysit queue run <id>
agy-babysit queue cancel <id|--all>
```

داخل داشبورد → تب **Queue**، داخل پنل Babysit → تب **Queue**، یا مستقیم توسط ایجنت در هر سشن با ابزارهای MCP:
`queue_add`, `queue_list`, `queue_cancel`, `queue_run_now`, `queue_update`, `queue_remove`.

## مجوز

MIT.

---

<!-- np-star -->
## ⭐ این پروژه را دوست داشتید؟

اگر این پروژه نجات‌بخش کارتان بود، یک **⭐ استار** روی گیت‌هاب بده — همین یک کلیک کمک می‌کند پروژه بیشتر دیده شود و به بقیه هم برسد.

- ⭐ **استار در گیت‌هاب:** [https://github.com/Nerdy-Prince/antigravity-babysit](https://github.com/Nerdy-Prince/antigravity-babysit)
- 🐦 **دنبال کردن در X:** [@Nerdy_Prince1](https://x.com/Nerdy_Prince1)
- 💻 **بقیهٔ پروژه‌های من:** [github.com/Nerdy-Prince](https://github.com/Nerdy-Prince)

> [!NOTE]
> استار زدن عمومی است، اما هیچ اطلاعات شخصی‌ای از تو نمایش نمی‌دهد؛ فقط اسم کاربری‌ات کنار شمارندهٔ استارها دیده می‌شود.
