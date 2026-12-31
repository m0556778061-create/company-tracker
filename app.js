"use strict";
// === MODULE: store ===
// The database is plain nested objects keyed by id, so two versions of it can be merged key by key.
const EMPTY = () => ({ version: 1, cards: {}, tasks: {}, trades: {} });
const VERSION = "1.19";
const DEFAULT_REPO = "stock-investment-checker";
const local = {
  get(key) { try { return JSON.parse(localStorage.getItem("crm-" + key)); } catch { return null; } },
  set(key, value) { try { value == null ? localStorage.removeItem("crm-" + key) : localStorage.setItem("crm-" + key, JSON.stringify(value)); return true; } catch { return false; } },
};
const settings = { theme: "auto", style: "balanced", size: "normal", board: true, calendar: "hebrew", changes: "calendar", ...(local.get("settings") || {}) };
let link = local.get("link"); // {owner, repo, token}
let demo = false, db = EMPTY(), base = EMPTY(), sha = null, feed = null, saveState = "saved", saveTimer = null, saving = false, loadedAt = 0;
const undoStack = [];
const copy = (x) => JSON.parse(JSON.stringify(x));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const isMap = (x) => x && typeof x === "object" && !Array.isArray(x);

/** What changed here since `from`, applied on top of what changed elsewhere. */
function merge(from, mine, theirs) {
  if (same(mine, from)) return theirs;
  if (same(theirs, from) || !isMap(mine) || !isMap(theirs)) return mine;
  const out = {};
  for (const key of new Set([...Object.keys(theirs), ...Object.keys(mine)])) {
    const value = merge(isMap(from) ? from[key] : undefined, mine[key], theirs[key]);
    if (value !== undefined) out[key] = value;
  }
  return out;
}

class Trouble extends Error { constructor(status, text) { super(text); this.status = status; } }
async function api(path, options = {}) {
  let reply;
  try {
    reply = await fetch(`https://api.github.com/repos/${encodeURIComponent(link.owner)}/${encodeURIComponent(link.repo)}/${path}`, {
      cache: "no-store", ...options,
      headers: { Authorization: `Bearer ${link.token}`, Accept: options.accept || "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" } });
  } catch { throw new Trouble(0, "אין חיבור ל-GitHub. כדאי לבדוק את האינטרנט."); }
  if (!reply.ok && (reply.status === 429 || reply.headers.get("x-ratelimit-remaining") === "0")) throw new Trouble(429, "היו יותר מדי בקשות ל-GitHub בשעה האחרונה. צריך לחכות קצת, והכול יחזור לבד.");
  if (!reply.ok) throw new Trouble(reply.status, {
    401: "קוד הגישה לא נכון, או שהתוקף שלו נגמר. צריך ליצור קוד חדש.",
    403: "לקוד הגישה אין הרשאה לכתוב. צריך לבחור Contents ואז Read and write.",
    404: "לא מצאתי את המאגר. כדאי לבדוק את השם, ושקוד הגישה נוצר עבורו." }[reply.status] || `GitHub החזיר תקלה (${reply.status}). אפשר לנסות שוב.`);
  return reply;
}
const toBase64 = (text) => { let out = ""; for (const b of new TextEncoder().encode(text)) out += String.fromCharCode(b); return btoa(out); };
const fromBase64 = (text) => new TextDecoder().decode(Uint8Array.from(atob(text.replace(/\s/g, "")), (c) => c.charCodeAt(0)));
const clean = (x) => ({ ...EMPTY(), ...(isMap(x) ? x : {}) });

async function readDb() {
  try {
    const file = await (await api("contents/data/crm.json")).json();
    return { sha: file.sha, data: clean(JSON.parse(fromBase64(file.content))) };
  } catch (error) {
    if (error.status === 404) return { sha: null, data: EMPTY() };
    if (error instanceof SyntaxError) throw new Trouble(1, "קובץ הנתונים ב-GitHub פגום, ולכן לא נגעתי בו.");
    throw error;
  }
}
async function load() {
  const [fresh, found] = await Promise.all([api("contents/data/crm_feed.json", { accept: "application/vnd.github.raw+json" }).then((r) => r.json()), readDb()]);
  feed = fresh;
  const waiting = local.get("waiting"); // changes that were not sent before the page closed
  const own = waiting && waiting.repo === link.owner + "/" + link.repo ? waiting : { base, db };
  db = clean(merge(own.base, own.db, found.data)); base = found.data; sha = found.sha; loadedAt = Date.now(); undoStack.length = 0;
  noteHistory();
  if (!sha || !same(db, base)) await save();
}
const sight = (c) => ({ price: c.price, signs: c.signs, ...(c.filed ? { filed: c.filed } : {}), ...(c.period ? { period: c.period } : {}) });
/** Keeps how the price of each followed company moved from scan to scan. */
function noteHistory() {
  for (const c of feed.companies) {
    const card = db.cards[c.ticker];
    if (!card) continue;
    card.name = c.name;
    card.seen = { ...(card.seen || {}), [feed.date]: sight(c) };
    const days = Object.keys(card.seen).sort();
    for (const day of days.slice(0, -60)) delete card.seen[day];
  }
}
async function save() {
  if (demo || !link || saving) return;
  clearTimeout(saveTimer); saving = true; saveState = "saving"; showSave();
  try {
    for (let attempt = 0; ; attempt++) {
      const sent = copy(db);
      try {
        const reply = await api("contents/data/crm.json", { method: "PUT", body: JSON.stringify({
          message: "Update tracker", content: toBase64(JSON.stringify(sent, null, 1) + "\n"), ...(sha ? { sha } : {}) }) });
        sha = (await reply.json()).content.sha; base = sent; toldFailed = false; break;
      } catch (error) {
        if (![409, 422].includes(error.status) || attempt >= 3) throw error;
        const found = await readDb(); // changed from another computer: join both
        db = clean(merge(base, db, found.data)); base = found.data; sha = found.sha; undoStack.length = 0;
      }
    }
    saveState = same(db, base) ? "saved" : "waiting";
    if (saveState === "saved") local.set("waiting", null); else saveTimer = setTimeout(save, 1500);
  } catch (error) { saveState = "failed"; saveError = error.message; if (!toldFailed && feed) { toldFailed = true; toast("השינוי עוד לא נשמר. " + saveError); } saveTimer = setTimeout(save, 30000); }
  finally { saving = false; showSave(); }
}
let saveError = "", toldFailed = false;
/** The only way to change data: remembers the state before it, keeps a local copy at once, and sends after a short pause. */
function change(text, edit) {
  undoStack.push(copy(db)); if (undoStack.length > 30) undoStack.shift();
  edit(db); keep(); render();
  if (text) toast(text, true);
}
function keep() {
  if (demo) return;
  local.set("waiting", { repo: link.owner + "/" + link.repo, base, db });
  saveState = "waiting"; showSave(); clearTimeout(saveTimer); saveTimer = setTimeout(save, 2500);
}
function undo() {
  if (!undoStack.length) return toast("אין מה לבטל.");
  db = undoStack.pop(); keep(); render(); toast("בוטל.");
}
const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

// === MODULE: dates ===
const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const day = (text) => { const [y, m, d] = text.split("-").map(Number); return new Date(y, m - 1, d, 12); };
const today = () => iso(new Date());
const plus = (days, from = new Date()) => { const d = new Date(from); d.setDate(d.getDate() + days); return d; };
const short = (text) => { const d = day(text); return `${d.getDate()}.${d.getMonth() + 1}.${d.getFullYear()}`; };
/** The date in Hebrew letters: כ׳ בטבת תשפ״ז */
const hebrewDate = (d) => { const n = hebrewDay(d), year = Number(hebrewPart(d, { year: "numeric" }).replace(/\D/g, "")); return n && year ? `${letters(n)} ב${hebrewPart(d, { month: "long" })} ${letters(year % 1000)}` : ""; };
const hebrewPart = (d, options) => { try { return new Intl.DateTimeFormat("he-u-ca-hebrew-nu-latn", options).format(d); } catch { return ""; } };
const hebrewDay = (d) => { try { return Number(new Intl.DateTimeFormat("en-u-ca-hebrew", { day: "numeric" }).format(d)); } catch { return 0; } };
/** A number below a thousand in Hebrew letters: a day of the month, or a year without its thousands. */
function letters(n) {
  let out = "";
  for (const [value, letter] of [[400, "ת"], [300, "ש"], [200, "ר"], [100, "ק"]]) while (n >= value) { out += letter; n -= value; }
  out += n === 15 ? "טו" : n === 16 ? "טז" : ["", "י", "כ", "ל", "מ", "נ", "ס", "ע", "פ", "צ"][Math.floor(n / 10)] + ["", "א", "ב", "ג", "ד", "ה", "ו", "ז", "ח", "ט"][n % 10];
  return out.length > 1 ? out.slice(0, -1) + "״" + out.slice(-1) : out + "׳";
}
/** Every day of the month that holds d, in the Hebrew or in the general calendar. */
function monthDays(d, hebrew) {
  let first = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 12);
  if (hebrew && hebrewDay(first)) first = plus(1 - hebrewDay(first), first); else first.setDate(1);
  const out = [first];
  for (let x = plus(1, first); hebrew ? hebrewDay(x) !== 1 : x.getDate() !== 1; x = plus(1, x)) out.push(x);
  return out;
}
/** Shabbat and the festivals on which no work is done, in Israel. */
function restDay(d) {
  if (d.getDay() === 6) return true;
  try {
    const parts = Object.fromEntries(new Intl.DateTimeFormat("en-u-ca-hebrew", { day: "numeric", month: "long" }).formatToParts(d).map((p) => [p.type, p.value]));
    return ({ Tishri: [1, 2, 10, 15, 22], Nisan: [15, 21], Sivan: [6] }[parts.month] || []).includes(Number(parts.day));
  } catch { return false; }
}
const workDay = (d) => { let out = new Date(d); while (restDay(out)) out = plus(1, out); return out; };
function when(due) {
  const gap = Math.round((day(due) - day(today())) / 864e5);
  return gap === 0 ? "היום" : gap === 1 ? "מחר" : gap === -1 ? "אתמול" : gap < 0 ? `באיחור של ${-gap} ימים` : gap < 7 ? `בעוד ${gap} ימים` : short(due);
}

// === MODULE: ui ===
const STAGES = { new: ["חדשה", "--new"], check: ["בבדיקה", "--check"], watch: ["במעקב", "--watch"], out: ["נפסלה", "--out"] };
const TONES = { good: "🟢 יציבה יחסית", mixed: "🟡 צריך לברר", new: "⚪ לא נבדקה לעומק", bad: "🔴 סיכון גבוה" };
const RISKS = { few: "מעט סימני סיכון", some: "כמה סימני סיכון", many: "הרבה סימני סיכון" };
const esc = (x) => String(x ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const view = { page: "today", open: null, search: "", tone: "", risk: "", country: "", size: "", star: false, suits: false, hidden: false, day: "", from: "", group: "", sort: "tone", compare: [], chat: false, error: "" };
const drafts = {}; // text being written, so that drawing the page again does not lose it
const log = [];
const app = document.getElementById("app");
const company = (t) => feed.companies.find((c) => c.ticker === t);
const SMALL_CAP = 2000; // millions of dollars, the same line as in checker/history.py
const LARGE_CAP = 10000;
const SIZES = { medium: "בינוניות", large: "גדולות" };
/** Data from before the size was added says it only in the warning that every small company gets. */
const isSmall = (c) => (c.cap != null ? c.cap < SMALL_CAP : (c.cautions || []).some((w) => w.includes("חברה קטנה")));
const worth = (c) => c.cap == null ? "" : c.cap < 1000 ? `שווי ${c.cap} מיליון דולר` : `שווי ${(c.cap / 1000).toFixed(1)} מיליארד דולר`;
const card = (t) => db.cards[t] || {};
const stageOf = (t) => (STAGES[card(t).stage] ? card(t).stage : "new");
const nameOf = (t) => company(t)?.name || card(t).name || t;
const HIDE_CHEAPER = 0.8, HIDE_SIGNS = 2; // the same as in checker/page.py
/** Why a company marked "not for me" is worth another look: "" while nothing got better. */
function better(c) {
  const h = card(c.ticker).hide;
  if (!h) return "";
  if (c.price <= h.price * HIDE_CHEAPER) return "זולה יותר";
  if (h.stop && !c.stop) return "בלי האזהרה החזקה";
  return c.signs <= h.signs - HIDE_SIGNS ? "פחות סימני סיכון" : "";
}
const isHidden = (c) => !!card(c.ticker).hide && !c.gone && !better(c);
const followed = (t) => stageOf(t) !== "new" || !!card(t).star || Object.keys(card(t).notes || {}).length > 0;
/** Companies to show. A company the owner follows stays, also when its country is turned off. */
const isShown = (c) => !isHidden(c) && (c.gone || !db.off?.[c.country] || followed(c.ticker));
const countries = () => [...new Set([...feed.companies.map((c) => c.country), ...Object.keys(db.off || {})])].sort((a, b) => a.localeCompare(b, "he"));
/** Said beside the name: two years of loss in a row are the clearest reason to doubt a low price. */
const lossTag = (c) => c.losing ? ' <span class="tag t-bad" title="הפסידה שנתיים ברצף">אולי זולה בצדק</span>' : "";
const backTag = (c) => c.gone || !better(c) ? "" : `<span class="tag r-few">חזרה: ${better(c)}</span>`;
const touch = (d, t) => (d.cards[t] ||= { name: nameOf(t) });
const option = (value, text, chosen) => `<option value="${esc(value)}"${value === chosen ? " selected" : ""}>${esc(text)}</option>`;
const openTasks = () => Object.entries(db.tasks).filter(([, t]) => !t.done).sort((a, b) => (a[1].due || "9").localeCompare(b[1].due || "9"));
const dueTasks = () => openTasks().filter(([, t]) => t.due && t.due <= today());
/** Every company of the last scan, and the followed ones that left the list. */
function everyone() {
  const gone = Object.keys(db.cards).filter((t) => !company(t) && (card(t).stage || card(t).star || card(t).notes));
  return [...feed.companies, ...gone.map((t) => {
    const seen = Object.entries(card(t).seen || {}).sort().pop();
    return { ticker: t, name: nameOf(t), english: "", about: "כבר לא ברשימת הזולות", tone: null, gone: true, price: Number.isFinite(seen?.[1].price) ? seen[1].price : null, risk: null };
  })];
}
const meter = (price) => `<div class="meter" role="img" aria-label="המחיר ${price} מתוך שווי 100"><i style="width:${Math.max(4, Math.min(100, price))}%"></i></div>`;
const star = (t) => `<button class="star" data-act="star" data-id="${esc(t)}" aria-pressed="${!!card(t).star}" aria-label="סימון ${esc(nameOf(t))} בכוכב">${card(t).star ? "★" : "☆"}</button>`;
const openButton = (t) => `<button class="link" data-act="open" data-id="${esc(t)}"><bdi>${esc(nameOf(t))}</bdi></button>`;
const stagePicker = (t) => `<select data-change="stage" data-id="${esc(t)}" aria-label="שלב">${Object.entries(STAGES).map(([k, [text]]) => option(k, text, stageOf(t))).join("")}</select>`;
let toastTimer;
function toast(text, canUndo) {
  document.getElementById("toast").innerHTML = `<div>${esc(text)}${canUndo ? '<button data-act="undo">ביטול</button>' : ""}</div>`;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => (document.getElementById("toast").innerHTML = ""), 6000);
}
const saveText = () => demo ? "הדגמה: שום דבר לא נשמר" : { saved: "✓ הכול נשמר", saving: "שומר…", waiting: "שומר…", failed: "⚠️ עוד לא נשמר. " + saveError }[saveState];
function showSave() { const el = document.getElementById("save"); if (el) el.textContent = saveText(); }

