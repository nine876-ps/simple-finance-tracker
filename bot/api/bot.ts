// Simple Finance Tracker: Telegram bot for the Google Sheets template.
//
//   POST /api/bot                 Telegram webhook (checked with a secret derived from the bot token)
//   GET  /api/bot?task=weekly     Vercel Cron, Mondays (see vercel.json): asks for this week's balances
//   GET  /api/bot?task=setup      run once after deploying: registers the webhook and the command menu
//
// No database: the owner's Telegram id is stored in a hidden "BotState" tab of your own sheet.
// Questions: Claude gets only the question and the sheet's structure and writes ONE formula. The formula runs
// inside your sheet and the bot sends you the result, so Claude never sees your amounts.
import Anthropic from "@anthropic-ai/sdk";
import { waitUntil } from "@vercel/functions";

const env = (k: string) => process.env[k] ?? "";
const SHEET = env("SHEET_ID");
const OWNER_USERNAME = env("OWNER_USERNAME").replace(/^@/, "").toLowerCase();
const MODEL = env("ANTHROPIC_MODEL") || "claude-opus-5-5";
// Questions are optional: leave ANTHROPIC_API_KEY empty (or "none") to turn them off.
const anthropic = env("ANTHROPIC_API_KEY").startsWith("sk-") ? new Anthropic({ apiKey: env("ANTHROPIC_API_KEY") }) : null;

