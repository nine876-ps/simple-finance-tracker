# Simple Finance Tracker

Track your money in about **2 minutes a week** without logging a single transaction.
Once a week you write down how much is in each account. A Google Sheet works out what you spent,
what you saved and where your net worth is heading.

[![Simple Finance Tracker](docs/screenshot.png)](https://simple-finance-tracker.seredkin.me)

**Website:** https://simple-finance-tracker.seredkin.me

```
spend this week = (last week's balances − this week's balances) + income
```

This repository has:

| Folder | What it is |
|---|---|
| [`bot/`](bot) | An optional Telegram bot: asks for your balances every Monday, writes them into your sheet, sends a summary and answers questions |
| [`site/`](site) | The website |
| [`SETUP_PROMPT.md`](SETUP_PROMPT.md) | A prompt for ChatGPT, Claude or any other assistant to walk you through the bot setup step by step |

## 1. The template (all you really need)

1. Open the template and choose **Make a copy**:
   https://docs.google.com/spreadsheets/d/1sgQQWhlAGxx91o_-v-kHJ6VJzoP3DzYbWszEcKKNjc0/copy
2. Read the **Start here** tab: setup takes about 10 minutes, then 2 minutes a week.

The sheet has no scripts or add-ons. Exchange rates and crypto prices come from Google Finance.

## 2. The Telegram bot (optional)

What it does:

- **Every Monday** it asks for each active account's balance, one at a time, showing the bank or wallet, your last input and the balance now. Buttons: *Same* and *0*. Sums like `120+35.5` work.
- Balances always go to the **current week**; enter any account again any day and the new number replaces the old one. The first balance of a week copies the other accounts' latest balances, so the sheet always shows where you stand now.
- When all accounts are in, it sends the **key figures**: net worth, cash by currency, bank by bank, crypto, liabilities, weekly spend (last week, medians, averages), savings rate.
- `/week`, `/month`, `/3months`, `/6months`: what changed over that period (net worth, income, spend, rate effects, savings).
- `/income 2500 EUR salary` adds income at any time, into the right week.
- `/summary` (where you stand now), `/balances`, `/accounts` (all accounts; tap one to update), `/undo`, `/help`.
- **Questions** in plain language ("spend by month this year", "how much do I have in USD?"). This part is optional and uses Claude (Anthropic API). Claude gets only your question and the sheet's *structure* and writes one spreadsheet formula. The formula runs inside your sheet and the bot sends you its result. **Claude never sees your amounts.** The formula is checked before it runs: no internet functions, only the finance tabs.

Only you can use it: the bot answers just the Telegram account you name in `OWNER_USERNAME`, and only in a private chat.
On the first `/start` it locks to that account's permanent numeric ID, so changing your @username later doesn't hand it to anyone.

### What you need (about 20 minutes, all free except Claude questions)

| | Where | Cost |
|---|---|---|
| Your copy of the template | Google Sheets | free |
| A Google service account (a robot Google account the bot uses to edit your sheet) | Google Cloud Console | free |
| A Telegram bot token | @BotFather in Telegram | free |
| A Vercel account (runs the bot) | vercel.com, Hobby plan | free |
| An Anthropic API key (optional, for questions) | console.anthropic.com | a few cents per question |

### Step by step

Not technical? Paste [`SETUP_PROMPT.md`](SETUP_PROMPT.md) into ChatGPT, Claude or Gemini and it will walk you through these steps one at a time.

**1. Copy the template** (see above) and open your copy. The sheet ID is the long part of its address:
`https://docs.google.com/spreadsheets/d/`**`THIS_PART`**`/edit`.

**2. Create a Google service account**

1. Open https://console.cloud.google.com/ and create a project (any name).
2. Enable the **Google Sheets API**: https://console.cloud.google.com/apis/library/sheets.googleapis.com → *Enable*.
3. Go to *IAM & Admin → Service Accounts → Create service account*. Any name, no roles needed → *Done*.
4. Open the new service account → *Keys → Add key → Create new key → JSON*. A `.json` file downloads. Keep it private: it is the key to your sheet.
5. Copy the service account's email (it looks like `name@project.iam.gserviceaccount.com`).

**3. Share your sheet with that email** as **Editor** (Share button in Google Sheets). Untick "Notify people".

**4. Create the Telegram bot**: in Telegram open **@BotFather** → `/newbot` → choose a name and a username → copy the token.
Optional but recommended: `/setjoingroups` → your bot → *Disable*.

**5. (Optional) Anthropic API key** for questions: https://console.anthropic.com/ → *API keys → Create key*. Add a few dollars of credit.

**6. Deploy**

[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2Fnine876-ps%2Fsimple-finance-tracker%2Ftree%2Fmain%2Fbot&project-name=finance-bot&repository-name=finance-bot&env=TELEGRAM_BOT_TOKEN,OWNER_USERNAME,SHEET_ID,GOOGLE_SERVICE_ACCOUNT,ANTHROPIC_API_KEY,CRON_SECRET&envDescription=See%20the%20table%20under%20Environment%20variables&envLink=https%3A%2F%2Fgithub.com%2Fnine876-ps%2Fsimple-finance-tracker%23environment-variables)

The button copies this repository into your GitHub account and asks for the variables below.

#### Environment variables

| Name | Value |
|---|---|
| `TELEGRAM_BOT_TOKEN` | the token from @BotFather |
| `OWNER_USERNAME` | your own Telegram username, without @ (the only account the bot will answer) |
| `SHEET_ID` | your copy's ID from step 1 |
| `GOOGLE_SERVICE_ACCOUNT` | the whole content of the `.json` key file from step 2 (paste it as is) |
| `ANTHROPIC_API_KEY` | your Anthropic key, or `none` to turn questions off |
| `CRON_SECRET` | any long random text, e.g. from https://www.random.org/strings/ . Vercel uses it to call the weekly check-in, so nobody else can |

Optional: `ANTHROPIC_MODEL` (default `claude-opus-5-5`).

**7. Finish the setup**: open `https://YOUR-PROJECT.vercel.app/api/bot?task=setup`. It connects the bot to Telegram
and checks your sheet. You should see `"ok": true`.

**8. In Telegram**, open your bot and press **Start**. It answers with the list of commands. Type `/balances` to try it.

### When the weekly message comes

Vercel runs the check-in on **Mondays at 07:00 UTC** (Vercel's free plan may run it any time within that hour).
To change it, edit `schedule` in [`bot/vercel.json`](bot/vercel.json) in your copy of the repository
([cron syntax](https://crontab.guru/); the free plan allows at most one run per day). You can always start it yourself with `/balances`.

The bot uses the time zone set in your sheet (*File → Settings*) to decide which week it is.

### Updating

The *Deploy with Vercel* button copies the code into your own GitHub repository, so updates don't arrive by themselves.
To update: in your copy, open `api/bot.ts`, click *Edit*, replace everything with the
[latest version](https://raw.githubusercontent.com/nine876-ps/simple-finance-tracker/main/bot/api/bot.ts) and commit.
Vercel redeploys; then open `/api/bot?task=setup` once to refresh the command menu.
What changed: [changelog](https://simple-finance-tracker.seredkin.me/changelog).

### Troubleshooting

| What you see | Fix |
|---|---|
| setup says `Missing environment variables` | add them in Vercel → Project → Settings → Environment Variables, then *Redeploy* |
| setup says `can't open the sheet` | share the sheet with the service account email as Editor; check `SHEET_ID` |
| setup says `not the Simple Finance Tracker template` | `SHEET_ID` points to another sheet; use your copy of the template |
| `Google sign-in failed` | `GOOGLE_SERVICE_ACCOUNT` isn't the full JSON key; paste the whole file again |
| the bot doesn't answer `/start` | `OWNER_USERNAME` must be your exact Telegram username; you need a username set in Telegram settings |
| no Monday message | check Vercel → Project → *Cron Jobs*; make sure `CRON_SECRET` is set |
| "Questions are off" | set `ANTHROPIC_API_KEY` and redeploy |

To move the bot to another Telegram account: delete the hidden **BotState** tab in your sheet (*View → Hidden sheets*), change `OWNER_USERNAME`, redeploy, press Start from the new account.

### Privacy

- Your balances go from Telegram to your own Vercel function to your own Google Sheet. Nothing is stored anywhere else.
- Telegram bot chats are not end-to-end encrypted, so Telegram's servers see the messages, as with any bot.
- With questions on, Anthropic receives your question, the sheet's column layout and your account names, never your amounts.

### Local check

```bash
cd bot && npm install && npm run check
```

## License

MIT. See [LICENSE](LICENSE).
