// Simple Finance Tracker: Telegram bot for the Google Sheets template.
//
//   POST /api/bot                 Telegram webhook (checked with a secret derived from the bot token)
//   GET  /api/bot?task=weekly     Vercel Cron, Mondays (see vercel.json): asks for the balances of the week that just ended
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
  let r: Response;
  for (let attempt = 0; ; attempt++) { // over Google's per-minute quota: wait and try again
    r = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${SHEET}${path}`, {
      ...init, headers: { Authorization: `Bearer ${await googleToken()}`, "Content-Type": "application/json" },
    });
    if (r.status !== 429 || attempt === 2) break;
    await r.body?.cancel();
    await new Promise((ok) => setTimeout(ok, 8000 * (attempt + 1)));
  }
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
const putRanges = (data: { range: string; values: Row[] }[]) => data.length
  ? gs("/values:batchUpdate", { method: "POST", body: JSON.stringify({ valueInputOption: "RAW", data }) }) : null;
const clearRange = (range: string) => gs(`/values/${encodeURIComponent(range)}:clear`, { method: "POST", body: "{}" });
const batch = (requests: unknown[]) => gs(":batchUpdate", { method: "POST", body: JSON.stringify({ requests }) });

// ---------- bot state in a hidden tab of the sheet ----------
async function stateValue(key: string): Promise<string> {
  try {
    const rows = await getRange("BotState!A1:B20");
    return String(rows.find((r) => r[0] === key)?.[1] ?? "");
  } catch { return ""; }
}
// Keys: owner_user_id, owner_chat_id, pending_account (the account the next typed number belongs to),
// input_week (the week the open check-in writes to: the week that just ended, after the Monday message).
async function setState(values: Record<string, string>) {
  const rows = await getRange("BotState!A1:B20");
  let next = rows.length + 1;
  await putRanges(Object.entries(values).map(([key, value]) => {
    const i = rows.findIndex((r) => r[0] === key);
    const row = i >= 0 ? i + 1 : next++;
    return { range: `BotState!A${row}:B${row}`, values: [[key, value]] };
  }));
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

// ---------- balances: one row per (week, account); the current week is the live snapshot ----------
// Inputs go to the CURRENT week (the week-end date on or after today), except during the Monday check-in: the
// scheduled message opens a check-in for the week that has just ended (input_week), and answers to it go there
// until it is complete or you start /balances yourself. The first input of a week copies every active account's
// latest amount into that week (note "carried"), so the week is always complete and the Dashboard's latest week
// = balances right now. A new input for the same account and week overwrites its row: the last input wins. An
// input for a past week also updates the later weeks that only carried that account's balance forward.
// Notes: "bot <yyyy-mm-dd hh:mm>[ · <sum>| · same]" for bot inputs, "carried" for copies.
type Acc = { name: string; provider: string; currency: string; index: number };
type Bal = { row: number; week: number; amount: number; note: string; base: number | null };
const CARRIED = "carried";
const isCarried = (note: string) => note === CARRIED;
const stampOf = (note: string) => /^bot (\d{4}-\d\d-\d\d \d\d:\d\d)/.exec(note)?.[1] ?? "";

// Several ranges in one request: Google allows 60 reads a minute.
async function getRanges(ranges: string[]): Promise<Row[][]> {
  const q = ranges.map((r) => `ranges=${encodeURIComponent(r)}`).join("&");
  const j = await gs(`/values:batchGet?${q}&valueRenderOption=UNFORMATTED_VALUE&dateTimeRenderOption=SERIAL_NUMBER`);
  return (j.valueRanges ?? []).map((v: { values?: Row[] }) => v.values ?? []);
}
async function nowStamp() {
  await sheetNow(); // loads the sheet's time zone
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", {
    timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false,
  }).formatToParts(new Date()).map((x) => [x.type, x.value]));
  return `bot ${p.year}-${p.month}-${p.day} ${String(+p.hour % 24).padStart(2, "0")}:${p.minute}`;
}
const label = (a: Acc) => (a.provider && a.provider !== a.name ? `${a.provider} · ${a.name}` : a.name);
const money = (n: number, c: string) => `${fmtNum(n)} ${c}`;
const round0 = (n: number) => Math.round(n).toLocaleString("en-GB");

// state(): the week of the open check-in (input_week) if it is still the week that just ended, else the current
// week. state(week): that week.
async function state(want?: number) {
  const [[accRows, balRows, first, baseRow, bot], today] = await Promise.all([
    getRanges(["Accounts!A2:F", "Balances!A2:H", "Settings!B2", "BaseCur", "BotState!A1:B20"]), sheetNow(),
  ]);
  const base = String(baseRow[0]?.[0] || "EUR");
  const kv = (k: string) => String(bot.find((r) => r[0] === k)?.[1] ?? "");
  const accounts: Acc[] = accRows
    .map((r, i) => ({ name: String(r[0] ?? ""), provider: String(r[1] ?? ""), currency: String(r[4] ?? ""), active: r[5] === true, index: i }))
    .filter((a) => a.name && a.active);
  const firstWeek = Number(first[0]?.[0]) || today;
  const current = today + (((firstWeek - today) % 7) + 7) % 7; // current week: week-end date >= today
  const lastClosed = current === today ? current : current - 7; // the latest week-end date <= today
  const session = Number(kv("input_week"));
  const week = want ?? (session === lastClosed ? lastClosed : current);
  const byAcc = new Map<string, Bal[]>();
  balRows.forEach((r, i) => {
    const w = Number(r[0]), a = String(r[1] ?? "");
    if (!w || !a) return;
    const inBase = typeof r[7] === "number" ? r[7] : null;
    (byAcc.get(a) ?? byAcc.set(a, []).get(a)!).push({ row: i + 2, week: w, amount: Number(r[2]) || 0, note: String(r[3] ?? ""), base: inBase });
  });
  for (const list of byAcc.values()) list.sort((x, y) => x.week - y.week || x.row - y.row);
  const info = (a: Acc) => {
    const list = (byAcc.get(a.name) ?? []).filter((b) => b.week <= week);
    const thisWeek = [...list].reverse().find((b) => b.week === week);
    const before = [...list].reverse().find((b) => b.week < week);
    const inputs = list.filter((b) => !isCarried(b.note));
    const lastInput = inputs.sort((x, y) => x.week - y.week || stampOf(x.note).localeCompare(stampOf(y.note)) || x.row - y.row).at(-1);
    return { thisWeek, before, current: thisWeek ?? before, lastInput };
  };
  const later = (a: Acc) => (byAcc.get(a.name) ?? []).filter((b) => b.week > week);
  const missing = accounts.filter((a) => { const t = info(a).thisWeek; return !t || isCarried(t.note); });
  return {
    accounts, balRows, week, current, lastClosed, base, info, later, missing,
    pending: kv("pending_account"), nextRow: balRows.length + 2,
  };
}
type State = Awaited<ReturnType<typeof state>>;

function accountCard(s: State, a: Acc) {
  const i = s.info(a);
  const lines = [`<b>${esc(label(a))}</b> (${esc(a.currency)})`];
  if (i.lastInput) {
    const st = stampOf(i.lastInput.note);
    const when = st ? `${st.slice(8, 10)}.${st.slice(5, 7)}` : `week ending ${fmtDate(i.lastInput.week)}`;
    lines.push(`Last input: ${esc(money(i.lastInput.amount, a.currency))} · ${when}`);
  } else lines.push("Last input: none");
  if (i.current) {
    const inBase = i.current.base !== null && a.currency !== s.base ? ` (≈ ${round0(i.current.base)} ${esc(s.base)})` : "";
    lines.push(`Balance now: <b>${esc(money(i.current.amount, a.currency))}</b>${inBase}`);
  }
  return lines.join("\n");
}

// Ask for the next account that has no input in that week.
async function askNext(chat: string | number, week: number) {
  const s = await state(week);
  if (!s.accounts.length) return send(chat, "No active accounts yet: add them in the Accounts tab of your sheet.");
  if (!s.missing.length) return finish(chat, s.week);
  const a = s.missing[0];
  const done = s.accounts.length - s.missing.length + 1;
  await ask(chat, s, a, `${done}/${s.accounts.length} · week ending ${fmtDate(s.week)}\n`);
}

async function ask(chat: string | number, s: State, a: Acc, head = "") {
  // the next number typed belongs to this account and week
  await setState({ pending_account: a.name, input_week: s.week < s.current ? String(s.week) : "" });
  const now = s.info(a).current;
  const buttons = [];
  if (now && now.amount !== 0) buttons.push({ text: `Same: ${fmtNum(now.amount)}`, callback_data: `s:${s.week}:${a.index}` });
  buttons.push({ text: "0", callback_data: `z:${s.week}:${a.index}` });
  await send(chat, `${head}${accountCard(s, a)}\nType the new balance (sums like 120+35.5 are fine).`,
    { reply_markup: { inline_keyboard: [buttons] } });
}

// ---------- the check-in starts with a picker: tick the accounts that changed, the rest stay the same ----------
const TICK = "✅ ", BOX = "▫️ ";
type Button = { text: string; callback_data: string };
const pickerButtons = (selected: number) => [
  [{ text: "↺ Same as last week (all)", callback_data: "" }],
  [{ text: selected ? `Enter ${selected} selected →` : "Tick accounts above, or tap Same", callback_data: "" }],
];

async function picker(chat: string | number, s: State, intro = "") {
  if (!s.accounts.length) return send(chat, "No active accounts yet: add them in the Accounts tab of your sheet.");
  if (!s.missing.length) return listAccounts(chat, s);
  await setState({ pending_account: "", input_week: s.week < s.current ? String(s.week) : "" });
  const lines = s.missing.map((a) => {
    const now = s.info(a).current;
    return `• ${esc(label(a))}: ${now ? esc(money(now.amount, a.currency)) : "no balance yet"}`;
  });
  let list = "";
  for (const l of lines) { if ((list + l).length > 3000) { list += "\n…"; break; } list += (list ? "\n" : "") + l; }
  const toggles: Button[] = s.missing.map((a) => ({ text: BOX + label(a).slice(0, 30), callback_data: `t:${s.week}:${a.index}` }));
  const kb: Button[][] = [];
  for (let i = 0; i < toggles.length; i += 2) kb.push(toggles.slice(i, i + 2));
  const [same, next] = pickerButtons(0);
  same[0].callback_data = `a:${s.week}:0`;
  next[0].callback_data = `n:${s.week}:0`;
  const done = s.accounts.length - s.missing.length;
  await send(chat, `${intro}<b>Week ending ${fmtDate(s.week)}</b> · ${s.missing.length} account(s) to update` +
    `${done ? ` (${done} already done)` : ""}\n\n${list}\n\n` +
    `Tick the accounts whose balance changed, then tap <b>Enter selected</b>; the others keep the balance above.\n` +
    `Nothing changed? Tap <b>Same as last week</b>.`,
    { reply_markup: { inline_keyboard: [...kb, same, next] } });
}

// Tick or untick an account: only the buttons change, nothing is written yet.
async function toggle(chat: string | number, data: string, message: { message_id: number; reply_markup?: { inline_keyboard: Button[][] } }) {
  const kb = message.reply_markup?.inline_keyboard ?? [];
  for (const row of kb) for (const b of row) {
    if (b.callback_data === data) b.text = b.text.startsWith(TICK) ? BOX + b.text.slice(TICK.length) : TICK + b.text.slice(BOX.length);
  }
  const selected = kb.flat().filter((b) => b.callback_data.startsWith("t:") && b.text.startsWith(TICK)).length;
  const nextBtn = kb.flat().find((b) => b.callback_data.startsWith("n:"));
  if (nextBtn) nextBtn.text = pickerButtons(selected)[1][0].text;
  await tg("editMessageReplyMarkup", { chat_id: chat, message_id: message.message_id, reply_markup: { inline_keyboard: kb } });
}

// "Same as last week" (all) or "Enter selected": unticked accounts keep their balance, ticked ones are asked one by one.
async function pickerDone(chat: string | number, s: State, kind: string, message: { message_id: number; reply_markup?: { inline_keyboard: Button[][] } }) {
  const ticked = new Set((message.reply_markup?.inline_keyboard ?? []).flat()
    .filter((b) => kind === "n" && b.callback_data.startsWith("t:") && b.text.startsWith(TICK))
    .map((b) => Number(b.callback_data.split(":")[2])));
  const same = s.missing.filter((a) => !ticked.has(a.index));
  const stamp = await nowStamp();
  await writeRows(s, same.map((a) => ({ a, amount: s.info(a).current?.amount ?? 0, note: `${stamp} · same` })));
  const rest = s.missing.length - same.length;
  await tg("editMessageText", {
    chat_id: chat, message_id: message.message_id, parse_mode: "HTML",
    text: `<b>Week ending ${fmtDate(s.week)}</b>: ${same.length} account(s) kept last week's balance` +
      (rest ? `; ${rest} to enter.` : "."),
  });
  if (!rest) return finish(chat, s.week);
  return askNext(chat, s.week);
}