// ---------- Telegram ----------
async function tg(method: string, body: Record<string, unknown>) {
  const r = await fetch(`https://api.telegram.org/bot${env("TELEGRAM_BOT_TOKEN")}/${method}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const j = await r.json();
  if (!j.ok) console.error(method, j.description);
  return j;
}
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const send = (chat: string | number, text: string, extra: Record<string, unknown> = {}) =>
  tg("sendMessage", { chat_id: chat, text, parse_mode: "HTML", disable_web_page_preview: true, ...extra });

async function webhookSecret() { // stable per bot, never stored anywhere
  const h = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`webhook:${env("TELEGRAM_BOT_TOKEN")}`));
  return Array.from(new Uint8Array(h), (b) => b.toString(16).padStart(2, "0")).join("").slice(0, 48);
}

// ---------- Google Sheets (service account, no extra libraries) ----------
let gtoken: { token: string; exp: number } | null = null;
const b64url = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
function serviceAccount() {
  const raw = env("GOOGLE_SERVICE_ACCOUNT").trim();
  return JSON.parse(raw.startsWith("{") ? raw : atob(raw)); // the JSON key file, pasted as is or base64
}
async function googleToken(): Promise<string> {
  if (gtoken && gtoken.exp > Date.now() + 60_000) return gtoken.token;
  const sa = serviceAccount();
  const now = Math.floor(Date.now() / 1000);
  const enc = (o: unknown) => b64url(new TextEncoder().encode(JSON.stringify(o)));
  const unsigned = enc({ alg: "RS256", typ: "JWT" }) + "." + enc({
    iss: sa.client_email, scope: "https://www.googleapis.com/auth/spreadsheets",
    aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3600,
  });
  const der = Uint8Array.from(atob(sa.private_key.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "")), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey("pkcs8", der, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(unsigned)));
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${unsigned}.${b64url(sig)}` }),
  });
  const j = await r.json();
  if (!j.access_token) throw new Error(`Google sign-in failed: ${j.error_description ?? j.error}`);
  gtoken = { token: j.access_token, exp: Date.now() + j.expires_in * 1000 };
  return gtoken.token;
}
async function gs(path: string, init: RequestInit = {}) {
  const r = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${SHEET}${path}`, {
    ...init, headers: { Authorization: `Bearer ${await googleToken()}`, "Content-Type": "application/json" },
  });
  const j = await r.json();
  if (!r.ok) throw new Error(`Google Sheets ${r.status}: ${j.error?.message}`);
  return j;
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = any[];
async function getRange(range: string, formatted = false): Promise<Row[]> {
  const q = formatted ? "valueRenderOption=FORMATTED_VALUE"
    : "valueRenderOption=UNFORMATTED_VALUE&dateTimeRenderOption=SERIAL_NUMBER";
  return (await gs(`/values/${encodeURIComponent(range)}?${q}`)).values ?? [];
}
const putRange = (range: string, values: Row[], input = "RAW") =>
  gs(`/values/${encodeURIComponent(range)}?valueInputOption=${input}`, { method: "PUT", body: JSON.stringify({ values }) });
const clearRange = (range: string) => gs(`/values/${encodeURIComponent(range)}:clear`, { method: "POST", body: "{}" });
const batch = (requests: unknown[]) => gs(":batchUpdate", { method: "POST", body: JSON.stringify({ requests }) });

// ---------- bot state in a hidden tab of the sheet ----------
async function stateValue(key: string): Promise<string> {
  try {
    const rows = await getRange("BotState!A1:B20");
    return String(rows.find((r) => r[0] === key)?.[1] ?? "");
  } catch { return ""; }
}
async function setStateValue(key: string, value: string) {
  const rows = await getRange("BotState!A1:B20");
  const i = rows.findIndex((r) => r[0] === key);
  const row = i >= 0 ? i + 1 : rows.length + 1;
  await putRange(`BotState!A${row}:B${row}`, [[key, value]]);
}

// ---------- dates: sheet serial numbers in the sheet's own time zone ----------
const DAY = 86_400_000;
let tz = "";
async function sheetNow() {
  if (!tz) tz = (await gs("?fields=properties.timeZone")).properties.timeZone || "UTC";
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", {
    timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(new Date()).map((x) => [x.type, x.value]));
  return (Date.UTC(+p.year, +p.month - 1, +p.day) - Date.UTC(1899, 11, 30)) / DAY;
}
const fmtDate = (s: number) => {
  const d = new Date(Date.UTC(1899, 11, 30) + s * DAY);
  return `${String(d.getUTCDate()).padStart(2, "0")}.${String(d.getUTCMonth() + 1).padStart(2, "0")}.${d.getUTCFullYear()}`;
};
const fmtNum = (n: number) => n.toLocaleString("en-GB", { maximumFractionDigits: 8 });
async function baseCurrency() {
  try { return String((await getRange("BaseCur"))[0]?.[0] || "EUR"); } catch { return "EUR"; }
}

// ---------- this week's state, all derived from the sheet ----------
type Acc = { name: string; currency: string; index: number };
async function state() {
  const [accRows, balRows, first, today] = await Promise.all([
    getRange("Accounts!A2:F"), getRange("Balances!A2:D"), getRange("Settings!B2"), sheetNow(),
  ]);
  const accounts: Acc[] = accRows
    .map((r, i) => ({ name: String(r[0] ?? ""), currency: String(r[4] ?? ""), active: r[5] === true, index: i }))
    .filter((a) => a.name && a.active);
  const firstWeek = Number(first[0]?.[0]) || today;
  const target = today - (((today - firstWeek) % 7) + 7) % 7; // latest snapshot date <= today
  const entered = new Set<string>();
  const last = new Map<string, { week: number; amount: number }>();
  balRows.forEach((r) => {
    const w = Number(r[0]), a = String(r[1] ?? "");
    if (!w || !a) return;
    if (w === target) entered.add(a);
    else if (w < target && (!last.has(a) || last.get(a)!.week <= w)) last.set(a, { week: w, amount: Number(r[2]) || 0 });
  });
  const missing = accounts.filter((a) => !entered.has(a.name));
  return { accounts, balRows, target, last, missing, nextRow: balRows.length + 2 };
}

async function askNext(chat: string | number, intro = "") {
  const s = await state();
  if (!s.accounts.length) return send(chat, "No active accounts yet: add them in the Accounts tab of your sheet.");
  if (!s.missing.length) return finish(chat, s.target);
  const a = s.missing[0];
  const prev = s.last.get(a.name);
  const done = s.accounts.length - s.missing.length + 1;
  const buttons = [];
  if (prev && prev.amount !== 0) buttons.push({ text: `Same: ${fmtNum(prev.amount)}`, callback_data: `s:${s.target}:${a.index}` });
  buttons.push({ text: "0", callback_data: `z:${s.target}:${a.index}` });
  await send(chat,
    `${intro}<b>${esc(a.name)}</b> (${esc(a.currency)}) · ${done}/${s.accounts.length}\n` +
    `Week ending ${fmtDate(s.target)}. ${prev ? `Last: ${fmtNum(prev.amount)}` : "No previous balance."}\n` +
    `Type the amount (sums like 120+35.5 are fine).`,
    { reply_markup: { inline_keyboard: [buttons] } });
}

async function writeBalance(chat: string | number, accountIndex: number | null, amount: number, note: string) {
  const s = await state();
  const a = accountIndex === null ? s.missing[0] : s.missing.find((m) => m.index === accountIndex);
  if (!a) return; // already entered (double tap) or nothing open
  await putRange(`Balances!A${s.nextRow}:D${s.nextRow}`, [[s.target, a.name, amount, note]]);
  await askNext(chat);
}

async function finish(chat: string | number, target: number) {
  await send(chat, `All accounts saved for the week ending ${fmtDate(target)}. Calculating…`);
  await new Promise((r) => setTimeout(r, 4000));
  await sendSummary(chat, target);
}

async function sendSummary(chat: string | number, target?: number) {
  const [d, b, base] = await Promise.all([getRange("Dashboard!A2:E11", true), getRange("Dashboard!A15:F24", true), baseCurrency()]);
  const lines = [`<b>Week ending ${esc(String(d[0]?.[1] ?? "?"))}</b>`];
  for (const [h, v] of [[2, 3], [5, 6], [8, 9]]) { // label/value row pairs on the Dashboard
    lines.push("");
    (d[h] ?? []).forEach((label: string, i: number) => {
      if (label) lines.push(`${esc(label)}: <b>${esc(String(d[v]?.[i] ?? ""))}</b>`);
    });
  }
  const cash = b.filter((r) => r[0] && r[0] !== "no data yet")
    .map((r) => `  ${esc(String(r[0]))}: <b>${esc(String(r[1] ?? ""))}</b>${r[0] === base ? "" : ` (${esc(String(r[2] ?? ""))} ${esc(base)})`}`);
  const bank = b.filter((r) => r[4] && r[4] !== "no data yet").map((r) => `  ${esc(String(r[4]))}: <b>${esc(String(r[5] ?? ""))}</b>`);
  if (cash.length) lines.push("", "<b>Cash by currency</b>", ...cash);
  if (bank.length) lines.push("", `<b>Bank by bank, ${esc(base)}</b>`, ...bank);
  if (target) {
    const g = await getRange("Balances!A2:G");
    const noRate = g.filter((r) => Number(r[0]) === target && r[6] === "no rate").length;
    if (noRate) lines.push("", `⚠️ ${noRate} balance(s) have no exchange rate yet; totals are too low until rates load.`);
  }
  await send(chat, lines.join("\n"));
}

async function undo(chat: string | number) {
  const s = await state();
  for (let i = s.balRows.length - 1; i >= 0; i--) {
    const r = s.balRows[i];
    if (Number(r[0]) === s.target && String(r[3] ?? "").startsWith("bot")) {
      await clearRange(`Balances!A${i + 2}:D${i + 2}`);
      await send(chat, `Removed <b>${esc(String(r[1]))}</b> for the week ending ${fmtDate(s.target)}.`);
      return askNext(chat);
    }
  }
  await send(chat, "Nothing entered by the bot this week.");
}

// ---------- amounts: digits, + - * / ( ), comma or dot decimals; no eval ----------
function parseAmount(text: string): { value: number; expr: string } | null {
  let t = text.replace(/[\s '€$£]/g, "");
  if (!/^[-+*/().,\d]+$/.test(t) || !/\d/.test(t)) return null;
  if (t.includes(",") && !t.includes(".")) t = t.replace(/,/g, ".");
  else t = t.replace(/,/g, "");
  let i = 0;
  const peek = () => t[i];
  const num = (): number => {
    if (peek() === "(") { i++; const v = expr(); if (t[i++] !== ")") throw 0; return v; }
    if (peek() === "-") { i++; return -num(); }
    if (peek() === "+") { i++; return num(); }
    const m = /^\d+(\.\d+)?|^\.\d+/.exec(t.slice(i));
    if (!m) throw 0;
    i += m[0].length;
    return parseFloat(m[0]);
  };
  const term = (): number => { let v = num(); while (peek() === "*" || peek() === "/") { const op = t[i++]; const r = num(); v = op === "*" ? v * r : v / r; } return v; };
  const expr = (): number => { let v = term(); while (peek() === "+" || peek() === "-") { const op = t[i++]; const r = term(); v = op === "+" ? v + r : v - r; } return v; };
  try {
    const v = expr();
    if (i !== t.length || !isFinite(v)) return null;
    return { value: Math.round(v * 1e8) / 1e8, expr: t };
  } catch { return null; }
}

// ---------- questions: Claude writes a formula, the sheet computes it ----------
const SCHEMA = (base: string) => `Google Sheet "Simple Finance Tracker" (locale en_GB: comma argument separator, dot decimals). Header in row 1, data from row 2. Base currency: ${base}.
Balances (one row per snapshot date and account): A Week, B Account, C Amount (account's own currency), D Note, E Currency, F Type (Cash|Bank|Crypto|Liability), G Rate to base, H Amount in base, I Previous amount, J Change in base, K Provider (bank/wallet), L Country.
Flows: A Week, B Kind (Income|Correction|Plan: weekly change|Plan: one-off), C Amount, D Currency, E Note, F Rate to base, G Amount in base. Future weeks = planned.
Weekly (one row per week): A Week, B Month (1st of month), C Net worth, D Cash & bank, E Crypto, F Liabilities, G Income, H Corrections, I Spend (weekly spending), J Spend long-window median, K FX & price effect, L Accounts entered, M Rows without rate. Money columns are in base currency.
Plan (one row per week from the plan anchor): A Week, B Plan weekly change, C Plan one-off, D Income, E-H planned Spend (Pessimistic, Optimal, Optimistic, Budget), I-L Projected net worth (same order), M Fact net worth, N-Q Fact minus projection.
Accounts: A Account, B Provider, C Country, D Type, E Currency, F Active (TRUE/FALSE).
Named ranges: LastWeek (latest week with data), FirstWeek, MedianSpend, PlanAnchor, WinLong, WinShort, BaseCur.
Weeks are snapshot (week-end) dates. In QUERY use ranges starting at row 2 with header 0, dates as date 'yyyy-mm-dd', and label columns.`;

const ALLOWED_FN = new Set(("QUERY SUM SUMIF SUMIFS SUMPRODUCT AVERAGE AVERAGEIF AVERAGEIFS MEDIAN MIN MAX MINIFS MAXIFS COUNT COUNTA " +
  "COUNTIF COUNTIFS FILTER SORT SORTN UNIQUE XLOOKUP XMATCH INDEX MATCH VLOOKUP IF IFS IFERROR IFNA AND OR NOT LET LAMBDA MAP " +
  "BYROW BYCOL SCAN REDUCE MAKEARRAY SEQUENCE CHOOSEROWS CHOOSECOLS TAKE DROP HSTACK VSTACK ARRAYFORMULA ROUND ROUNDUP " +
  "ROUNDDOWN ABS DATE EDATE EOMONTH TODAY YEAR MONTH DAY WEEKDAY WEEKNUM TEXT VALUE TO_DATE DATEVALUE N ISBLANK ISNUMBER " +
  "TRANSPOSE ROWS COLUMNS STDEV PERCENTILE LARGE SMALL RANK ARRAY_CONSTRAIN TOCOL TOROW WRAPROWS").split(" "));
const ALLOWED_TABS = new Set(["Balances", "Flows", "Weekly", "Plan", "Accounts", "Settings", "Rates", "Dashboard"]);

// The formula runs in your sheet: block anything that could send data out or touch other tabs.
function checkFormula(f: string): string {
  if (!f.startsWith("=")) return "must start with =";
  if (f.length > 3000) return "too long";
  if (/https?:|IMPORT|HYPERLINK|IMAGE|GOOGLEFINANCE/i.test(f)) return "external functions are not allowed";
  const noStrings = f.replace(/"[^"]*"/g, '""');
  for (const m of noStrings.matchAll(/([A-Za-z_][A-Za-z0-9_.]*)\s*\(/g)) {
    if (!ALLOWED_FN.has(m[1].toUpperCase())) return `function ${m[1]} is not allowed`;
  }
  for (const m of noStrings.matchAll(/'?([A-Za-z][A-Za-z0-9 ]*)'?!/g)) {
    if (!ALLOWED_TABS.has(m[1])) return `tab ${m[1]} is not allowed`;
  }
  return "";
}

const ANSWER_SCHEMA = {
  type: "object",
  properties: {
    formula: { type: "string", description: "One Google Sheets formula starting with =, or empty if the sheet cannot answer." },
    title: { type: "string", description: "Short caption for the result, in the language of the question." },
    cannot: { type: "string", description: "If formula is empty: why, in the language of the question. Otherwise empty." },
  },
  required: ["formula", "title", "cannot"],
  additionalProperties: false,
};

type Answer = { formula: string; title: string; cannot: string };
async function writeFormula(question: string, retry?: { formula: string; error: string }): Promise<Answer> {
  const [today, base, acc] = await Promise.all([sheetNow(), baseCurrency(), getRange("Accounts!A2:E")]);
  const accounts = acc.filter((r) => r[0]).map((r) => `${r[0]} (${r[3]}, ${r[4]})`).join("; ");
  const messages: Anthropic.MessageParam[] = [{ role: "user", content: question }];
  if (retry) {
    messages.push(
      { role: "assistant", content: JSON.stringify({ formula: retry.formula, title: "", cannot: "" }) },
      { role: "user", content: `The sheet returned ${retry.error} for that formula. Fix it.` },
    );
  }
  const response = await anthropic!.messages.create({
    model: MODEL,
    max_tokens: 16000,
    output_config: { effort: "medium", format: { type: "json_schema", schema: ANSWER_SCHEMA } },
    system: `You answer questions about the user's personal finance sheet by writing ONE Google Sheets formula. ` +
      `You never see the data: the formula runs inside the sheet and the user sees its result directly, so the result ` +
      `must be readable on its own (a single value or a small labelled table, at most 30 rows and 8 columns). ` +
      `Use only these tabs and named ranges.\n\n${SCHEMA(base)}\n\nAccounts: ${accounts}\nToday: ${fmtDate(today)}.`,
    messages,
  } as Anthropic.MessageCreateParamsNonStreaming);
  if (response.stop_reason === "refusal") return { formula: "", title: "", cannot: "Claude declined this question." };
  const text = response.content.find((b) => b.type === "text");
  return JSON.parse(text && text.type === "text" ? text.text : "{}") as Answer;
}