const PAGES = { today: "היום", companies: "חברות", small: "חברות קטנות", changes: "מה השתנה", later: "תוצאות", tasks: "משימות", compare: "השוואה", shares: "המניות שלי", settings: "הגדרות" };
let pressed = false, waitingDraw = false, pressTimer;
/** Between pressing a button and letting go, drawing waits: a new button in its place would not get the click. */
function release() { clearTimeout(pressTimer); pressed = false; if (waitingDraw) render(); }
addEventListener("pointerdown", (e) => { if (e.target.closest?.("[data-act]")) { pressed = true; clearTimeout(pressTimer); pressTimer = setTimeout(release, 1000); } }, true);
for (const name of ["pointerup", "pointercancel"]) addEventListener(name, () => { if (pressed) setTimeout(release); }, true);
document.addEventListener("click", () => { pressed = false; }, true);
/** Saves the answer in the box that is being written now, before the box goes away. */
function saveAnswer() { const el = document.activeElement; if (el?.dataset?.change === "answer") CHANGES.answer(el.dataset.id, el); }
function render() {
  if (!feed) return;
  if (pressed) { waitingDraw = true; return; }
  waitingDraw = false;
  const active = document.activeElement, id = active?.id, at = id && "selectionStart" in active ? active.selectionStart : null;
  const columns = [...document.querySelectorAll(".cards")].map((x) => x.scrollTop);
  const open = [...document.querySelectorAll("details[id][open]")].map((x) => x.id);
  const due = dueTasks().length;
  app.innerHTML = `<div class="shell"><nav aria-label="תפריט"><div class="logo">מעקב חברות</div>${Object.entries(PAGES).map(([k, text]) =>
    `<button data-act="page" data-id="${k}"${view.page === k ? ' aria-current="page"' : ""}>${text}${k === "tasks" && due ? `<span class="badge">${due}</span>` : ""}</button>`).join("")}
    <div class="end"><div id="save">${esc(saveText())}</div>סריקה אחרונה: ${feed.date ? short(feed.date) : "אין"}<br>גרסה ${VERSION}</div></nav>
    <main>${demo ? '<p class="demo">זו הדגמה עם חברות בדויות. <button class="plain" data-act="leave-demo">לחיבור הנתונים האמיתיים</button></p>' : ""}${view.open ? companyPage(view.open) : SCREENS[view.page]()}</main></div>
    ${view.chat ? chat() : '<button class="main helper" data-act="chat">העוזר שלי</button>'}`;
  for (const el of app.querySelectorAll("[data-draft]")) if (drafts[el.id] != null) el.value = drafts[el.id];
  for (const x of open) document.getElementById(x)?.setAttribute("open", "");
  document.querySelectorAll(".cards").forEach((x, i) => (x.scrollTop = columns[i] || 0));
  const next = id && document.getElementById(id);
  if (next) { next.focus({ preventScroll: true }); if (at != null) try { next.setSelectionRange(at, at); } catch { /* not a text box */ } }
  const lines = document.querySelector(".log"); if (lines) lines.scrollTop = lines.scrollHeight;
}

// === MODULE: today ===
const TODAY_ROWS = 3, TODAY_COMPANIES = 5; // more than this is one click away, so that the screen stays short
const FAILED = ["מצב העסק לא חזק", "תתקשה לשלם את חובותיה", "העסק מצטמצם"]; // said only of a business that did not pass the checks
/** What the owner cares about: [name, the question, whether a company fits]. A company without the number does not fit: nobody knows. */
const said = (c, q) => (c.checks.find((x) => x[0] === q) || [])[2];
const WISHES = { debts: ["בלי הרבה חובות", (c) => said(c, OWES) === "good"], pays: ["מחלקת כסף לבעלי המניות", (c) => said(c, PAYS) === "good"], earns: ["מרוויחה בכל שנה", (c) => said(c, EARNS) === "good"],
  grows: ["המכירות גדלות", (c) => said(c, GROWS) === "good"], stable: ["לא תלויה במחירי נפט, מתכות או הובלה", (c) => !c.bad.some((x) => x.includes("הרווח תלוי במחירים"))], clear: ["בלי עסקה, חקירה או תביעה", (c) => !c.bad.some((x) => /מיזוג|חקירה/.test(x)) && !(c.latest?.events || []).some(([, k]) => k === "deal" || k === "trouble")] };
const wished = () => Object.keys(WISHES).filter((k) => db.wish?.[k]);
const suits = (c) => c.gone || wished().every((k) => WISHES[k][1](c));
const wishBox = () => `<div class="row">${Object.entries(WISHES).map(([k, [text]]) => `<label class="row"><input id="wish-${k}" type="checkbox" data-change="wish" data-id="${k}"${db.wish?.[k] ? " checked" : ""}> ${text}</label>`).join("")}</div>`;
/** Reports that the followed companies are about to publish. */
const coming = (days) => feed.companies.filter((c) => followed(c.ticker) && c.next && c.next >= today() && c.next <= iso(plus(days))).sort((a, b) => a.next.localeCompare(b.next));
/** Companies to suggest as a start, by the rule and the order of first_to_check in checker/page.py, without those already begun. */
const startable = () => feed.companies.filter((x) => isShown(x) && suits(x) && !isSmall(x) && x.cap !== null && stageOf(x.ticker) === "new" && x.tone !== "bad" && x.risk !== "many" && !x.stop
  && !x.bad.some((w) => FAILED.some((part) => w.includes(part)))).sort((a, b) => a.signs - b.signs || a.price - b.price);
/** The honest limit of the whole method, from reports/backtest.md and reports/signals.md. */
const PROOF = "<b>חשוב לדעת:</b> בבדיקה על שנים קודמות לא הוכח שחברות \"זולות\" מצליחות יותר. לכן זו רשימה לבדיקה בלבד, ולא המלצה לקנות או למכור.";
const UPDATES = 3, FRESH = 7; // lines, and days in which something is still news
const OFTEN = { foreign: 5, domestic: 10, taiwan: 10, brazil: 10, france: 10, benelux: 10, sweden: 40, spain: 40, denmark: 40, six: 40, korea: 40 }; // days after which a scan that did not run is a fault
const CODE_DAYS = 90, CODE_SOON = 10; // how long an access code lasts by the link in welcome()
/** Faults of the system itself. No mail is sent, so this is the only place that tells about them. */
function faults() {
  const last = {}, out = [];
  for (const s of feed.log || []) if (s.scan && !(last[s.scan] >= s.date)) last[s.scan] = s.date;
  const late = Object.keys(last).filter((k) => OFTEN[k] && last[k] < iso(plus(-OFTEN[k])));
  if (late.length) out.push(`<b>תקלה:</b> ${late.map((k) => `${esc(SCANS[k])} לא נבדקו מאז ${short(last[k])}`).join(", ")}. לכן המחירים משם ישנים.`);
  const left = link?.at ? Math.round((plus(CODE_DAYS, day(link.at)) - day(today())) / 864e5) : null;
  if (left != null && left <= CODE_SOON) out.push(`<b>קוד הגישה</b> ${left > 0 ? `יפסיק לעבוד בעוד ${left === 1 ? "יום" : left + " ימים"}` : "אולי כבר לא יעבוד בקרוב"}. כדאי ליצור קוד חדש ולהתחבר איתו.`);
  return out;
}
/** The few things worth knowing today, the most important first: [text, action, id]. Nothing is shown when there is nothing. */
function updates() {
  const since = iso(plus(-FRESH)), scans = (feed.log || []).filter((s) => s.date >= since), out = [], told = new Set(), fit = new Set(startable().map((c) => c.ticker));
  const add = (weight, id, text, act = "open") => { if (!told.has(id)) { told.add(id); out.push([weight, text, act, id]); } };
  for (const s of scans) for (const r of s.dearer) if (followed(r.ticker) && !company(r.ticker)) add(0, r.ticker, `<b>${esc(nameOf(r.ticker))}</b> ירדה מרשימת הזולות. ${esc(r.why || "")}`);
  for (const c of feed.companies) {
    if (better(c) && !told.has(c.ticker)) add(2, c.ticker, `<b>${esc(c.name)}</b> חזרה לרשימה: עכשיו היא ${better(c) === "פחות סימני סיכון" ? "עם " : ""}${better(c)}.`);
    if (!followed(c.ticker)) continue;
    const event = (c.latest?.events || []).find(([d, kind]) => d >= since && URGENT.includes(kind));
    if (event) add(1, c.ticker, `<b>${esc(c.name)}</b>: ${EVENTS[event[1]]}, ב-${short(event[0])}.`);
    const seen = Object.entries(card(c.ticker).seen || {}).sort(), last = seen.at(-1), before = seen.at(-2);
    if (!before || last[0] < since) continue;
    const newer = (k) => last[1][k] && before[1][k] && last[1][k] > before[1][k]; // only when both scans said it
    if (newer("filed") || newer("period")) add(1, c.ticker, `<b>${esc(c.name)}</b> פרסמה דוח חדש${newer("filed") ? `, ב-${short(last[1].filed)}` : ""}. כדאי לבדוק מה השתנה.`);
    else if (last[1].signs > before[1].signs) add(1, c.ticker, `<b>${esc(c.name)}</b>: נוספה אזהרה (${last[1].signs} סימני סיכון, לעומת ${before[1].signs}).`);
    else if (Math.abs(last[1].price / before[1].price - 1) >= .1) add(1, c.ticker, `<b>${esc(c.name)}</b>: המחיר ${last[1].price > before[1].price ? "עלה" : "ירד"} מ-${before[1].price} ל-${last[1].price} מתוך 100.`);
  }
  const good = scans.flatMap((s) => s.added).map((x) => company(x.ticker)).filter((c) => c && fit.has(c.ticker));
  for (const c of good) add(3, c.ticker, `<b>${esc(c.name)}</b> (${esc(c.country)}) נכנסה לרשימה, במחיר ${c.price} מתוך 100.`);
  for (const [h, words] of [[91, "3 חודשים"], [182, "חצי שנה"], [365, "שנה"]]) {
    const done = (feed.followed || []).filter((e) => { const due = iso(plus(h, day(e.start))); return e.results[h] && due >= since && due <= today(); });
    if (done.length) add(2, "later" + h, `עברו ${words} מאז שסומנו ${done.length === 1 ? `<b>${esc(done[0].name)}</b>` : `${done.length} חברות`}: ${done.filter((e) => e.results[h].stock > e.results[h].index).length} מתוך ${done.length} עלו יותר מהבורסה.`, "page:later");
  }
  return out.sort((a, b) => a[0] - b[0]);
}
/** The last seven days in a few lines, closed until it is asked for. */
function weekBox() {
  const from = iso(plus(-6)), scans = (feed.log || []).filter((s) => s.date >= from), net = {};
  for (const s of [...scans].reverse()) { for (const r of s.added) net[r.ticker] = [1, r]; for (const r of s.dearer) net[r.ticker] = [-1, r]; } // the oldest first, so that the last word counts
  const came = Object.values(net).filter(([k, r]) => k > 0 && company(r.ticker) && isShown(company(r.ticker))), left = Object.values(net).filter(([k]) => k < 0);
  const done = Object.values(db.tasks).filter((t) => t.done >= from).length, next = openTasks().filter(([, t]) => t.due && t.due > today() && t.due <= iso(plus(7)));
  const mine = [...came, ...left].filter(([, r]) => followed(r.ticker)), places = [...new Set(scans.filter((s) => s.scan).map((s) => SCANS[s.scan]))];
  const best = came.map(([, r]) => company(r.ticker)).filter((c) => !isSmall(c)).sort((a, b) => a.signs - b.signs).slice(0, 3);
  if (!scans.length) return "";
  return `<details class="box" id="d-week"><summary>סיכום השבוע <span class="muted small">· ${came.length} נכנסו · ${left.length} ירדו</span></summary><ul class="dots">
    <li>נבדקו: ${places.map(esc).join(", ") || "לא ידוע"}.</li>
    ${best.length ? `<li>נכנסו, בינוניות וגדולות עם הכי מעט סימני סיכון: ${best.map((c) => openButton(c.ticker)).join(", ")}.</li>` : ""}
    <li>${mine.length ? `מהחברות שלך: ${mine.map(([k, r]) => `${openButton(r.ticker)} ${k > 0 ? "נכנסה" : "ירדה"}`).join(", ")}.` : "אין שינוי בחברות שבמעקב שלך."}</li>
    <li>משימות: ${done} בוצעו השבוע, ${next.length} מחכות לשבוע הבא.</li></ul><button class="plain more" data-act="page" data-id="changes">לכל השינויים</button></details>`;
}
function todayScreen() {
  const now = new Date(), hour = now.getHours(), due = dueTasks();
  const all = feed.companies.filter(isShown), big = all.filter((x) => !isSmall(x)), small = all.length - big.length;
  const fresh = startable();
  const checking = everyone().filter((x) => stageOf(x.ticker) === "check" && !isHidden(x));
  const more = (count, page, text) => count > TODAY_ROWS ? `<button class="plain more" data-act="page" data-id="${page}">${text} (${count})</button>` : "";
  const news = updates();
  return `<div class="today"><div class="head"><div><h1>${hour < 5 ? "לילה טוב" : hour < 12 ? "בוקר טוב" : hour < 17 ? "צהריים טובים" : "ערב טוב"}</h1>
    <p class="muted">${esc(new Intl.DateTimeFormat("he", { weekday: "long" }).format(now))}, ${esc(hebrewDate(now))} · ${short(today())}</p></div></div>
    ${faults().map((x) => `<p class="alert" role="alert">${x}</p>`).join("")}<div class="spread"><div class="side">${news.length ? `<section class="box"><h2>עדכונים</h2><ul class="list">${news.slice(0, UPDATES).map(([, text, act, id]) => `<li><span class="grow">${text}</span><button class="plain" data-act="${act.split(":")[0]}" data-id="${esc(act.split(":")[1] || id)}">לפרטים</button></li>`).join("")}</ul>${news.length > UPDATES ? `<button class="plain more" data-act="page" data-id="changes">עוד ${news.length - UPDATES}, במסך "מה השתנה"</button>` : ""}</section>` : ""}
    <section class="box"><h2>המשימות להיום</h2>${due.length ? `<ul class="list">${due.slice(0, TODAY_ROWS).map(taskRow).join("")}</ul>${more(due.length, "tasks", "לכל המשימות")}` : '<p class="muted">אין משימות להיום.</p>'}</section>
    ${checking.length ? `<section class="box"><h2>התחלת לבדוק</h2><ul class="list">${checking.slice(0, TODAY_ROWS).map((x) => { const left = (x.ask || []).filter((q) => !card(x.ticker).answers?.[q]).length;
      return `<li><span class="grow">${openButton(x.ticker)}<br><span class="muted small">${x.gone ? "כבר לא ברשימת הזולות" : left ? `נשארו ${left} שאלות בלי תשובה` : "ענית על כל השאלות. אפשר להחליט."}</span></span><button data-act="open" data-id="${esc(x.ticker)}">להמשיך</button></li>`; }).join("")}</ul>${checking.length > TODAY_ROWS ? `<details id="d-checking"><summary>עוד ${checking.length - TODAY_ROWS} בבדיקה</summary><p class="names">${checking.slice(TODAY_ROWS).map((x) => openButton(x.ticker)).join("")}</p></details>` : ""}</section>` : ""}
    ${weekBox()}</div><div class="wide"><section class="box"><h2>אפשר להתחיל לבדוק</h2>${fresh.length ? `<ul class="list">${fresh.slice(0, TODAY_COMPANIES).map((x) => `<li><span class="grow">${openButton(x.ticker)} <span class="tag t-${x.tone}">${TONES[x.tone]}</span>${backTag(x)}<br><span class="muted small">${esc(x.about)} · ${esc(x.country)} · מחיר ${x.price} מתוך 100${x.reason ? `<br>${esc(x.reason)}` : ""}</span></span>
      <button data-act="begin" data-id="${esc(x.ticker)}">להתחיל</button><button class="plain" data-act="hide" data-id="${esc(x.ticker)}" aria-label="לא מעניין אותי: ${esc(x.name)}">לא מעניין אותי</button></li>`).join("")}</ul>` : '<p class="muted">אין כרגע חברה חדשה שמתאימה. אפשר לשנות את "מה חשוב לי", או לבחור מהרשימות.</p>'}
      <details id="d-wish" style="margin-top:.6em"><summary>מה חשוב לי${wished().length ? ` <span class="muted small">(${wished().length} נבחרו)</span>` : ""}</summary>${wishBox()}<p class="muted small">יוצגו רק חברות שמתאימות לכל מה שסימנת. חברה שאין עליה נתון לא תוצג.</p></details><div class="row doors"><button data-act="page" data-id="companies">בינוניות וגדולות <b class="num">${big.length}</b></button><button data-act="page" data-id="small">חברות קטנות <b class="num">${small}</b></button></div></section>
    </div></div>
    <div><button class="plain" data-act="page" data-id="changes">מה נכנס ומה ירד, לפי ימים</button></div>
    <p class="muted small">${PROOF}</p></div>`;
}