// Fill the week with every active account's latest amount, once per week.
async function carryForward(s: State) {
  const rows = s.accounts.filter((a) => !s.info(a).thisWeek)
    .map((a) => [s.week, a.name, s.info(a).before?.amount ?? 0, CARRIED]);
  if (rows.length) await putRange(`Balances!A${s.nextRow}:D${s.nextRow + rows.length - 1}`, rows);
}

// Write balances into s.week in one request. Later weeks that only carried an account forward follow the new amount.
async function writeRows(s0: State, items: { a: Acc; amount: number; note: string }[]) {
  if (!items.length) return;
  let s = s0;
  if (items.some((i) => !s.info(i.a).thisWeek)) { await carryForward(s); s = await state(s.week); }
  const data: { range: string; values: Row[] }[] = [];
  for (const { a, amount, note } of items) {
    const row = s.info(a).thisWeek!.row;
    data.push({ range: `Balances!A${row}:D${row}`, values: [[s.week, a.name, amount, note]] });
    for (const b of s.later(a)) {
      if (!isCarried(b.note)) break;
      data.push({ range: `Balances!C${b.row}`, values: [[amount]] });
    }
  }
  await putRanges(data);
}

async function writeBalance(chat: string | number, accountName: string, amount: number, note: string, week: number) {
  const s = await state(week);
  const a = s.accounts.find((x) => x.name === accountName);
  if (!a) return send(chat, "That account is no longer active.");
  await writeRows(s, [{ a, amount, note }]);
  await setState({ pending_account: "" });
  await send(chat, `Saved <b>${esc(label(a))}</b>: ${esc(money(amount, a.currency))} for the week ending ${fmtDate(s.week)}.`);
  const wasMissing = s.missing.some((m) => m.name === a.name);
  if (s.missing.some((m) => m.name !== a.name)) return askNext(chat, s.week);
  if (wasMissing) return finish(chat, s.week);
}