// Each question gets its own temporary hidden tab, so two questions can't overwrite each other.
async function runFormula(formula: string): Promise<Row[]> {
  const title = `q_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  const added = await batch([{ addSheet: { properties: { title, hidden: true, gridProperties: { rowCount: 200, columnCount: 26 } } } }]);
  const sheetId = added.replies[0].addSheet.properties.sheetId;
  try {
    await putRange(`${title}!A1`, [[formula]], "USER_ENTERED");
    return await getRange(`${title}!A1:H31`, true);
  } finally {
    await batch([{ deleteSheet: { sheetId } }]);
  }
}

async function answer(chat: string | number, question: string) {
  if (!anthropic) return send(chat, "Questions are off: set ANTHROPIC_API_KEY in Vercel to turn them on. Commands: /help");
  await tg("sendChatAction", { chat_id: chat, action: "typing" });
  let ans = await writeFormula(question);
  for (let attempt = 0; attempt < 2; attempt++) {
    if (!ans.formula) return send(chat, esc(ans.cannot || "I can't answer that from the sheet."));
    const bad = checkFormula(ans.formula);
    if (bad) return send(chat, `Refused the generated formula (${esc(bad)}).`);
    const out = await runFormula(ans.formula);
    const first = String(out[0]?.[0] ?? "");
    if (/^#[A-Z/0!?]+/.test(first) && attempt === 0) {
      ans = await writeFormula(question, { formula: ans.formula, error: first.match(/^#[A-Z/0!?]+/)![0] });
      continue;
    }
    const rows = out.slice(0, 30).map((r) => r.slice(0, 8).map((c: unknown) => String(c ?? "")));
    const widths = rows.reduce((w: number[], r) => r.map((c, i) => Math.max(w[i] ?? 0, c.length)), []);
    const table = rows.map((r) => r.map((c, i) => (i ? c.padStart(widths[i]) : c.padEnd(widths[i]))).join("  ")).join("\n");
    return send(chat, `<b>${esc(ans.title)}</b>\n<pre>${esc(table || "(empty)")}</pre>\n<i>${esc(ans.formula)}</i>`);
  }
}

// ---------- income: /income <amount> [currency] [dd.mm[.yyyy]] [note] ----------
const INCOME_USAGE = `Usage: <code>/income 2500 EUR salary</code>
Amount first; then, in any order: currency (default: your base currency), date received <code>dd.mm</code> or <code>dd.mm.yyyy</code> (default today), note.
Examples: <code>/income 1800</code> · <code>/income 3100 USD 28.11 invoice</code> · <code>/income 500+250 GBP bonus</code>`;

async function weekEndFor(dateSerial: number) {
  const first = Number((await getRange("Settings!B2"))[0]?.[0]) || dateSerial;
  return dateSerial + (((first - dateSerial) % 7) + 7) % 7; // first snapshot date >= that day
}

function parseDate(tok: string, today: number): number | null {
  const m = /^(\d{1,2})\.(\d{1,2})(?:\.(\d{2}|\d{4}))?$/.exec(tok);
  if (!m) return null;
  const d = +m[1], mo = +m[2];
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  const todayDate = new Date(Date.UTC(1899, 11, 30) + today * DAY);
  let y = m[3] ? (m[3].length === 2 ? 2000 + +m[3] : +m[3]) : todayDate.getUTCFullYear();
  const ser = (yy: number) => (Date.UTC(yy, mo - 1, d) - Date.UTC(1899, 11, 30)) / DAY;
  if (!m[3] && ser(y) > today + 180) y -= 1; // "28.12" typed in January means last year
  return ser(y);
}

async function addIncome(chat: string | number, args: string) {
  const toks = args.split(/\s+/).filter(Boolean);
  const amt = toks.length ? parseAmount(toks[0]) : null;
  if (!amt || amt.value <= 0) return send(chat, INCOME_USAGE);
  const [head, today, base] = await Promise.all([getRange("Rates!B1:Z1"), sheetNow(), baseCurrency()]);
  const currencies = (head[0] ?? []).map((c: unknown) => String(c).toUpperCase());
  let currency = base, date = today;
  const note: string[] = [];
  for (const t of toks.slice(1)) {
    const d = parseDate(t, today);
    if (/^[A-Za-z]{3}$/.test(t) && currencies.includes(t.toUpperCase())) currency = t.toUpperCase();
    else if (d !== null) date = d;
    else note.push(t);
  }
  if (/^[A-Z]{3}$/.test(toks[1] ?? "") && !currencies.includes(toks[1]) && note[0] === toks[1]) {
    return send(chat, `Unknown currency <b>${esc(toks[1])}</b>. Known: ${esc(currencies.filter(Boolean).join(", "))}. ` +
      `Add it in Rates row 1 of your sheet first.`);
  }
  const week = await weekEndFor(date);
  const row = (await getRange("Flows!A2:E")).length + 2;
  const noteText = ["bot", amt.expr !== String(amt.value) ? amt.expr : "", note.join(" ")].filter(Boolean).join(": ");
  await putRange(`Flows!A${row}:E${row}`, [[week, "Income", amt.value, currency, noteText]]);
  await incomeSaved(chat, row);
}

async function incomeSaved(chat: string | number, row: number, messageId?: number) {
  const [r = [], today] = await Promise.all([getRange(`Flows!A${row}:E${row}`).then((x) => x[0]), sheetNow()]);
  const planned = Number(r[0]) - 7 >= today ? " (planned: future week)" : "";
  const note = String(r[4] ?? "").replace(/^bot:?\s*/, "");
  const text = `Income saved: <b>${esc(fmtNum(Number(r[2])))} ${esc(String(r[3]))}</b>${note ? ` · ${esc(note)}` : ""}\n` +
    `Counted in the week ending <b>${fmtDate(Number(r[0]))}</b>${planned}.`;
  const keyboard = { inline_keyboard: [[
    { text: `← Week ending ${fmtDate(Number(r[0]) - 7)}`, callback_data: `ip:${row}` },
    { text: "Undo", callback_data: `iu:${row}` },
  ]] };
  if (messageId) return tg("editMessageText", { chat_id: chat, message_id: messageId, text, parse_mode: "HTML", reply_markup: keyboard });
  return send(chat, text, { reply_markup: keyboard });
}

async function incomeButton(chat: string | number, kind: string, row: number, messageId: number) {
  const r = (await getRange(`Flows!A${row}:E${row}`))[0] ?? [];
  if (r[1] !== "Income" || !String(r[4] ?? "").startsWith("bot")) { // only rows the bot wrote
    return tg("editMessageReplyMarkup", { chat_id: chat, message_id: messageId, reply_markup: { inline_keyboard: [] } });
  }
  if (kind === "iu") {
    await clearRange(`Flows!A${row}:E${row}`);
    return tg("editMessageText", { chat_id: chat, message_id: messageId, parse_mode: "HTML",
      text: `Removed income <b>${esc(fmtNum(Number(r[2])))} ${esc(String(r[3]))}</b>.` });
  }
  await putRange(`Flows!A${row}`, [[Number(r[0]) - 7]]);
  return incomeSaved(chat, row, messageId);
}

// ---------- webhook ----------
const HELP = `Commands:
/balances – enter this week's balances (asks one account at a time)
/summary – key figures for the latest week
/undo – remove the last balance you entered this week and ask again
/income 2500 EUR salary – add income any time (currency, date dd.mm and note optional)
Anything else you write is a question about your finances, e.g. "spend by month this year".`;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function webhook(update: any) {
  const msg = update.message, cb = update.callback_query;
  const chat = msg?.chat?.id ?? cb?.message?.chat?.id;
  const from = msg?.from ?? cb?.from;
  const chatType = msg?.chat?.type ?? cb?.message?.chat?.type;
  // Only private chats with the owner. Groups, channels and everyone else get no answer at all.
  if (!chat || !from || chatType !== "private" || from.is_bot) return;
  const owner = await stateValue("owner_user_id");
  const text: string = (msg?.text ?? "").trim();
  if (!owner) {
    // First /start from OWNER_USERNAME claims the bot. After that only the numeric user id counts,
    // so changing or losing the @username can't hand the bot to someone else.
    if (OWNER_USERNAME && text.startsWith("/start") && String(from.username ?? "").toLowerCase() === OWNER_USERNAME) {
      await setStateValue("owner_user_id", String(from.id));
      await setStateValue("owner_chat_id", String(chat));
      return send(chat, `Connected. Every Monday I'll ask for your balances.\n\n${HELP}`);
    }
    return;
  }
  if (String(from.id) !== owner || String(chat) !== owner) return;

  if (cb) {
    await tg("answerCallbackQuery", { callback_query_id: cb.id });
    const [kind, week, idx] = String(cb.data).split(":");
    if (kind === "ip" || kind === "iu") return incomeButton(chat, kind, Number(week), cb.message.message_id);
    const s = await state();
    if (Number(week) !== s.target) return send(chat, "That button is from an older week.");
    const a = s.missing.find((m) => m.index === Number(idx));
    if (!a) return;
    const amount = kind === "s" ? (s.last.get(a.name)?.amount ?? 0) : 0;
    await tg("editMessageReplyMarkup", { chat_id: chat, message_id: cb.message.message_id, reply_markup: { inline_keyboard: [] } });
    return writeBalance(chat, a.index, amount, kind === "s" ? "bot: same as last week" : "bot");
  }
  if (!text) return;
  if (text === "/start" || text === "/help") return send(chat, HELP);
  if (text === "/balances") return askNext(chat);
  if (text === "/summary") return sendSummary(chat);
  if (text === "/undo") return undo(chat);
  if (text === "/income" || text.startsWith("/income ")) return addIncome(chat, text.slice(7));
  const amount = parseAmount(text);
  if (amount) {
    const s = await state();
    if (!s.missing.length) return send(chat, `The week ending ${fmtDate(s.target)} is complete. Use /undo to change the last entry.`);
    const note = /[-+*/]/.test(amount.expr.slice(1)) ? `bot: ${amount.expr}` : "bot";
    return writeBalance(chat, null, amount.value, note);
  }
  return "question";
}