// === MODULE: companies ===
function shown(small) {
  const word = view.search.trim().toLowerCase(), tones = Object.keys(TONES), risks = Object.keys(RISKS);
  return everyone().filter((c) => isSmall(c) === small && (view.hidden ? isHidden(c) : isShown(c)) && (!view.country || c.country === view.country)
    && (small || !view.size || (c.cap != null && (c.cap >= LARGE_CAP) === (view.size === "large"))) && (!word || [c.name, c.english, c.ticker, c.about, c.country].join(" ").toLowerCase().includes(word))
    && (!view.tone || c.tone === view.tone) && (!view.risk || c.risk === view.risk) && (!view.star || card(c.ticker).star) && (!view.suits || suits(c)))
    .sort((a, b) => ({ tone: tones.indexOf(a.tone) - tones.indexOf(b.tone), price: 0, risk: risks.indexOf(a.risk) - risks.indexOf(b.risk), name: a.name.localeCompare(b.name, "he") })[view.sort] || (a.price ?? 999) - (b.price ?? 999));
}
const riskTag = (c) => c.risk ? `<span class="tag r-${c.risk}">${RISKS[c.risk]}${c.stop ? " 🛑" : ""}</span>` : "";
function companiesScreen(small) {
  const rows = shown(small), others = view.search.trim() ? shown(!small).length : 0;
  return `<div class="head"><div class="title"><h1>${small ? "חברות קטנות" : "חברות"}</h1><p class="muted small">${small ? "חברות ששוות פחות מ-2 מיליארד דולר." : "חברות בינוניות וגדולות. הקטנות נמצאות במסך נפרד."}</p></div><button data-act="board">${settings.board ? "להציג כטבלה" : "להציג כלוח"}</button><button data-act="csv">הורדה לאקסל</button></div>
    <div class="row" style="margin-bottom:16px"><input id="search" type="search" placeholder="חיפוש חברה" aria-label="חיפוש חברה" value="${esc(view.search)}">
    <select id="f-country" data-filter="country" aria-label="מדינה">${option("", "כל המדינות", view.country)}${[...new Set([...countries().filter((k) => !db.off?.[k]), ...(view.country ? [view.country] : [])])].map((k) => option(k, k, view.country)).join("")}</select>
    ${small ? "" : `<select id="f-size" data-filter="size" aria-label="גודל">${option("", "כל הגדלים", view.size)}${Object.entries(SIZES).map(([k, t]) => option(k, t, view.size)).join("")}</select>`}
    <select id="f-tone" data-filter="tone" aria-label="צבע">${option("", "כל הצבעים", view.tone)}${Object.entries(TONES).map(([k, t]) => option(k, t, view.tone)).join("")}</select>
    <select id="f-risk" data-filter="risk" aria-label="סימני סיכון">${option("", "כל רמות הסיכון", view.risk)}${Object.entries(RISKS).map(([k, t]) => option(k, t, view.risk)).join("")}</select>
    <select id="f-sort" data-filter="sort" aria-label="סדר">${option("tone", "סדר: לפי צבע", view.sort)}${option("price", "סדר: מהזול ליקר", view.sort)}${option("risk", "סדר: מעט סיכון קודם", view.sort)}${option("name", "סדר: לפי שם", view.sort)}</select>
    <label class="row"><input id="f-star" type="checkbox" data-filter="star"${view.star ? " checked" : ""}> רק עם כוכב</label>
    ${wished().length ? `<label class="row"><input id="f-suits" type="checkbox" data-filter="suits"${view.suits ? " checked" : ""}> רק מה שחשוב לי</label>` : ""}
    <label class="row"><input id="f-hidden" type="checkbox" data-filter="hidden"${view.hidden ? " checked" : ""}> מה שהסרתי</label></div>
    ${small ? '<p class="alert" style="margin-bottom:16px">⚠️ בחברות קטנות יש יותר הונאות, וקשה יותר למכור את המניה. כדאי לבדוק אותן בזהירות רבה יותר.</p>' : ""}
    ${others ? `<p style="margin-bottom:16px">יש עוד ${others} תוצאות לחיפוש ${small ? "בחברות הבינוניות והגדולות" : "בחברות הקטנות"}. <button data-act="page" data-id="${small ? "companies" : "small"}">להציג אותן</button></p>` : ""}
    ${settings.board ? `<div class="board">${Object.entries(STAGES).map(([k, [text, color]]) => { const mine = rows.filter((c) => stageOf(c.ticker) === k);
      return `<section class="col" data-drop="${k}" style="--c:var(${color})"><h2>${text}<span class="num">${mine.length}</span></h2><div class="cards">${mine.map(cardBox).join("") || '<p class="empty small">אפשר לגרור לכאן חברה</p>'}</div></section>`; }).join("")}</div>`
      : `<div class="box scroll"><table><thead><tr><th></th><th>חברה</th><th>מה היא עושה</th><th>מדינה</th><th>מחיר מתוך 100</th><th>מצב</th><th>סיכון</th><th>נבדקה</th><th>שלב</th></tr></thead><tbody>${rows.map((c) =>
        `<tr><td>${star(c.ticker)}</td><td>${openButton(c.ticker)}${lossTag(c)}${backTag(c)}</td><td>${esc(c.about)}${isSmall(c) && worth(c) ? `<br><span class="muted small">${worth(c)}</span>` : ""}</td><td>${esc(c.country || "–")}</td><td class="num">${c.price ?? "–"}</td><td>${c.tone ? `<span class="tag t-${c.tone}">${TONES[c.tone]}</span>` : ""}</td><td>${riskTag(c)}</td><td class="num small">${c.checked ? short(c.checked) : "–"}</td><td>${stagePicker(c.ticker)}</td></tr>`).join("") || '<tr><td colspan="9" class="empty">לא נמצאה חברה כזו.</td></tr>'}</tbody></table></div>`}`;
}
const cardBox = (c) => `<article class="card" draggable="true" data-card="${esc(c.ticker)}"><div class="top">${openButton(c.ticker)}${star(c.ticker)}</div>
  <span class="muted small">${esc(c.about)}${c.country ? " · " + esc(c.country) : ""}${isSmall(c) && worth(c) ? " · " + worth(c) : ""}</span>${c.price != null ? `${meter(c.price)}<span class="small num">מחיר ${c.price} מתוך 100</span>` : ""}
  <span class="row" style="gap:5px">${c.tone ? `<span class="tag t-${c.tone}">${TONES[c.tone]}</span>` : ""}${riskTag(c)}${lossTag(c)}${backTag(c)}</span></article>`;

// === MODULE: changes ===
const SCANS = { foreign: "ישראל וחברות זרות", domestic: 'ארה"ב', taiwan: "טאיוואן", brazil: "ברזיל", france: "צרפת", benelux: "הולנד ובלגיה", sweden: "שבדיה", spain: "ספרד", denmark: "דנמרק", six: "עוד מדינות באירופה", korea: "דרום קוריאה" };
/** A calendar with what each day added and took off, and the full list of the chosen day. Two scans of one day stand together. */
function changesScreen() {
  const wanted = (r) => (!view.country || r.country === view.country) && !(r.country && db.off?.[r.country] && !followed(r.ticker)) && !(company(r.ticker) && isHidden(company(r.ticker)));
  const size = (r) => { const cap = r.cap ?? company(r.ticker)?.cap; return cap == null ? "–" : cap < SMALL_CAP ? "קטנה" : cap < LARGE_CAP ? "בינונית" : "גדולה"; };
  const name = (r) => company(r.ticker) || db.cards[r.ticker] ? openButton(r.ticker) : `<bdi>${esc(r.name)}</bdi>`;
  const days = [...new Set((feed.log || []).map((s) => s.date))];
  const where = [...new Set((feed.log || []).flatMap((s) => [...s.added, ...s.dearer, ...s.unchecked].map((r) => r.country).filter(Boolean)))].sort((a, b) => a.localeCompare(b, "he"));
  const block = (title, color, rows, head, cells) => rows.length ? `<h3><span class="tag ${color}">${title} (${rows.length})</span></h3><div class="scroll"><table><thead><tr>${head.map((h) => `<th>${h}</th>`).join("")}</tr></thead><tbody>${rows.map((r) => `<tr>${cells(r).map((x) => `<td>${x}</td>`).join("")}</tr>`).join("")}</tbody></table></div>` : "";
  const of = (d) => { const scans = (feed.log || []).filter((s) => s.date === d); return [scans, (key) => scans.flatMap((s) => s[key]).filter(wanted)]; };
  const heading = (d) => { const [one, two] = settings.calendar === "hebrew" ? [hebrewDate(day(d)), short(d)] : [short(d), hebrewDate(day(d))]; return `${one} <span class="muted small">${two}${d === today() ? " · היום" : ""}</span>`; };
  const dayBox = (d, i, list) => {
    const [scans, all] = of(d);
    if (!scans.length) return `<section class="box"><h2>${heading(d)}</h2><p class="muted">${d > today() ? "היום הזה עוד לא הגיע." : restDay(day(d)) ? "שבת או יום טוב." : "אין סריקה שמורה מהיום הזה."}</p></section>`;
    const added = all("added"), left = all("dearer"), missed = all("unchecked"), first = scans.filter((s) => s.first).map((s) => SCANS[s.scan]);
    const sums = [added.length ? `${added.length} נכנסו` : "", left.length ? `${left.length} ירדו` : "", missed.length ? `${missed.length} לא נבדקו` : ""].filter(Boolean).join(" · ") || "אין שינוי";
    return `${list ? `<details class="box" id="d-day-${d}"${i ? "" : " open"}><summary>${heading(d)} <span class="muted small">· ${sums}</span></summary>` : `<section class="box"><h2>${heading(d)}</h2><p class="muted small" style="margin-bottom:8px">${sums}</p>`}<div class="stack">
      ${scans.some((s) => s.scan) ? `<p class="muted small">מה נסרק: ${[...new Set(scans.map((s) => SCANS[s.scan]).filter(Boolean))].map(esc).join(", ")}.${first.length ? ` ${esc(first.join(", "))}: סריקה ראשונה, ולכן אין עוד למה להשוות.` : ""}</p>` : ""}
      ${block("נכנסו לרשימה", "r-few", added, ["חברה", "מדינה", "גודל", "מחיר מתוך 100", "למה נכנסה"], (r) => [name(r), esc(r.country || company(r.ticker)?.country || "–"), size(r), `<span class="num">${r.price ?? "–"}</span>`, r.why ? esc(r.why) : '<span class="muted">לא נשמר בסריקה הזאת</span>'])}
      ${block("ירדו מהרשימה", "r-some", left, ["חברה", "מדינה", "המחיר לפני ועכשיו", "למה ירדה"], (r) => [name(r), esc(r.country || "–"), r.price == null ? "–" : `<span class="num">היה ${r.before}, עכשיו ${r.price}</span>`, `${esc(r.why || "המחיר עלה או שההערכה ירדה. הסיבה המדויקת לא נשמרה בסריקה הזאת")}${r.news == null ? "" : `<br><span class="muted small">${r.news ? `<b>בחדשות:</b> ${esc(r.news)}. זה רמז, ולא הוכחה שזו הסיבה.` : "לא נמצאה בכותרות סיבה לעלייה."}</span>`}`])}
      ${block("לא הצלחנו לבדוק", "", missed, ["חברה", "מדינה", "למה"], (r) => [name(r), esc(r.country || "–"), esc(r.why || "לא ידוע")])}</div>${list ? "</details>" : "</section>"}`;
  };
  const hebrew = settings.calendar === "hebrew", chosen = view.day || days[0] || today(), month = monthDays(day(chosen), hebrew), middle = month[Math.floor(month.length / 2)];
  const cell = (d) => {
    const key = iso(d), [scans, all] = of(key), up = all("added").length, down = all("dearer").length;
    return `<button class="day${restDay(d) ? " rest" : ""}${scans.length ? " has" : ""}" data-act="day" data-id="${key}"${key === chosen ? ' aria-current="date"' : ""} aria-label="${hebrewDate(d)}, ${short(key)}. ${scans.length ? `${up} נכנסו, ${down} ירדו` : "אין סריקה"}">
      <span class="dates"><b>${hebrew ? letters(hebrewDay(d)) : d.getDate()}</b><span class="muted">${hebrew ? `${d.getDate()}.${d.getMonth() + 1}` : letters(hebrewDay(d))}</span></span>
      ${scans.length ? `<span class="counts">${up ? `<span class="up">▲ ${up}</span>` : ""}${down ? `<span class="down">▼ ${down}</span>` : ""}${up || down ? "" : '<span class="muted">=</span>'}</span>` : ""}</button>`;
  };
  const title = hebrew ? hebrewDate(middle).split(" ").slice(1).join(" ").slice(1) : new Intl.DateTimeFormat("he", { month: "long", year: "numeric" }).format(middle);
  const other = hebrew ? [month[0], month[month.length - 1]].map((d) => new Intl.DateTimeFormat("he", { month: "long" }).format(d)) : [month[0], month[month.length - 1]].map((d) => hebrewPart(d, { month: "long" }));
  const calendar = `<section class="box"><div class="row" style="margin-bottom:10px"><button data-act="day" data-id="${iso(plus(-1, month[0]))}" aria-label="לחודש הקודם">→</button><h2 aria-live="polite">${title} <span class="muted small">${[...new Set(other)].join(" - ")}</span></h2><button data-act="day" data-id="${iso(plus(1, month[month.length - 1]))}" aria-label="לחודש הבא">←</button>
    ${month.some((d) => iso(d) === today()) ? "" : `<button data-act="day" data-id="${today()}">לחודש הנוכחי</button>`}<button class="push" data-act="calendar">${hebrew ? "לוח לועזי" : "לוח עברי"}</button></div>
    <div class="month">${["א׳", "ב׳", "ג׳", "ד׳", "ה׳", "ו׳", "שבת"].map((x) => `<span class="muted small">${x}</span>`).join("")}${"<span></span>".repeat(month[0].getDay())}${month.map(cell).join("")}</div>
    <p class="muted small" style="margin-top:10px"><span class="up">▲</span> נכנסו לרשימה · <span class="down">▼</span> ירדו ממנה · = נסרק בלי שינוי</p></section>`;
  const list = settings.changes === "list";
  return `${view.from ? `<div class="back"><button data-act="page" data-id="${view.from}">→ חזרה אל "${PAGES[view.from]}"</button></div>` : ""}<div class="head"><div class="title"><h1>מה השתנה</h1><p class="muted small">אילו חברות נכנסו לרשימת הזולות, אילו ירדו ממנה, ולמה. לפי ימים.</p></div>
    <div class="row" role="group" aria-label="איך להציג"><button data-act="changes-view" data-id="calendar" aria-pressed="${!list}">לוח</button><button data-act="changes-view" data-id="list" aria-pressed="${list}">רשימה</button></div>
    <select id="f-country" data-filter="country" aria-label="מדינה">${option("", "כל המדינות", view.country)}${[...new Set([...where, ...(view.country ? [view.country] : [])])].map((k) => option(k, k, view.country)).join("")}</select></div>
    <div class="stack">${list ? days.map((d, i) => dayBox(d, i, true)).join("") || '<p class="box empty">יופיע אחרי הסריקה הבאה.</p>' : calendar + dayBox(chosen)}</div>`;
}

