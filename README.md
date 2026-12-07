# Simple Finance Tracker

[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)
[![Latest release](https://img.shields.io/github/v/release/nine876-ps/simple-finance-tracker)](https://github.com/nine876-ps/simple-finance-tracker/releases)

Track your money in about **2 minutes a week** without logging a single transaction.
Once a week you write down how much is in each account. A Google Sheet works out what you spent,
what you saved and where your net worth is heading.

<!-- TODO(screenshot): add a Telegram check-in / question screenshot in the bot section. Owner decision pending. -->
[![The Dashboard tab of the demo sheet: net worth 13,964.72 EUR, last week's spend, medians and savings rate (made-up numbers)](docs/dashboard.png)](https://simple-finance-tracker.seredkin.me/demo?s=github)

*The Dashboard of the [demo sheet](https://simple-finance-tracker.seredkin.me/demo?s=github), with made-up numbers.*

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

## How questions stay private

The bot can answer questions like "spend by month this year" with Claude, without Claude ever seeing an amount.
The model gets the *shape* of your sheet, writes one formula, and your sheet does the maths:

```mermaid
sequenceDiagram
    participant You
    participant Bot as Your bot (your Vercel)
    participant Claude
    participant Sheet as Your Google Sheet
    You->>Bot: "spend by month this year"
    Bot->>Claude: question + sheet structure + account names (no amounts)
    Claude->>Bot: one Google Sheets formula
    Bot->>Bot: allow-list check: no internet functions, only the finance tabs
    Bot->>Sheet: write the formula into a temporary hidden tab
    Sheet->>Bot: the result (the tab is deleted right after)
    Bot->>You: the result, with the formula underneath
```

1. **[`writeFormula`](bot/api/bot.ts#L415-L438)** sends Claude the question, a description of the tabs and columns,
   your account names with their type and currency, your base currency and today's date. Nothing else.
2. **[`checkFormula`](bot/api/bot.ts#L389-L401)** rejects any formula that uses a function outside an allow-list
   (no `IMPORT*`, `HYPERLINK`, `IMAGE`, `GOOGLEFINANCE`, no URLs) or a tab outside the finance tabs.
3. **[`runFormula`](bot/api/bot.ts#L441-L451)** runs it in a temporary hidden tab and deletes the tab in `finally`.
4. If the result is an error, Claude gets only the error code (such as `#N/A`) for one retry, never the data.

**Who sees what.** Anthropic: the items in step 1 and, on a retry, the formula and its error code. Telegram: your
chat with the bot, including the balances you type (bot chats are not end-to-end encrypted). Vercel: runs your copy
of the code; balances pass through it and are not stored. Google: your sheet, as before; the bot's service account
can open only the sheets you share with it. Set `ANTHROPIC_API_KEY` to `none` and nothing goes to Anthropic at all.

**Architecture: one file, no database.** The whole bot is [`bot/api/bot.ts`](bot/api/bot.ts) (about 700 lines),
deployed as one Vercel function plus a weekly cron. Its only state (your Telegram ID and the account it is asking
about) lives in a hidden `BotState` tab of your own sheet.

## 1. The template (all you really need)

1. Open the template and choose **Make a copy**:
   https://simple-finance-tracker.seredkin.me/copy?s=github
2. **Settings** tab: choose your base currency.
3. **Accounts** tab: list every account with its type (Cash, Bank, Crypto, Liability) and currency.
4. **Balances** tab: enter this week's balance for each account. Spending appears from your second week.

The **Start here** tab inside explains each step: setup takes about 10 minutes, then 2 minutes a week.

What the sheet shows:

- weekly and monthly spending, worked out from balances and income;
- your normal week: medians over 4 weeks, 12 weeks and all time, plus averages;
- savings rate (`1 − spend ÷ income` over 12 weeks, adjustable) and a by-month table;
- net worth and its history, by type, currency, bank and country;
- exchange-rate and crypto price effects, kept apart from spending;
- a two-year projection with four scenarios.

The sheet has no scripts or add-ons. Rates come from Google Finance for every week: EUR, USD, GBP, CHF, PLN, BTC and
ETH are preloaded, and you can add more codes (up to 25) as long as Google Finance prices them. Stablecoins count as USD.

## 2. The Telegram bot (optional)

What it does:

- **Every Monday** it asks about the week that has just ended. First it lists your accounts with last week's balances: tick the ones that changed, or tap **Same as last week** if nothing did. The unticked accounts keep their balance; the ticked ones are asked one at a time (buttons *Same* and *0*; sums like `120+35.5` work).
- Answers to the Monday check-in go to the **week that has just ended** (your last snapshot day). Everything else (`/balances`, `/accounts`, any other day) goes to the **current week**; enter any account again and the new number replaces the old one. The first balance of a week copies the other accounts' latest balances, so the sheet always shows where you stand now.
- When all accounts are in, it sends the **key figures**: net worth, cash by currency, bank by bank, crypto, liabilities, weekly spend (last week, medians, averages), savings rate.
- `/week`, `/month`, `/3months`, `/6months`: what changed over that period (net worth, income, spend, rate effects, savings).
- `/income 2500 EUR salary` adds income at any time, into the right week.
- `/summary` (where you stand now), `/balances`, `/accounts` (all accounts; tap one to update), `/undo`, `/help`.
- **Questions** in plain language ("spend by month this year", "how much do I have in USD?"). This part is optional and uses Claude (Anthropic API). Claude gets only your question and the sheet's *structure* and writes one spreadsheet formula. The formula runs inside your sheet and the bot sends you its result. **Claude never sees your amounts.** The formula is checked before it runs: no internet functions, only the finance tabs.

Only you can use it: the bot answers just the Telegram account you name in `OWNER_USERNAME`, and only in a private chat.
On the first `/start` it locks to that account's permanent numeric ID, so changing your @username later doesn't hand it to anyone.

**Not a developer?** Follow the [step-by-step bot setup guide](https://simple-finance-tracker.seredkin.me/guides/telegram-finance-bot-google-sheets): the same steps with every click described,
in plain words.

### What you need (about 20 minutes, all free except Claude questions)

| | Where | Cost |
|---|---|---|
| Your copy of the template | Google Sheets | free |
| A Google service account (a robot Google account the bot uses to edit your sheet) | Google Cloud Console | free |
| A Telegram bot token | @BotFather in Telegram | free |
| A Vercel account (runs the bot) | vercel.com, Hobby plan | free |
| An Anthropic API key (optional, for questions) | console.anthropic.com | a few cents per question |

### Step by step

Not technical? Use the [setup guide](https://simple-finance-tracker.seredkin.me/guides/telegram-finance-bot-google-sheets#setup), or paste [`SETUP_PROMPT.md`](SETUP_PROMPT.md) into ChatGPT, Claude or Gemini and it will walk you through these steps one at a time.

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

[![Deploy with Vercel](https://vercel.com/button)](https://simple-finance-tracker.seredkin.me/deploy?s=github)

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
To change it, edit `schedule` in `vercel.json` in your copy of the repository (here: [`bot/vercel.json`](bot/vercel.json))
([cron syntax](https://crontab.guru/); the free plan allows at most one run per day). You can always start it yourself with `/balances`.

The bot uses the time zone set in your sheet (*File → Settings*) to decide which week it is.

**Which week your answers go to.** Your weeks end on the weekday of the first date in *Balances* (in an empty sheet
the template picks the coming Sunday). Answers to the Monday check-in go to the latest week that has ended by the
day you answer: with Sunday weeks, the Sunday just before; with Monday weeks, that Monday. The check-in stays on
that week until it is complete or you type `/balances`, which starts over in the current week (the week that ends
on or after today). All other inputs go to the current week. If a later week already exists and only carried an
account's old balance forward, it is updated too. Details:
[which week your answers go to](https://simple-finance-tracker.seredkin.me/guides/telegram-finance-bot-google-sheets#week).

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

See [How questions stay private](#how-questions-stay-private) at the top. In short: your balances go from Telegram
to your own Vercel function to your own Google Sheet and are not stored anywhere else; Anthropic never sees amounts.

### Local check

```bash
cd bot && npm install && npm run check
```

## Guides

Plain-English guides on the website:

- [How to track your net worth in Google Sheets](https://simple-finance-tracker.seredkin.me/guides/net-worth-tracker-google-sheets)
- [Budgeting without tracking transactions](https://simple-finance-tracker.seredkin.me/guides/budget-without-tracking-transactions)
- [How to calculate spending from your bank balances](https://simple-finance-tracker.seredkin.me/guides/calculate-spending-from-balances)
- [How to calculate your savings rate](https://simple-finance-tracker.seredkin.me/guides/savings-rate)
- [A multi-currency net worth spreadsheet](https://simple-finance-tracker.seredkin.me/guides/multi-currency-net-worth-spreadsheet)
- [Crypto and bank accounts in one sheet](https://simple-finance-tracker.seredkin.me/guides/track-crypto-and-bank-accounts)
- [A 2-minute weekly money check-in](https://simple-finance-tracker.seredkin.me/guides/weekly-money-check-in)
- [The Telegram bot, with the full setup](https://simple-finance-tracker.seredkin.me/guides/telegram-finance-bot-google-sheets)

## Feedback and contributing

Questions, bugs and ideas: [open an issue](https://github.com/nine876-ps/simple-finance-tracker/issues/new).
Use Issues for questions too.

Welcome: bot fixes, new period commands, clearer bot messages, translations of bot messages.
Out of scope: spending categories, bank import, anything that sends your data to a new place.
The template is generated by a separate script, so changes to the sheet itself go through an issue rather than a
pull request.

## License

MIT. See [LICENSE](LICENSE).