async function weekly() {
  const owner = await stateValue("owner_chat_id");
  if (!owner) return { skipped: "nobody has pressed Start yet" };
  const s = await state();
  if (!s.missing.length) return { skipped: "this week is already complete" };
  await askNext(owner, `Weekly check-in: ${s.missing.length} account(s) for the week ending ${fmtDate(s.target)}.\n\n`);
  return { started: true };
}

async function setup(origin: string) {
  const missing = ["TELEGRAM_BOT_TOKEN", "OWNER_USERNAME", "SHEET_ID", "GOOGLE_SERVICE_ACCOUNT"].filter((k) => !env(k));
  if (missing.length) return { ok: false, error: `Missing environment variables: ${missing.join(", ")}` };
  const host = env("VERCEL_PROJECT_PRODUCTION_URL") ? `https://${env("VERCEL_PROJECT_PRODUCTION_URL")}` : origin;
  const hook = await tg("setWebhook", {
    url: `${host}/api/bot`, secret_token: await webhookSecret(),
    allowed_updates: ["message", "callback_query"], max_connections: 1, // one update at a time: no double writes
  });
  await tg("setMyCommands", { commands: [
    { command: "balances", description: "Enter this week's balances" },
    { command: "summary", description: "Key figures for the latest week" },
    { command: "undo", description: "Remove the last balance entered this week" },
    { command: "income", description: "Add income: /income 2500 EUR note" },
    { command: "help", description: "How to use the bot" },
  ] });
  let sheet = "ok";
  try {
    const meta = await gs("?fields=sheets.properties.title");
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const titles = meta.sheets.map((s: any) => s.properties.title);
    if (!titles.includes("Balances") || !titles.includes("Dashboard")) sheet = "this sheet is not the Simple Finance Tracker template";
    else if (!titles.includes("BotState")) {
      await batch([{ addSheet: { properties: { title: "BotState", hidden: true, gridProperties: { rowCount: 20, columnCount: 2 } } } }]);
    }
  } catch (e) {
    sheet = `can't open the sheet: ${(e as Error).message}. Share it with ${serviceAccount().client_email} as Editor.`;
  }
  const me = await tg("getMe", {});
  return {
    ok: hook.ok && sheet === "ok", webhook: hook.ok ? "set" : hook.description, sheet,
    next: `Open https://t.me/${me.result?.username} from the Telegram account @${OWNER_USERNAME} and press Start.`,
  };
}