// === MODULE: later ===
const GROUPS = { israel: "ישראל", us: 'ארה"ב', world: "שאר העולם", taiwan: "טאיוואן", brazil: "ברזיל", france: "צרפת", benelux: "הולנד ובלגיה", sweden: "שבדיה", spain: "ספרד", denmark: "דנמרק", six: "עוד מדינות באירופה", korea: "דרום קוריאה" };
const HORIZONS = { 91: "אחרי 3 חודשים", 182: "אחרי חצי שנה", 365: "אחרי שנה" };
const LEARN = 20; // fewer results than this say more about luck than about the rule
const part = (x) => x == null ? "–" : `<bdi class="${x >= 0 ? "up" : "down"}">${x > 0 ? "+" : ""}${Math.round(x * 100)}%</bdi>`;
/** What happened to each company after it was marked as cheap, against the exchange it belongs to, and what can be learnt from it. */
function laterScreen() {
  const all = (feed.followed || []).filter((e) => !view.group || e.group === view.group), gap = (r) => r.stock - r.index;
  const middle = (xs) => { const s = [...xs].sort((a, b) => a - b), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
  const line = (title, rows) => { const done = rows.filter(Boolean); return `<tr><th>${title}</th><td class="num">${done.length}</td>${done.length ? `<td class="num">${done.filter((r) => gap(r) > 0).length} מתוך ${done.length}</td><td>${part(middle(done.map(gap)))}</td><td>${done.length < LEARN ? '<span class="muted">עוד מוקדם לדעת</span>' : done.filter((r) => gap(r) > 0).length / done.length >= .6 ? "בינתיים זה עוזר" : done.filter((r) => gap(r) > 0).length / done.length <= .4 ? "בינתיים זה לא עוזר" : "בינתיים אין הבדל ברור"}</td>` : '<td>–</td><td>–</td><td class="muted">עוד אין תוצאות</td>'}</tr>`; };
  const newest = (e) => e.results[365] || e.results[182] || e.results[91], count = all.filter((e) => newest(e)).length;
  const kinds = [["מעט סימני סיכון", (e) => e.risk === "few"], ["כמה סימני סיכון", (e) => e.risk === "some"], ["הרבה סימני סיכון", (e) => e.risk === "many"], ["חברות קטנות", (e) => e.small === true], ["בינוניות וגדולות", (e) => e.small === false],
    ...Object.entries(GROUPS).filter(([k]) => !view.group && all.some((e) => e.group === k)).map(([k, t]) => [t, (e) => e.group === k])];
  const head = `<thead><tr><th></th><th>כמה נמדדו</th><th>עלו יותר מהבורסה</th><th>הפער הרגיל</th><th>מה זה אומר</th></tr></thead>`;
  const rows = all.filter((e) => e.latest || newest(e)).sort((a, b) => a.start.localeCompare(b.start) || a.name.localeCompare(b.name, "he")), waiting = all.length - rows.length;
  const tables = !count ? "" : `<section class="box scroll"><h2>האם הסימון הצליח</h2><table>${head}<tbody>${Object.entries(HORIZONS).map(([h, t]) => line(t, all.map((e) => e.results[h]))).join("")}</tbody></table>
      <p class="muted small" style="margin-top:8px">במעקב ${all.length} חברות.</p></section>
    <section class="box scroll"><h2>מה לומדים מזה</h2><p class="muted small">לכל חברה נלקחת התוצאה האחרונה שלה. צריך לפחות ${LEARN} תוצאות בשורה כדי להתחיל להסיק משהו, וגם אז זה יכול להיות מקרי.</p><table>${head}<tbody>${kinds.map(([t, f]) => line(t, all.filter(f).map(newest))).join("")}</tbody></table></section>`;
  const next = all.filter((e) => !newest(e)).map((e) => iso(plus(91, day(e.start)))).filter((d) => d >= today()).sort()[0];
  return `<div class="head"><div class="title"><h1>תוצאות</h1><p class="muted small">האם החברות שסימנו כזולות באמת הצליחו.</p></div>
    <select id="f-group" data-filter="group" aria-label="מדינה">${option("", "כל המדינות", view.group)}${Object.entries(GROUPS).map(([k, t]) => option(k, t, view.group)).join("")}</select></div>
    <div class="stack"><section class="box"><h2>איך זה עובד</h2><ol class="how"><li>ביום שחברה מסומנת כזולה, המערכת רושמת כמה היא עולה.</li><li>אחרי 3 חודשים, חצי שנה ושנה היא בודקת כמה החברה עלתה, וכמה עלתה כל הבורסה שלה.</li><li>אם החברה עלתה יותר מהבורסה, הסימון הצליח.</li></ol>
      <p><b>דוגמה:</b> חברה עלתה ב-10%, והבורסה ב-4%. החברה הצליחה יותר ב-6%, ויהיה כתוב <bdi class="up">+6%</bdi>. אם היא עלתה רק ב-1%, יהיה כתוב <bdi class="down">-3%</bdi>.</p>
      ${next && !count ? `<p style="margin-top:.5em"><b>מתי יהיו תוצאות?</b> הראשונה תהיה ב-${short(next)}, ${hebrewDate(day(next))}. עד אז אפשר לראות למטה מה קורה בינתיים.</p>` : ""}</section><p class="alert">${PROOF} המסך הזה יראה אם מעכשיו זה אחרת.</p>${tables}
    <section class="box scroll"><h2>מה קרה לכל חברה</h2>${rows.length ? `<table><thead><tr><th>חברה</th><th>סומנה ב-</th><th>החברה, בינתיים</th><th>הבורסה, בינתיים</th>${Object.values(HORIZONS).map((t) => `<th>${t}, לעומת הבורסה</th>`).join("")}</tr></thead><tbody>${rows.map((e) => `<tr><td>${company(e.ticker) || db.cards[e.ticker] ? openButton(e.ticker) : `<bdi>${esc(e.name)}</bdi>`}</td><td class="num">${short(e.start)}</td><td>${part(e.latest?.stock)}${e.since && e.since !== e.start ? `<br><span class="muted small">נמדד מ-${short(e.since)}</span>` : ""}</td><td>${part(e.latest?.index)}</td>${Object.keys(HORIZONS).map((h) => `<td>${e.results[h] ? part(gap(e.results[h])) : "–"}</td>`).join("")}</tr>`).join("")}</tbody></table>` : '<p class="empty">המספרים הראשונים יופיעו אחרי הסריקה הבאה.</p>'}
      ${waiting && rows.length ? `<p class="muted small">עוד ${waiting} חברות מחכות לסריקה הבאה.</p>` : ""}<p class="muted small" style="margin-top:8px">"בינתיים" נמדד לפי השווי של כל החברה בבורסה, בדולרים. דיבידנדים לא נספרים.</p></section></div>`;
}

// === MODULE: company page ===
const EARNS = "האם היא מרוויחה?", OWES = "כמה היא חייבת?", INTEREST = "האם הרווח מספיק לריבית?", QUARTER = "מה קרה ב-3 החודשים האחרונים שדווחו?", PAYS = "האם היא מחלקת כסף לבעלי המניות?",
  GROWS = "האם העסק גדל?", KEEPS = "כמה נשאר לה מכל מכירה?", CASH = "האם הרווח נכנס לקופה?", PART = "האם החלק שלי קטן?";
const DEAL_MEANS = "זה לא אומר שכדאי לקנות את המניה. אם העסקה תאושר, המחיר בה קובע כמה יקבלו על כל מניה. אם היא תתבטל, המניה עלולה לרדת.";
/** What happened at a company, by the kinds of checker/latest.py. */
const NO_NEWS = ["דרום קוריאה", "נורווגיה", "פינלנד", "איטליה", "אוסטריה", "פורטוגל", "יוון"]; // no open source of announcements was found
const EVENTS = { bankrupt: "הסדר חובות או פשיטת רגל", deal: "קנייה, מכירה או מיזוג", trouble: "חקירה, תביעה או קנס", capital: "גיוס כסף או תוספת מניות", outlook: "עדכון תחזית", results: "תוצאות כספיות", dividend: "דיבידנד",
  buyback: "קנייה של מניות החברה עצמה", contract: "חוזה או הזמנה גדולה", leader: "שינוי בהנהלה", approval: "אישור מהרשויות", jobs: "קיצוצים או סגירת מפעל", raised: "העלאת תחזית או דיבידנד", lowered: "הורדת תחזית או דיבידנד" };
const URGENT = ["bankrupt", "deal", "trouble", "capital", "outlook", "raised", "lowered", "leader", "jobs"]; // worth a line on the first screen
function latestBox(c) {
  if (!c.latest) return NO_NEWS.includes(c.country) ? "" : '<section class="box"><h2>מה קרה לאחרונה</h2><p class="muted">עוד לא נבדק. זה מתעדכן פעם ביום.</p></section>';
  const rows = c.latest.events.filter(([, kind]) => EVENTS[kind]);
  return `<section class="box"><h2>מה קרה לאחרונה</h2>${rows.length ? `<ul class="list">${rows.map(([d, kind, title]) => `<li><span class="grow"><b>${EVENTS[kind]}</b> <span class="muted small">${short(d)}</span><br><bdi class="muted small">${esc(title)}</bdi></span></li>`).join("")}</ul>` : '<p class="muted">לא נמצא אירוע חשוב בחודשיים האחרונים.</p>'}
    <p class="muted small" style="margin-top:8px">נבדק ב-${short(c.latest.day)}, לפי כותרות בלבד. הנושא בעברית נקבע לפי מילים בכותרת, ולכן יכולה להיות טעות.</p></section>`;
}
/** What a finding compares, in full: [part of the scan's sentence, the clear sentence or "" to keep it, what it means, the check that holds the numbers]. The limits are those of checker/history.py and checker/simple.py. */
const EXPLAIN = [
  ["בדיווח האחרון לא הייתה ירידה", "ברבעון האחרון לא הייתה ירידה לעומת אותו רבעון בשנה שעברה.", "זו השוואה של 3 חודשים בלבד. היא לא אומרת שהחברה חזרה לרווח של השנים הקודמות.", QUARTER],
  ["בדיווח האחרון הייתה ירידה או הפסד", "ברבעון האחרון הייתה ירידה לעומת אותו רבעון בשנה שעברה, או שהחברה מפסידה.", "", QUARTER],
  ["היא מרוויחה כל שנה, והרווח לא ירד", "היא הרוויחה בכל השנים שנבדקו, והרווח לא ירד בהרבה.", "משווים את השנתיים האחרונות יחד לשנתיים שלפניהן.", EARNS],
  ["הרווח באמת נכנס לקופה", "הרווח שרשום בדוחות באמת נכנס לקופה.", "זה סימן שהרווח אמיתי ולא רק רישום. נבדק על 3 שנים יחד.", CASH],
  ["פחות מחצי מהרכוש שלה הוא חובות", "החובות שלה הם לא יותר מחצי מהרכוש שלה.", "", OWES],
  ["הרווח מספיק היטב לריבית", "הרווח מספיק היטב לתשלום הריבית על החובות.", "הוא לפחות פי 4 מהריבית.", INTEREST],
  ["יותר כסף מכל החובות שלה", "", "אם יהיו קשיים, יש לה ממה לשלם.", "כמה כסף יש לה בקופה?"],
  ["מחלקת כסף לבעלי המניות, והרווח מספיק לזה", "", "", PAYS],
  ["המכירות שלה גדלות", "המכירות גדלו לעומת לפני 3 שנים בערך.", "", GROWS],
  ["נשאר לה יותר מכל מכירה", "מכל מכירה נשאר לה יותר מלפני 3 שנים.", "", KEEPS],
  ["מספר המניות יורד", "מספר המניות ירד בשנתיים האחרונות, ולכן החלק של כל משקיע גדל.", "", PART],
  ["הרבה חובות ביחס לרכוש", "יש לה הרבה חובות ביחס לרכוש שלה.", "החובות וההתחייבויות הם יותר מ-80 מכל 100 של רכוש.", OWES],
  ["בשנה האחרונה החברה הפסידה", "בדוח של השנה האחרונה החברה הפסידה.", "כלומר, בשנה כולה ההוצאות היו גדולות מההכנסות.", EARNS],
  ["12 החודשים האחרונים החברה הפסידה", "ב-12 החודשים האחרונים יחד החברה הפסידה.", "זה נתון חדש יותר מהדוח השנתי.", ""],
  ["נמוך מבשנתיים שלפניהן", "הרווח בשנתיים האחרונות יחד נמוך מבשנתיים שלפניהן.", "הוא ירד ביותר מ-20%, או שבשתי התקופות לא היה רווח.", EARNS],
  ["שנת הפסד אחת", "", "בשאר השנים שנבדקו היא הרוויחה.", EARNS],
  ["שנות הפסד בשנים", "", "הרווח לא יציב, ולכן קשה יותר לדעת כמה היא תרוויח בהמשך.", EARNS],
  ["ההתחייבויות גדלו", "החובות גדלו ביחס לרכוש, לעומת לפני 3 שנים בערך.", "", OWES],
  ["מכל מכירה נשאר לחברה פחות", "מכל מכירה נשאר לה פחות מלפני 3 שנים.", "ייתכן שיש יותר תחרות, או שההוצאות התייקרו.", KEEPS],
  ["הוא מוניטין", "יותר מחצי מהרכוש הנקי שלה הוא מוניטין.", "מוניטין הוא סכום ששילמה על חברות שקנתה, מעבר לשווי הרכוש שלהן. אי אפשר למכור אותו לבד, ובזמן צרה הוא עלול להימחק.", ""],
  ["לא מספיק לתשלום הריבית", "הרווח מהעסק לא מספיק לתשלום הריבית על החובות.", "את ההפרש צריך לשלם מהקופה או מהלוואה נוספת.", INTEREST],
  ["מספיק בקושי לתשלום הריבית", "הרווח מהעסק מספיק רק בקושי לתשלום הריבית על החובות.", "אם הרווח יירד, אולי לא יישאר לה ממה לשלם.", INTEREST],
  ["דיבידנד אף שהפסידה", "היא חילקה כסף לבעלי המניות, אף שהפסידה ב-3 השנים האחרונות יחד.", "הכסף לא בא מהרווח, ולכן ייתכן שהחלוקה תיפסק.", PAYS],
  ["יותר ממה שהרוויחה", "ב-3 השנים האחרונות יחד היא חילקה לבעלי המניות יותר ממה שהרוויחה.", "ייתכן שהחלוקה תקטן או תיפסק.", PAYS],
  ["מצב העסק לא חזק", "", "הכלי עובר על רשימת בדיקות של העסק. ככל שהאחוז נמוך יותר, פחות בדיקות יצאו טוב.", ""],
  ["המניה ירדה בשנים האחרונות", "מחיר המניה ירד בשנים האחרונות.", "", "מה קרה למחיר המניה?"],
  ["אם הרווח יירד בחצי", "", "כלומר, המחיר הנמוך תלוי בכך שהרווח יישאר.", ""],
  ["הרווח האחרון גבוה מהרגיל", "הרווח האחרון גבוה מהרווח הרגיל שלה, ואולי לא יחזיק.", "אם הוא יחזור לרגיל, המניה פחות זולה ממה שנראה.", ""],
  ["נכנס לקופה פחות", "לקופה נכנס פחות כסף מהרווח שרשום בדוחות.", "ייתכן שלקוחות עוד לא שילמו, או שהכסף תקוע במלאי.", CASH],
  ["מניות בשנתיים, ולכן החלק", "", "", PART],
  ["הרווח תלוי במחירים", "הרווח תלוי במחירים בעולם, שהחברה לא קובעת.", "למשל מחיר הנפט, המתכות או ההובלה בים. כשהמחיר יורד, גם הרווח יורד.", ""],
  ["המכירות שלה ירדו", "המכירות ירדו לעומת לפני 3 שנים בערך.", "", GROWS],
  ["קנתה הרבה ציוד", "היא השקיעה הרבה בציוד ובמבנים, והמכירות עוד לא גדלו בהתאם.", "", GROWS],
  ["הופרד לחברה אחרת", "", "זו אזהרה חמורה. המחיר הוא רק של מה שנשאר, והחישוב עוד כולל את מה שיצא. לכן ייתכן שהיא לא זולה בכלל.", ""],
  ["קנייה או מכירה של עסק גדול", "", "המספרים שכאן הם מלפני העסקה, ולכן צריך לבדוק מה השתנה.", ""],
  ["לקנייה או למיזוג", "בחדשות כתוב שרוצים לקנות את החברה כולה, או למזג אותה עם חברה אחרת.", DEAL_MEANS, ""],
  ["מיזוג או מכירה שהחברה", "הוגשו מסמכים על מכירה או מיזוג של חברה שלמה, והיא קשורה אליהם.", DEAL_MEANS, ""],
  ["חקירה או תביעה רשמית", "בדוח השנתי כתוב על חקירה או תביעה רשמית שקשורה לחברה.", "ייתכן שזה עניין ישן שכבר נסגר. צריך לקרוא בדוח מה קרה, וכמה זה יכול לעלות.", ""],
  ["לא עמדה בתנאים של הלוואה", "בדוח כתוב שהחברה לא עמדה בתנאים של הלוואה, או שהמלווים ויתרו לה עליהם.", "במצב כזה המלווים יכולים לדרוש את הכסף מוקדם. צריך לבדוק אם זה הסתדר.", OWES],
  ["נפגעה מפריצה למחשבים", "", "צריך לבדוק כמה זה עלה, ואם העבודה חזרה לרגיל.", ""],
  ["תלוי בלקוח אחד", "חלק גדול מהמכירות מגיע מלקוח אחד.", "אם הוא יפסיק לקנות, הרווח ייפגע הרבה.", ""],
  ["מחקה חלק גדול מהרכוש", "החברה רשמה שרכוש שלה שווה הרבה פחות ממה שחשבה.", "זה קורה בדרך כלל כשעסק שקנתה מצליח פחות מהצפוי.", ""],
  ["חקירה, תביעה או קנס", "", "ייתכן שהיא תצטרך לשלם סכום גדול. צריך לברר כמה, ומה כבר נסגר.", ""],
  ["הורידה את התחזית", "", "כלומר, החברה עצמה מצפה להרוויח פחות או לחלק פחות.", ""],
  ["תתקשה לשלם את חובותיה", "", "זה חישוב מתוך הדוחות, ולא דבר שהחברה הודיעה.", ""],
  ["העסק מצטמצם", "", "כלומר, בממוצע הוא קטן בכל שנה, ולא רק בשנה אחת.", ""],
  ["שהבקרה של החברה", "", "לכן יש יותר סיכוי לטעויות במספרים, גם באלה שמופיעים כאן.", ""],
  ["תוכל להמשיך לפעול", "", "זו אזהרה חמורה. צריך לקרוא בדוח מה בדיוק נכתב.", ""],
  ["החליפה את רואה החשבון", "", "לפעמים זו החלפה רגילה, ולפעמים סימן למחלוקת. צריך לברר למה.", ""],
  ["איחרה בהגשת", "", "איחור יכול להעיד על קושי לסגור את המספרים. צריך לברר למה.", ""],
  ["תפסיק להיסחר", "", "אם המניה תפסיק להיסחר בבורסה, יהיה קשה למכור אותה.", ""],
  ["פשיטת רגל", "", "זו אזהרה חמורה. בהליך כזה בעלי המניות עלולים להפסיד את כל הכסף.", ""],
  ["טעויות בדוחות קודמים", "", "זו אזהרה חמורה. גם המספרים שמופיעים כאן אולי לא נכונים.", ""],
  ["לא הצליח לקרוא את הדוח", "", "לכן אולי יש בדוח אזהרות שלא מופיעות כאן.", ""],
  ["רשומה מחוץ לטאיוואן", "", "למשל, חברה שרשומה באיי קיימן והמפעלים שלה בסין. אז חלים עליה חוקים של כמה מדינות.", ""],
  ["הליך של הסדר חובות", "", "זו אזהרה חמורה. צריך לברר אם מדובר בחברה עצמה, כי בהליך כזה בעלי המניות עלולים להפסיד את כל הכסף.", ""],
  ["לא אישר את הדוח במלואו", "", "זו אזהרה חמורה. רואה החשבון מצא בעיה, או שלא הצליח לבדוק חלק מהמספרים.", ""],
  ["הגבילה את המסחר במניה", "", "זו אזהרה חמורה. יהיה קשה יותר למכור את המניה, וצריך לברר למה הוגבלה.", ""],
  ["השליטה בחברה התחלפה", "", "בעלים חדשים עלולים לשנות את העסק. צריך לברר מי הם.", ""],
  ["עיקר העסק של החברה השתנה", "", "החישוב מבוסס על השנים הקודמות, ולכן הוא פחות אמין כאן.", ""],
  ["קנסה את החברה על הפרת כללי הדיווח", "", "לפעמים זה איחור קטן, ולפעמים סימן שמסתירים משהו. צריך לברר מה קרה.", ""],
  ["שעבדו את רוב המניות", "", "אם הם לא יחזירו את ההלוואה, המלווה עלול למכור הרבה מניות בבת אחת, והמחיר יירד.", ""],
  ["הדוח השנתי כתוב בצרפתית", "", "לכן אולי יש בדוח אזהרות שלא מופיעות כאן.", ""],
  ["לא חיפש אזהרות בטקסט", "", "לכן אולי יש בדוח אזהרות שלא מופיעות כאן.", ""],
  ["מספר המניות מחושב", "", "אם נוספו מניות מאז, החברה יקרה יותר ממה שכתוב כאן. כדאי לבדוק כמה מניות יש לה היום.", ""],
  ["המחיר כאן ישן", "", "לפני שמחליטים, צריך לבדוק כמה המניה עולה היום. אם היא התייקרה, היא פחות זולה ממה שכתוב כאן.", ""],
  ["הדוח השנתי כתוב בקוריאנית", "", "לכן אולי יש אזהרות שלא מופיעות כאן, והחישוב פחות בטוח.", ""],
  ["חלק מהעסק שייך לשותפים", "", "לחברה יש חברות בנות שלא שייכות לה במלואן. ייתכן שהיא פחות זולה ממה שנראה.", ""],
  ["הדוח השנתי כתוב בסינית", "", "לכן אולי יש בדוח אזהרות שלא מופיעות כאן.", ""],
  ["החברה מסין", "", "לפעמים קונים חברה בחו\"ל שיש לה רק חוזה עם העסק בסין, ולא את העסק עצמו.", ""],
  ["בעבר שילמו עליה פחות", "ביחס לרווח, המניה יקרה עכשיו יותר מבעבר.", "", "האם היא זולה לעומת העבר שלה?"],
  ["המכירות ברבעון האחרון ירדו", "", "רבעון הוא 3 חודשים. משווים לאותו רבעון בשנה שעברה.", QUARTER],
  ["הרווח למניה ברבעון האחרון", "הרווח לכל מניה ברבעון האחרון ירד ביותר מרבע, לעומת אותו רבעון בשנה שעברה.", "", QUARTER]];
/** The findings as a list, each with its meaning. The numbers of a check are shown once in a list. */
function findings(rows, c, color) {
  const used = new Set();
  return `<ul class="dots" style="--c:var(${color})">${rows.map((x) => {
    const [, clear, means, check] = EXPLAIN.find(([part]) => x.includes(part)) || [], found = check && !used.has(check) && c.checks.find(([q]) => q === check);
    if (found) used.add(check);
    const fell = clear?.startsWith("היא השקיעה") && c.checks.some(([q, a]) => q === GROWS && a.includes("המכירות ירדו"));
    const date = clear && x.match(/ \(\d+\.\d+\.\d{4}\)(?=\.?$)/)?.[0], known = means === DEAL_MEANS && c.note && !used.has("note");
    if (known) used.add("note");
    return `<li>${esc(fell ? "היא השקיעה הרבה בציוד ובמבנים, ובינתיים המכירות ירדו." : date ? clear.replace(/\.$/, date + ".") : clear || x)}${means || found ? `<span class="means">${esc(means || "")}${found ? ` <b>המספרים:</b> ${esc(found[1].replace("קנתה הרבה, וזה", "השקיעה הרבה, וזה"))}` : ""}${known ? ` <b>מה ידוע, נכון ל-${short(c.note.date)}:</b> ${esc(c.note.news)}` : ""}</span>` : ""}</li>`;
  }).join("")}</ul>`;
}
function companyPage(t) {
  const c = company(t), mine = card(t), notes = Object.entries(mine.notes || {}).sort((a, b) => b[1].at.localeCompare(a[1].at));
  const tasks = openTasks().filter(([, x]) => x.ticker === t), seen = Object.entries(mine.seen || {}).sort().slice(-8);
  const dots = (rows, color) => `<ul class="dots" style="--c:var(${color})">${rows.map((x) => `<li>${esc(x)}</li>`).join("")}</ul>`;
  const own = portfolio().rows.find((r) => r.ticker === t);
  const questions = [...(c?.ask || []), ...Object.keys(mine.answers || {}).filter((q) => !(c?.ask || []).includes(q))];
  return `<article class="company stack"><div class="back"><button id="close" data-act="close">→ חזרה אל "${PAGES[view.page]}"</button></div>
    <div class="row"><h1><bdi>${esc(nameOf(t))}</bdi></h1>${star(t)}</div>
    <p class="muted">${c ? `${esc(c.about)} · ${esc(c.country)} · <bdi>${esc(c.english)}</bdi> · <bdi>${esc(t)}</bdi>${worth(c) ? " · " + worth(c) : ""}${c.checked ? `<br><span class="small">נבדקה ב-${short(c.checked)}${c.period ? `, לפי דוח שנתי עד ${short(c.period)}` : ""}${c.filed && c.filed !== c.period ? `. הדוח האחרון פורסם ב-${short(c.filed)}` : ""}.${c.next ? ` הדוח הבא צפוי ${c.about_when ? "בערך " : ""}ב-${short(c.next)}.` : ""}</span>` : ""}` : "החברה כבר לא ברשימת הזולות. ההערות שלך נשמרו."}</p>
    <div class="row"><label class="row">שלב: ${stagePicker(t)}</label>${c ? `<span class="tag t-${c.tone}">${TONES[c.tone]}</span>${riskTag(c)}${lossTag(c)}<button data-act="to-compare" data-id="${esc(t)}">להשוות</button>${mine.hide ? `<button data-act="unhide" data-id="${esc(t)}">להחזיר לרשימה</button>` : `<button data-act="hide" data-id="${esc(t)}">לא מעניין אותי</button>`}` : ""}</div>
    ${c && mine.hide ? `<p class="muted">${better(c) ? `סימנת "לא מעניין אותי", אבל היא חזרה לרשימה. עכשיו היא ${better(c) === "פחות סימני סיכון" ? "עם " : ""}${better(c)}.` : "הסרת אותה מהרשימה. היא תחזור אם תהיה זולה יותר, או אם יהיו לה פחות סימני סיכון."}</p>` : ""}
    ${c ? `${c.cautions.map((w) => `<p class="alert${w.includes("🛑") ? " stop" : ""}">${esc(w)}</p>`).join("")}
    <section class="box"><h2>המחיר: ${c.price} מתוך 100</h2>${meter(c.price)}<p style="margin-top:.5em">על כל 100 שהחברה שווה לפי החישוב, משלמים ${c.price}. אם הרווח יישאר כמו בשנה רגילה, יעברו ${c.years} שנים עד שהוא יגיע למחיר ששולם.</p>
    ${seen.length > 1 ? `<p class="muted small num">איך זה זז: ${seen.map(([d, x]) => `${day(d).getDate()}.${day(d).getMonth() + 1}: ${esc(x.price)}`).join(" · ")}</p>` : ""}${c.reason ? `<p style="margin-top:.5em"><b>למה היא אולי זולה:</b> ${esc(c.reason)} <span class="muted small">זו השערה לפי הסיכונים והחדשות.</span></p>` : ""}<p style="margin-top:.5em"><b>בקצרה:</b> ${esc(c.line)}${/מכירה/.test(c.line) && c.bad.some((x) => /לקנייה או למיזוג|מיזוג או מכירה/.test(x)) ? ' <span class="means">הכוונה למכירה של החברה כולה, ולא להמלצה לקנות או למכור מניות.</span>' : ""}</p></section>
    <div class="two"><section class="box"><h2>מה טוב בה</h2>${findings(c.good, c, "--ok")}</section><section class="box"><h2>מה הסיכונים</h2>${findings(c.bad, c, "--bad")}</section></div>` : ""}
    ${c ? latestBox(c) : ""}
    ${questions.length ? `<section class="box"><h2>מה לברר לפני שמחליטים</h2><p class="muted small">כותבים תשובה קצרה, והיא נשמרת לבד.</p>${questions.map((q, i) => `<div class="ask"><label for="q${i}">${mine.answers?.[q] ? "✓ " : ""}${esc(q)}</label><textarea id="q${i}" rows="1" data-change="answer" data-id="${esc(t)}" data-q="${esc(q)}" placeholder="מה מצאתי">${esc(mine.answers?.[q] || "")}</textarea></div>`).join("")}</section>` : ""}
    <section class="box stack"><h2>ההערות שלי</h2><textarea id="note-${esc(t)}" data-draft aria-label="הערה חדשה" placeholder="למשל: פסלתי כי יש לה יותר מדי חובות"></textarea><div><button class="main" data-act="note" data-id="${esc(t)}">לשמור הערה</button></div>
    ${notes.map(([id, n]) => `<div class="note"><div class="row muted small">${short(n.at.slice(0, 10))}<button class="plain danger push" data-act="drop-note" data-id="${esc(t)}" data-note="${esc(id)}">למחוק</button></div>${esc(n.text)}</div>`).join("")}</section>
    <section class="box stack"><h2>תזכורות על החברה</h2>${tasks.length ? `<ul class="list">${tasks.map(taskRow).join("")}</ul>` : ""}${taskForm(t)}</section>
    ${own ? `<section class="box"><h2>המניות שלי בחברה</h2><p>יש לך ${number(own.shares)} מניות, שקנית במחיר ממוצע של ${dollars(own.average)} למניה.</p></section>` : ""}
    ${c ? `<details class="box" id="d-checks"><summary>כל מה שהכלי בדק</summary><div class="scroll"><table><tbody>${c.checks.map(([q, a, v]) => `<tr><th>${esc(q)}</th><td>${esc(a)}</td><td>${verdict(v)}</td></tr>`).join("")}</tbody></table></div>${c.why.length ? `<h3>למה אולי היא זולה</h3>${dots(c.why, "--info")}` : ""}</details>
    ${c.note ? `<details class="box" id="d-news"><summary>חדשות, מנהלים ומתחרים</summary><div class="stack"><p><b>מה קרה:</b> ${esc(c.note.news)}</p><p><b>מי מנהל:</b> ${esc(c.note.people)}</p><p><b>מול מי היא מתחרה:</b> ${esc(c.note.rivals)}</p><p class="muted small">נבדק ב-${short(c.note.date)}, לפי תקצירים מהאינטרנט. לא מתעדכן לבד.</p></div></details>` : ""}` : ""}</article>`;
}
const verdict = (v) => ({ good: '<span class="tag r-few">טוב</span>', care: '<span class="tag r-some">לשים לב</span>', info: '<span class="tag">לידיעה</span>' })[v];

// === MODULE: tasks ===
const taskRow = ([id, t]) => `<li><input type="checkbox" data-change="done" data-id="${esc(id)}" aria-label="בוצע: ${esc(t.text)}"${t.done ? " checked" : ""}><span class="grow">${t.done ? `<s class="muted">${esc(t.text)}</s>` : esc(t.text)}${t.ticker ? ` · ${openButton(t.ticker)}` : ""}<br>
  <span class="small ${!t.done && t.due && t.due < today() ? "down" : "muted"}">${t.due ? when(t.due) : "בלי תאריך"}</span></span>${!t.done && t.due && t.due <= today() ? `<button class="plain" data-act="later" data-id="${esc(id)}">לדחות בשבוע</button>` : ""}<button class="plain danger" data-act="drop-task" data-id="${esc(id)}">למחוק</button></li>`;
const taskForm = (t) => { const k = t || "all"; return `<div class="row"><input id="task-${esc(k)}" data-draft style="flex:1;min-width:11em" aria-label="מה לעשות" placeholder="מה לעשות? למשל: לבדוק את הדוח החדש"><input id="due-${esc(k)}" data-draft type="date" aria-label="מתי" value="${iso(workDay(plus(7)))}">
  ${t ? "" : `<select id="task-company" data-draft aria-label="חברה">${option("", "בלי חברה", "")}${everyone().map((c) => option(c.ticker, c.name)).join("")}</select>`}<button class="main" data-act="task" data-id="${esc(t || "")}">להוסיף</button></div>`; };
function tasksScreen() {
  const open = openTasks(), done = Object.entries(db.tasks).filter(([, t]) => t.done).slice(-15).reverse();
  return `<div class="head"><h1>משימות</h1></div><div class="stack"><section class="box">${taskForm("")}</section>
    <section class="box"><h2>פתוחות</h2>${open.length ? `<ul class="list">${open.map(taskRow).join("")}</ul>` : '<p class="empty">אין משימות פתוחות.</p>'}</section>
    <section class="box"><h2>דוחות שצפויים להתפרסם</h2>${coming(120).length ? `<ul class="list">${coming(120).map((c) => `<li><span class="grow">${openButton(c.ticker)}<br><span class="muted small">${c.about_when ? "בערך " : ""}ב-${short(c.next)}, ${when(c.next)}</span></span><button data-act="remind" data-id="${esc(c.ticker)}">להזכיר לי</button></li>`).join("")}</ul>` : '<p class="muted">כאן יופיעו חברות שסימנת בכוכב או שהתחלת לבדוק, כשידוע מתי הדוח הבא שלהן.</p>'}</section>
    ${done.length ? `<details class="box" id="d-done"><summary>בוצעו (${done.length})</summary><ul class="list">${done.map(taskRow).join("")}</ul></details>` : ""}
    <p class="muted small">התזכורות מופיעות כשפותחים את המערכת. תאריך שיוצא בשבת או ביום טוב עובר ליום שאחריו.</p></div>`;
}
function addTask(text, ticker, due) {
  const moved = due && restDay(day(due)), final = due ? iso(workDay(day(due))) : null;
  change(`נוספה משימה${final ? ` ל-${short(final)}` : ""}.${moved ? " התאריך יצא בשבת או ביום טוב, ולכן הועבר." : ""}`, (d) => { d.tasks[newId()] = { text, ticker: ticker || null, due: final, done: null }; if (ticker) touch(d, ticker); });
  return final;
}

// === MODULE: compare ===
function compareScreen() {
  const picked = view.compare.filter(company), rows = picked.map(company);
  const questions = [...new Set(rows.flatMap((c) => c.checks.map((x) => x[0])))];
  const line = (title, cell) => `<tr><th>${title}</th>${rows.map((c) => `<td>${cell(c)}</td>`).join("")}</tr>`;
  return `<div class="head"><h1>השוואה בין חברות</h1></div><div class="row" style="margin-bottom:16px">${[0, 1, 2].map((i) => `<select id="cmp${i}" data-change="compare" data-id="${i}" aria-label="חברה ${i + 1}">${option("", i < 2 ? "לבחור חברה" : "עוד חברה (לא חובה)", picked[i] || "")}${feed.companies.filter((c) => c.ticker === picked[i] || !picked.includes(c.ticker)).map((c) => option(c.ticker, c.name, picked[i])).join("")}</select>`).join("")}</div>
    ${rows.length < 2 ? '<p class="box empty">בוחרים שתי חברות, והן יופיעו כאן זו ליד זו.</p>' : `<div class="box scroll"><table><thead><tr><th></th>${rows.map((c) => `<th>${openButton(c.ticker)}</th>`).join("")}</tr></thead><tbody>
    ${line("מה היא עושה", (c) => esc(c.about))}${line("מדינה", (c) => esc(c.country))}${line("מחיר מתוך 100", (c) => `<b class="num">${c.price}</b>${meter(c.price)}`)}${line("שנות רווח להחזר המחיר", (c) => `<span class="num">${c.years}</span>`)}
    ${line("מצב", (c) => `<span class="tag t-${c.tone}">${TONES[c.tone]}</span>`)}${line("סיכון", (c) => `${riskTag(c)} <span class="num">(${c.signs})</span>${lossTag(c)}`)}${line("בקצרה", (c) => esc(c.line))}
    ${questions.map((q) => line(esc(q), (c) => { const x = c.checks.find((r) => r[0] === q); return x ? `${verdict(x[2])} <span class="small">${esc(x[1])}</span>` : "אין נתון"; })).join("")}</tbody></table></div>
    <p class="muted small" style="margin-top:12px">מחיר נמוך יותר לא אומר שהחברה טובה יותר. כדאי לקרוא גם את הסיכונים.</p>`}`;
}

// === MODULE: shares ===
const number = (x) => new Intl.NumberFormat("he", { maximumFractionDigits: 4 }).format(x);
const dollars = (x) => `<bdi>$${new Intl.NumberFormat("en", { maximumFractionDigits: 2, minimumFractionDigits: x % 1 ? 2 : 0 }).format(Math.abs(x))}</bdi>`;
/** Shares held, at average cost. Sales take the average cost out with them. */
function portfolio(trades = db.trades) {
  const by = {};
  for (const t of Object.values(trades).sort((a, b) => a.date.localeCompare(b.date) || (a.kind === "sell") - (b.kind === "sell"))) {
    const r = (by[t.ticker] ||= { ticker: t.ticker, shares: 0, cost: 0, earned: 0, short: false });
    if (t.kind === "sell") {
      if (t.shares > r.shares + 1e-9) r.short = true;
      const n = Math.min(t.shares, r.shares), average = r.shares ? r.cost / r.shares : 0;
      r.earned += n * (t.price - average); r.cost -= n * average; r.shares -= n;
    } else { r.shares += t.shares; r.cost += t.shares * t.price; }
  }
  const all = Object.values(by), rows = all.filter((r) => r.shares > 1e-9).map((r) => {
    const q = feed.quotes?.[r.ticker];
    return { ...r, average: r.cost / r.shares, quote: q, value: q ? q.price * r.shares : null };
  });
  const priced = rows.filter((r) => r.value != null);
  return { rows, invested: rows.reduce((s, r) => s + r.cost, 0), value: priced.reduce((s, r) => s + r.value, 0), gain: priced.reduce((s, r) => s + r.value - r.cost, 0),
    missing: rows.length - priced.length, earned: all.reduce((s, r) => s + r.earned, 0), short: all.some((r) => r.short) };
}
const gain = (x) => `<span class="${x >= 0 ? "up" : "down"}">${x >= 0 ? "רווח" : "הפסד"} ${dollars(x)}</span>`;
function sharesScreen() {
  const p = portfolio(), trades = Object.entries(db.trades).sort((a, b) => b[1].date.localeCompare(a[1].date));
  return `<div class="head"><h1>המניות שלי</h1></div>${p.rows.length ? `<div class="facts"><div><b>${dollars(p.invested)}</b>השקעת במה שיש לך</div>${p.value ? `<div><b>${dollars(p.value)}</b>שווי לפי המחיר האחרון</div><div><b>${gain(p.gain)}</b>על הנייר, אם היית מוכר</div>` : ""}${p.earned ? `<div><b>${gain(p.earned)}</b>ממניות שכבר מכרת</div>` : ""}</div>` : ""}
    <div class="stack"><section class="box stack"><h2>לרשום קנייה או מכירה</h2><p class="muted small">זה רק רישום בשבילך. המערכת לא קונה ולא מוכרת.</p><div class="row" style="align-items:end">
    <label class="field">מה עשיתי<select id="tr-kind" data-draft>${option("buy", "קניתי")}${option("sell", "מכרתי")}</select></label>
    <label class="field">חברה<select id="tr-ticker" data-change="trade-company">${everyone().map((c) => option(c.ticker, c.name, view.trade)).join("")}${option("*", "חברה אחרת…", view.trade)}</select></label>
    ${view.trade === "*" ? '<label class="field">סימול בבורסה<input id="tr-other" data-draft dir="ltr" size="8" placeholder="AAPL"></label>' : ""}
    <label class="field">כמה מניות<input id="tr-shares" data-draft type="number" min="0" step="any" style="width:7em"></label><label class="field">מחיר למניה, בדולרים<input id="tr-price" data-draft type="number" min="0" step="any" style="width:8em"></label>
    <label class="field">תאריך<input id="tr-date" data-draft type="date" max="${today()}" value="${today()}"></label><button class="main" data-act="trade">לשמור</button></div></section>
    ${p.rows.length ? `<section class="box scroll"><h2>מה יש לי</h2><table><thead><tr><th>חברה</th><th>מניות</th><th>מחיר קנייה ממוצע</th><th>שילמתי</th><th>מחיר אחרון</th><th>רווח או הפסד</th></tr></thead><tbody>${p.rows.map((r) => `<tr><td>${openButton(r.ticker)}</td><td class="num">${number(r.shares)}</td><td>${dollars(r.average)}</td><td>${dollars(r.cost)}</td>
      <td>${r.quote ? `${dollars(r.quote.price)}<br><span class="muted small">${short(r.quote.date)}</span>` : '<span class="muted small">יגיע בסריקה הבאה</span>'}</td><td>${r.quote ? gain(r.value - r.cost) : "–"}</td></tr>`).join("")}</tbody></table>${p.missing && p.value ? `<p class="muted small">הסיכום לא כולל ${p.missing === 1 ? "חברה אחת" : p.missing + " חברות"} בלי מחיר.</p>` : ""}</section>` : ""}
    ${trades.length ? `<details class="box" id="d-trades"><summary>כל הקניות והמכירות</summary><ul class="list">${trades.map(([id, t]) => `<li><span class="grow">${t.kind === "sell" ? "מכירה" : "קנייה"} · ${openButton(t.ticker)} · ${number(t.shares)} מניות ב-${dollars(t.price)} <span class="muted small">${short(t.date)}</span></span><button class="plain danger" data-act="drop-trade" data-id="${esc(id)}">למחוק</button></li>`).join("")}</ul></details>` : '<p class="box empty">עוד לא רשמת מניות.</p>'}
    <p class="muted small">החישוב לא כולל מס, עמלות, דיבידנדים ושינוי בשער הדולר.</p></div>`;
}

// === MODULE: settings ===
function settingsScreen() {
  const pick = (key, title, options) => `<label class="field">${title}<select id="s-${key}" data-change="setting" data-id="${key}">${options.map(([v, t]) => option(v, t, settings[key])).join("")}</select></label>`;
  return `<div class="head"><h1>הגדרות</h1></div><div class="stack"><section class="box"><h2>מראה</h2><div class="row">${pick("theme", "צבעים", [["auto", "כמו במחשב"], ["light", "בהיר"], ["dark", "כהה"]])}${pick("style", "צפיפות", [["balanced", "מאוזן"], ["airy", "מרווח"], ["dense", "צפוף"]])}${pick("size", "גודל", [["normal", "רגיל"], ["big", "גדול"]])}</div></section>
    <section class="box stack"><h2>מדינות</h2><p>מדינה בלי סימון לא תופיע ברשימות. חברה שכבר התחלת לבדוק תישאר במערכת.</p><div class="row">${countries().map((k, i) => `<label class="row"><input id="land-${i}" type="checkbox" data-change="land" data-id="${esc(k)}"${db.off?.[k] ? "" : " checked"}> ${esc(k)} <span class="muted small num">(${feed.companies.filter((c) => c.country === k).length})</span></label>`).join("")}</div></section>
    <section class="box stack"><h2>גיבוי</h2><p>הנתונים נשמרים ב-GitHub, וכל גרסה קודמת נשארת שם. אפשר גם להוריד עותק למחשב.</p><div class="row"><button data-act="backup">להוריד גיבוי</button><button data-act="csv">הורדה לאקסל</button><label><input id="restore" type="file" accept=".json" data-change="restore" hidden><button data-act="restore">לשחזר מגיבוי</button></label></div></section>
    ${demo ? "" : `<section class="box stack"><h2>החיבור ל-GitHub</h2><p>מחובר אל <code>${esc(link.owner)}/${esc(link.repo)}</code>. קוד הגישה שמור בדפדפן הזה בלבד. במחשב שאנשים אחרים משתמשים בו, כדאי להתנתק בסוף.</p><div class="row"><button data-act="refresh">לרענן נתונים</button><button class="danger" data-act="disconnect">להתנתק מהמחשב הזה</button></div></section>`}
    <section class="box"><h2>קיצורים במקלדת</h2><p><code>/</code> חיפוש · <code>Esc</code> סגירה · <code>Ctrl+Z</code> ביטול הפעולה האחרונה</p></section></div>`;
}
function applySettings() {
  const root = document.documentElement, dark = settings.theme === "dark" || (settings.theme === "auto" && matchMedia("(prefers-color-scheme:dark)").matches);
  root.dataset.theme = dark ? "dark" : "light"; root.dataset.style = settings.style; root.dataset.size = settings.size;
}
function download(name, text, type) {
  const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob([text], { type })); a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1e4);
}
function csv() {
  // A leading apostrophe keeps Excel from running a cell as a formula.
  const cell = (x) => `"${String(x ?? "").replace(/^[=+\-@\t\r]/, "'$&").replace(/"/g, '""')}"`;
  const rows = everyone().map((c) => [c.name, c.ticker, c.about, c.country, c.price, c.tone ? TONES[c.tone].slice(2).trim() : "", RISKS[c.risk], STAGES[stageOf(c.ticker)][0], Object.values(card(c.ticker).notes || {}).map((n) => n.text).join(" | ")]);
  download(`חברות-${today()}.csv`, "\ufeff" + [["חברה", "סימול", "מה היא עושה", "מדינה", "מחיר מתוך 100", "מצב", "סיכון", "שלב", "הערות"], ...rows].map((r) => r.map(cell).join(",")).join("\r\n"), "text/csv");
}