async function finish(chat: string | number, week: number) {
  await setState({ pending_account: "", input_week: "" }); // the check-in is over: new inputs go to the current week
  await send(chat, `All accounts are up to date for the week ending ${fmtDate(week)}. Calculating…`);
  await new Promise((r) => setTimeout(r, 4000));
  await sendSummary(chat, week);
}

// /accounts: every active account with its last input and balance now; tap one to change it.
async function listAccounts(chat: string | number, st?: State) {
  const s = st ?? await state();
  if (!s.accounts.length) return send(chat, "No active accounts yet: add them in the Accounts tab of your sheet.");
  const blocks = s.accounts.map((a) => accountCard(s, a) + (s.missing.includes(a) ? "\n<i>not updated for this week yet</i>" : ""));
  const buttons = s.accounts.map((a) => ({ text: label(a).slice(0, 40), callback_data: `u:${s.week}:${a.index}` }));
  const kb: { text: string; callback_data: string }[][] = [];
  for (let i = 0; i < buttons.length; i += 2) kb.push(buttons.slice(i, i + 2));
  const parts: string[] = []; // Telegram messages stop at 4096 characters
  let part = `<b>Accounts, week ending ${fmtDate(s.week)}</b>`;
  for (const b of blocks) {
    if ((part + "\n\n" + b).length > 3800) { parts.push(part); part = b; } else part += "\n\n" + b;
  }
  parts.push(part + "\n\nTap an account to enter its balance.");
  for (let i = 0; i < parts.length; i++) {
    await send(chat, parts[i], i === parts.length - 1 ? { reply_markup: { inline_keyboard: kb } } : {});
  }
}