async function reportError(e: unknown) {
  console.error(e);
  const owner = await stateValue("owner_chat_id");
  if (owner) await send(owner, `Error: ${esc(String((e as Error)?.message ?? e)).slice(0, 300)}`);
}

export default {
  async fetch(req: Request) {
    const url = new URL(req.url);
    const task = url.searchParams.get("task");
    if (req.method === "GET") {
      if (task === "setup") return Response.json(await setup(url.origin));
      if (task === "weekly") {
        if (!env("CRON_SECRET") || req.headers.get("authorization") !== `Bearer ${env("CRON_SECRET")}`) {
          return new Response("unauthorized", { status: 401 });
        }
        return Response.json(await weekly());
      }
      return new Response("Simple Finance Tracker bot. Finish setup at /api/bot?task=setup");
    }
    if (req.headers.get("x-telegram-bot-api-secret-token") !== await webhookSecret()) return new Response("forbidden", { status: 403 });
    const update = await req.json();
    // Balances and buttons are handled before answering Telegram, so with max_connections=1 they run one at a
    // time. Questions take longer (Claude + the sheet), so they finish in the background.
    try {
      const r = await webhook(update);
      if (r === "question") {
        waitUntil(answer(update.message.chat.id, update.message.text.trim()).catch(reportError));
      }
    } catch (e) { await reportError(e); }
    return new Response("ok");
  },
};