// === MODULE: assistant ===
// Works by fixed words, inside the browser. Nothing is sent to any outside service.
const HELLO = "שלום! אפשר לבקש ממני בעברית פשוטה. למשל:";
const EXAMPLES = ["מה לעשות היום", "חברות עם מעט סיכון", "מה השתנה", "כמה השקעתי"];
function chat() {
  const chips = (rows) => rows?.length ? `<div class="chips">${rows.map(([text, act, id]) => `<button data-act="${act}" data-id="${esc(id)}">${esc(text)}</button>`).join("")}</div>` : "";
  return `<section class="chat" role="dialog" aria-label="העוזר שלי"><header><b>העוזר שלי</b><button class="plain" data-act="chat">סגירה</button></header><div class="log" aria-live="polite"><div class="say">${HELLO}${chips(EXAMPLES.map((x) => [x, "ask", x]))}</div>
    ${log.map((m) => `<div class="say${m.me ? " me" : ""}">${esc(m.text)}${chips(m.chips)}</div>`).join("")}</div><form data-form="chat"><input id="chat-text" data-draft autocomplete="off" aria-label="בקשה לעוזר" placeholder="למשל: תזכיר לי לבדוק את צים מחר"><button class="main">שליחה</button></form></section>`;
}
function findCompanies(text) {
  const low = ` ${text.toLowerCase()} `, found = [];
  for (const c of everyone()) {
    const names = [c.name.toLowerCase(), c.ticker.toLowerCase(), (c.english || "").toLowerCase().split(/[\s,]+/).slice(0, 2).join(" "), (c.english || "").toLowerCase().split(/[\s,]+/)[0]];
    const at = Math.min(...names.filter((n) => n.length > 2).map((n) => { const m = low.match(new RegExp(`(?:^|[\\s,."'(:])(?:[ולבהמש]?את |[ולבהמש]-?)?(${n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")})(?=[\\s,.?!:)"']|$)`)); return m ? m.index : Infinity; }));
    if (at < Infinity) found.push([at, c.ticker]);
  }
  return found.sort((a, b) => a[0] - b[0]).map((x) => x[1]);
}
const NUMBERS = { "שני": 2, "שתי": 2, "שלושה": 3, "שלוש": 3, "ארבעה": 4, "ארבע": 4, "חמישה": 5, "חמש": 5, "שישה": 6, "שש": 6, "שבעה": 7, "עשרה": 10 };
/** {due, rest}: a date written in words, and the text without it. */
function readDate(text) {
  const now = new Date(); let due = null, rest = text;
  const take = (pattern, make) => { if (due) return; const m = rest.match(pattern); if (!m) return; const d = make(m); if (d) { due = d; rest = rest.replace(m[0], " "); } };
  const months = (n) => { const d = new Date(now); d.setDate(1); d.setMonth(d.getMonth() + n); d.setDate(Math.min(now.getDate(), new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate())); return d; };
  const count = (x) => Number(x) || NUMBERS[x];
  take(/מחרתיים/, () => plus(2)); take(/מחר/, () => plus(1)); take(/היום/, () => now);
  take(/בעוד שבועיים/, () => plus(14)); take(/בעוד שבוע/, () => plus(7)); take(/בעוד חודשיים/, () => months(2)); take(/בעוד חודש/, () => months(1)); take(/בעוד יומיים/, () => plus(2));
  take(/בעוד (\S+) (ימים|שבועות|חודשים)/, (m) => { const n = count(m[1]); return n && n < 1000 ? (m[2] === "חודשים" ? months(n) : plus(m[2] === "שבועות" ? n * 7 : n)) : null; });
  take(/ב-?(\d{1,2})[./](\d{1,2})(?:[./](\d{4}))?/, (m) => { const make = (y) => new Date(y, m[2] - 1, +m[1], 12); let d = make(m[3] ? +m[3] : now.getFullYear()); if (d.getDate() !== +m[1] || d.getMonth() !== m[2] - 1) return null; if (!m[3] && iso(d) < today()) d = make(now.getFullYear() + 1); return d; });
  take(/ב?יום (ראשון|שני|שלישי|רביעי|חמישי|שישי)/, (m) => plus((["ראשון", "שני", "שלישי", "רביעי", "חמישי", "שישי"].indexOf(m[1]) - now.getDay() + 7) % 7 || 7));
  return { due: due && iso(due), rest: rest.replace(/\s+/g, " ").trim() };
}
const chipsOf = (rows) => rows.slice(0, 8).map((t) => [nameOf(t), "open", t]);
function answer(text) {
  const found = findCompanies(text), first = found[0], say = (t, chips) => ({ text: t, chips });
  if (/^(תבטל|בטל|ביטול)/.test(text)) { undo(); return say("ניסיתי לבטל את הפעולה האחרונה. מה שקרה מופיע בתחתית המסך."); }
  if (/תזכיר|תזכורת|משימה/.test(text)) {
    const { due, rest } = readDate(text), what = rest.replace(/^(?:בבקשה\s+)?(?:תזכיר(?:י)?(?: לי)?|תזכורת|(?:תוסיף|הוסף|להוסיף)?\s*משימה)[:\s]*/, "").trim();
    if (!what) return say("מה להזכיר? למשל: תזכיר לי לבדוק את צים בעוד שבועיים.");
    const final = addTask(what, first, due || iso(plus(7)));
    return say(`רשמתי: "${what}", ל-${short(final)}.${due ? "" : " לא כתבת מתי, אז בחרתי בעוד שבוע."}`, [["לבטל", "undo", ""]]);
  }
  const note = text.match(/הערה[^:]*:\s*(.+)/s);
  if (note) {
    const target = findCompanies(text.slice(0, text.indexOf(":") + 1))[0];
    if (!target) return say("לאיזו חברה? למשל: הערה לצים: לבדוק את החוב.");
    addNote(target, note[1].trim()); return say(`שמרתי הערה אצל ${nameOf(target)}.`, [...chipsOf([target]), ["לבטל", "undo", ""]]);
  }
  if (/(?:^|\s)(?:תעביר|העבר|להעביר|תסמן|סמן|תפסול|לפסול|פסול)/.test(text)) {
    const stage = /פסול|נפסל/.test(text) ? "out" : /מעקב/.test(text) ? "watch" : /בדיקה/.test(text) ? "check" : /חדש/.test(text) ? "new" : null;
    if (!first || !stage) return say("איזו חברה, ולאיזה שלב? למשל: תעביר את צים למעקב.");
    setStage(found, stage); return say(`${found.map(nameOf).join(", ")}: השלב עכשיו "${STAGES[stage][0]}".`, [["לבטל", "undo", ""]]);
  }
  if (/השוו|תשווה|להשוות|השווה/.test(text)) {
    const two = found.filter(company).slice(0, 3);
    if (two.length < 2) return say("אילו חברות להשוות? למשל: תשווה את צים ויורוסיז.");
    view.compare = two; view.page = "compare"; view.open = null; return say(`הנה ${two.map(nameOf).join(" מול ")}.`);
  }
  if (/לקנות|למכור|כדאי להשקיע|המלצה/.test(text)) {
    if (!first || !company(first)) return say("אני לא יכול להמליץ מה לקנות או למכור. אני יכול להראות מה עוד צריך לברר על חברה. על איזו?");
    const left = company(first).ask.filter((q) => !card(first).answers?.[q]);
    return say(`אני לא יכול להמליץ לקנות או למכור. ${left.length ? `זה מה שעוד לא ביררת על ${nameOf(first)}:\n` + left.map((q) => "• " + q).join("\n") : `ענית על כל השאלות על ${nameOf(first)}. ההחלטה שלך.`}`, chipsOf([first]));
  }
  if (/השקעתי|מניות שלי|הרווחתי|הפסדתי/.test(text)) {
    const p = portfolio(), plain = (x) => "$" + Math.round(Math.abs(x)).toLocaleString("en");
    return p.rows.length ? say(`השקעת ${plain(p.invested)} ${p.rows.length === 1 ? "בחברה אחת" : `ב-${p.rows.length} חברות`}.${p.value ? ` לפי המחיר האחרון יש ${p.gain >= 0 ? "רווח" : "הפסד"} של ${plain(p.gain)} על הנייר${p.missing ? ", בלי החברות שעוד אין להן מחיר" : ""}.` : " המחיר יגיע בסריקה הבאה."}`, [["המניות שלי", "page", "shares"]]) : say("עוד לא רשמת מניות.", [["לרשום מניות", "page", "shares"]]);
  }
  if (/השתנה|מה חדש/.test(text)) {
    const c = feed.changes || {}, list = (rows) => rows.map((r) => r.name).join(", ");
    if (!c.date) return say("עוד אין השוואה. היא תופיע אחרי הסריקה הבאה.");
    return say([c.added.length ? `נכנסו: ${c.added.map(nameOf).join(", ")}.` : "", c.dearer.length ? `כבר לא נראות זולות: ${list(c.dearer)}.` : "", c.unchecked.length ? `לא נבדקו הפעם: ${list(c.unchecked)}.` : ""].filter(Boolean).join("\n") || "אין שינוי ברשימה.", chipsOf(c.added.filter(company)));
  }
  if (/מעט סיכון|פחות סיכון|סיכון נמוך|פחות מסוכנ|בטוחות/.test(text)) {
    const rows = feed.companies.filter((c) => isShown(c) && c.tone !== "bad" && !c.stop && c.risk !== "many").sort((a, b) => a.signs - b.signs);
    return say(rows.length ? "אלה עם הכי מעט סימני סיכון. זה לא אומר שהן בטוחות, רק שהכלי מצא פחות." : "אין כרגע חברות כאלה.", chipsOf(rows.map((c) => c.ticker)));
  }
  if (first) { const c = company(first); return say(c ? `${c.name}: ${c.about}. מחיר ${c.price} מתוך 100. ${RISKS[c.risk]}.${c.stop ? " 🛑 יש אזהרה חזקה על המספרים." : ""}\n${c.line}` : `${nameOf(first)} כבר לא ברשימת הזולות.`, chipsOf(found)); }
  if (/היום|לעשות|לבדוק|משימות/.test(text)) {
    const due = dueTasks(), checking = everyone().filter((c) => stageOf(c.ticker) === "check" && !isHidden(c)).map((c) => c.ticker);
    return say(due.length ? "להיום:\n" + due.map(([, t]) => "• " + t.text).join("\n") : checking.length ? "אין משימות להיום. אפשר להמשיך לברר על אלה:" : "אין משימות להיום. אפשר להתחיל לבדוק אחת מאלה:", chipsOf(checking.length ? checking : startable().map((c) => c.ticker).slice(0, 3)));
  }
  return say("לא הבנתי. אני מבין בקשות כמו:\n• תזכיר לי לבדוק את צים בעוד שבועיים\n• הערה ליורוסיז: לברר למה הדוח איחר\n• תעביר את ויפשופ למעקב\n• תשווה את צים ויורוסיז");
}
function ask(text) { text = text.trim(); if (!text) return; log.push({ me: true, text }); log.push(answer(text)); if (log.length > 60) log.splice(0, 2); delete drafts["chat-text"]; render(); document.getElementById("chat-text")?.focus(); }