// /summary: the snapshot right now (the latest week = current balances).
async function sendSummary(chat: string | number, week?: number) {
  const [d, b, s, g, win] = await Promise.all([
    getRange("Dashboard!A2:E11", true), getRange("Dashboard!A15:F24", true), state(week), getRange("Balances!A2:G"),
    getRanges(["WinShort", "WinLong"]).catch(() => [[[4]], [[12]]]),
  ]);
  const base = s.base;
  const weeksIn = (w: string) => Number(win[/^short/i.test(w) ? 0 : 1][0]?.[0]) || (/^short/i.test(w) ? 4 : 12);
  // Older copies of the template say "short-window median": name the number of weeks instead.
  const named = (lab: string) => lab
    .replace(/(short|long)[- ]window (median|avg|average)/i, (_, w, k) => `${weeksIn(w)}-week ${k}`)
    .replace(/(short|long)[- ]window/i, (_, w) => `${weeksIn(w)} weeks`);
  const lines = [`<b>Now</b> · latest balance of every account (week ending ${esc(String(d[0]?.[1] ?? "?"))})`];
  for (const [h, v] of [[2, 3], [5, 6], [8, 9]]) { // label/value row pairs on the Dashboard
    lines.push("");
    (d[h] ?? []).forEach((lab: string, i: number) => {
      if (lab) lines.push(`${esc(named(String(lab)))}: <b>${esc(String(d[v]?.[i] ?? ""))}</b>`);
    });
  }
  const cash = b.filter((r) => r[0] && r[0] !== "no data yet")
    .map((r) => `  ${esc(String(r[0]))}: <b>${esc(String(r[1] ?? ""))}</b>${r[0] === base ? "" : ` (${esc(String(r[2] ?? ""))} ${esc(base)})`}`);
  const bank = b.filter((r) => r[4] && r[4] !== "no data yet").map((r) => `  ${esc(String(r[4]))}: <b>${esc(String(r[5] ?? ""))}</b>`);
  if (cash.length) lines.push("", "<b>Cash by currency</b>", ...cash);
  if (bank.length) lines.push("", `<b>Bank by bank, ${esc(base)}</b>`, ...bank);
  const w = week ?? s.week;
  const noRate = g.filter((r) => Number(r[0]) === w && r[6] === "no rate").length;
  if (noRate) lines.push("", `⚠️ ${noRate} balance(s) have no exchange rate yet; totals are too low until rates load.`);
  if (s.missing.length && s.missing.length < s.accounts.length) {
    lines.push("", `${s.missing.length} account(s) not updated for the week ending ${fmtDate(s.week)}; their last balance is used. /balances to update.`);
  }
  lines.push("", "Changes: /week · /month · /3months · /6months");
  await send(chat, lines.join("\n"));
}