// === MODULE: start ===
const SCREENS = { today: todayScreen, companies: () => companiesScreen(false), small: () => companiesScreen(true), changes: changesScreen, later: laterScreen, tasks: tasksScreen, compare: compareScreen, shares: sharesScreen, settings: settingsScreen };
function setStage(tickers, stage) {
  change(`${tickers.map(nameOf).join(", ")}: ${STAGES[stage][0]}`, (d) => { for (const t of tickers) { touch(d, t).stage = stage; delete d.cards[t].hide; const c = company(t); if (c) d.cards[t].seen = { ...(d.cards[t].seen || {}), [feed.date]: sight(c) }; } });
}
function addNote(t, text) { change("ההערה נשמרה.", (d) => { const c = touch(d, t); (c.notes ||= {})[newId()] = { at: new Date().toISOString(), text }; }); }
const value = (id) => document.getElementById(id)?.value.trim() || "";
let place = null; // where the list stood before a company was opened
function leaveCompany() {
  if (!view.open) return;
  saveAnswer();
  view.open = null; render();
  if (place) { document.querySelectorAll(".cards").forEach((x, i) => (x.scrollTop = place.columns[i] || 0)); scrollTo(0, place.y); }
}
addEventListener("popstate", leaveCompany);
const ACTIONS = {
  page(id) { if (id !== view.page) view.from = id === "changes" ? view.page : ""; view.page = id; view.open = null; render(); scrollTo(0, 0); },
  open(id) {
    if (!view.open) { place = { y: scrollY, columns: [...document.querySelectorAll(".cards")].map((x) => x.scrollTop) }; history.pushState({ company: true }, ""); }
    view.open = id; view.chat = false; render(); document.getElementById("close")?.focus({ preventScroll: true }); scrollTo(0, 0);
  },
  close() { if (history.state?.company) history.back(); else leaveCompany(); },
  chat() { view.chat = !view.chat; render(); if (view.chat) document.getElementById("chat-text").focus(); },
  ask, undo,
  star(id) { change("", (d) => { const c = touch(d, id); c.star = !c.star; }); },
  begin(id) { setStage([id], "check"); ACTIONS.open(id); },
  hide(id) { const c = company(id); if (!c) return; change(`${c.name}: הוסרה מהרשימה.`, (d) => { touch(d, id).hide = { at: today(), price: c.price, signs: c.signs, stop: !!c.stop }; }); },
  unhide(id) { change(`${nameOf(id)}: חזרה לרשימה.`, (d) => { delete d.cards[id].hide; }); },
  day(id) { view.day = id; render(); },
  "changes-view"(id) { settings.changes = id; local.set("settings", settings); render(); },
  calendar() { settings.calendar = settings.calendar === "hebrew" ? "general" : "hebrew"; local.set("settings", settings); render(); },
  board() { settings.board = !settings.board; local.set("settings", settings); render(); },
  note(id) { const text = value("note-" + id); if (!text) return toast("ההערה ריקה."); delete drafts["note-" + id]; addNote(id, text); },
  "drop-note"(id, el) { change("ההערה נמחקה.", (d) => { delete d.cards[id].notes[el.dataset.note]; }); },
  task(id) { const k = id || "all", text = value("task-" + k); if (!text) return toast("צריך לכתוב מה לעשות."); const ticker = id || value("task-company"), due = value("due-" + k); for (const x of ["task-" + k, "due-" + k, "task-company"]) delete drafts[x]; addTask(text, ticker, due); },
  remind(id) { const c = company(id); if (c?.next) addTask(`לבדוק את הדוח החדש של ${c.name}`, id, iso(plus(1, day(c.next)))); },
  later(id) { change("נדחה בשבוע.", (d) => { d.tasks[id].due = iso(workDay(plus(7))); }); },
  "drop-task"(id) { change("המשימה נמחקה.", (d) => { delete d.tasks[id]; }); },
  "to-compare"(id) { view.compare = [...view.compare.filter((t) => t !== id && company(t)), id].slice(-3); view.page = "compare"; view.open = null; render(); },
  trade() {
    const kind = value("tr-kind"), picked = value("tr-ticker"), ticker = picked === "*" ? value("tr-other").toUpperCase() : picked, shares = Number(value("tr-shares")), price = Number(value("tr-price")), date = value("tr-date");
    if (!/^[A-Z0-9][A-Z0-9.\-]{0,11}$/.test(ticker)) return toast("צריך סימול באנגלית, כמו AAPL.");
    if (!(shares > 0) || !(price > 0)) return toast("צריך למלא כמה מניות ובאיזה מחיר.");
    if (!date || date > today()) return toast("התאריך חסר, או שעוד לא הגיע.");
    const id = newId(), row = { ticker, kind, shares, price, date };
    if (kind === "sell" && portfolio({ ...db.trades, [id]: row }).short) return toast("רשום אצלך פחות מניות ממה שמכרת. כדאי לבדוק את המספר.");
    for (const k of ["tr-kind", "tr-date", "tr-shares", "tr-price", "tr-other"]) delete drafts[k];
    change("נרשם.", (d) => { d.trades[id] = row; touch(d, ticker); });
  },
  "drop-trade"(id) { const rest = { ...db.trades }; delete rest[id]; if (portfolio(rest).short) return toast("יש מכירה שנשענת על הקנייה הזו. צריך למחוק קודם את המכירה."); change("נמחק.", (d) => { delete d.trades[id]; }); },
  csv, backup() { download(`גיבוי-מעקב-${today()}.json`, JSON.stringify(db, null, 1), "application/json"); },
  restore() { document.getElementById("restore").click(); },
  async refresh() { try { await load(); render(); toast("הנתונים עודכנו."); } catch (error) { toast(error.message); } },
  disconnect() {
    if (saveState !== "saved" && !confirm("יש שינויים שעוד לא נשמרו, והם יימחקו. להתנתק בכל זאת?")) return;
    clearTimeout(saveTimer); local.set("link", null); local.set("waiting", null); location.reload();
  },
  demo() { startDemo(); }, "leave-demo"() { location.reload(); },
  async connect() {
    const [owner, repo] = value("w-repo").replace(/^https:\/\/github\.com\//, "").replace(/\/+$/, "").split("/"), token = value("w-token");
    if (!owner || !repo || !token) { view.error = "צריך למלא את שני השדות."; return welcome(owner && repo ? `${owner}/${repo}` : ""); }
    link = { owner, repo, token, at: today() }; base = EMPTY(); db = EMPTY(); app.innerHTML = '<p class="loading">מתחבר…</p>';
    try { await load(); if (saveState === "failed") throw new Trouble(403, saveError); local.set("link", link); view.error = ""; render(); }
    catch (error) { clearTimeout(saveTimer); local.set("waiting", null); link = null; feed = null; saveState = "saved"; view.error = error.message; welcome(`${owner}/${repo}`); }
  },
};
const isDate = (x) => typeof x === "string" && /^\d{4}-\d\d-\d\d/.test(x);
const isBackup = (x) => [x.cards, x.tasks, x.trades].every(isMap) && (x.off == null || isMap(x.off)) && (x.wish == null || isMap(x.wish))
  && Object.values(x.cards).every((c) => isMap(c) && [c.notes, c.answers, c.seen, c.hide].every((m) => m == null || isMap(m)) && Object.values(c.notes || {}).every((n) => isMap(n) && isDate(n.at)) && Object.entries(c.seen || {}).every(([d, v]) => isDate(d) && isMap(v)))
  && Object.values(x.tasks).every((t) => isMap(t) && typeof t.text === "string" && (t.due == null || isDate(t.due)))
  && Object.values(x.trades).every((t) => isMap(t) && typeof t.ticker === "string" && ["buy", "sell"].includes(t.kind) && t.shares > 0 && t.price > 0 && isDate(t.date));
const CHANGES = {
  stage(id, el) { setStage([id], el.value); },
  answer(id, el) { const text = el.value.trim(), q = el.dataset.q; if (text === (card(id).answers?.[q] || "")) return; change("נשמר.", (d) => { const c = touch(d, id); c.answers ||= {}; if (text) c.answers[q] = text; else delete c.answers[q]; }); },
  done(id, el) { change(el.checked ? "כל הכבוד, בוצע." : "", (d) => { d.tasks[id].done = el.checked ? today() : null; }); },
  compare(id, el) { const rows = view.compare.filter(company); if (el.value) rows[+id] = el.value; else rows.splice(+id, 1); view.compare = rows.filter(Boolean); render(); },
  land(id, el) { if (!el.checked && view.country === id) view.country = ""; change(el.checked ? `${id}: תופיע ברשימות.` : `${id}: לא תופיע ברשימות.`, (d) => { d.off ||= {}; if (el.checked) delete d.off[id]; else d.off[id] = true; }); },
  wish(id, el) { change("", (d) => { d.wish ||= {}; if (el.checked) d.wish[id] = true; else delete d.wish[id]; }); },
  "trade-company"(id, el) { view.trade = el.value; render(); },
  setting(id, el) { settings[id] = el.value; local.set("settings", settings); applySettings(); render(); },
  async restore(id, el) { // a file with a broken row would stop the screens from opening
    try { const x = JSON.parse(await el.files[0].text()); if (!isBackup(x)) throw 0; if (confirm("הגיבוי יחליף את כל מה שרשום עכשיו. להמשיך?")) change("שוחזר מהגיבוי.", () => { db = clean(x); }); }
    catch { toast("זה לא קובץ גיבוי של המערכת."); }
  },
};
document.addEventListener("click", (e) => { const el = e.target.closest("[data-act]"); if (el) { e.preventDefault(); ACTIONS[el.dataset.act](el.dataset.id, el); return; }
  const box = e.target.closest("[data-card]"); if (box) ACTIONS.open(box.dataset.card); });
document.addEventListener("change", (e) => { const el = e.target; if (el.dataset.change) CHANGES[el.dataset.change](el.dataset.id, el); else if (el.dataset.filter) { view[el.dataset.filter] = el.type === "checkbox" ? el.checked : el.value; render(); } });
document.addEventListener("input", (e) => { if ("draft" in e.target.dataset) drafts[e.target.id] = e.target.value; if (e.target.id === "search") { view.search = e.target.value; render(); } });
document.addEventListener("submit", (e) => { e.preventDefault(); ask(value("chat-text")); });
document.addEventListener("keydown", (e) => {
  const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName);
  if (e.key === "Escape" && feed) { if (view.chat) { view.chat = false; render(); } else if (view.open) ACTIONS.close(); }
  else if (e.key === "Enter" && e.target.id?.startsWith("task-") && e.target.tagName === "INPUT") ACTIONS.task(e.target.id === "task-all" ? "" : e.target.id.slice(5));
  else if (!typing && feed && e.key === "/") { e.preventDefault(); if (view.page !== "small") view.page = "companies"; view.open = null; render(); document.getElementById("search").focus(); }
  else if (!typing && feed && (e.ctrlKey || e.metaKey) && e.code === "KeyZ") { e.preventDefault(); undo(); }
});
let dragged = null;
document.addEventListener("dragstart", (e) => { dragged = e.target.closest?.("[data-card]")?.dataset.card || null; });
document.addEventListener("dragover", (e) => { const col = e.target.closest?.("[data-drop]"); document.querySelectorAll(".over").forEach((x) => x !== col && x.classList.remove("over")); if (col && dragged) { e.preventDefault(); col.classList.add("over"); } });
document.addEventListener("drop", (e) => { const col = e.target.closest?.("[data-drop]"); if (col && dragged) { e.preventDefault(); if (stageOf(dragged) !== col.dataset.drop) setStage([dragged], col.dataset.drop); else render(); } dragged = null; });
document.addEventListener("dragend", () => document.querySelectorAll(".over").forEach((x) => x.classList.remove("over")));
document.addEventListener("visibilitychange", async () => {
  if (demo || !link || !feed) return;
  if (document.hidden) { saveAnswer(); if (saveState === "waiting") save(); return; }
  if (Date.now() - loadedAt > 18e5 && !saving) try { await load(); render(); } catch { /* the next visit tries again */ }
});
addEventListener("beforeunload", (e) => { if (!demo && ["waiting", "saving"].includes(saveState)) e.preventDefault(); });

function welcome(repo) {
  const owner = location.hostname.endsWith(".github.io") ? location.hostname.split(".")[0] : "";
  repo ||= owner ? `${owner}/${DEFAULT_REPO}` : "";
  const create = `https://github.com/settings/personal-access-tokens/new?name=company-tracker&expires_in=90&contents=write${owner ? "&target_name=" + encodeURIComponent(owner) : ""}`;
  app.innerHTML = `<div class="welcome"><h1>מעקב חברות</h1><p>כדי לראות את הנתונים שלך, מחברים פעם אחת את הדפדפן הזה ל-GitHub. זה לוקח כמה דקות.</p>${view.error ? `<p class="alert stop" role="alert">${esc(view.error)}</p>` : ""}
    <section class="box"><ol class="steps" style="padding:0;list-style:none"><li><a href="${create}" target="_blank" rel="noopener noreferrer">פותחים את דף יצירת הקוד ב-GitHub</a>. קוד הגישה הוא כמו מפתח שפותח רק את המאגר הזה.</li>
    <li>תחת <code>Repository access</code> בוחרים <code>Only select repositories</code>, ואז את <code>${esc(repo.split("/")[1] || DEFAULT_REPO)}</code>.</li>
    <li>תחת <code>Permissions</code> מוודאים שמופיע <code>Contents</code> עם <code>Read and write</code>. אם לא, מוסיפים אותו.</li>
    <li>לוחצים <code>Generate token</code>, מעתיקים את הקוד ומדביקים כאן. לא שולחים אותו לאף אחד, גם לא בשיחה עם Claude.</li></ol></section>
    <section class="box stack"><label class="field">המאגר<input id="w-repo" dir="ltr" placeholder="name/${DEFAULT_REPO}" value="${esc(repo)}"></label><label class="field">קוד הגישה<input id="w-token" type="password" dir="ltr" autocomplete="off"></label>
    <div class="row"><button class="main" data-act="connect">להתחבר</button><button data-act="demo">קודם להציץ בהדגמה</button></div><p class="muted small">הקוד נשמר בדפדפן הזה ונשלח רק ל-GitHub.</p></section></div>`;
}
function startDemo() {
  const make = (ticker, name, about, tone, price, risk, signs, stop) => ({ ticker, name, english: "Example " + ticker, about, country: "לדוגמה", tone, price, years: Math.round(price / 9), risk, signs, stop, line: "חברה בדויה, כדי להראות איך הכרטיס נראה.",
    good: ["היא מרוויחה כל שנה.", "החובות שלה קטנים."], bad: ["הרווח תלוי במחירים שהיא לא קובעת."], cautions: stop ? ["🛑 אזהרה חזקה: אולי אי אפשר לסמוך על המספרים."] : [],
    checks: [["האם היא מרוויחה?", "כן, כל שנה.", "good"], ["כמה היא חייבת?", `על כל 100 של רכוש יש ${price - 10} של חובות.`, price > 55 ? "care" : "good"]], why: [], ask: ["מי הלקוחות, והאם הם ממשיכים לקנות?", "מי המתחרים, ובמה היא טובה מהם?"], note: null });
  demo = true;
  feed = { date: today(), scanned: 100, changes: { date: today(), added: ["DEMOC"], dearer: [], unchecked: [] }, quotes: { DEMOA: { price: 12, date: today() } }, companies: [make("DEMOA", "מאפיית השכונה", "אופה לחם", "good", 48, "few", 1), make("DEMOB", "ספינות הצפון", "משכירה אוניות", "mixed", 55, "some", 3), make("DEMOC", "נייר וספר", "מייצרת נייר", "new", 62, "many", 5, true), make("DEMOD", "אור בהיר", "מוכרת מנורות", "bad", 40, "many", 7), { ...make("DEMOE", "נגריית הגליל", "בונה רהיטים", "new", 45, "some", 2), cap: 140, cautions: ["⚠️ חברה קטנה. קשה יותר למכור את המניה."] }] };
  db = clean({ cards: { DEMOB: { stage: "check", name: "ספינות הצפון" } }, tasks: { a: { text: "לבדוק את הדוח החדש", ticker: "DEMOB", due: today(), done: null } }, trades: { b: { ticker: "DEMOA", kind: "buy", shares: 10, price: 10, date: today() } } });
  render();
}
async function start() {
  if (window.top !== window.self) { app.textContent = "אי אפשר לפתוח את המערכת בתוך אתר אחר."; return; } // so that no other site can lead clicks into it
  applySettings(); matchMedia("(prefers-color-scheme:dark)").addEventListener("change", applySettings);
  if (!link) return welcome();
  try { await load(); render(); }
  catch (error) { if (error.status === 401) { const repo = `${link.owner}/${link.repo}`; link = null; local.set("link", null); view.error = error.message; return welcome(repo); }
    app.innerHTML = `<div class="welcome"><p class="alert stop">${esc(error.message)}</p><div class="row"><button class="main" data-act="leave-demo">לנסות שוב</button><button data-act="disconnect">להתנתק</button></div></div>`; }
}
start();