// /week, /month, /3months, /6months: from the Weekly tab, now vs the same point N weeks earlier.
const PERIODS: Record<string, { weeks: number; name: string }> = {
  "/week": { weeks: 1, name: "Last week" },
  "/month": { weeks: 4, name: "Last month (4 weeks)" },
  "/3months": { weeks: 13, name: "Last 3 months (13 weeks)" },
  "/6months": { weeks: 26, name: "Last 6 months (26 weeks)" },
};
async function sendPeriod(chat: string | number, cmd: string) {
  const p = PERIODS[cmd];
  const [[weekly, baseRow]] = await Promise.all([getRanges(["Weekly!A2:K", "BaseCur"])]);
  const base = String(baseRow[0]?.[0] || "EUR");
  const rows = weekly.filter((r) => Number(r[0]) > 0 && typeof r[2] === "number").sort((x, y) => Number(x[0]) - Number(y[0]));
  if (rows.length < 2) return send(chat, "Not enough weeks in the sheet yet.");
  const now = rows.at(-1)!, nowW = Number(now[0]);
  const start = [...rows].reverse().find((r) => Number(r[0]) <= nowW - 7 * p.weeks);
  if (!start) return send(chat, `The sheet starts on ${fmtDate(Number(rows[0][0]))}: not ${p.weeks} week(s) of history yet.`);
  const inside = rows.filter((r) => Number(r[0]) > Number(start[0]));
  const num = (r: Row, c: number) => (typeof r[c] === "number" ? r[c] as number : 0);
  const sum = (c: number) => inside.reduce((t, r) => t + num(r, c), 0);
  const delta = (c: number) => num(now, c) - num(start, c);
  const signed = (n: number) => `${n > 0 ? "+" : n < 0 ? "−" : ""}${round0(Math.abs(n))}`;
  const spend = sum(8), income = sum(6);
  const lines = [
    `<b>${p.name}</b>: ${fmtDate(Number(start[0]))} → ${fmtDate(nowW)} (now), ${esc(base)}`,
    "",
    `Net worth: ${round0(num(start, 2))} → <b>${round0(num(now, 2))}</b> (${signed(delta(2))})`,
    `  Cash & bank: ${signed(delta(3))}`,
    `  Crypto: ${signed(delta(4))}`,
    `  Liabilities: ${signed(delta(5))}`,
    "",
    `Income: <b>${round0(income)}</b>`,
    `Spend: <b>${round0(spend)}</b>${inside.length > 1 ? ` (≈ ${round0(spend / inside.length)} a week)` : ""}`,
    `Rates & prices effect: ${signed(sum(10))}`,
  ];
  if (sum(7)) lines.push(`Corrections: ${signed(sum(7))}`);
  if (income > 0) lines.push(`Saved: ${Math.round((1 - spend / income) * 100)}% of income`);
  await send(chat, lines.join("\n"));
}

async function undo(chat: string | number) {
  const s = await state();
  let best: { a: Acc; b: Bal } | null = null;
  for (const a of s.accounts) {
    const t = s.info(a).thisWeek;
    if (t && stampOf(t.note) && (!best || stampOf(t.note) > stampOf(best.b.note))) best = { a, b: t };
  }
  if (!best) return send(chat, "Nothing entered by the bot this week.");
  const prev = s.info(best.a).before?.amount ?? 0;
  await writeRows(s, [{ a: best.a, amount: prev, note: CARRIED }]);
  await send(chat, `Removed the input for <b>${esc(label(best.a))}</b> (week ending ${fmtDate(s.week)}); ` +
    `it is back to ${esc(money(prev, best.a.currency))} from the week before.`);
  return ask(chat, await state(s.week), best.a);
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
Weekly (one row per week): A Week, B Month (1st of month), C Net worth, D Cash & bank, E Crypto, F Liabilities, G Income, H Corrections, I Spend (weekly spending), J Spend median over the last WinLong weeks, K FX & price effect, L Accounts entered, M Rows without rate. Money columns are in base currency.
Plan (one row per week from the plan anchor): A Week, B Plan weekly change, C Plan one-off, D Income, E-H planned Spend (Pessimistic, Optimal, Optimistic, Budget), I-L Projected net worth (same order), M Fact net worth, N-Q Fact minus projection.
Accounts: A Account, B Provider, C Country, D Type, E Currency, F Active (TRUE/FALSE).
Named ranges: LastWeek (latest week with data), FirstWeek, MedianSpend, PlanAnchor, WinLong (number of weeks, default 12), WinShort (number of weeks, default 4), BaseCur.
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
/balances – update balances for the current week: tick the accounts that changed (or tap "Same as last week"), then enter them one at a time
/accounts – every account: last input and balance now; tap one to change it
/summary – where you stand right now
/week · /month · /3months · /6months – what changed over that period
/undo – take back your last balance input this week
Answers to the Monday check-in go to the week that has just ended; everything else goes to the current week. A new input for the same account and week replaces the earlier one.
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
      await setState({ owner_user_id: String(from.id), owner_chat_id: String(chat) });
      return send(chat, `Connected. Every Monday I'll ask for your balances.\n\n${HELP}`);
    }
    return;
  }
  if (String(from.id) !== owner || String(chat) !== owner) return;

  if (cb) {
    await tg("answerCallbackQuery", { callback_query_id: cb.id });
    const [kind, week, idx] = String(cb.data).split(":");
    if (kind === "ip" || kind === "iu") return incomeButton(chat, kind, Number(week), cb.message.message_id);
    if (kind === "t") return toggle(chat, String(cb.data), cb.message);
    const s = await state(Number(week)); // buttons carry their week: the current one or the one that just ended
    if (s.week !== s.current && s.week !== s.lastClosed) {
      await tg("editMessageReplyMarkup", { chat_id: chat, message_id: cb.message.message_id, reply_markup: { inline_keyboard: [] } });
      return send(chat, "That button is from an older week. /balances");
    }
    if (kind === "a" || kind === "n") return pickerDone(chat, s, kind, cb.message);
    const a = s.accounts.find((m) => m.index === Number(idx));
    if (!a) return;
    if (kind === "u") return ask(chat, s, a);
    await tg("editMessageReplyMarkup", { chat_id: chat, message_id: cb.message.message_id, reply_markup: { inline_keyboard: [] } });
    const amount = kind === "s" ? (s.info(a).current?.amount ?? 0) : 0;
    const stamp = await nowStamp();
    return writeBalance(chat, a.name, amount, kind === "s" ? `${stamp} · same` : stamp, s.week);
  }
  if (!text) return;
  if (text === "/start" || text === "/help") return send(chat, HELP);
  if (text === "/balances") { // starts over in the current week, also during the Monday check-in
    const s = await state();
    return picker(chat, await state(s.current));
  }
  if (text === "/accounts") return listAccounts(chat);
  if (text === "/summary") return sendSummary(chat);
  if (PERIODS[text]) return sendPeriod(chat, text);
  if (text === "/undo") return undo(chat);
  if (text === "/income" || text.startsWith("/income ")) return addIncome(chat, text.slice(7));
  const amount = parseAmount(text);
  if (amount) {
    const s = await state();
    const target = s.pending && s.accounts.some((x) => x.name === s.pending) ? s.pending : s.missing[0]?.name;
    if (!target) return send(chat, `Every account is up to date for the week ending ${fmtDate(s.week)}. Tap one in /accounts to change it.`);
    const stamp = await nowStamp();
    const note = /[-+*/]/.test(amount.expr.slice(1)) ? `${stamp} · ${amount.expr}` : stamp;
    return writeBalance(chat, target, amount.value, note, s.week);
  }
  return "question";
}

async function weekly() {
  const owner = await stateValue("owner_chat_id");
  if (!owner) return { skipped: "nobody has pressed Start yet" };
  const now = await state();
  const s = await state(now.lastClosed); // the check-in is about the week that has just ended
  if (!s.missing.length) return { skipped: `the week ending ${fmtDate(s.week)} is already complete` };
  await picker(owner, s, "Weekly check-in. ");
  return { started: true, week: fmtDate(s.week) };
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
    { command: "balances", description: "Update this week's balances" },
    { command: "accounts", description: "Accounts: last input and balance now" },
    { command: "summary", description: "Where you stand right now" },
    { command: "week", description: "Changes over the last week" },
    { command: "month", description: "Changes over the last month" },
    { command: "3months", description: "Changes over the last 3 months" },
    { command: "6months", description: "Changes over the last 6 months" },
    { command: "undo", description: "Take back the last balance input" },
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

