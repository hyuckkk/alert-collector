/**
 * telegram-relay — Cloudflare Worker (free plan).
 *
 * Since 2026-10-07 this Worker does everything that needs secrets or personal data:
 *   1. Telegram webhooks: instant button answers (👍 좋아요 / 👎 싫어요, 👍 → 📅 일정 추가) and text commands.
 *   2. Every 5 minutes (cron): reads the PRIVATE state repo (env.GH_REPO), applies queued
 *      reactions, sends pending outbox/*.json alerts with the duplicate rules that used to live
 *      in scripts/send.py, and writes the records back — all through the GitHub REST API, so
 *      no GitHub Actions minutes are used.
 * Page collection and Korean search run separately in the public repo hyuckkk/alert-collector
 * (public pages only, no personal data, no secrets in code).
 *
 * Secrets / vars (Worker → Settings → Variables): TOKEN_SHOW TOKEN_SALE TOKEN_MILITARY
 * TOKEN_FIREWORKS TOKEN_DAM TOKEN_INVEST TOKEN_LEISURE, CHAT_ID (owner), GH_TOKEN (PAT, contents RW on GH_REPO),
 * GH_REPO (private state repo, e.g. "hyuckkk/telegram-relay"), HOOK_SECRET.
 * Optional var SENDER_PAUSED="1" stops sending (buttons keep working).
 */

const CATS = ["show", "sale", "military", "fireworks", "dam", "invest", "leisure"];
const BOT_LABEL = { show: "Show", sale: "Sale", military: "Military experience", fireworks: "Fireworks", dam: "Dam", invest: "Invest", leisure: "Leisure" };
let lastOrigin = null; // learned from incoming requests; the address is not kept in the public code
const BUILD = "2026-12-16-multi-kb-back";
// Free plan: 50 subrequests per invocation. Every GitHub/Telegram call is counted; optional work stops
// early so that the claim commit (4) and the result commit (8 per attempt) always fit.
let SUB = 0;
const SUB_LIMIT = 48;

// ---- duplicate rules (ported 1:1 from scripts/send.py, incidents 9/30·10/1) ----
const IMPORTANT_CHANGES = new Set(["NEW", "BOOKING_OPEN", "APPLICATION_OPEN", "ADDITIONAL", "REOPENED", "RESCHEDULED",
  "CANCELLED", "AMOUNT_CHANGED", "EXTENDED", "DISCHARGE_CHANGED", "LOGISTICS"]);
const ONCE_PER_EVENT = new Set(["APPLICATION_OPEN", "BOOKING_OPEN", "LOGISTICS"]);
const URGENT_CHANGES = new Set(["CANCELLED", "RESCHEDULED", "BOOKING_OPEN", "REOPENED", "DISCHARGE_CHANGED", "EXTENDED"]);
const MIN_GAP_HOURS = 24;

function token(env, cat) { return env["TOKEN_" + cat.toUpperCase()]; }
function isOwner(env, id) { return String(id) === String(env.CHAT_ID); }
function nowIso() { return new Date(Date.now() + 9 * 3600 * 1000).toISOString().replace(/\.\d+Z$/, "+09:00"); }

// sendMessage 는 일시 오류(HTTP 429·500·502·503·504, 연결 실패)에 2초·4초 간격으로 최대 2번 더 시도한다(n00598 502, n00619 504 사례).
// 재시도는 결과 기록(GitHub 쓰기)용 하위 요청 몫(TG_RETRY_RESERVE)을 남겨 둘 때만 한다. 다른 메서드는 예전처럼 한 번만.
const TG_RETRY_STATUS = new Set([429, 500, 502, 503, 504]);
const TG_RETRY_RESERVE = 10;
async function tg(tok, method, payload) {
  const tries = method === "sendMessage" ? 3 : 1;
  let d;
  for (let i = 0; i < tries; i++) {
    if (i) {
      if (SUB + TG_RETRY_RESERVE >= SUB_LIMIT) break;
      await new Promise((res) => setTimeout(res, 2000 * i));
    }
    SUB++;
    let status = 0;
    try {
      const r = await fetch(`https://api.telegram.org/bot${tok}/${method}`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload || {}),
      });
      status = r.status;
      try { d = await r.json(); } catch { d = { ok: false, description: `HTTP ${r.status}` }; }
    } catch (e) {
      if (tries === 1) throw e;
      d = { ok: false, description: `network error: ${String(e && e.message || e).slice(0, 120)}` };
    }
    if (d.ok || !(status === 0 || TG_RETRY_STATUS.has(status))) break;
    if (status === 429 && Number(d.parameters && d.parameters.retry_after) > 5) break; // 긴 제한은 다음 회차에
    d = { ...d, attempts: i + 1 };
  }
  return d;
}

// ---------------------------------------------------------------- GitHub storage
function b64encode(str) {
  const bytes = new TextEncoder().encode(str); let bin = "";
  for (let i = 0; i < bytes.length; i += 8192) bin += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(bin);
}
function b64decode(b64) {
  const bin = atob(b64.replace(/\s/g, "")); const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}
function sortKeys(v) {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === "object") { const o = {}; for (const k of Object.keys(v).sort()) o[k] = sortKeys(v[k]); return o; }
  return v;
}
function dumpJson(v) { return JSON.stringify(sortKeys(v), null, 2) + "\n"; } // same layout as Python save_json

class Repo {
  constructor(env) { this.env = env; this.base = `https://api.github.com/repos/${env.GH_REPO}`; }
  async api(path, method = "GET", body) {
    SUB++;
    const r = await fetch(this.base + path, {
      method, body: body ? JSON.stringify(body) : undefined,
      headers: { authorization: `Bearer ${this.env.GH_TOKEN}`, accept: "application/vnd.github+json",
        "content-type": "application/json", "user-agent": "telegram-relay-worker" },
    });
    return r;
  }
  async head() {
    const r = await this.api("/git/ref/heads/main");
    if (!r.ok) throw new Error(`ref ${r.status}`);
    return (await r.json()).object.sha;
  }
  async list(dir, ref) {
    const r = await this.api(`/contents/${dir}?ref=${ref}`);
    if (r.status === 404) return [];
    if (!r.ok) throw new Error(`list ${dir} ${r.status}`);
    const rows = await r.json();
    return Array.isArray(rows) ? rows.filter((x) => x.type === "file" && x.name.endsWith(".json")) : [];
  }
  async read(path, ref, fallback) {
    const r = await this.api(`/contents/${path}?ref=${ref}`);
    if (r.status === 404) return fallback;
    if (!r.ok) throw new Error(`read ${path} ${r.status}`);
    const d = await r.json();
    if (d.content && d.encoding === "base64" && d.size < 900000) return JSON.parse(b64decode(d.content));
    // large file: fetch raw blob
    const b = await this.api(`/git/blobs/${d.sha}`);
    const bd = await b.json();
    return JSON.parse(b64decode(bd.content));
  }
  /** One commit with several file changes; fails (returns false) if main moved meanwhile. */
  async commit(parent, message, files) {
    const pc = await (await this.api(`/git/commits/${parent}`)).json();
    const tree = Object.entries(files).map(([path, content]) => content === null
      ? { path, mode: "100644", type: "blob", sha: null }
      : { path, mode: "100644", type: "blob", content });
    const t = await this.api("/git/trees", "POST", { base_tree: pc.tree.sha, tree });
    if (!t.ok) throw new Error(`tree ${t.status} ${(await t.text()).slice(0, 120)}`);
    const c = await this.api("/git/commits", "POST", { message, tree: (await t.json()).sha, parents: [parent],
      author: { name: "telegram-relay[bot]", email: "relay@users.noreply.github.com", date: new Date().toISOString() } });
    if (!c.ok) throw new Error(`commit ${c.status}`);
    const sha = (await c.json()).sha;
    const u = await this.api("/git/refs/heads/main", "PATCH", { sha, force: false });
    if (u.status === 422 || u.status === 409) return false;
    if (!u.ok) throw new Error(`ref update ${u.status}`);
    return sha;
  }
}

// ---------------------------------------------------------------- message helpers
async function contentHash(text) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text.trim()));
  return Array.from(new Uint8Array(d), (x) => x.toString(16).padStart(2, "0")).join("").slice(0, 16);
}
function escapeHtml(s) { return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"); }
// 2026-12-10 GPT 검토 반영 서식: 첫 줄(제목)은 늘 굵게, **글자**는 굵게, [이름](https://주소)는 누르는 링크로.
// 옛 서식(🚨·📌로 시작하는 줄 굵게)도 그대로 받는다.
function inlineHtml(line) {
  let e = escapeHtml(line);
  e = e.replace(/\[([^\]\n]{1,60})\]\((https?:\/\/[^\s)]+)\)/g, (m, n, u) => `<a href="${u.replace(/"/g, "&quot;")}">${n}</a>`);
  return e.replace(/\*\*([^*\n]+)\*\*/g, "<b>$1</b>");
}
export function renderHtml(text) {
  let first = true;
  return String(text).split("\n").map((line) => {
    const st = line.trimStart(); let out = inlineHtml(line);
    if (st && (first || st.startsWith("🚨") || st.startsWith("📌")) && !/^<b>[\s\S]*<\/b>$/.test(out)) out = `<b>${out}</b>`;
    if (st) first = false;
    return out;
  }).join("\n");
}
// 서식 거절 때 쓰는 꾸밈 없는 글: **굵게** 표시를 떼고 [이름](주소)는 "이름 주소"로
export function plainText(text) {
  return String(text).replace(/\[([^\]\n]{1,60})\]\((https?:\/\/[^\s)]+)\)/g, "$1 $2").replace(/\*\*([^*\n]+)\*\*/g, "$1");
}
// 2026-12-14 사용자: 버튼을 [👍 좋아요][👎 싫어요]로. 뜻은 예전 그대로 — 좋아요=예전 ✅확인(같은 내용 재발송 X, 중요한 변화만),
// 싫어요=예전 🚫관심없음(후속 알림 전부 차단). 소유자가 👍을 누르면 그 자리에 [📅 일정 추가](구글 캘린더 새 일정 화면 링크)가 생긴다.
// 아내 등 추가 구독자 쪽 메시지에는 달력 버튼을 안 붙인다(소유자 달력용). 누른 기록은 state/feedback.json 에 모여 리포트로 간다.
function buttonsMarkup(nid, items) {
  const rows = [];
  for (let i = 1; i <= items; i++) {
    const l = items > 1 ? ` ${i}` : "";
    rows.push([{ text: `좋아요${l}`, callback_data: `ack:${nid}:${i}` }, { text: `싫어요${l}`, callback_data: `mute:${nid}:${i}` }]);
  }
  return { inline_keyboard: rows };
}
// 알림 항목의 date 글(예: "2026-12-19 14:00~18:00", "2026-11-28 ~ 2026-11-29", "2026-10-10 15:00 / 10-11 11:00")을
// 구글 캘린더 dates 값으로. 시각이 있으면 그 시각(끝 시각 없으면 2시간), 범위면 종일 여러 날, 날짜만 있으면 종일. 못 읽으면 null(날짜 없이 열림).
const pad2 = (n) => String(n).padStart(2, "0");
const ymd = (dt) => `${dt.getUTCFullYear()}${pad2(dt.getUTCMonth() + 1)}${pad2(dt.getUTCDate())}`;
export function gcalDates(s) {
  s = String(s || "");
  const m = s.match(/(\d{4})-(\d{1,2})-(\d{1,2})/); if (!m) return null;
  const y = +m[1], mo = +m[2], d = +m[3];
  const day = (Y, M, D) => new Date(Date.UTC(Y, M - 1, D));
  const rest = s.slice(m.index + m[0].length);
  const r2 = rest.match(/^\s*(?:\([^)]*\)\s*)?[~～–-]\s*(?:(\d{4})-)?(\d{1,2})-(\d{1,2})/);
  if (r2) return `${ymd(day(y, mo, d))}/${ymd(day(r2[1] ? +r2[1] : y, +r2[2], +r2[3] + 1))}`;
  const t = rest.match(/^\s*(?:\([^)]*\)\s*)?(\d{1,2}):(\d{2})(?:\s*[~～–-]\s*(\d{1,2}):(\d{2}))?/);
  if (t) {
    const sh = +t[1], sm = +t[2]; let eh = t[3] != null ? +t[3] : sh + 2, em = t[3] != null ? +t[4] : sm;
    if (eh > 23 || eh * 60 + em <= sh * 60 + sm) { eh = Math.min(sh + 2, 23); em = eh === 23 ? 59 : sm; }
    // 한국 시각을 UTC(Z)로 바꿔 넣는다. 12-14 안드로이드 캘린더 앱이 ctz를 무시해 14:00이 18:30으로 보였음
    const z = (h, mi) => { const t0 = new Date(Date.UTC(y, mo - 1, d, h - 9, mi)); return `${ymd(t0)}T${pad2(t0.getUTCHours())}${pad2(t0.getUTCMinutes())}00Z`; };
    return `${z(sh, sm)}/${z(eh, em)}`;
  }
  return `${ymd(day(y, mo, d))}/${ymd(day(y, mo, d + 1))}`;
}
export function gcalUrl(it) {
  const clean = (x, n) => String(x || "").replace(/\*\*/g, "").replace(/\s+/g, " ").trim().slice(0, n);
  const q = new URLSearchParams({ action: "TEMPLATE", text: clean(it.title, 80) || "일정", ctz: "Asia/Seoul" });
  const d = gcalDates(it.date); if (d) q.set("dates", d);
  if (it.location) q.set("location", clean(it.location, 80));
  const det = [it.date ? "날짜: " + clean(it.date, 80) : "", clean(it.source_url, 300)].filter(Boolean).join("\n");
  if (det) q.set("details", det);
  return "https://calendar.google.com/calendar/render?" + q.toString();
}
function calAddBtn(url) { return { text: "일정 추가", url }; }
// 여러 건 묶음 알림 버튼(2026-12-12 Codex 2안 → 12-14 좋아요·싫어요로): 처음엔 [👍👎 고르기][○○ 달력] 한 줄만.
// 누르면 항목마다 [n 👍 · 이름][👎] 한 줄씩 펼치고 맨 아래 [닫기][○○ 달력]. 👍 뒤엔 [n 👍함 · 이름][📅 일정 추가](소유자만), 👎 뒤엔 [n 👎함 · 이름].
// 이름·날짜는 발송 때 state/kb/<nid>.json 에 적어 두고 펼칠 때 읽는다(큰 상태 파일을 안 읽게).
// 묶음 버튼 데이터: open:<nid>:<항목수>-<싫어요 비트>-<좋아요 비트>, close:<nid>:0, ack|unack|mute|unmute:<nid>:<n>
const CAL_LABEL = { contests: "대회 달력", sports: "경기 달력" };
export function calKind(items) {
  const ids = (items || []).map((it) => String((it && it.event_id) || it || ""));
  if (!ids.length) return null;
  if (ids.every((e) => /:contest-/.test(e))) return "contests";
  if (ids.every((e) => /:djsc-/.test(e))) return "sports";       // 충청권 전국대회(watch-cc)는 경기 달력에 없음 → 버튼 X
  return null;
}
async function calButton(env, origin, kind, chatId) {
  if (!kind || !origin || !CAL_LABEL[kind]) return null;
  try { return { text: CAL_LABEL[kind], url: `${origin}/${kind}?k=${await sportsToken(env, chatId)}` }; } catch { return null; }
}
function bitCount(mask) { let n = 0; for (let m = mask; m > 0; m = Math.floor(m / 2)) n += m % 2; return n; }
const bitOn = (mask, i) => Math.floor(mask / 2 ** (i - 1)) % 2 === 1;
export function multiCollapsed(nid, count, mask, cal, like = 0) {
  const row = [{ text: "행사 고르기", callback_data: `open:${nid}:${count}-${mask}-${like}` }];
  if (cal) row.push(cal);
  return { inline_keyboard: [row] };
}
function shortTitle(t) { t = String(t || "").replace(/\*\*/g, "").replace(/\s+/g, " ").trim(); return t.length > 16 ? t.slice(0, 15) + "…" : t; }
// state: "NONE" | "ACKNOWLEDGED" | "MUTED". calUrl은 소유자 메시지에서 좋아요일 때만 넘긴다.
export function multiItemRow(nid, i, state, title, calUrl) {
  const t = title ? " · " + title : "";
  if (state === "MUTED") return [{ text: `${i} ✓ 싫어요${t}`, callback_data: `unmute:${nid}:${i}` }];
  if (state === "ACKNOWLEDGED") { const r = [{ text: `${i} ✓ 좋아요${t}`, callback_data: `unack:${nid}:${i}` }]; if (calUrl) r.push(calAddBtn(calUrl)); return r; }
  return [{ text: `${i} 좋아요${t}`, callback_data: `ack:${nid}:${i}` }, { text: "싫어요", callback_data: `mute:${nid}:${i}` }];
}
// info: kb 파일 내용({titles, items:[{title,date,location,source_url}]}), owner: 소유자 메시지면 true(📅 붙임)
export function multiExpanded(nid, count, mask, info, cal, like = 0, owner = false) {
  const titles = Array.isArray(info) ? info : ((info || {}).titles || []), items = Array.isArray(info) ? [] : ((info || {}).items || []);
  const rows = [];
  for (let i = 1; i <= count; i++) {
    const st = bitOn(mask, i) ? "MUTED" : bitOn(like, i) ? "ACKNOWLEDGED" : "NONE";
    rows.push(multiItemRow(nid, i, st, shortTitle(titles[i - 1]), owner && items[i - 1] ? gcalUrl(items[i - 1]) : null));
  }
  const last = [{ text: "접기", callback_data: `close:${nid}:0` }];
  if (cal) last.push(cal);
  rows.push(last);
  return { inline_keyboard: rows };
}
function isMultiKb(kb) { return kb.flat().some((b) => /^(open|close):/.test(b.callback_data || "")); }
function kbCal(kb) { return kb.flat().find((b) => b.url && !/calendar\.google\.com/.test(b.url)) || null; }
function kbBits(kb, act) { let m = 0; for (const b of kb.flat()) { const x = (b.callback_data || "").match(new RegExp(`^${act}:[^:]+:(\\d+)$`)); if (x) m += 2 ** (+x[1] - 1); } return m; }
function kbMask(kb) { return kbBits(kb, "unmute"); }
function kbLike(kb) { return kbBits(kb, "unack"); }
function kbCount(kb) { let n = 0; for (const b of kb.flat()) { const x = (b.callback_data || "").match(/^(?:ack|unack|mute|unmute):[^:]+:(\d+)$/); if (x) n = Math.max(n, +x[1]); } return n; }
async function kbInfo(env, nid) {
  try {
    const r = await fetch(`https://api.github.com/repos/${env.GH_REPO}/contents/state/kb/${nid}.json`, {
      headers: { authorization: `Bearer ${env.GH_TOKEN}`, accept: "application/vnd.github.raw+json", "user-agent": "telegram-relay-worker" } });
    return r.ok ? ((await r.json()) || {}) : {};
  } catch { return {}; }
}
function label(action, itemNo, multi) {
  const s = multi ? ` ${itemNo}` : "";
  return { ack: [`좋아요${s}`, "ack"], unack: [`✓ 좋아요${s}`, "unack"], mute: [`싫어요${s}`, "mute"],
    unmute: [`✓ 싫어요${s}`, "unmute"] }[action];
}
// 12-15 사용자: 글 안 회색 버튼(Rich Message) 시안 1안 — 누르면 반대 버튼이 사라지고 [✓ 좋아요] 옆에 "의견이 전달됐어요",
// 본인 좋아요면 날짜 줄 옆에 [일정 추가]. ✓ 버튼을 다시 누르면 처음으로. 같은 메시지를 고쳐 새 메시지를 남기지 않는다.
// 지금은 outbox 의 rich_demo:true(소유자만) 알림에만 쓴다(데모). 버튼 데이터는 예전과 같은 ack|mute|unack|unmute:<nid>:<n>.
const hx = (t) => String(t == null ? "" : t).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
// 12-15 사용자 "괜찮네" → 한 건짜리 알림 전부(소유자 쪽만 먼저): 본문(renderHtml)을 그대로 Rich Message로 옮기고,
// 날짜가 처음 나오는 줄(제목 줄 제외) 끝에 일정 추가 자리 표시를 둔다. 본문은 kb 파일 body 에 적어 두고 누를 때 다시 그린다.
const CAL_MARK = "\u2063CAL\u2063";
const DATE_RE = /(\d{4}-\d{1,2}-\d{1,2}|\d{1,2}[./]\d{1,2}\s*\(|\d{1,2}월\s*\d{1,2}일|일시|날짜|기간|일정)/;
export function richBody(text) {
  const lines = renderHtml(text).split("\n");
  let marked = false;
  for (let i = 1; i < lines.length && !marked; i++) if (DATE_RE.test(lines[i].replace(/<[^>]+>/g, ""))) { lines[i] += CAL_MARK; marked = true; }
  const paras = lines.join("\n").split(/\n\s*\n/).map((x) => x.trim()).filter(Boolean);
  let body = paras.map((x) => `<p>${x.replace(/\n/g, "<br>")}</p>`).join("");
  if (!marked) body += `<p>${CAL_MARK}</p>`;   // 날짜 줄이 없으면 버튼 줄 바로 위
  return body;
}
function richAct(nid, itemNo, state, st) {
  const tail = st ? `${itemNo}-${st}` : itemNo;   // 묶음: 행사별 상태(0 없음·1 좋아요·2 싫어요)를 버튼 데이터에 같이 실어 누를 때 전체를 다시 그림
  const S = "\u3000", cb = (t, d) => `<tg-button type="callback_data" data="${d}:${nid}:${tail}">${hx(t)}</tg-button>`;
  return state === "ACKNOWLEDGED" ? cb(" ✓ 좋아요" + S, "unack") + "  의견이 전달됐어요"
    : state === "MUTED" ? cb(" ✓ 싫어요" + S, "unmute") + "  의견이 전달됐어요"
    : cb(S + "좋아요" + S, "ack") + S + cb(S + "싫어요" + S, "mute");
}
export function richFull(nid, itemNo, it, body, state, owner) {
  if (!body) return richHtml(nid, itemNo, it, state, owner);
  const cal = owner && state === "ACKNOWLEDGED" ? `  <tg-button type="url" url="${hx(gcalUrl(it))}">일정 추가</tg-button>` : "";
  return body.split(`<p>${CAL_MARK}</p>`).join(cal ? `<p>${cal.trim()}</p>` : "").split(CAL_MARK).join(cal) + `<p>${richAct(nid, itemNo, state)}</p>`;
}
// 12-15 사용자 "레저봇 좋아요 싫어요 옛날 형식 그대로" → 묶음(2건 이상)도 글 안 회색 버튼. Codex 1안: 행사 블록마다 마지막 줄에
// [좋아요][싫어요], 본인 좋아요면 그 행사 날짜 줄 끝에 [일정 추가]. 블록을 행사와 짝짓지 못하면(글 하나에 여러 건 섞인 형식)
// 맨 아래에 행사마다 "제목 줄 + 버튼 줄"을 둔다. 자리 표시: ⁣A<n>⁣(버튼), ⁣C<n>⁣(일정 추가).
const RICH_ST = { NONE: "0", ACKNOWLEDGED: "1", MUTED: "2" }, RICH_ST_R = { 0: "NONE", 1: "ACKNOWLEDGED", 2: "MUTED" };
const MDATE_RE = /(\d{4}-\d{1,2}-\d{1,2}|\d{1,2}[./]\d{1,2}(?!\d)|\d{1,2}월\s*\d{1,2}일|일시|날짜|기간|일정|대회)/;
const normT = (t) => String(t || "").replace(/<[^>]+>|\*\*/g, "").replace(/[^\p{L}\d]/gu, "");
export function richBodyMulti(text, items) {
  const paras = renderHtml(text).split(/\n\s*\n/).map((x) => x.trim()).filter(Boolean).map((x) => x.split("\n"));
  const at = [];   // 행사 i → 문단 번호
  let from = 1;
  for (let i = 0; i < items.length; i++) {
    const key = normT(items[i].title).slice(0, 6), num = new RegExp(`^\\s*${i + 1}[.)]\\s`);
    let k = -1;
    for (let j = from; j < paras.length && k < 0; j++) {
      const head = paras[j][0].replace(/<[^>]+>/g, "");
      if ((key.length >= 2 && normT(head).includes(key)) || num.test(head)) k = j;
    }
    if (k < 0) { at.length = 0; break; }
    at.push(k); from = k + 1;
  }
  if (at.length === items.length) {
    at.forEach((k, i) => {
      const L = paras[k]; let d = -1;
      for (let x = 1; x < L.length && d < 0; x++) if (MDATE_RE.test(L[x].replace(/<[^>]+>/g, ""))) d = x;
      if (d >= 0) L[d] += `⁣C${i + 1}⁣`;
      L.push(`⁣A${i + 1}⁣` + (d < 0 ? `⁣C${i + 1}⁣` : ""));
    });
    return paras.map((L) => `<p>${L.join("<br>")}</p>`).join("");
  }
  // 한 줄에 한 건씩 나열한 형식(체육 대회 목록 등): 그 줄 바로 아래에 버튼
  const pos = []; let pi = 0, li = 1;
  for (const it of items) {
    const key = normT(it.title).slice(0, 6); let hit = null;
    if (key.length >= 4) for (let a = pi; a < paras.length && !hit; a++) for (let b = a === pi ? li : 0; b < paras[a].length && !hit; b++)
      if (normT(paras[a][b].replace(/<[^>]+>/g, "")).includes(key)) hit = [a, b];
    if (!hit) { pos.length = 0; break; }
    pos.push(hit); [pi, li] = [hit[0], hit[1] + 1];
  }
  if (pos.length === items.length) {
    pos.forEach(([a, b], i) => { paras[a][b] += `<br>\u2063A${i + 1}\u2063\u2063C${i + 1}\u2063`; });
    return paras.map((L) => `<p>${L.join("<br>")}</p>`).join("");
  }
  return paras.map((L) => `<p>${L.join("<br>")}</p>`).join("")
    + items.map((it, i) => `<p><b>${hx(String(it.title || "").replace(/\*\*/g, ""))}</b><br>⁣A${i + 1}⁣⁣C${i + 1}⁣</p>`).join("");
}
export function richMulti(nid, items, body, st, owner) {
  st = String(st || "").padEnd(items.length, "0").slice(0, items.length);
  let h = body || richBodyMulti(items.map((it, i) => `**${i + 1}. ${it.title || ""}**\n${it.date || ""}`).join("\n\n"), items);
  items.forEach((it, i) => {
    const state = RICH_ST_R[st[i]] || "NONE";
    const cal = owner && state === "ACKNOWLEDGED" ? `  <tg-button type="url" url="${hx(gcalUrl(it))}">일정 추가</tg-button>` : "";
    h = h.split(`⁣C${i + 1}⁣`).join(cal).split(`⁣A${i + 1}⁣`).join(richAct(nid, i + 1, state, st));
  });
  return h;
}
export function richHtml(nid, itemNo, it, state, owner) {
  const S = "\u3000", cb = (t, d) => `<tg-button type="callback_data" data="${d}:${nid}:${itemNo}">${hx(t)}</tg-button>`;
  const title = String(it.title || "").replace(/\*\*/g, "");
  const cal = owner && state === "ACKNOWLEDGED" ? `  <tg-button type="url" url="${hx(gcalUrl(it))}">일정 추가</tg-button>` : "";
  const info = [hx(it.date || "") + cal, hx(it.location || "")].filter(Boolean).join("<br>");
  const act = state === "ACKNOWLEDGED" ? cb(" ✓ 좋아요" + S, "unack") + "  의견이 전달됐어요"
    : state === "MUTED" ? cb(" ✓ 싫어요" + S, "unmute") + "  의견이 전달됐어요"
    : cb(S + "좋아요" + S, "ack") + S + cb(S + "싫어요" + S, "mute");
  return `<p><b>${hx(title)}</b></p>` + (info ? `<p>${info}</p>` : "") + `<p>${act}</p>`;
}
function rebuildRow(nid, itemNo, newState, multi, calUrl) {
  const mk = (a) => { const [text, d] = label(a, itemNo, multi); return { text, callback_data: `${d}:${nid}:${itemNo}` }; };
  if (newState === "ACKNOWLEDGED") return calUrl ? [mk("unack"), calAddBtn(calUrl)] : [mk("unack")];
  if (newState === "MUTED") return [mk("unmute")];
  return [mk("ack"), mk("mute")];
}

// 이미 한 번 알린 행사를 다시 알리는 것은 받는 사람의 결정이 바뀌는 변화뿐(2026-11-28 중복 점검: 3주 19건이 2~3번,
// 그중 11건이 'LOGISTICS'·'UPDATED'로 다시 나감 — 확인을 안 누른 행사는 어떤 변경 표시든 다시 나가던 구조).
// LOGISTICS(셔틀·운영 정보)는 행사 3일 안일 때만, ADDITIONAL 은 7일에 한 번. UPDATED 등 나머지는 다시 알리지 않는다.
const RESEND_OK = new Set(["BOOKING_OPEN", "APPLICATION_OPEN", "ADDITIONAL", "REOPENED", "RESCHEDULED", "CANCELLED", "AMOUNT_CHANGED", "EXTENDED", "DISCHARGE_CHANGED"]);
function daysUntil(d) {
  const m = String(d || "").match(/(20\d\d)[-.\/](\d{1,2})[-.\/](\d{1,2})/);
  if (!m) return null;
  const t = Date.UTC(+m[1], +m[2] - 1, +m[3]) - 9 * 3600000; // KST 자정
  return (t - Date.now()) / 86400000;
}
export function decide(ev, item, textHash) {
  const change = item.change_type || "NEW";
  if (!ev) return [true, "new event"];
  if (ev.user_state === "MUTED") return [false, "event is MUTED"];
  if (ev.last_content_hash === textHash) return [false, "identical content already notified"];
  if (change === "NEW" && ev.last_notified) return [false, "already notified as NEW earlier"];
  if (ev.last_notified && change !== "NEW") {
    if (change === "LOGISTICS") {
      const du = daysUntil(item.date || ev.date);
      if (du === null || du > 3 || du < -1) return [false, "LOGISTICS only re-sent within 3 days of the event"];
    } else if (!RESEND_OK.has(change)) return [false, `'${change}' is not a decision change`];
    if (change === "ADDITIONAL" && (ev.history || []).some((h) => h.sent && h.change_type === "ADDITIONAL" && Date.now() - Date.parse(h.at) < 7 * 86400000))
      return [false, "ADDITIONAL already sent within 7 days"];
  }
  const sent = (ev.history || []).filter((h) => h.sent).map((h) => h.change_type);
  if (ONCE_PER_EVENT.has(change) && sent.includes(change)) return [false, `'${change}' already sent for this event`];
  if (!URGENT_CHANGES.has(change) && ev.last_notified) {
    const t = Date.parse(ev.last_notified);
    const gap = isNaN(t) ? 999 : (Date.now() - t) / 3600000;
    if (gap < MIN_GAP_HOURS) return [false, `same event notified ${gap.toFixed(1)}h ago`];
  }
  if (ev.user_state === "ACKNOWLEDGED") {
    if (IMPORTANT_CHANGES.has(change) && change !== "NEW") return [true, `acknowledged but important: ${change}`];
    return [false, `acknowledged; '${change}' not important`];
  }
  return [true, `change: ${change}`];
}
// ChatGPT-side topic names that should go to an existing bot (10/13: leisure topics → @leisuresu_bot)
const CAT_ALIAS = { leisure: "leisure", running: "leisure", running_5k_free: "leisure", running_general: "leisure", marathon: "leisure", cycling: "leisure", bike: "leisure" };
function gptToOutbox(q) {
  if (!q || !q.event_id || !q.text || !q.category) return null;
  if (!CATS.includes(q.category) && CAT_ALIAS[q.category]) q = { ...q, category: CAT_ALIAS[q.category] };
  if (q.expires_at && Date.now() > Number(q.expires_at)) return null;           // stale: drop
  let src = null;
  try { const ss = typeof q.sources === "string" ? q.sources : JSON.stringify(q.sources || []); const m = ss.match(/https?:\/\/[^'" ,\]]+/); src = m ? m[0] : null; } catch {}
  return { category: q.category, text: q.text, owner_only: q.recipient === "owner", origin_id: "gpt:" + (q.id || ""),
    items: [{ event_id: q.event_id, change_type: q.change || "NEW", title: q.title, source_url: src, raw_data: { via: "chatgpt-relay-v2" } }] };
}
// ---------------------------------------------------------------- 친구 봇 (2026-12-12 사용자 지시)
// 대전 사는 성인 친구 몇 명에게 '할인' 알림만 따로 보낸다(봇 TOKEN_FRIEND, 받는 사람 state/friend_recipients.json).
// 글은 새로 쓰지 않고 원문에서 '우리 가족:' 줄만 지운다. 카드·버튼·반응 기능은 붙이지 않는다.
// 고르기: outbox의 "friend": true/false 가 있으면 그대로(항공은 언제나 제외), 없으면(ChatGPT 발 등) 첫 줄로 판단.
const FRIEND_CATS = new Set(["sale", "leisure"]);
const FRIEND_DEAL_RE = /할인|반값|환급|페이백|캐시백|쿠폰|특가|세일|숙박비|여행비|여행\s*지원금|인센티브|수산대전|온누리|고향사랑|네이버페이|N페이|\d+\s*%/;
const FRIEND_KID_RE = /어린이|초등|유아|키즈|아동|청소년|자녀|아이|다자녀|신혼|임산부|가족\s*캠프|캠프|도서관|교실|방학/;
const FRIEND_FLIGHT_RE = /항공|에어|airline|flight/i;
const FRIEND_FAMILY_LINE_RE = /^[^\p{L}\p{N}\[]*(우리\s*가족|우리\s*아이|가족\s*5인|5인\s*가족)/u; // "우리 가족:", "**우리 가족:**", "👨‍👩‍👧‍👦 우리 가족  …"(ChatGPT·옛 서식)
const FRIEND_LEAK_RE = /우리\s*가족|우리\s*아이|다섯\s*명|가족\s*5명|5명\s*가족|아이\s*셋|세\s*아이|첫째|둘째|셋째|막내|7·8·10|8·9·11/;
export function friendPick(data, category) {
  if (!data || data.owner_only || !FRIEND_CATS.has(category)) return false;
  const items = data.items || [];
  // 첫 줄 + 앞 세 줄 안의 📌 줄: ChatGPT·옛 서식은 첫 줄이 "🚨 선착순/예산소진 · …"이고 제목(📌 …)이 둘째 줄이다
  const ls = String(data.text || "").trim().split("\n").filter((l) => l.trim()).slice(0, 3);
  const head = [ls[0] || ""].concat(ls.slice(1).filter((l) => /^\s*📌/u.test(l))).join(" ");
  if (items.some((it) => /^sale:(flight|aircanada):/.test(it.event_id || "")) || FRIEND_FLIGHT_RE.test(head)) return false;
  if (data.friend === true) return true;
  if (data.friend === false) return false;
  return FRIEND_DEAL_RE.test(head) && !FRIEND_KID_RE.test(head);
}
export function friendText(text) {
  return String(text || "").split("\n").filter((l) => !FRIEND_FAMILY_LINE_RE.test(l)).join("\n").replace(/\n{3,}/g, "\n\n").trim();
}
export function friendLeak(text) { const m = String(text || "").match(FRIEND_LEAK_RE); return m ? m[0] : null; }

function recipientWants(ev, item, chatId) {
  if (!ev) return true;
  const st = (ev.recipient_states || {})[String(chatId)] || "NONE";
  const change = item.change_type || "NEW";
  if (st === "MUTED") return false;
  if (st === "ACKNOWLEDGED") return IMPORTANT_CHANGES.has(change) && change !== "NEW";
  return true;
}

// ---------------------------------------------------------------- reactions (ported from poll.py)
const ACK_WORDS = new Set(["확인", "ok", "OK", "ㅇㅇ", "✅", "👍", "좋아요", "좋아"]);
const MUTE_WORDS = new Set(["ㄴㄴ", "관심없음", "무시", "🚫", "👎", "싫어요", "싫어"]);

function findNotif(notifs, { nid, messageId, category } = {}) {
  if (nid) return notifs.find((n) => n.notification_id === nid) || null;
  if (messageId != null) return notifs.find((n) => n.message_id === messageId && n.category === category) || null;
  for (let i = notifs.length - 1; i >= 0; i--) { const n = notifs[i]; if (n.category === category && n.ok && !n.retracted) return n; }
  return null;
}
function applyState(events, notif, itemNo, newState, via) {
  const ids = notif.event_ids || [];
  if (newState == null) return "이미 처리된 항목입니다.";
  if (itemNo < 1 || itemNo > ids.length) return `항목 번호 ${itemNo}는 이 메시지에 없습니다 (1~${ids.length}).`;
  const eid = ids[itemNo - 1]; const ev = events[eid];
  if (!ev) return `이벤트 기록을 찾지 못했습니다: ${eid}`;
  const prev = ev.user_state || "NONE";
  ev.user_state = newState; ev.user_state_changed_at = nowIso();
  (ev.history = ev.history || []).push({ at: nowIso(), notification_id: notif.notification_id, item_no: itemNo,
    user_state: newState, previous: prev, via });
  const title = ev.title || eid;
  if (newState === "ACKNOWLEDGED") return `좋아요: ${title}\n같은 내용은 다시 알리지 않고, 접수 시작·취소·일정 변경 같은 중요한 변화만 알립니다.`;
  if (newState === "MUTED") return `싫어요: ${title}\n이 행사 알림을 더 이상 받지 않습니다. 비슷한 행사 알림은 그대로입니다. 되돌리려면 /unmute`;
  return `↩️ 차단 해제: ${title}`;
}
function statesFor(events, notif) {
  const o = {}; (notif.event_ids || []).forEach((eid, i) => { o[String(i + 1)] = (events[eid] || {}).user_state || "NONE"; }); return o;
}
function summary(events, cat, state) {
  const rows = Object.keys(events).sort().filter((k) => events[k].category === cat && events[k].user_state === state)
    .map((k) => `• ${events[k].title || k} (${events[k].date || "날짜 미확인"})`);
  return `${state === "MUTED" ? "싫어요" : "좋아요"} 누른 항목 ${rows.length}건\n` + (rows.length ? rows.join("\n") : "(없음)");
}

// ---- 👍👎 모음 → 리포트 (2026-12-14 사용자) ----
// 누를 때마다 state/feedback.json pending 에 쌓고, 상황에 따라(아래 fbMerge 설명) 지원금 봇으로 소유자에게 모음 리포트.
// 12-16 사용자 "내용을 모아서 나한테 보고하라고. 그러면 내가 어떤 거는 줄이라고 시킬 테니까" → 싫어요 이유를 짐작해 알아서 빼지 않는다.
// 보고에는 제목·날짜·장소를 모아 보여 주고, 줄일 종류는 사용자가 정한다(공통절차 2장). 버튼 시험용 항목(event_id에 test)은 모으지 않는다.
const FB_CAT = { show: "공연", sale: "혜택", military: "군체험", fireworks: "불꽃", dam: "댐", invest: "재테크", leisure: "레저" };
function fbNote(ctx, ev, eid, state, who) {
  if (!ev || /test/i.test(String(eid))) return;
  (ctx.fb = ctx.fb || []).push({ at: nowIso(), event_id: eid, category: ev.category, title: ev.title || eid, date: ev.date || "", location: ev.location || "",
    vote: state === "ACKNOWLEDGED" ? "up" : state === "MUTED" ? "down" : "undo", who });
}
// 12-15 사용자 "모아서 한 달에 한 번씩" → 이어서 "딱 한 달로 정하기보다 오는 거 상황 봐 가면서, 한 달에 한 번도 안 온다 싶으면 한 번 눌렀을 때 오게".
// 보내는 때(상황 따라):
//  ① 드물 때: 최근 30일 누른 게 2개 이하이면(한 달 모아도 거의 빈 보고) 누를 때마다 바로 보냄.
//  ② 보통: 매달 첫 실행(1~3일)에 지난달까지 누른 것. 단 3개 미만이면 다음 달로 넘김(60일 넘게 묵으면 그냥 보냄).
//  ③ 많을 때: 아직 안 보낸 게 20개가 되면 한 달을 안 기다리고 바로 보냄(목록이 너무 길어지지 않게).
const kstMonth = (ms) => new Date(ms + 9 * 3600 * 1000).toISOString().slice(0, 7);
const FB_FEW = 2, FB_MIN = 3, FB_MANY = 20, DAY = 86400000;
export function fbMerge(fb, notes, nowMs = Date.now()) {
  fb = fb && typeof fb === "object" ? fb : {}; fb.pending = fb.pending || []; fb.reported = fb.reported || [];
  fb.pending = fb.pending.filter((x) => !/test/i.test(String(x.event_id)));   // 버튼 시험 항목은 보고에 넣지 않음
  const cur = kstMonth(nowMs);
  if (!fb.report_month) fb.report_month = cur;
  let pressed = false;
  for (const n of notes || []) {
    if (/test/i.test(String(n.event_id))) continue;
    fb.pending = fb.pending.filter((x) => !(x.event_id === n.event_id && x.who === n.who));   // 같은 사람이 다시 누르면 마지막 것만
    if (n.vote !== "undo") { fb.pending.push(n); pressed = true; }
  }
  const t = (x) => Date.parse(x.at) || nowMs;
  const recent = fb.pending.concat(fb.reported).filter((x) => nowMs - t(x) < 30 * DAY).length;
  let pick = null, why = "";
  if (pressed && recent <= FB_FEW) { pick = fb.pending.slice(); why = "few"; }
  else if (fb.pending.length >= FB_MANY) { pick = fb.pending.slice(); why = "many"; }
  else if (fb.report_month < cur) {
    fb.report_month = cur;
    const old = fb.pending.filter((x) => kstMonth(t(x)) < cur);
    if (old.length >= FB_MIN || old.some((x) => nowMs - t(x) > 60 * DAY)) { pick = old; why = "month"; }
  }
  if (!pick || !pick.length) return { fb, report: null };
  // 12-16 GPT 자문 1안: 받는 사람·누른 사람·바뀌는 범위·더 줄이는 곳을 글에 밝힌다. 짧은 행사명 — 누른 사람, 분류·연도·시각 생략.
  const OWNER = "진혁";
  const who = (x) => (x.who === "owner" ? OWNER : String(x.who).split(/\s+/)[0]);
  const short = (x) => String(x.title).replace(/\*\*/g, "").replace(/^\s*[\[［(<〈][^\]］)>〉]*[\]］)>〉]\s*/, "").replace(/\b20\d\d\s*/g, "")
    .replace(/\s*[(（][^)）]*[)）]\s*$/, "").replace(/\s*(티켓\s*오픈|일정 및 예매).*$/, "").trim().slice(0, 30);
  const line = (x) => `${short(x)} — ${who(x)}`;
  const ups = pick.filter((x) => x.vote === "up"), downs = pick.filter((x) => x.vote === "down");
  const months = [...new Set(pick.map((x) => kstMonth(t(x))))].sort().map((m) => +m.slice(5) + "월").join("·");
  const toWhom = `이 보고는 ${OWNER} 님만 받습니다.`;
  const downWho = [...new Set(downs.map(who))];
  const howTo = downs.length ? "\n\n" + (downWho.length === 1 ? `${downWho[0]} 님만 ${downs.length === 1 ? "이 행사" : "이 행사들"} 알림을 더 이상 받지 않습니다.` : "싫어요를 누른 분만 그 행사 알림을 더 이상 받지 않습니다.")
    + `\n비슷한 행사 알림은 그대로입니다.\n\n더 줄이려면 Claude 대화창에\n“${short(downs[0]).split(/\s+/).slice(-1)[0]} 같은 알림 줄여”라고 입력하세요.\n이 봇에 답장해도 반영되지 않습니다.` : "";
  const report = why === "few"
    ? `${pick.map((x) => `${x.vote === "up" ? "좋아요" : "싫어요"} · ${line(x)}`).join("\n")}\n${toWhom}${howTo}`
    : `${months} 좋아요·싫어요 ${pick.length}건\n${toWhom}` + (downs.length ? `\n\n싫어요 ${downs.length}건\n${downs.map(line).join("\n")}` : "")
      + (ups.length ? `\n\n좋아요 ${ups.length}건\n${ups.map(line).join("\n")}` : "") + howTo;
  fb.reported = fb.reported.concat(pick.map((x) => ({ ...x, reported_at: nowIso() }))).slice(-500);
  fb.pending = fb.pending.filter((x) => !pick.includes(x)); fb.last_report_at = nowIso(); fb.last_report_why = why;
  return { fb, report };
}

/** Applies one reaction record. Returns {reply?: {cat,text,reply_to}, files?: {path: content}}. */
function applyReaction(env, rec, ctx) {
  const { events, notifs, recipients, joins } = ctx;
  const cat = rec.category;
  if (!CATS.includes(cat)) return {};
  if (rec.kind === "join") {
    if (!joins.some((j) => j.from_id === rec.from_id && j.category === cat)) {
      joins.push({ category: cat, from_id: rec.from_id, username: rec.username, name: rec.name, at: rec.at });
      ctx.joinsChanged = true;
    }
    return {};
  }
  if (!isOwner(env, rec.from_id)) {
    const extra = (recipients[cat] || []).some((r) => String(r.chat_id) === String(rec.from_id));
    if (extra && rec.kind === "callback") {
      const n = findNotif(notifs, { nid: rec.notification_id });
      if (n) {
        const ids = n.event_ids || []; const i = parseInt(rec.item_no || 1, 10);
        if (i >= 1 && i <= ids.length && events[ids[i - 1]]) {
          const ev = events[ids[i - 1]];
          (ev.recipient_states = ev.recipient_states || {})[String(rec.from_id)] = rec.user_state || "NONE";
          (ev.history = ev.history || []).push({ at: nowIso(), recipient: rec.from_id, user_state: rec.user_state, via: "button" });
          const who = ((recipients[cat] || []).find((r) => String(r.chat_id) === String(rec.from_id)) || {}).name || String(rec.from_id);
          fbNote(ctx, ev, ids[i - 1], rec.user_state, who);
        }
      }
    }
    return {};
  }
  if (rec.kind === "callback") {
    const n = findNotif(notifs, { nid: rec.notification_id });
    if (n) {
      const i = parseInt(rec.item_no || 1, 10);
      applyState(events, n, i, rec.user_state, "button"); n.markup_synced = statesFor(events, n);
      const eid = (n.event_ids || [])[i - 1]; fbNote(ctx, events[eid], eid, rec.user_state, "owner");
    }
    return {};
  }
  if (rec.kind !== "message") return {};
  const text = (rec.text || "").trim();
  const reply = (t) => ({ reply: { cat, text: t, reply_to: rec.message_id } });
  if (text.startsWith("/status")) {
    const c = Object.values(events).filter((e) => e.category === cat);
    const sent = notifs.filter((n) => n.category === cat && n.ok).length;
    return reply(`${BOT_LABEL[cat]} 봇 상태\n이벤트 ${c.length}건 / 발송 ${sent}건\n좋아요 ${c.filter((e) => e.user_state === "ACKNOWLEDGED").length}건, 싫어요 ${c.filter((e) => e.user_state === "MUTED").length}건`);
  }
  if (text.startsWith("/muted")) return reply(summary(events, cat, "MUTED"));
  if (text.startsWith("/acknowledged")) return reply(summary(events, cat, "ACKNOWLEDGED"));
  const m = text.match(/^(\/unmute|\S+)\s*(\d+)?$/);
  if (!m) {
    if (text.length >= 40) { // pasted ChatGPT alert -> comparison inbox for JOB11
      const stamp = nowIso().replace(/[:+]/g, "").replace("+", "_");
      return { files: { [`state/gpt_inbox/${stamp}_${cat}_${rec.message_id}.json`]: dumpJson({ at: nowIso(), category: cat, text, source: "telegram" }) },
        reply: { cat, text: "ChatGPT 알림 비교함에 넣었습니다. 대조 작업이 이 시스템의 발송 기록과 비교해 결과를 지원금 봇으로 보고합니다.", reply_to: rec.message_id } };
    }
    return {};
  }
  const word = m[1]; const num = parseInt(m[2] || "1", 10);
  let newState;
  if (word === "/unmute") newState = "NONE"; else if (ACK_WORDS.has(word)) newState = "ACKNOWLEDGED"; else if (MUTE_WORDS.has(word)) newState = "MUTED"; else return {};
  const n = rec.reply_to_message_id ? findNotif(notifs, { messageId: rec.reply_to_message_id, category: cat }) : findNotif(notifs, { category: cat });
  if (!n) return reply("처리할 알림을 찾지 못했습니다. 알림 메시지에 답장으로 보내주세요.");
  const msg = applyState(events, n, num, newState, "text");
  const eid = (n.event_ids || [])[num - 1]; fbNote(ctx, events[eid], eid, newState, "owner");
  ctx.redraw.push(n);
  return reply(msg);
}

// ---------------------------------------------------------------- the 5-minute sender run
async function run(env) {
  SUB = 0;
  const repo = new Repo(env);
  const status = { build: BUILD, at: nowIso() };
  let head = await repo.head();
  const [outboxOnly, reactions, gptQueue] = await Promise.all([repo.list("outbox", head), repo.list("state/reactions", head),
    repo.list("relay-v2/queue", head)]);
  // ChatGPT-side alerts (the user's other assistant writes reviewed alerts to relay-v2/queue). They go through the
  // same duplicate rules as our own outbox, so an event both systems found is sent once.
  // held items (24h same-event gap) are renamed outbox/hold-<releaseMs>-<oid>.json and wait here unread until due
  const due = (f) => { const m = f.name.match(/^hold-(\d+)-/); return !m || Number(m[1]) <= Date.now(); };
  const outbox = outboxOnly.filter(due).map((f) => ({ ...f, kind: "outbox" })).concat(gptQueue.map((f) => ({ ...f, kind: "gpt" })));
  const paused = env.SENDER_PAUSED === "1";
  if (!reactions.length && (paused || !outbox.length)) return { ...status, idle: true, paused };

  // ---- phase 1: read state, apply reactions, decide, claim (one commit) ----
  const [events, notifs, recipients, counter, sending, joins] = await Promise.all([
    repo.read("state/events.json", head, {}), repo.read("state/notifications.json", head, []),
    repo.read("state/recipients.json", head, {}), repo.read("state/counter.json", head, { seq: 0 }),
    repo.read("state/sending.json", head, {}), repo.read("state/join_requests.json", head, [])]);
  const ctx = { events, notifs, recipients, joins, joinsChanged: false, redraw: [] };
  const files = {}; const replies = [];
  // budget: 9 reads so far; reserve 4 (claim) + 16 (two result-commit attempts) + 2 per outbox send
  for (const f of reactions.slice(0, 5)) {
    if (SUB > 18) break;
    try {
      const rec = await repo.read(f.path, head, null);
      if (rec) { const out = applyReaction(env, rec, ctx); if (out.files) Object.assign(files, out.files); if (out.reply) replies.push(out.reply); }
    } catch (e) { status.reaction_error = String(e).slice(0, 120); }
    files[f.path] = null;
  }
  let fbReport = null;
  const kstDay = +new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(8, 10);
  if ((ctx.fb && ctx.fb.length) || kstDay <= 3) {   // 월초엔 누른 게 없어도 읽어서 한 달 모음을 보낼 때인지 본다
    try {
      const fb0 = await repo.read("state/feedback.json", head, {}); const before = JSON.stringify(fb0);
      const m = fbMerge(fb0, ctx.fb || []);
      if (JSON.stringify(m.fb) !== before) files["state/feedback.json"] = dumpJson(m.fb);
      fbReport = m.report;
    } catch (e) { status.feedback_error = String(e).slice(0, 120); }
  }

  const sentIds = new Set(notifs.map((n) => n.outbox_id));
  const plan = [];
  const plannedEvents = new Set();
  let skips = null;
  let suppressedLog = null;
  for (const f of (paused ? [] : outbox.slice(0, 4))) {
    if (SUB + 1 + 2 * (plan.length + 1) + replies.length + ctx.redraw.length + 20 > SUB_LIMIT) break;
    const oid = (f.kind === "gpt" ? "gpt-" : "") + f.name.replace(/\.json$/, "").replace(/^hold-\d+-/, "");
    let data;
    try { data = await repo.read(f.path, head, null); } catch { continue; } // read failed: keep file for next run
    files[f.path] = null;
    if (f.kind === "gpt" && data) data = gptToOutbox(data);
    if (!data || typeof data !== "object") continue;
    if (sentIds.has(oid)) continue;                        // restart protection
    if (sending[oid] && !sending[oid].done) {               // claimed earlier, no record: never resend
      if (!skips) skips = await repo.read("state/claim_skips.json", head, []);
      skips.push({ outbox_id: oid, claimed_at: sending[oid].at || sending[oid], skipped_at: nowIso(), reported: false, data });
      files["state/claim_skips.json"] = dumpJson(skips.slice(-200));
      continue;
    }
    const category = data.category; const text = (data.text || "").trim(); const items = data.items || [];
    if (!CATS.includes(category) || !text || !items.length) continue;
    const textHash = await contentHash(text);
    const kept = [], dropped = [];
    items.forEach((it, i) => {
      if (!it.event_id) { dropped.push([i + 1, "missing event_id"]); return; }
      // 같은 실행 안에 같은 행사 파일이 둘이면 하나만(11-10 대전박물관·11-13 오월드 같은 시각 2통)
      if (plannedEvents.has(it.event_id)) { dropped.push([i + 1, "same event already planned in this run"]); return; }
      const [ok, why] = decide(events[it.event_id], it, textHash);
      (ok ? kept : dropped).push([i + 1, why]);
    });
    if (!kept.length) {
      // 10/12: never drop silently. A pure 24h-gap block is held and sent once the gap has passed;
      // anything else (muted, identical, already NEW...) is dropped but logged in state/suppressed.json.
      const gapOnly = dropped.every((d) => String(d[1]).startsWith("same event notified"));
      let release = 0;
      if (gapOnly) {
        for (const it of items) { const t = Date.parse((events[it.event_id] || {}).last_notified || ""); if (!isNaN(t)) release = Math.max(release, t + MIN_GAP_HOURS * 3600000); }
        if (release > Date.now()) files[`outbox/hold-${release}-${oid}.json`] = dumpJson(data);
      }
      if (!suppressedLog) suppressedLog = await repo.read("state/suppressed.json", head, []);
      suppressedLog.push({ at: nowIso(), outbox_id: oid, origin_id: data.origin_id || null, category,
        items: items.map((it) => ({ event_id: it.event_id, change_type: it.change_type || "NEW", title: it.title || null })),
        why: dropped.map((d) => d[1]), action: release > Date.now() ? "held_until " + new Date(release + 9 * 3600000).toISOString().slice(0, 16) + "+09:00" : "dropped",
        text: text.slice(0, 300) });
      files["state/suppressed.json"] = dumpJson(suppressedLog.slice(-300));
      (status.suppressed = status.suppressed || []).push({ oid, why: dropped.map((d) => d[1]) });
      continue;
    }
    counter.seq = (parseInt(counter.seq || 0, 10)) + 1;
    const nid = `n${String(counter.seq).padStart(5, "0")}`;
    sending[oid] = { at: nowIso(), nid, done: false };
    // 버튼용 작은 파일: 묶음 이름 + 👍 뒤 [📅 일정 추가] 링크를 만들 제목·날짜·장소·출처(12-14부터 한 건짜리도)
    files[`state/kb/${nid}.json`] = dumpJson({ titles: items.map((it) => it.title || ""), cal: items.length > 1 ? calKind(items) : null,
      items: items.map((it) => ({ title: it.title || "", date: it.date || "", location: it.location || "", source_url: it.source_url || "" })),
      rich: true, body: data.rich_demo ? "" : items.length === 1 ? richBody(text) : richBodyMulti(text, items) });
    plan.push({ oid, nid, data, category, text, items, textHash, kept: kept.map((k) => k[0]), dropped: dropped.map((d) => d[0]) });
    for (const k of kept) plannedEvents.add(items[k[0] - 1].event_id);
  }
  files["state/events.json"] = dumpJson(events);
  files["state/notifications.json"] = dumpJson(notifs);
  files["state/counter.json"] = dumpJson(counter);
  files["state/sending.json"] = dumpJson(sending);
  if (ctx.joinsChanged) files["state/join_requests.json"] = dumpJson(joins);
  const claimed = await repo.commit(head, `relay: claim ${plan.length} / reactions ${reactions.length} [skip ci]`, files);
  if (!claimed) return { ...status, retry: "main moved before claim; next run" };
  head = claimed;

  // ---- phase 2: Telegram (only after the claim is durable) ----
  if (fbReport) { const t = token(env, "sale"); if (t) { const r = await tg(t, "sendMessage", { chat_id: env.CHAT_ID, text: fbReport, disable_web_page_preview: true }); status.feedback_report = !!r.ok; } }
  for (const r of replies) {
    if (SUB + 2 * plan.length + 8 >= SUB_LIMIT) break;
    const tok = token(env, r.cat);
    if (tok) await tg(tok, "sendMessage", { chat_id: env.CHAT_ID, text: r.text, reply_to_message_id: r.reply_to });
  }
  for (const n of ctx.redraw) {
    if (SUB + 2 * plan.length + 8 >= SUB_LIMIT) break;
    if (!n.message_id || n.message_id === -1 || n.rich) continue;   // 글 안 버튼 알림은 글자 답장으로 다시 그리지 않음(누르면 바뀜)
    const st = statesFor(events, n); const rows = [];
    if (n.kb === 2) {
      let mask = 0, like = 0; for (let i = 1; i <= (n.item_count || 1); i++) { if (st[String(i)] === "MUTED") mask += 2 ** (i - 1); if (st[String(i)] === "ACKNOWLEDGED") like += 2 ** (i - 1); }
      const cal = await calButton(env, env.ORIGIN || lastOrigin || "https://telegram-relay.jinhyuck77-b13.workers.dev", calKind(n.event_ids), n.chat_id);
      await tg(token(env, n.category), "editMessageReplyMarkup", { chat_id: n.chat_id, message_id: n.message_id, reply_markup: multiCollapsed(n.notification_id, n.item_count || 1, mask, cal, like) });
      continue;
    }
    for (let i = 1; i <= (n.item_count || 1); i++) rows.push(rebuildRow(n.notification_id, i, st[String(i)] || "NONE", (n.item_count || 1) > 1));
    await tg(token(env, n.category), "editMessageReplyMarkup", { chat_id: n.chat_id, message_id: n.message_id, reply_markup: { inline_keyboard: rows } });
  }
  const results = [];
  const kbOrigin = env.ORIGIN || lastOrigin || "https://telegram-relay.jinhyuck77-b13.workers.dev";
  for (const p of plan) {
    const tok = token(env, p.category);
    const multi = p.items.length > 1, kind = multi ? calKind(p.items) : null;
    const markupFor = async (cid) => multi ? multiCollapsed(p.nid, p.items.length, 0, await calButton(env, kbOrigin, kind, cid)) : buttonsMarkup(p.nid, 1);
    const payload = { text: renderHtml(p.text), parse_mode: "HTML", reply_markup: await markupFor(env.CHAT_ID), disable_web_page_preview: true };
    // 새벽 판정(03시 회차, 2026-12-10) 결과가 자는 동안 울리지 않게: 01~06시(KST)에는 소리 없이 보낸다(아침에 그대로 보임)
    const kstH = new Date(Date.now() + 9 * 3600 * 1000).getUTCHours();
    if (kstH >= 1 && kstH < 6) payload.disable_notification = true;
    const rec = { notification_id: p.nid, outbox_id: p.oid, category: p.category, bot: BOT_LABEL[p.category], chat_id: Number(env.CHAT_ID),
      event_ids: p.items.map((i) => i.event_id), item_count: p.items.length, dropped_items: p.dropped, content_hash: p.textHash,
      origin_id: p.data.origin_id || null, created_at: nowIso(), sent_at: null, message_id: null, ok: false, error: null, retracted: false, via: "worker" };
    if (multi) rec.kb = 2;
    let r;
    // 12-15 묶음도 글 안 버튼(행사별 상태 0…0으로 시작)
    const richFor = (owner) => multi ? richMulti(p.nid, p.items, richBodyMulti(p.text, p.items), "0".repeat(p.items.length), owner)
      : richFull(p.nid, 1, p.items[0], p.data.rich_demo ? "" : richBody(p.text), "NONE", owner);
    // 12-16 사용자 "여러 개 있는 건 좋아요·싫어요가 바로 보여 복잡하다, 밑에 네모 누르면 펼쳐지는 예전 방식으로":
    // 묶음(2건+)은 예전 네모 키보드([행사 고르기] → 행사별 좋아요·싫어요). 다시 글 안 버튼으로 하려면 RICH_MULTI=1
    if (tok && env.RICH_OFF !== "1" && (!multi || env.RICH_MULTI === "1")) {   // 12-15 글 안 회색 버튼. 실패하면 예전 방식으로 다시 보냄
      r = await tg(tok, "sendRichMessage", { chat_id: Number(env.CHAT_ID), rich_message: { html: richFor(true) } });
      if (r.ok) rec.rich = true; else { rec.rich_error = String(r.description || "").slice(0, 200); r = await tg(tok, "sendMessage", { chat_id: env.CHAT_ID, ...payload }); }
    } else r = tok ? await tg(tok, "sendMessage", { chat_id: env.CHAT_ID, ...payload }) : { ok: false, description: "no token" };
    // 서식(굵게·링크)이 텔레그램에서 거절되면(can't parse entities) 꾸밈 없이 원문 글자로 한 번 더 보낸다(2026-12-10)
    if (!r.ok && /parse entities|can't parse/i.test(String(r.description || "")) && SUB + 8 < SUB_LIMIT) {
      delete payload.parse_mode; payload.text = plainText(p.text); rec.format_fallback = true;
      r = await tg(tok, "sendMessage", { chat_id: env.CHAT_ID, ...payload });
    }
    if (r.ok) {
      rec.ok = true; rec.sent_at = nowIso(); rec.message_id = r.result.message_id;
      const extras = {};
      for (const x of (p.data.owner_only ? [] : (recipients[p.category] || []))) {
        if (!x.chat_id || SUB + 8 >= SUB_LIMIT) continue;
        if (!p.items.some((it) => recipientWants(events[it.event_id], it, x.chat_id))) { extras[String(x.chat_id)] = { ok: false, skipped: "recipient state" }; continue; }
        // 12-15 사용자 "마누라 쪽도 같이": 한 건짜리는 추가 구독자도 글 안 버튼(일정 추가 없음). 실패하면 예전 방식
        let rr = null;
        if (rec.rich) {
          rr = await tg(tok, "sendRichMessage", { chat_id: Number(x.chat_id), rich_message: { html: richFor(true) } });
          if (!rr.ok) rr = null;
        }
        if (!rr) rr = await tg(tok, "sendMessage", { chat_id: x.chat_id, ...payload, reply_markup: await markupFor(x.chat_id) });
        extras[String(x.chat_id)] = rr.ok ? { ok: true, message_id: rr.result.message_id, sent_at: nowIso() } : { ok: false, error: String(rr.description).slice(0, 200) };
      }
      if (Object.keys(extras).length) rec.extra_deliveries = extras;
    } else {
      rec.error = String(r.description).slice(0, 300);
    }
    results.push({ p, rec });
  }
  // 친구 봇: 기존 발송이 다 끝난 뒤에만, 성공한 것 중 고른 것만. 여기서 무슨 일이 나도 기존 기록·발송엔 영향 없음.
  try {
    const picks = env.TOKEN_FRIEND ? results.filter((x) => x.rec.ok && friendPick(x.p.data, x.p.category)) : [];
    const fr = picks.length && SUB + 12 < SUB_LIMIT ? await repo.read("state/friend_recipients.json", head, null) : null;
    const chats = (fr && !fr.off && Array.isArray(fr.chats)) ? fr.chats.filter((c) => c && c.chat_id) : [];   // off:true면 친구 봇(김노리) 발송 멈춤(12-16 사용자 "한동안 안 씀")
    for (const { p, rec } of (chats.length ? picks : [])) {
      const out = {};
      let body = friendText(p.text);
      const leak = friendLeak(body);
      if (leak && !fr.test) { rec.friend = { skipped: "leak: " + leak }; continue; }
      if (fr.test) body = `(친구판 시험${leak ? ` — 친구에겐 안 감: '${leak}' 남음` : ""})\n\n` + body;
      for (const c of chats) {
        if (SUB + 10 >= SUB_LIMIT) { out[String(c.chat_id)] = { ok: false, skipped: "budget" }; continue; }
        const pl = { chat_id: c.chat_id, text: renderHtml(body), parse_mode: "HTML", disable_web_page_preview: true };
        const kstH = new Date(Date.now() + 9 * 3600 * 1000).getUTCHours();
        if (kstH >= 1 && kstH < 6) pl.disable_notification = true;
        let rr = await tg(env.TOKEN_FRIEND, "sendMessage", pl);
        if (!rr.ok && /parse entities|can't parse/i.test(String(rr.description || "")) && SUB + 10 < SUB_LIMIT) {
          delete pl.parse_mode; pl.text = plainText(body); rr = await tg(env.TOKEN_FRIEND, "sendMessage", pl);
        }
        out[String(c.chat_id)] = rr.ok ? { ok: true, message_id: rr.result.message_id, sent_at: nowIso() } : { ok: false, error: String(rr.description).slice(0, 200) };
      }
      rec.friend = { test: !!fr.test, leak: leak || null, deliveries: out };
    }
  } catch (e) { status.friend_error = String(e).slice(0, 120); }
  if (!results.length) return { ...status, reactions: reactions.length, replies: replies.length };

  // ---- phase 3: record results (re-read fresh state; retry if main moves) ----
  for (let attempt = 0; attempt < 2; attempt++) {
    head = await repo.head();
    const [ev2, nf2, sd2] = await Promise.all([repo.read("state/events.json", head, {}), repo.read("state/notifications.json", head, []),
      repo.read("state/sending.json", head, {})]);
    const failedOutbox = {};
    for (const { p, rec } of results) {
      nf2.push(rec);
      if (!rec.ok) { delete sd2[p.oid]; failedOutbox[`outbox/${p.oid}.json`] = dumpJson(p.data); continue; } // definite failure: allow retry
      sd2[p.oid] = { ...(sd2[p.oid] || {}), done: true, sent_at: rec.sent_at };
      const ts = nowIso(); const keptSet = new Set(p.kept);
      p.items.forEach((it, idx0) => {
        const idx = idx0 + 1; const eid = it.event_id; if (!eid) return;
        const ev = ev2[eid] = ev2[eid] || { event_id: eid, category: p.category, first_seen: ts, user_state: "NONE", status: "NEW", history: [] };
        for (const k of ["title", "date", "location", "source_url", "raw_data"]) if (it[k] != null) ev[k] = it[k];
        ev.last_seen = ts; ev.status = it.change_type || ev.status || "NEW";
        if (keptSet.has(idx)) { ev.last_notified = ts; ev.last_content_hash = p.textHash; ev.last_notification_id = p.nid; }
        (ev.history = ev.history || []).push({ at: ts, notification_id: p.nid, item_no: idx, change_type: it.change_type || "NEW", sent: keptSet.has(idx) });
      });
    }
    // keep sending.json small: drop entries older than 3 days
    const cut = Date.now() - 3 * 86400000;
    for (const [k, v] of Object.entries(sd2)) { const t = Date.parse((v && v.at) || v); if (!isNaN(t) && t < cut) delete sd2[k]; }
    const ok = await repo.commit(head, `relay send ${results.filter((r) => r.rec.ok).length} ok / ${results.filter((r) => !r.rec.ok).length} failed [skip ci]`, {
      "state/events.json": dumpJson(ev2), "state/notifications.json": dumpJson(nf2), "state/sending.json": dumpJson(sd2), ...failedOutbox });
    if (ok) return { ...status, sent: results.filter((r) => r.rec.ok).map((r) => r.p.oid), failed: results.filter((r) => !r.rec.ok).map((r) => r.p.oid) };
  }
  return { ...status, error: "sent but could not record results; claim left in sending.json (no resend)" };
}

// ---------------------------------------------------------------- webhook handlers (instant)
async function saveReaction(env, rec) {
  const path = `state/reactions/${rec.at.replace(/[:+]/g, "-")}_${rec.update_id}.json`;
  const r = await fetch(`https://api.github.com/repos/${env.GH_REPO}/contents/${path}`, {
    method: "PUT",
    headers: { authorization: `Bearer ${env.GH_TOKEN}`, accept: "application/vnd.github+json", "user-agent": "telegram-relay-worker", "content-type": "application/json" },
    body: JSON.stringify({ message: `reaction: ${rec.kind} [skip ci]`, content: b64encode(JSON.stringify(rec, null, 2)) }),
  });
  return r.ok ? true : { ok: false, status: r.status };
}
async function isExtraFor(env, cat, id) {
  try {
    const r = await fetch(`https://api.github.com/repos/${env.GH_REPO}/contents/state/recipients.json`, {
      headers: { authorization: `Bearer ${env.GH_TOKEN}`, accept: "application/vnd.github.raw+json", "user-agent": "telegram-relay-worker" } });
    if (!r.ok) return false;
    const rec = await r.json();
    return (rec[cat] || []).some((x) => String(x.chat_id) === String(id));
  } catch { return false; }
}
async function handleCallback(env, cat, cq) {
  const tok = token(env, cat); const from = cq.from && cq.from.id;
  if (!isOwner(env, from) && !(await isExtraFor(env, cat, from))) { await tg(tok, "answerCallbackQuery", { callback_query_id: cq.id, text: "권한이 없습니다." }); return; }
  const parts = (cq.data || "").split(":");
  if (parts.length !== 3) { await tg(tok, "answerCallbackQuery", { callback_query_id: cq.id }); return; }
  let [action, nid, itemStr] = parts; const itemNo = parseInt(itemStr, 10);
  const msg0 = cq.message || {}; const kb0 = ((msg0.reply_markup || {}).inline_keyboard || []).map((r) => r.slice());
  const owner = true;   // 12-16 사용자 "ㄱ": 일정 추가를 아내 등 추가 구독자에게도(누른 사람 자기 구글 달력에 저장, 소유자 달력과 무관). 이 값은 일정 추가에만 씀
  if (action === "open" || action === "close") {
    let mk;
    if (action === "open") {
      const [cnt, mask, like] = itemStr.split("-").map((x) => parseInt(x, 10) || 0);
      mk = multiExpanded(nid, cnt, mask, await kbInfo(env, nid), kbCal(kb0), like, owner);
    } else mk = multiCollapsed(nid, kbCount(kb0), kbMask(kb0), kbCal(kb0), kbLike(kb0));
    await tg(tok, "answerCallbackQuery", { callback_query_id: cq.id });
    if (msg0.message_id) await tg(tok, "editMessageReplyMarkup", { chat_id: msg0.chat.id, message_id: msg0.message_id, reply_markup: mk });
    return;
  }
  if (action === "noop") {
    const btn = (((cq.message || {}).reply_markup || {}).inline_keyboard || []).flat().find((b) => b.callback_data === cq.data);
    action = /관심없음|싫어요/.test((btn && btn.text) || "") ? "unmute" : "unack";
  }
  const newState = { ack: "ACKNOWLEDGED", mute: "MUTED", unack: "NONE", unmute: "NONE" }[action];
  if (!newState) { await tg(tok, "answerCallbackQuery", { callback_query_id: cq.id }); return; }
  // 12-14 사용자 "누르면 뭐가 나옵니다 식 설명 별로" → 누른 자리만 조용히 바뀌고 위에 뜨는 글은 없음
  await tg(tok, "answerCallbackQuery", { callback_query_id: cq.id });
  const msg = cq.message || {};
  const kb = ((msg.reply_markup || {}).inline_keyboard || []).map((r) => r.slice());
  if (msg.rich_message || !kb.length) {   // 글 안 버튼(Rich Message): 같은 메시지를 새 모양으로 고친다
    const info = await kbInfo(env, nid); const its = info.items || []; const it = its[itemNo - 1];
    if (it && msg.message_id && its.length > 1) {   // 묶음: 버튼 데이터에 실린 행사별 상태에서 누른 행사만 바꿔 전체를 다시 그림
      const st = (String(itemStr).split("-")[1] || "").padEnd(its.length, "0").slice(0, its.length).split("");
      st[itemNo - 1] = RICH_ST[newState];
      await tg(tok, "editMessageText", { chat_id: msg.chat.id, message_id: msg.message_id, rich_message: { html: richMulti(nid, its, info.body || "", st.join(""), owner) } });
    } else if (it && msg.message_id) await tg(tok, "editMessageText", { chat_id: msg.chat.id, message_id: msg.message_id, rich_message: { html: richFull(nid, itemNo, it, info.body || "", newState, owner) } });
    const ok2 = await saveReaction(env, { kind: "callback", category: cat, action, user_state: newState, notification_id: nid, item_no: itemNo,
      message_id: msg.message_id || null, update_id: cq._update_id, from_id: from, at: nowIso() });
    if (ok2 !== true) await tg(tok, "sendMessage", { chat_id: msg.chat.id, text: `저장하지 못했습니다. 다시 눌러 주세요. (GitHub ${ok2.status})` });
    return;
  }
  const multi = kb.length > 1;
  // 👍(소유자만): 발송 때 적어 둔 kb 파일의 제목·날짜로 구글 캘린더 새 일정 링크. 12-14 전 알림은 파일에 날짜가 없어 메시지 글에서 뽑는다.
  let calUrl = null;
  if (owner && newState === "ACKNOWLEDGED") {
    const info = await kbInfo(env, nid); const it = (info.items || [])[itemNo - 1];
    if (it) calUrl = gcalUrl(it);
    else if (!isMultiKb(kb)) {
      const txt = String(msg.text || ""); const lines = txt.split("\n").map((x) => x.trim()).filter(Boolean);
      const dm = txt.match(/\d{4}-\d{1,2}-\d{1,2}[^\n]{0,40}/);
      calUrl = gcalUrl({ title: (lines.find((x) => !/^[^\p{L}\d]*$/u.test(x)) || "일정").replace(/^[^\p{L}\d]+/u, ""), date: dm ? dm[0] : "" });
    }
  }
  let rowIdx = kb.findIndex((row) => row.some((b) => (b.callback_data || "").endsWith(`:${nid}:${itemNo}`)));
  if (rowIdx < 0) rowIdx = Math.min(itemNo - 1, kb.length - 1);
  if (rowIdx >= 0 && isMultiKb(kb)) {
    const old = (kb[rowIdx][0] || {}).text || ""; const ti = old.indexOf(" · ");
    kb[rowIdx] = multiItemRow(nid, itemNo, newState, ti >= 0 ? old.slice(ti + 3) : "", calUrl);
  } else if (rowIdx >= 0) kb[rowIdx] = rebuildRow(nid, itemNo, newState, multi, calUrl);
  if (msg.message_id) await tg(tok, "editMessageReplyMarkup", { chat_id: msg.chat.id, message_id: msg.message_id, reply_markup: { inline_keyboard: kb } });
  const ok = await saveReaction(env, { kind: "callback", category: cat, action, user_state: newState, notification_id: nid, item_no: itemNo,
    message_id: msg.message_id || null, update_id: cq._update_id, from_id: from, at: nowIso() });
  if (ok !== true) await tg(tok, "sendMessage", { chat_id: msg.chat.id, text: `⚠️ 버튼은 눌렸지만 저장에 실패했습니다 (GitHub ${ok.status}). 잠시 후 한 번 더 눌러주세요.` });
}
async function handleMessage(env, cat, m) {
  const tok = token(env, cat); const from = m.from && m.from.id; const chat = m.chat && m.chat.id;
  const text = (m.text || "").trim(); if (!text) return;
  if (await cardPerfCommand(env, tok, cat, chat, from, text)) return;
  if (!isOwner(env, from)) {
    if (await isExtraFor(env, cat, from)) {
      if (await sportsCommand(env, tok, chat, from, text)) return;
      if (text.startsWith("/start") || text.startsWith("/help")) await tg(tok, "sendMessage", { chat_id: chat, text: "이 봇의 알림을 받고 있습니다. 알림의 [좋아요] [싫어요] 버튼을 누르면 본인 기준으로 반영됩니다(다시 누르면 취소). 싫어요를 누른 행사는 후속 알림이 오지 않습니다. '운동'이나 '경기'를 보내면 대전 경기 달력, '지도'를 보내면 나들이 지도(빙어·체험) 개인 링크가 옵니다." });
      return;
    }
    await saveReaction(env, { kind: "join", category: cat, from_id: from, username: (m.from && m.from.username) || null,
      name: [(m.from && m.from.first_name) || "", (m.from && m.from.last_name) || ""].join(" ").trim(), update_id: m._update_id, at: nowIso() });
    await tg(tok, "sendMessage", { chat_id: chat, text: "이 봇은 소유자가 승인한 사람에게만 알림을 보냅니다. 요청이 접수되었으니 소유자 승인을 기다려 주세요." });
    return;
  }
  if (String(chat) !== String(env.CHAT_ID)) return;
  if (await sportsCommand(env, tok, chat, from, text)) return;
  if (text.startsWith("/start") || text.startsWith("/help")) {
    await tg(tok, "sendMessage", { chat_id: chat, text: "버튼 [좋아요] [싫어요]를 누르면 즉시 반영됩니다. 다시 누르면 취소됩니다. 싫어요를 누른 행사는 후속 알림이 오지 않고, 좋아요를 누르면 [일정 추가]가 생깁니다.\n텍스트 명령: 좋아요 / 싫어요 / 좋아요 2 / 싫어요 2 (알림에 답장하면 그 메시지 기준), /unmute [n], /status, /muted, /acknowledged, 운동·경기(경기 달력 링크), 지도(나들이 지도 링크), 강좌(정기 강좌 링크), 대회(예술 대회 링크)\n텍스트 명령은 5분 안에 처리되고 답장이 옵니다." });
    return;
  }
  const ok = await saveReaction(env, { kind: "message", category: cat, text, reply_to_message_id: m.reply_to_message ? m.reply_to_message.message_id : null,
    message_id: m.message_id, update_id: m._update_id, from_id: from, at: nowIso() });
  if (ok !== true) await tg(tok, "sendMessage", { chat_id: chat, reply_to_message_id: m.message_id, text: `⚠️ 저장에 실패했습니다 (GitHub ${ok.status}). 잠시 후 다시 보내주세요.` });
}

// ---------------------------------------------------------------- 카드 실적 (2026-12-08 사용자 지시)
// 모든 봇(12-08 변경, 처음엔 베네핏봇만)에서 "카드"·"카드 실적" 등을 보내면 맥북이 하루 3번 계산해 올린 state/card_perf.json 을 읽어 답한다.
// 답하는 사람은 소유자(CHAT_ID)와 그 파일의 allow(chat_id 목록, 맥북이 넣음: 아내)뿐(12-08 사용자: 본인 질문도 답). 다른 사람은 아무 반응 없이 평소 처리로 넘어간다.
export const CARD_PERF_RE = /^(\/card(@\w+)?|\/?카드(\s*실적)?|카드\s*실적(\s*확인)?|카드\s*한도|카드\s*실적\s*한도|실적\s*확인|실적)$/i;
// (2027-01-01 사용자) 카드 이름만 보내면 그 카드만. 이름만 쓴 말("현대")은 투자 봇 등에서 다른 뜻일 수 있어 베네핏봇에서만, 다른 봇은 "현대카드"처럼 쓸 때.
export function cardPerfOne(text, cat) {
  const t = text.toLowerCase().replace(/\s+/g, "").replace(/^\//, "");
  const m = t.match(/^(kb국민|kb|국민|신한|현대)(카드)?$/);
  if (!m || (!m[2] && cat !== "sale")) return null;
  return { "신한": "sh", "현대": "hd" }[m[1]] || "kb";
}
// (2027-01-01 사용자 "이번 달 금액이 눈에 안 띄어") 맥북이 굵은 글씨판(html)을 올렸으면 그것으로 답한다. 없으면 예전처럼 보통 글.
export function cardPerfView(data) {
  return data && data.html && data.html.text ? { data: { ...data, ...data.html }, opt: { parse_mode: "HTML" } } : { data, opt: {} };
}
export function cardPerfReply(data, from, now = Date.now(), owner = "", one = null) {
  if (!data || ![...(data.allow || []), owner].filter(Boolean).map(String).includes(String(from))) return null;
  const at = Date.parse(data.at || ""); const hrs = isFinite(at) ? (now - at) / 3600000 : 999;
  let t = (one && data.cards && data.cards[one]) || data.text || "아직 확인한 실적이 없습니다.";
  if (hrs > 14) t += `\n\n⚠️ 마지막 확인이 ${Math.round(hrs)}시간 전입니다. 카드사 로그인이 끊겼을 수 있어 진혁 씨가 다시 로그인해야 합니다.`;
  return t;
}
async function cardPerfCommand(env, tok, cat, chat, from, text) {
  const t = text.replace(/[\s?？!.~]+$/u, "");
  // (12-08 사용자) 아무 봇에서나 답. 단 "실적"·"실적 확인"만 쓴 말은 투자 봇 등에서 다른 뜻일 수 있어 베네핏봇에서만.
  const one = cardPerfOne(t, cat);
  if (!one && (!CARD_PERF_RE.test(t) || (cat !== "sale" && !/카드|card/i.test(t)))) return false;
  let data = null;
  try {
    const r = await fetch(`https://api.github.com/repos/${env.GH_REPO}/contents/state/card_perf.json`, {
      headers: { authorization: `Bearer ${env.GH_TOKEN}`, accept: "application/vnd.github.raw+json", "user-agent": "telegram-relay-worker" } });
    if (r.ok) data = await r.json();
  } catch {}
  const view = cardPerfView(data);
  const reply = cardPerfReply(view.data, from, Date.now(), env.CHAT_ID, one);
  if (reply === null) return false;
  await tg(tok, "sendMessage", { chat_id: chat, text: reply, ...view.opt });
  return true;
}

async function ensureWebhooks(env) {
  if (!env.HOOK_SECRET) return;
  const infos = {};
  let base = env.ORIGIN || lastOrigin || null;
  for (const cat of CATS) {
    const tok = token(env, cat); if (!tok) continue;
    try {
      const info = await tg(tok, "getWebhookInfo");
      infos[cat] = info.ok && info.result ? info.result.url || "" : "";
      const m = infos[cat].match(/^(https:\/\/[^/]+)\/hook\/[a-z]+$/);
      if (!base && m) base = m[1];
    } catch (e) { console.log("getWebhookInfo", cat); }
  }
  if (!base) return; // no known address yet; keep current webhooks untouched
  for (const cat of CATS) {
    const tok = token(env, cat); if (!tok) continue;
    const want = `${base}/hook/${cat}`;
    if (infos[cat] === want) continue;
    try { await tg(tok, "setWebhook", { url: want, secret_token: env.HOOK_SECRET, allowed_updates: ["message", "callback_query"], drop_pending_updates: false }); }
    catch (e) { console.log("setWebhook", cat); }
  }
}

// GitHub's own schedule for the public collector repo proved unreliable (nothing ran 16:00-21:00 on 10/7),
// so this Worker starts collection itself by committing a tick file; the workflows run on push of that path.
const COLLECTOR = "hyuckkk/alert-collector";
async function tickCollector(env, which) {
  const url = `https://api.github.com/repos/${COLLECTOR}/contents/ticks/${which}`;
  const h = { authorization: `Bearer ${env.GH_TOKEN}`, accept: "application/vnd.github+json", "user-agent": "telegram-relay-worker", "content-type": "application/json" };
  const cur = await fetch(url, { headers: h });
  const sha = cur.ok ? (await cur.json()).sha : undefined;
  const r = await fetch(url, { method: "PUT", headers: h, body: JSON.stringify({ message: `tick ${which}`, content: btoa(nowIso() + "\n"), sha }) });
  return { which, status: r.status };
}

// Claude Code routines can push only to their own session branch (claude/...). The sender reads main, so
// merge those branches into main here (10/11). On a merge conflict, copy the job's own files instead.
const WORKER_OWNED = new Set(["state/notifications.json", "state/sending.json", "state/events.json", "state/recipients.json", "state/counter.json"]);
async function mergeClaudeBranches(env) {
  const h = { authorization: `Bearer ${env.GH_TOKEN}`, accept: "application/vnd.github+json", "user-agent": "telegram-relay-worker", "content-type": "application/json" };
  const out = []; let calls = 0;
  const f = async (url, opt = {}) => { calls++; return fetch(url, { ...opt, headers: h }); };
  const MAX_AGE_MS = 72 * 3600 * 1000;
  for (const repo of [env.GH_REPO, COLLECTOR]) {
    const lr = await f(`https://api.github.com/repos/${repo}/branches?per_page=100`);
    if (!lr.ok) { out.push({ repo, list: lr.status }); continue; }
    const names = (await lr.json()).map((b) => b.name).filter((n) => n.startsWith("claude/"));
    for (const name of names) {
      if (calls > 40) break;
      const enc = name.split("/").map(encodeURIComponent).join("/");
      const del = () => f(`https://api.github.com/repos/${repo}/git/refs/heads/${enc}`, { method: "DELETE" });
      const mr = await f(`https://api.github.com/repos/${repo}/merges`, { method: "POST", body: JSON.stringify({ base: "main", head: name, commit_message: `merge ${name} [skip ci]` }) });
      if (mr.status === 201 || mr.status === 204) { await del(); out.push({ repo, name, res: mr.status }); continue; }
      if (mr.status !== 409) { out.push({ repo, name, res: mr.status }); continue; }
      const cr = await f(`https://api.github.com/repos/${repo}/compare/main...${enc}`);
      if (!cr.ok) { out.push({ repo, name, compare: cr.status }); continue; }
      const cmp = await cr.json();
      const last = cmp.commits && cmp.commits.length ? Date.parse(cmp.commits[cmp.commits.length - 1].commit.committer.date) : 0;
      const stale = !last || Date.now() - last > MAX_AGE_MS;
      let copied = 0, skipped = 0;
      if (!stale) {
        for (const x of (cmp.files || [])) {
          if (/^(outbox|state|relay-v2\/queue|runs)\//.test(x.filename)) { skipped++; continue; }
          if (x.status !== "added") { skipped++; continue; }
          if (calls > 44) break;
          const path = x.filename.split("/").map(encodeURIComponent).join("/");
          const cur = await f(`https://api.github.com/repos/${repo}/contents/${path}?ref=main`);
          if (cur.ok) { skipped++; continue; }
          const src = await f(`https://api.github.com/repos/${repo}/contents/${path}?ref=${encodeURIComponent(name)}`);
          if (!src.ok) continue;
          const content = (await src.json()).content.replace(/\n/g, "");
          const put = await f(`https://api.github.com/repos/${repo}/contents/${path}`, { method: "PUT", body: JSON.stringify({ message: `add from ${name}: ${x.filename} [skip ci]`, content }) });
          if (put.ok) copied++;
        }
        if (calls > 44) { out.push({ repo, name, res: "partial", copied }); continue; }
      }
      await del();
      out.push({ repo, name, res: stale ? "stale-deleted" : "conflict-added-only", copied, skipped });
    }
  }
  return { at: nowIso(), calls, out };
}
// ---------------------------------------------------------------- 경기 달력(/sports) — 2026-12-07
// 대전·계룡 경기장에서 열리는 홈경기·대회만. 자료는 맥북 ~/work/scripts/kr_sports.py 가 공식 출처에서 모아
// 이 공개 저장소 sports-feed/games.json 에 올린다. '멀다' 동네 목록은 sports-feed/far_areas.json 하나.
// 개인 링크(?k=)는 HOOK_SECRET 으로 만든 서명 번호라 따로 저장하지 않는다. 소유자·한국 봇 수신자(state/recipients.json)만 열리고,
// 수신자 목록에서 빠지면 그 사람 링크도 바로 막힌다. 사람·채팅 번호는 이 공개 코드와 자료에 넣지 않는다.
const SPORTS_FEED = "https://raw.githubusercontent.com/hyuckkk/alert-collector/main/sports-feed/";
const SP_NOINDEX = { "X-Robots-Tag": "noindex, nofollow, noarchive" };
const SP_LEVELS = new Set(["elementary", "middle", "high", "university", "minor", "pro", "event"]);
const SP_DATE = /^\d{4}-\d{2}-\d{2}$/;
const SP_MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const SP_MARTIAL = /태권도|유도|씨름|킥복싱|복싱|주짓수|MMA|로드FC|검도|레슬링|우슈|합기도|무에타이|가라테|특공무술|격투/i;
const spStr = (v, n = 200) => String(v ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, n);
const seoulToday = () => new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
function spMonthShift(m, by) { const [y, n] = m.split("-").map(Number); return new Date(Date.UTC(y, n - 1 + by, 1)).toISOString().slice(0, 7); }
export async function sportsToken(env, id) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode("sports-calendar:" + String(env.HOOK_SECRET || "")), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode("sports:" + String(id))));
  return btoa(String.fromCharCode(...sig)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "").slice(0, 24);
}
async function sportsLink(env, origin, id) { return `${origin}/sports?k=${await sportsToken(env, id)}`; }
let spRecipients = { at: 0, ids: [] };
async function sportsRecipientIds(env) {
  if (Date.now() - spRecipients.at < 300000) return spRecipients.ids;
  try {
    const r = await fetch(`https://api.github.com/repos/${env.GH_REPO}/contents/state/recipients.json`, {
      headers: { authorization: `Bearer ${env.GH_TOKEN}`, accept: "application/vnd.github.raw+json", "user-agent": "telegram-relay-worker" } });
    if (!r.ok) return spRecipients.ids;
    const rec = await r.json(), ids = new Set();
    for (const list of Object.values(rec || {})) for (const x of (Array.isArray(list) ? list : [])) if (x && x.chat_id) ids.add(String(x.chat_id));
    spRecipients = { at: Date.now(), ids: [...ids] };
  } catch {}
  return spRecipients.ids;
}
async function isSportsMember(env, id) { return isOwner(env, id) || (await sportsRecipientIds(env)).includes(String(id)); }
async function sportsAccess(env, url) {
  const k = url.searchParams.get("k") || "";
  if (!env.HOOK_SECRET || !/^[A-Za-z0-9_-]{24}$/.test(k)) return null;
  if (env.CHAT_ID && k === await sportsToken(env, env.CHAT_ID)) return String(env.CHAT_ID);
  for (const id of await sportsRecipientIds(env)) if (k === await sportsToken(env, id)) return id;
  return null;
}
function sportsDenied() {
  const html = '<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>경기 달력</title><style>body{font-family:system-ui,sans-serif;background:#f4f6fa;color:#172234;margin:0;padding:40px 18px}.b{max-width:440px;margin:auto;background:#fff;border-radius:16px;padding:24px;border:1px solid #dce4ef}</style></head><body><div class="b"><h2>개인 링크로 열어 주세요</h2><p>이 경기 달력은 가족 알림 텔레그램 봇 사용자만 볼 수 있습니다. 봇에 <b>/sports</b> 를 보내면 본인 전용 링크가 옵니다. 그 링크는 즐겨찾기해 두셔도 됩니다.</p></div></body></html>';
  return new Response(html, { status: 403, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", ...SP_NOINDEX } });
}
async function spFeed(name) {
  const r = await fetch(SPORTS_FEED + name + "?t=" + Math.floor(Date.now() / 600000), { cf: { cacheTtl: 600, cacheEverything: true } });
  if (!r.ok) throw new Error(`${name} HTTP ${r.status}`);
  return r.json();
}
// far_areas.json: {"areas":[{"label":"동구","gu":"동구"},{"label":"관평·용산·탑립·구즉","gu":"유성구","dongs":["관평동",…]}],"venues":["이름에 들어가면 멀다"]}
// dongs 는 법정동·행정동 이름 어느 쪽이든 맞으면 된다(맥북이 경기장마다 둘 다 적어 둠).
export function farLabel(far, g) {
  const loc = String(g.location || ""), addr = String(g.address || "");
  const names = [g.dong, g.hdong].filter(Boolean);
  for (const a of (far && far.areas) || []) {
    const inGu = g.gu ? g.gu === a.gu : addr.includes(a.gu);
    if (!inGu) continue;
    if (!a.dongs || !a.dongs.length) return a.label || a.gu;
    if (names.some((d) => a.dongs.includes(d)) || a.dongs.some((d) => addr.includes(d))) return a.label || a.gu;
  }
  for (const v of (far && far.venues) || []) if (v && loc.includes(v)) return "먼 경기장";
  return "";
}
// 보러 갈 경기가 아닌 체육계 행사(선거·총회·송년회 등)는 달력에서 뺀다 (12-10 레이아웃 자문)
const SP_NOT_GAME = /선거|총회|송년|신년회|회의|간담회|시상식|워크숍|연수|설명회|이사회|취임|발대식|협약/;
function spPrice(raw) {
  const t = String(raw || "");
  if (/무료|free/i.test(t) && !/유료|\d[\d,]*\s*원/.test(t)) return "free";
  if (/유료|\d[\d,]*\s*원|예매/.test(t)) return "paid";
  return "unknown";
}
export function sportsRow(g, far) {
  const level = SP_LEVELS.has(g.level) ? g.level : "event";
  const sport = spStr(g.sport, 30) || "종목 미확인";
  const home = spStr(g.home, 60), away = spStr(g.away, 60);
  const title = spStr(g.title, 140) || (home && away ? `${home} vs ${away}` : sport + " 대회");
  const lat = Number(g.lat), lng = Number(g.lng);
  return {
    id: [g.date, spStr(g.source, 20), title].join("|").toLowerCase().slice(0, 200),
    date: g.date, end_date: SP_DATE.test(String(g.end_date || "")) ? g.end_date : g.date,
    grade: level, sport, martial: SP_MARTIAL.test(sport), title, home, away,
    meet: !(home && away),
    time: spStr(g.time, 30) || "시간 미확인",
    location: spStr(g.location, 120) || "장소 미확인",
    address: spStr(g.address, 160),
    ...(Number.isFinite(lat) && Number.isFinite(lng) && lat ? { lat, lng } : {}),
    cost: spStr(g.cost, 80) || "입장료 미확인", price: spPrice(g.cost),
    url: /^https?:\/\//.test(String(g.url || "")) ? spStr(g.url, 500) : "",
    org: spStr(g.org, 80), source: spStr(g.source, 20),
    verification: spStr(g.source_name, 60) || "공식 일정",
    far: farLabel(far, g),
  };
}
async function sportsEvents(env, url) {
  const H = { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "private, max-age=300", ...SP_NOINDEX };
  const start = url.searchParams.get("month") || seoulToday().slice(0, 7);
  if (!SP_MONTH.test(start) || +start.slice(0, 4) < 2026 || +start.slice(0, 4) > 2030) return new Response(JSON.stringify({ ok: false, error: "month must be YYYY-MM" }), { status: 400, headers: H });
  const from = start + "-01", to = spMonthShift(start, 2) + "-01";
  let feed, far;
  try { [feed, far] = await Promise.all([spFeed("games.json"), spFeed("far_areas.json").catch(() => ({ areas: [] }))]); }
  catch (e) { return new Response(JSON.stringify({ ok: false, error: "자료 파일을 못 읽음: " + String(e.message).slice(0, 80) }), { status: 502, headers: H }); }
  const seen = new Set(), events = [];
  for (const g of (Array.isArray(feed.games) ? feed.games : []).slice(0, 8000)) {
    if (!g || !SP_DATE.test(String(g.date))) continue;
    const endD = SP_DATE.test(String(g.end_date || "")) ? g.end_date : g.date;
    if (g.date >= to || endD < from) continue;
    const rec = sportsRow(g, far);
    if (seen.has(rec.id) || SP_NOT_GAME.test(rec.title)) continue;
    seen.add(rec.id); events.push(rec);
  }
  events.sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time));
  return new Response(JSON.stringify({ ok: true, month: start, through: spMonthShift(start, 1), generated_at: new Date().toISOString(), updated: feed.updated || null,
    events, report: Array.isArray(feed.report) ? feed.report.slice(0, 60) : [], far_areas: ((far && far.areas) || []).map((a) => a.label || a.gu) }), { headers: H });
}
const SPORTS_PAGE = String.raw`<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><meta name="robots" content="noindex,nofollow,noarchive"><meta name="referrer" content="strict-origin-when-cross-origin"><link rel="stylesheet" href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css"><script src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js"></script><title>대전 스포츠 경기</title><style>
:root{font-family:system-ui,-apple-system,Segoe UI,Apple SD Gothic Neo,sans-serif;color:#172234;background:#f4f6fa}*{box-sizing:border-box}body{margin:0}.wrap{max-width:760px;margin:0 auto;padding:16px 14px 40px}
h1{font-size:22px;letter-spacing:-.6px;margin:0}.head{display:flex;justify-content:space-between;align-items:center;gap:10px}.sub{color:#6b7890;font-size:12px;margin-top:3px}
.fbtn{border:1px solid #cfd9e6;background:#fff;border-radius:10px;padding:8px 12px;font-size:13px;font-weight:700;color:#24456b;cursor:pointer;white-space:nowrap}.fbtn.on{background:#24456b;color:#fff;border-color:#24456b}
.tabs{display:grid;grid-template-columns:repeat(3,1fr);background:#e7ecf3;border-radius:11px;padding:3px;margin:12px 0 10px}.tabs button{border:0;background:transparent;padding:8px 0;border-radius:9px;font-size:14px;font-weight:700;color:#5b6a80;cursor:pointer}.tabs button.on{background:#fff;color:#172234;box-shadow:0 1px 3px #0002}
.active{font-size:12px;color:#6b7890;margin:-2px 2px 8px}.active b{color:#24456b}
.sec{background:#fff;border:1px solid #dfe6ef;border-radius:14px;padding:4px 12px 6px;margin-bottom:12px}.sec h2{font-size:15px;margin:10px 0 2px;display:flex;justify-content:space-between;align-items:baseline}.sec h2 small{font-weight:500;color:#7a879a;font-size:12px}
.dh{font-size:12px;font-weight:800;color:#3c5a80;margin:10px 0 2px;padding-top:8px;border-top:1px solid #eef2f7}.dh:first-of-type{border-top:0;padding-top:0}
.row{display:grid;grid-template-columns:44px 1fr auto;gap:8px;align-items:center;padding:8px 0;border-bottom:1px solid #f0f3f7;cursor:pointer}.row:last-child{border-bottom:0}
.tm{font-size:13px;font-weight:700;color:#24456b;font-variant-numeric:tabular-nums}.tm.q{color:#a3adbb;font-weight:500}
.ttl{font-size:14px;font-weight:650;line-height:1.35;min-width:0}.meta{font-size:12px;color:#6b7890;margin-top:2px;line-height:1.4}.meta a{color:#1f7a4a;text-decoration:none;font-weight:650}.far{color:#9a6a1a}
.pr{font-size:11px;border-radius:6px;padding:3px 6px;white-space:nowrap}.free{color:#20764b;background:#e5f6ed}.paid{color:#aa6320;background:#fcf0e1}.unknown{color:#8a92a0;background:#f1f3f6}
.empty{color:#7a879a;font-size:13px;padding:14px 2px}
.cal{background:#fff;border:1px solid #dfe6ef;border-radius:14px;padding:12px}.calnav{display:flex;justify-content:space-between;align-items:center;margin-bottom:8px}.calnav b{font-size:15px}.calnav button{border:1px solid #d7e0ed;background:#fff;border-radius:9px;padding:6px 11px;cursor:pointer;font-size:14px}
.days{display:grid;grid-template-columns:repeat(7,1fr);gap:4px}.dhd{text-align:center;font-size:11px;color:#7a8799;padding-bottom:4px}.dhd:first-child{color:#df6565}.dhd:nth-child(7){color:#466fc3}
.day{border:1px solid transparent;background:#f6f8fb;border-radius:9px;height:52px;padding:5px 0;text-align:center;cursor:pointer;color:#364458;display:flex;flex-direction:column;align-items:center;gap:3px}.day.out{visibility:hidden}.day.past{opacity:.45}.day.today{border-color:#f0a35e}.day.chosen{border-color:#2c80c5;background:#ecf5ff}.day .n{font-size:12px;font-weight:700}.day .c{font-size:11px;font-weight:800;color:#fff;background:#3c82ce;border-radius:10px;padding:1px 7px}.day.none .n{color:#b3bcc8}
#gmap{height:62vh;min-height:360px;border-radius:12px;z-index:0}.mapnote{color:#6b7890;font-size:12px;margin:8px 2px}.pin{display:flex;align-items:center;justify-content:center;border-radius:50%;color:#fff;font-weight:800;font-size:12px;border:2px solid #fff;box-shadow:0 1px 4px #0006}.pop li{margin:2px 0}.pop ul{padding-left:16px;margin:4px 0}.nv{display:inline-block;padding:7px 10px;border-radius:8px;font-weight:700;font-size:13px;text-decoration:none;background:#03c75a;color:#fff;margin:6px 0}
details.more{margin-top:14px;font-size:12px;color:#5d6b82}details.more summary{cursor:pointer;font-weight:700;color:#4a5a72;padding:6px 0}.src{line-height:1.7}.src b{color:#2c3a52}.lock{color:#8a95a6;font-size:11px;margin-top:10px}
dialog{border:0;border-radius:18px;width:min(520px,94vw);padding:20px;box-shadow:0 24px 80px #142a4b55}dialog::backdrop{background:#15284690}dialog h3{margin:6px 0 14px;font-size:19px}dialog dl{display:grid;grid-template-columns:70px 1fr;gap:9px 10px;font-size:14px}dt{color:#718096}dd{margin:0;overflow-wrap:anywhere}.actions{display:flex;justify-content:flex-end;gap:9px;margin-top:18px}.actions button,.actions a{background:#eaf0f7;color:#254666;border:0;text-decoration:none;padding:10px 12px;border-radius:9px;font-weight:700;font-size:13px;cursor:pointer}.actions a{background:#246eac;color:#fff}.eb{font-size:12px;color:#4b6a91;font-weight:700}
#sheet{position:fixed;inset:auto 0 0 0;margin:0 auto;width:100%;max-width:760px;border-radius:18px 18px 0 0;max-height:82vh;overflow:auto;padding:16px 16px 22px}#sheet h3{margin:0 0 12px;font-size:17px;display:flex;justify-content:space-between}fieldset{border:0;margin:0 0 14px;padding:0}legend{font-size:12px;font-weight:750;color:#526078;margin-bottom:8px}.chips{display:flex;gap:6px;flex-wrap:wrap}.chip{border:1px solid #dce4ee;background:#f8fafc;color:#3b4a62;padding:7px 10px;border-radius:9px;cursor:pointer;font-size:13px}.chip.selected{background:#e6f1fc;border-color:#3c82ce;color:#13538d;font-weight:800}.chip.group{border-style:dashed}
.sheetbtns{display:flex;gap:8px;margin-top:6px}.sheetbtns button{flex:1;border:0;border-radius:10px;padding:11px;font-size:14px;font-weight:700;cursor:pointer}#fclear{background:#eef2f7;color:#3b4a62}#fdone{background:#24456b;color:#fff}.clr{border:1px solid #cfd9e6;background:#fff;border-radius:7px;padding:2px 8px;font-size:12px;font-weight:700;color:#24456b;cursor:pointer;margin-left:6px}

@media(min-width:1000px){.wrap{max-width:1760px;padding:20px 28px 40px}.tabs{display:none}.desk{display:grid;grid-template-columns:minmax(0,3fr) minmax(360px,2fr);gap:20px;align-items:start}
.desk>section[hidden],.side>section[hidden]{display:block!important}.side{position:sticky;top:12px;display:flex;flex-direction:column;gap:12px}.side .map-note,.side .legend{margin:6px 2px 0}
.row{grid-template-columns:52px minmax(0,1fr) auto;padding:7px 0}.mid{display:grid;grid-template-columns:minmax(0,1fr) 130px minmax(0,230px);gap:14px;align-items:center}.mid .ttl{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.mid .meta{display:contents}.mid .k,.mid .pl{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-size:12.5px}.mid .meta .k::after{content:none}
.day{height:44px}#daylist{display:none}
#sheet{inset:0 0 0 auto;margin:0;height:100vh;max-height:none;width:400px;border-radius:18px 0 0 18px}}
.meta .k::after{content:" · "}.selbar{display:flex;justify-content:space-between;align-items:center}
.sec.hi{border-color:#9fc3e6;background:#f5f9fe}@media(min-width:1000px){#gmap{height:calc(100vh - 430px);min-height:280px}}</style></head><body><main class="wrap">
<div class="head"><div><h1>대전 스포츠 경기</h1><div class="sub" id="sub">불러오는 중…</div></div><button class="fbtn" id="fbtn" type="button">필터</button></div>
<nav class="tabs" role="tablist"><button type="button" data-tab="list" class="on">목록</button><button type="button" data-tab="cal">달력</button><button type="button" data-tab="map">지도</button></nav>
<div class="active" id="active"></div>
<div class="desk"><section id="v-list"></section><div class="side">
<section id="v-cal" hidden><div class="cal"><div class="calnav"><button id="prev" aria-label="이전 달">‹</button><b id="mlabel"></b><button id="next" aria-label="다음 달">›</button></div><div class="days" id="days"></div></div><div id="daylist" style="margin-top:12px"></div></section>
<section id="v-map" hidden><div id="gmap"></div><p class="mapnote" id="map-note"></p></section></div></div>
<details class="more"><summary>자료 출처 · 안내</summary><div class="src" id="sources"></div><p>공식 일정(구단·리그·협회·체육회)에 올라온 경기·대회 중 경기장 주소가 대전·계룡인 것만 보여 줍니다. '멀다'는 부사동 일대(야구장·충무체육관·한밭), 유성구 관평·용산·탑립·구즉, 대덕구, 동구입니다. 시간·장소·입장료는 바뀔 수 있으니 가기 전에 공식 링크를 확인해 주세요.</p></details>
<p class="lock">개인 링크입니다. 다른 사람에게 보내지 마세요.</p>
</main>
<dialog id="sheet"><h3>필터 <button type="button" class="chip" id="fx">닫기</button></h3>
<fieldset><legend>거리</legend><div class="chips"><button type="button" class="chip" id="farbtn"></button></div></fieldset>
<fieldset><legend>구분</legend><div class="chips" id="grades"></div></fieldset>
<fieldset><legend>입장료</legend><div class="chips" id="prices"></div></fieldset>
<fieldset><legend>종목</legend><div class="chips" id="sports"></div></fieldset>
<div class="sheetbtns"><button type="button" id="fclear">모두 해제</button><button type="button" id="fdone">적용</button></div></dialog>
<dialog id="modal"><div id="modal-body"></div><div class="actions"><button id="close">닫기</button><a id="official" target="_blank" rel="noopener noreferrer" href="#">공식 일정 ↗</a></div></dialog><script>
(function(){
"use strict";
var KEYK=__SPORTS_K__;
var state={month:"",data:[],grade:[],sports:[],martial:false,price:[],hideFar:false,selected:"",loading:false,kinds:[],tab:"list",calMonth:""};
var GL={elementary:"초등",middle:"중등",high:"고등",university:"대학",minor:"2군·하부",pro:"1군",event:"대회"};
var grades=[["all","전체"],["elementary","초등"],["middle","중등"],["high","고등"],["university","대학"],["minor","2군·하부"],["pro","1군"],["event","대회·행사"]];
var prices=[["all","전체"],["free","무료"],["paid","유료"],["unknown","요금 미확인"]];
var COLORS={elementary:"#e8833a",middle:"#8e44ad",high:"#2c6fd1",university:"#2e9e5b",minor:"#d4a017",pro:"#c0392b",event:"#6b5b95"};
var WD=["일","월","화","수","목","금","토"];var DESK=window.matchMedia("(min-width:1000px)");try{DESK.addEventListener("change",function(){render()})}catch(e){}
try{state.hideFar=localStorage.getItem("kr-sports-hidefar")==="1"}catch(e){}
try{var SV=JSON.parse(localStorage.getItem("kr-sports-filter")||"null");if(SV){state.grade=SV.grade||[];state.price=SV.price||[];state.sports=SV.sports||[];state.martial=!!SV.martial}}catch(e){}
function el(t,c,x){var n=document.createElement(t);if(c)n.className=c;if(x!=null)n.textContent=String(x);return n}
function node(i){return document.getElementById(i)}
function esc(t){return String(t==null?"":t).replace(/[&<>"']/g,function(c){return{"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]})}
function monthAdd(v,n){var a=v.split("-").map(Number);return new Date(Date.UTC(a[0],a[1]-1+n,1)).toISOString().slice(0,7)}
function today(){return new Date(Date.now()+9*3600000).toISOString().slice(0,10)}
function addDays(d,n){var x=new Date(d+"T00:00:00Z");x.setUTCDate(x.getUTCDate()+n);return x.toISOString().slice(0,10)}
function wd(d){return new Date(d+"T00:00:00Z").getUTCDay()}
function md(d){return (+d.slice(5,7))+"/"+(+d.slice(8,10))}
function dStr(y,m,d){return y+"-"+String(m).padStart(2,"0")+"-"+String(d).padStart(2,"0")}
function onDay(x,d){return x.date<=d&&(x.end_date||x.date)>=d}
function naver(v){var q=String(v.location||"");if(!/대전|계룡/.test(q))q=(/계룡/.test(v.address||"")?"계룡 ":"대전 ")+q;return "https://map.naver.com/p/search/"+encodeURIComponent(q)}
function weekend(){var t=today(),w=wd(t);if(w===6)return[t,addDays(t,1)];if(w===0)return[t,t];return[addDays(t,6-w),addDays(t,7-w)]}
function sportOk(x){if(!state.sports.length&&!state.martial)return true;return state.sports.indexOf(x.sport)>=0||(state.martial&&x.martial)}
function filtered(){return state.data.filter(function(x){return(!state.grade.length||state.grade.indexOf(x.grade)>=0)&&sportOk(x)&&(!state.price.length||state.price.indexOf(x.price)>=0)&&!(state.hideFar&&x.far)}).sort(function(a,b){return a.date.localeCompare(b.date)||a.time.localeCompare(b.time)})}
function nf(){return state.grade.length+state.price.length+state.sports.length+(state.martial?1:0)+(state.hideFar?1:0)}
function row(v){var r=el("div","row");r.tabIndex=0;var tm=/^\d{1,2}:\d{2}/.exec(v.time||"");r.appendChild(el("span","tm"+(tm?"":" q"),tm?tm[0]:"시간?"));
 var mid=el("div","mid");var tt=el("div","ttl",v.title);tt.title=v.title;mid.appendChild(tt);var m=el("div","meta");m.appendChild(el("span","k",(GL[v.grade]||"")+" "+v.sport));var pl=el("span","pl");m.appendChild(pl);
 if(v.location&&!/미확인/.test(v.location)){var a=el("a","",v.location);a.href=naver(v);a.target="_blank";a.rel="noopener noreferrer";a.onclick=function(e){e.stopPropagation()};pl.appendChild(a)}else pl.appendChild(document.createTextNode("장소?"));
 if(v.far)pl.appendChild(el("span","far"," · 멀다"));if(v.end_date&&v.end_date!==v.date)pl.appendChild(document.createTextNode(" · ~"+md(v.end_date)));mid.appendChild(m);r.appendChild(mid);
 r.appendChild(el("span","pr "+v.price,({free:"무료",paid:"유료",unknown:"요금?"})[v.price]));r.onclick=function(){show(v)};r.onkeydown=function(e){if(e.key==="Enter"){show(v)}};return r}
function dayGroups(root,items,days){var seen={};days.forEach(function(d){var xs=items.filter(function(x){return onDay(x,d)&&!seen[x.id]});xs.forEach(function(x){seen[x.id]=1});if(!xs.length)return;root.appendChild(el("div","dh",md(d)+" ("+WD[wd(d)]+") · "+xs.length+"건"));xs.forEach(function(v){root.appendChild(row(v))})})}
function paintList(items){var root=node("v-list");root.replaceChildren();if(state.selected){var sx=items.filter(function(x){return onDay(x,state.selected)}),ss=el("div","sec hi"),sh=el("h2","selbar");sh.appendChild(document.createTextNode("선택한 날짜 "+md(state.selected)+" ("+WD[wd(state.selected)]+") · "+sx.length+"건"));var cx=el("button","clr","해제");cx.type="button";cx.onclick=function(){state.selected="";render()};sh.appendChild(cx);ss.appendChild(sh);if(sx.length)sx.forEach(function(v){ss.appendChild(row(v))});else ss.appendChild(el("div","empty","이 날짜엔 경기가 없습니다."));root.appendChild(ss)}
var wk=weekend(),t=today();
 var s1=el("div","sec"),h=el("h2");h.appendChild(document.createTextNode(wk[0]===t&&wd(t)===0?"오늘(일)":"이번 주말"));var wkItems=items.filter(function(x){return onDay(x,wk[0])||onDay(x,wk[1])});h.appendChild(el("small","",md(wk[0])+(wk[1]!==wk[0]?"~"+md(wk[1]):"")+" · "+wkItems.length+"건"));s1.appendChild(h);
 if(wkItems.length)dayGroups(s1,items,wk[0]===wk[1]?[wk[0]]:[wk[0],wk[1]]);else s1.appendChild(el("div","empty","이번 주말엔 조건에 맞는 경기가 없습니다."+(/-(12|01|02)-/.test(t)&&state.grade.some(function(g){return g!=="pro"&&g!=="event"})?" 초·중·고·대학 리그는 보통 3~11월이라 12~2월엔 학교 경기가 거의 없습니다(2027 일정은 아직 안 올라옴).":" 아래 다가오는 경기를 보세요.")));root.appendChild(s1);
 var after=addDays(wk[1],1),soon=[],d=t;for(var i=0;i<62;i++){if(d<wk[0]||d>wk[1])soon.push(d);d=addDays(d,1)}
 var up=items.filter(function(x){return (x.end_date||x.date)>=t&&!(onDay(x,wk[0])||onDay(x,wk[1]))});var s2=el("div","sec"),h2=el("h2");h2.appendChild(document.createTextNode("다가오는 경기"));h2.appendChild(el("small","",up.length+"건"));s2.appendChild(h2);
 if(up.length){var seen={};soon.forEach(function(dd){var xs=up.filter(function(x){return (x.date>=t?x.date:t)===dd&&!seen[x.id]});if(!xs.length)return;s2.appendChild(el("div","dh",md(dd)+" ("+WD[wd(dd)]+")"));xs.forEach(function(v){seen[v.id]=1;s2.appendChild(row(v))})})}else s2.appendChild(el("div","empty","두 달 안에 더 올라온 경기가 없습니다."));root.appendChild(s2)}
function paintCal(items){var m=state.calMonth,a=m.split("-").map(Number),y=a[0],mo=a[1],first=new Date(Date.UTC(y,mo-1,1)).getUTCDay(),n=new Date(Date.UTC(y,mo,0)).getUTCDate(),t=today();
 node("mlabel").textContent=y+"년 "+mo+"월";var g=node("days");g.replaceChildren();WD.forEach(function(w){g.appendChild(el("div","dhd",w))});
 for(var i=0;i<Math.ceil((first+n)/7)*7;i++){var day=i-first+1,ok=day>=1&&day<=n,date=ok?dStr(y,mo,day):"",xs=ok?items.filter(function(x){return onDay(x,date)}):[];
  var b=el("button","day"+(ok?"":" out")+(date&&date<t?" past":"")+(date===t?" today":"")+(date===state.selected?" chosen":"")+(xs.length?"":" none"));b.type="button";b.disabled=!ok;b.appendChild(el("span","n",ok?day:""));if(xs.length)b.appendChild(el("span","c",xs.length));
  if(ok)(function(d){b.onclick=function(){state.selected=state.selected===d?"":d;render()}})(date);g.appendChild(b)}
 var dl=node("daylist");dl.replaceChildren();if(state.selected){var s=el("div","sec"),xs2=items.filter(function(x){return onDay(x,state.selected)}),h=el("h2");h.appendChild(document.createTextNode(md(state.selected)+" ("+WD[wd(state.selected)]+")"));h.appendChild(el("small","",xs2.length+"건"));s.appendChild(h);if(xs2.length)xs2.forEach(function(v){s.appendChild(row(v))});else s.appendChild(el("div","empty","이 날짜엔 경기가 없습니다."));dl.appendChild(s)}else dl.appendChild(el("p","mapnote","날짜를 누르면 그날 경기가 아래에 나옵니다."))}
function show(v){var body=node("modal-body");body.replaceChildren();body.appendChild(el("div","eb",v.sport+" · "+(GL[v.grade]||"")));body.appendChild(el("h3","",v.title));
 var dl=el("dl");[v.meet?["대회",v.title]:["대진",v.home+" vs "+v.away+" (홈: "+v.home+")"],["날짜",v.end_date&&v.end_date!==v.date?v.date+" ~ "+v.end_date:v.date],["시간",v.time],["장소",v.location+(v.address?" ("+v.address+")":"")],["거리",v.far?"멀다 · "+v.far:"가까운 편"],["입장료",v.cost],["주최",v.org||"-"],["출처",v.verification]].forEach(function(a){dl.appendChild(el("dt","",a[0]));dl.appendChild(el("dd","",a[1]))});body.appendChild(dl);
 if(v.location&&!/미확인/.test(v.location)){var a=el("a","nv","네이버 지도에서 보기");a.href=naver(v);a.target="_blank";a.rel="noopener noreferrer";body.appendChild(a)}
 var link=node("official");link.href=v.url||"#";link.hidden=!v.url;node("modal").showModal()}
var gmap=null,glayer=null;
function paintMap(items){if(!window.L){node("map-note").textContent="지도를 불러오지 못했습니다.";return}
 if(!gmap){gmap=L.map("gmap",{scrollWheelZoom:false}).setView([36.35,127.39],11);L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png",{maxZoom:18,attribution:"© OpenStreetMap"}).addTo(gmap);glayer=L.layerGroup().addTo(gmap)}
 gmap.invalidateSize();glayer.clearLayers();var t=today(),list=items.filter(function(x){return (x.end_date||x.date)>=t}),groups={},off=0;
 list.forEach(function(v){if(typeof v.lat!=="number"||v.lat<35.9||v.lat>36.7||v.lng<127.0||v.lng>127.7){off++;return}var k=v.lat.toFixed(4)+","+v.lng.toFixed(4);(groups[k]=groups[k]||[]).push(v)});
 var pts=[],A='target="_blank" rel="noopener noreferrer"';Object.keys(groups).forEach(function(k){var g=groups[k],v=g[0],n=g.length,size=Math.min(24+n*2,42);pts.push([v.lat,v.lng]);
  var html='<div class="pop"><b>'+esc(v.location)+(v.far?' · 멀다':'')+'</b><br><a class="nv" '+A+' href="'+esc(naver(v))+'">네이버 지도</a><ul>'+g.slice(0,8).map(function(x){return "<li>"+esc(md(x.date)+" "+(/^\d/.test(x.time)?x.time+" ":"")+"· "+x.title)+"</li>"}).join("")+"</ul>"+(n>8?"외 "+(n-8)+"건":"")+"</div>";
  var icon=L.divIcon({className:"",iconSize:[size,size],html:'<div class="pin" style="width:'+size+'px;height:'+size+'px;background:'+(COLORS[v.grade]||"#7f8c8d")+(v.far?';opacity:.6':'')+'">'+n+"</div>"});
  L.marker([v.lat,v.lng],{icon:icon,title:v.location}).bindPopup(html,{maxWidth:280,autoPan:true}).addTo(glayer)});
 if(pts.length)gmap.fitBounds(pts,{padding:[30,30],maxZoom:13});
 node("map-note").textContent="오늘 이후 "+(list.length-off)+"건 · "+pts.length+"곳. 숫자는 그 장소 경기 수, 흐린 핀은 '멀다'. 핀을 누르면 목록과 네이버 지도."+(off?" 좌표 없는 "+off+"건은 빠짐.":"")}
function setChips(id,opts,key){var root=node(id);root.replaceChildren();opts.forEach(function(a){var sel=state[key],on=a[0]==="all"?!sel.length:sel.indexOf(a[0])>=0;var b=el("button","chip"+(on?" selected":""),a[1]);b.type="button";b.onclick=function(){if(a[0]==="all")state[key]=[];else{var i=sel.indexOf(a[0]);if(i>=0)sel.splice(i,1);else sel.push(a[0]);if(sel.length===opts.length-1)state[key]=[]}setChips(id,opts,key);render()};root.appendChild(b)})}
function paintSports(){var root=node("sports");root.replaceChildren();var all=el("button","chip"+(state.sports.length||state.martial?"":" selected"),"전체");all.type="button";all.onclick=function(){state.sports=[];state.martial=false;paintSports();render()};root.appendChild(all);
 if(state.data.some(function(x){return x.martial})){var m=el("button","chip group"+(state.martial?" selected":""),"격투기 묶음");m.type="button";m.onclick=function(){state.martial=!state.martial;paintSports();render()};root.appendChild(m)}
 state.kinds.forEach(function(k){var on=state.sports.indexOf(k)>=0,b=el("button","chip"+(on?" selected":""),k);b.type="button";b.onclick=function(){var i=state.sports.indexOf(k);if(i>=0)state.sports.splice(i,1);else state.sports.push(k);paintSports();render()};root.appendChild(b)})}
function paintFar(){var b=node("farbtn"),n=state.data.filter(function(x){return x.far}).length;b.className="chip"+(state.hideFar?" selected":"");b.textContent=state.hideFar?"먼 곳 빼는 중 ("+n+"건 숨김)":"먼 곳 빼기 ("+n+"건)"}
node("farbtn").onclick=function(){state.hideFar=!state.hideFar;try{localStorage.setItem("kr-sports-hidefar",state.hideFar?"1":"0")}catch(e){}render()};
function short(t){t=String(t).replace(/https?:\/\/\S+/g,"").replace(/\s+/g," ").trim();return t.length>70?t.slice(0,70)+"…":t}
function paintSources(p){var root=node("sources");root.replaceChildren();var rep=p.report||[];if(!rep.length){root.textContent="출처 기록 없음";return}
 var ok=rep.filter(function(r){return r.ok}),bad=rep.filter(function(r){return !r.ok});var a=el("p");a.appendChild(el("b","","넣은 곳: "));a.appendChild(document.createTextNode(ok.map(function(r){return (r.name||r.source)+" "+r.count+"건"}).join(" · ")||"없음"));root.appendChild(a);
 if(bad.length){var b=el("p");b.appendChild(el("b","","못 넣은 곳: "));b.appendChild(document.createTextNode(bad.map(function(r){return (r.name||r.source)+"("+short(r.note||"이유 미상")+")"}).join(" · ")));root.appendChild(b)}}
function render(){try{localStorage.setItem("kr-sports-filter",JSON.stringify({grade:state.grade,price:state.price,sports:state.sports,martial:state.martial}))}catch(e){}var items=filtered(),k=nf();var fb=node("fbtn");fb.textContent=k?"필터 "+k:"필터";fb.className="fbtn"+(k?" on":"");
 node("active").textContent=k?("필터 적용 중: "+[state.hideFar?"먼 곳 빼기":"",state.grade.map(function(g){return GL[g]}).join("·"),state.price.map(function(p){return({free:"무료",paid:"유료",unknown:"요금 미확인"})[p]}).join("·"),state.martial?"격투기":"",state.sports.join("·")].filter(Boolean).join(" / ")):"";var ac=node("active");if(k){var cb=el("button","clr","해제");cb.type="button";cb.onclick=function(){node("fclear").onclick()};ac.appendChild(cb)}
 if(state.loading){node("v-list").replaceChildren(el("div","empty","경기 일정 불러오는 중…"));return}
 if(DESK.matches){paintFar();paintList(items);paintCal(items);paintMap(items);if(gmap)setTimeout(function(){gmap.invalidateSize()},60);return}if(state.tab==="list")paintList(items);if(state.tab==="cal")paintCal(items);if(state.tab==="map")paintMap(items);paintFar()}
function setTab(t){state.tab=t;document.querySelectorAll(".tabs button").forEach(function(b){b.className=b.dataset.tab===t?"on":""});node("v-list").hidden=t!=="list";node("v-cal").hidden=t!=="cal";node("v-map").hidden=t!=="map";render()}
document.querySelectorAll(".tabs button").forEach(function(b){b.onclick=function(){setTab(b.dataset.tab)}});
async function load(){state.loading=true;render();try{
 var res=await fetch("/sports/events?k="+encodeURIComponent(KEYK)+"&month="+encodeURIComponent(state.month),{cache:"no-store"});var p=await res.json();if(!res.ok||!p.ok)throw Error(p.error||("HTTP "+res.status));
 state.data=p.events||[];state.kinds=Array.from(new Set(state.data.map(function(a){return a.sport}))).sort();state.sports=state.sports.filter(function(x){return state.kinds.indexOf(x)>=0});paintSports();paintSources(p);
 node("sub").textContent="대전·계룡 홈경기 · 두 달 "+state.data.length+"건 · 갱신 "+String(p.updated||"-").slice(5,16).replace("T"," ");
 }catch(e){state.data=[];node("sub").textContent="자료 불러오기 실패: "+e.message}finally{state.loading=false;render()}}
node("prev").onclick=function(){var m=monthAdd(state.calMonth,-1);if(m<state.month)return;state.calMonth=m;state.selected="";render()};
node("next").onclick=function(){var m=monthAdd(state.calMonth,1);if(m>monthAdd(state.month,1))return;state.calMonth=m;state.selected="";render()};
node("fbtn").onclick=function(){node("sheet").showModal()};node("fx").onclick=node("fdone").onclick=function(){node("sheet").close()};
node("fclear").onclick=function(){state.grade=[];state.price=[];state.sports=[];state.martial=false;state.hideFar=false;try{localStorage.setItem("kr-sports-hidefar","0")}catch(e){}setChips("grades",grades,"grade");setChips("prices",prices,"price");paintSports();render()};
node("close").onclick=function(){node("modal").close()};
setChips("grades",grades,"grade");setChips("prices",prices,"price");
state.month=today().slice(0,7);state.calMonth=state.month;load();
})();
</script></body></html>`;
async function sportsPage(env, url) {
  if (!(await sportsAccess(env, url))) return sportsDenied();
  return new Response(SPORTS_PAGE.replace("__SPORTS_K__", JSON.stringify(url.searchParams.get("k"))), { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "strict-origin-when-cross-origin", ...SP_NOINDEX } });
}
export async function sportsRoute(request, env, url) {
  const p = url.pathname;
  if (p === "/robots.txt") return new Response("User-agent: *\nDisallow: /\n", { headers: { "Content-Type": "text/plain" } });
  if (p === "/sports" || p === "/sports/") return sportsPage(env, url);
  if (p === "/sports/events") {
    if (!(await sportsAccess(env, url))) return new Response(JSON.stringify({ ok: false, error: "개인 링크가 필요합니다" }), { status: 403, headers: { "Content-Type": "application/json; charset=utf-8", ...SP_NOINDEX } });
    return sportsEvents(env, url);
  }
  // 맥북 점검용: 소유자 링크(키는 맥북 키체인 kr-sports-admin-key 와 워커 비밀값 SPORTS_ADMIN_KEY 에만)
  if (p === "/sports/link" && request.method === "GET") {
    const auth = request.headers.get("authorization") || "";
    if (!env.SPORTS_ADMIN_KEY || auth !== "Bearer " + env.SPORTS_ADMIN_KEY) return new Response("forbidden", { status: 403 });
    return new Response(JSON.stringify({ ok: true, link: await sportsLink(env, url.origin, env.CHAT_ID) }), { headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...SP_NOINDEX } });
  }
  // 소유자에게만 주간 안내 시험 발송(관리 키)
  if (p === "/sports/weekly-test" && request.method === "POST") {
    const auth = request.headers.get("authorization") || "";
    if (!env.SPORTS_ADMIN_KEY || auth !== "Bearer " + env.SPORTS_ADMIN_KEY) return new Response("forbidden", { status: 403 });
    lastOrigin = url.origin;
    return new Response(JSON.stringify(await sportsWeekly(env, true)), { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
  }
  return null;
}
// 봇에 짧은 말로 링크 받기(2026-12-10 사용자 지시): 운동·경기 → 경기 달력, 지도·빙어·낚시·체험·나들이 → 나들이 지도,
// 강좌·수업·교실 → 어린이 정기 강좌(2026-12-12 사용자 지시).
// 대회·콩쿨·예술·미술·그림 → 대전·세종 예술 대회 달력(2026-12-12 사용자 지시).
// '달력'만 보내면 경기·강좌·예술 대회 달력 주소를 한 메시지에 모두 보낸다(2026-12-12 사용자 지시: 달력이 여럿이 되어 '달력'=경기 달력이 아님).
// 알림 답장(확인·ㄴㄴ 등)과 섞이지 않게 띄어쓰기 뺀 15자 이하 말만 본다. 둘 다 들어 있으면 둘 다 보낸다.
export function linkKinds(text) {
  const t = String(text || "").replace(/\s+/g, "").replace(/@\w+$/, "");
  if (!t || t.length > 15) return [];
  const out = [];
  if (/^\/sports$/i.test(t) || /운동|경기|스포츠/.test(t)) out.push("sports");
  if (/^\/(outings|map)$/i.test(t) || /지도|빙어|낚시|체험|나들이/.test(t)) out.push("outings");
  if (/^\/classes$/i.test(t) || /강좌|수업|교실/.test(t)) out.push("classes");
  if (/^\/contests$/i.test(t) || /대회|콩쿨|콩쿠르|예술|미술|그림/.test(t)) out.push("contests");
  if (!out.length && /달력/.test(t)) out.push("calendars");
  return out;
}
async function sportsCommand(env, tok, chat, from, text) {
  const kinds = linkKinds(text);
  if (!kinds.length) return false;
  if (!(await isSportsMember(env, from))) return false;
  const origin = lastOrigin || env.ORIGIN || "";
  if (kinds.includes("calendars")) await tg(tok, "sendMessage", { chat_id: chat, disable_web_page_preview: true, parse_mode: "HTML", text:
    "<b>달력 모음</b>\n\n" +
    "경기 달력: 대전 경기·체육 대회\n" + (await sportsLink(env, origin, from)) + "\n\n" +
    "정기 강좌: 동네 공공 기관 강좌의 신청 일정\n" + (await classesLink(env, origin, from)) + "\n\n" +
    "예술 대회: 대전·세종 콩쿨·그리기·글짓기 대회\n" + (await contestsLink(env, origin, from)) + "\n\n" +
    "하나만 받으려면 \"운동\", \"강좌\", \"대회\"라고 보내 주세요." });
  if (kinds.includes("sports")) await tg(tok, "sendMessage", { chat_id: chat, disable_web_page_preview: true,
    parse_mode: "HTML", text: "<b>대전 스포츠 경기 달력</b>\n" + (await sportsLink(env, origin, from)) + "\n\n초·중·고·대학·프로 경기와 체육 대회를 이번 달·다음 달로 보여 줍니다. '먼 곳 빼기' 버튼으로 먼 경기장을 숨길 수 있습니다." });
  if (kinds.includes("outings")) await tg(tok, "sendMessage", { chat_id: chat, disable_web_page_preview: true,
    parse_mode: "HTML", text: "<b>나들이 지도</b>\n" + (await outingsLink(env, origin, from)) + "\n\n전국 빙어·얼음낚시와 아이 체험 행사를 지도에 모았습니다. 운영 상태와 대전에서 걸리는 시간을 함께 보여 줍니다." });
  if (kinds.includes("contests")) await tg(tok, "sendMessage", { chat_id: chat, disable_web_page_preview: true,
    parse_mode: "HTML", text: "<b>대전·세종 예술 대회</b>\n" + (await contestsLink(env, origin, from)) + "\n\n음악·국악·무용 콩쿨, 합창·동요 경연, 그리기·서예·글짓기 대회를 접수 마감과 대회 날짜로 모았습니다. 아이마다 참가할 수 있는지 ○·✗·?로 표시합니다." });
  if (kinds.includes("classes")) await tg(tok, "sendMessage", { chat_id: chat, disable_web_page_preview: true,
    parse_mode: "HTML", text: "<b>우리 동네 정기 강좌</b>\n" + (await classesLink(env, origin, from)) + "\n\n집 근처 도서관·평생학습원·청소년수련관·문화원·체육센터 등 공공 기관의 여러 회차 강좌를 신청 일정 순으로 모았습니다. 아이마다 들을 수 있는지 ○·✗·?로 보이고, 어른 강좌는 [어른]을 누르면 나옵니다." });
  return true;
}

// ---------------------------------------------------------------- 나들이 지도(/outings) — 2026-12-10
// 전국 빙어·얼음낚시(JOB19)와 아이 체험(JOB20)·갯벌(JOB18)을 지도 한 장에. 건건이 텔레그램으로 보내던 것을 대신한다.
// 자료는 비공개 상태 저장소(env.GH_REPO) state/outings.json — 판정 루틴이 고친다(규칙 ops/jobs/outings.md).
// 링크 번호는 경기 달력과 같은 개인 번호(sportsToken)를 쓴다.
const OUT_KINDS = { icefish: "🎣 빙어·얼음낚시", handfish: "🐟 맨손잡기", canoe: "🛶 카누·래프팅", shooting: "🎯 사격", stars: "✨ 반딧불이·별", balloon: "🎈 열기구·연", dino: "🦖 공룡·화석", tidal: "🦀 갯벌", etc: "📍 기타 체험" };
const OUT_STATUS = new Set(["planned", "open", "waiting", "postponed", "cancelled", "ended", "permanent"]);
const DAEJEON = { lat: 36.3504, lng: 127.3845 }; // 대전시청(출발 기준, 공공 좌표)
let outCache = { at: 0, data: null };
async function outingsFeed(env) {
  if (outCache.data && Date.now() - outCache.at < 300000) return outCache.data;
  const r = await fetch(`https://api.github.com/repos/${env.GH_REPO}/contents/state/outings.json`, {
    headers: { authorization: `Bearer ${env.GH_TOKEN}`, accept: "application/vnd.github.raw+json", "user-agent": "telegram-relay-worker" } });
  if (!r.ok) { if (outCache.data) return outCache.data; throw new Error("outings.json HTTP " + r.status); }
  outCache = { at: Date.now(), data: await r.json() };
  return outCache.data;
}
export function outKm(lat, lng) {
  const R = 6371, t = Math.PI / 180, dLa = (lat - DAEJEON.lat) * t, dLo = (lng - DAEJEON.lng) * t;
  const a = Math.sin(dLa / 2) ** 2 + Math.cos(DAEJEON.lat * t) * Math.cos(lat * t) * Math.sin(dLo / 2) ** 2;
  return Math.round(2 * R * Math.asin(Math.sqrt(a)));
}
// "약 2시간 30분" → 150, "약 1시간" → 60, "50분" → 50, 모르면 null
export function outDriveMin(s) {
  const t = String(s || ""), h = t.match(/(\d+)\s*시간/), m = t.match(/(\d+)\s*분/);
  if (!h && !m) return null;
  return (h ? +h[1] * 60 : 0) + (m ? +m[1] : 0);
}
// 지금 상태: 루틴이 적은 status + 날짜로 계산
export function outPhase(p, today) {
  const s = OUT_STATUS.has(p.status) ? p.status : "planned";
  if (s === "cancelled") return "cancelled";
  if (s === "permanent") return "permanent";
  if (p.end && p.end < today) return "ended";
  if (s === "ended") return "ended";
  if (s === "postponed" || s === "waiting") return s;
  if (s === "open") return "open";
  if (p.start && p.start > today) return "planned";
  return "unconfirmed"; // 기간은 시작됐는데 개장 확인 전
}
export function outingsRow(p, today) {
  const lat = Number(p.lat), lng = Number(p.lng);
  const ok = Number.isFinite(lat) && Number.isFinite(lng) && lat > 33 && lat < 39 && lng > 124 && lng < 132;
  const drive = spStr(p.drive, 40) || "미확인";
  return {
    id: spStr(p.id, 120), kind: OUT_KINDS[p.kind] ? p.kind : "etc", title: spStr(p.title, 140) || "이름 미확인",
    place: spStr(p.place, 80), region: spStr(p.region, 40), address: spStr(p.address, 160),
    ...(ok ? { lat, lng, km: outKm(lat, lng) } : {}),
    start: SP_DATE.test(String(p.start || "")) ? p.start : "", end: SP_DATE.test(String(p.end || "")) ? p.end : "",
    phase: outPhase(p, today), status_note: spStr(p.status_note, 300),
    fish: spStr(p.fish, 40), smelt: p.smelt === true ? true : p.smelt === false ? false : null,
    drive, drive_min: outDriveMin(drive), cost: spStr(p.cost, 200) || "미확인", kids: spStr(p.kids, 200) || "미확인",
    url: /^https?:\/\//.test(String(p.url || "")) ? spStr(p.url, 500) : "", source: spStr(p.source, 160), checked: spStr(p.checked, 20),
  };
}
async function outingsPlaces(env) {
  const H = { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "private, max-age=120", ...SP_NOINDEX };
  let feed;
  try { feed = await outingsFeed(env); }
  catch (e) { return new Response(JSON.stringify({ ok: false, error: "자료 파일을 못 읽음: " + String(e.message).slice(0, 80) }), { status: 502, headers: H }); }
  const today = seoulToday();
  const places = (Array.isArray(feed.places) ? feed.places : []).slice(0, 500).filter((p) => p && p.id).map((p) => outingsRow(p, today));
  return new Response(JSON.stringify({ ok: true, today, updated: feed.updated || null, home: DAEJEON, kinds: OUT_KINDS, places }), { headers: H });
}
const OUTINGS_PAGE = String.raw`<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><meta name="robots" content="noindex,nofollow,noarchive"><meta name="referrer" content="strict-origin-when-cross-origin"><link rel="stylesheet" href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css"><script src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js"></script><title>나들이 지도</title><style>
:root{font-family:system-ui,-apple-system,Segoe UI,Apple SD Gothic Neo,sans-serif;color:#172234;background:#f4f6fa}*{box-sizing:border-box}body{margin:0}.wrap{max-width:760px;margin:0 auto;padding:16px 14px 40px}
h1{font-size:22px;letter-spacing:-.6px;margin:0}.head{display:flex;justify-content:space-between;align-items:center;gap:10px}.sub{color:#6b7890;font-size:12px;margin-top:3px}
.fbtn{border:1px solid #cfd9e6;background:#fff;border-radius:10px;padding:8px 12px;font-size:13px;font-weight:700;color:#1f5c45;cursor:pointer;white-space:nowrap}.fbtn.on{background:#1f5c45;color:#fff;border-color:#1f5c45}
.tabs{display:grid;grid-template-columns:repeat(3,1fr);background:#e7ecf3;border-radius:11px;padding:3px;margin:12px 0 10px}.tabs button{border:0;background:transparent;padding:8px 0;border-radius:9px;font-size:14px;font-weight:700;color:#5b6a80;cursor:pointer}.tabs button.on{background:#fff;color:#172234;box-shadow:0 1px 3px #0002}
.active{font-size:12px;color:#6b7890;margin:-2px 2px 8px}
.sec{background:#fff;border:1px solid #dfe6ef;border-radius:14px;padding:4px 12px 6px;margin-bottom:12px}.sec h2{font-size:15px;margin:10px 0 4px;display:flex;justify-content:space-between;align-items:baseline;gap:8px}.sec h2 small{font-weight:500;color:#7a879a;font-size:12px;white-space:nowrap}.sec.hi{border-color:#9fd6bc;background:#f6fcf9}
.row{display:grid;grid-template-columns:1fr auto;gap:8px;align-items:center;padding:9px 0;border-bottom:1px solid #f0f3f7;cursor:pointer}.row:last-child{border-bottom:0}
.ttl{font-size:14px;font-weight:650;line-height:1.35;min-width:0}.meta{font-size:12px;color:#6b7890;margin-top:2px;line-height:1.45}.note{font-size:12px;color:#8a6a2a;margin-top:2px;line-height:1.45}
.right{text-align:right;font-size:12px;color:#3c5a80;font-weight:700;white-space:nowrap;font-variant-numeric:tabular-nums}.right small{display:block;font-weight:500;color:#8a95a6}
.empty{color:#6b7890;font-size:13px;padding:8px 2px 12px;line-height:1.5}
details.off{margin:0 2px 12px;font-size:13px;color:#5d6b82}details.off summary{cursor:pointer;font-weight:700;padding:6px 0}
#map{height:62vh;min-height:360px;border-radius:12px;z-index:0;border:1px solid #dce4ef}.legend{font-size:12px;color:#5a6a80;margin:8px 2px;line-height:1.8}.dot{display:inline-block;width:10px;height:10px;border-radius:50%;margin:0 4px 0 8px;vertical-align:-1px}
.pin{display:flex;align-items:center;justify-content:center;border-radius:50%;color:#fff;font-size:15px;border:2px solid #fff;box-shadow:0 1px 5px #0007;width:30px;height:30px}.home{background:#e0245e;width:16px;height:16px;border-radius:50%;border:3px solid #fff;box-shadow:0 1px 4px #0007}
.gantt{background:#fff;border:1px solid #dfe6ef;border-radius:14px;padding:12px;overflow-x:auto}.gm{display:grid;grid-template-columns:118px 1fr;font-size:11px;color:#7a879a;margin-bottom:6px}.gm .mh{display:flex}.gm .mh span{flex:1;border-left:1px solid #e3e8ef;padding-left:3px}
.gr{display:grid;grid-template-columns:118px 1fr;align-items:center;gap:0;margin:5px 0;cursor:pointer}.gr .gn{font-size:12px;font-weight:650;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding-right:6px}.gt{position:relative;height:18px;background:repeating-linear-gradient(90deg,transparent 0,transparent calc(33.333% - 1px),#eef2f7 calc(33.333% - 1px),#eef2f7 33.333%)}.gb{position:absolute;top:3px;height:12px;border-radius:6px}.gtoday{position:absolute;top:-4px;bottom:-4px;width:2px;background:#e0245e}
.pop b{display:block;font-size:14px;margin-bottom:4px}.pop p{margin:3px 0;font-size:12.5px}.acts a{display:inline-block;padding:7px 10px;border-radius:8px;font-weight:700;font-size:12.5px;text-decoration:none;margin:6px 6px 0 0;color:#fff;background:#03c75a}.acts a.off{background:#2b6cb0}
.tag{font-size:11px;border-radius:6px;padding:2px 6px;display:inline-block;margin:0 4px 2px 0;background:#eef2f7;color:#3d4c63}.st-open{background:#dff5e9;color:#17703f}.st-planned{background:#e4eefc;color:#22579b}.st-unconfirmed{background:#eef0fb;color:#4b4f9e}.st-waiting,.st-postponed{background:#fdf0d9;color:#8a5a0c}.st-cancelled,.st-ended{background:#eceff3;color:#6b7686}.st-permanent{background:#efe8fb;color:#5b3e99}
details.more{margin-top:14px;font-size:12px;color:#5d6b82;line-height:1.7}details.more summary{cursor:pointer;font-weight:700;color:#4a5a72;padding:6px 0}.lock{color:#8a95a6;font-size:11px;margin-top:10px}
dialog{border:0;border-radius:18px;width:min(520px,94vw);padding:20px;box-shadow:0 24px 80px #142a4b55}dialog::backdrop{background:#15284690}.close{display:flex;justify-content:flex-end;margin-top:12px}.close button{background:#eaf0f7;color:#254666;border:0;padding:10px 14px;border-radius:9px;font-weight:700;font-size:13px;cursor:pointer}
#sheet{position:fixed;inset:auto 0 0 0;margin:0 auto;width:100%;max-width:760px;border-radius:18px 18px 0 0;max-height:82vh;overflow:auto;padding:16px 16px 22px}#sheet h3{margin:0 0 12px;font-size:17px;display:flex;justify-content:space-between}fieldset{border:0;margin:0 0 14px;padding:0}legend{font-size:12px;font-weight:750;color:#526078;margin-bottom:8px}.chips{display:flex;gap:6px;flex-wrap:wrap}.chip{border:1px solid #dce4ee;background:#f8fafc;color:#3b4a62;padding:7px 10px;border-radius:9px;cursor:pointer;font-size:13px}.chip.selected{background:#e3f5ec;border-color:#2f9a6b;color:#17603f;font-weight:800}
.sheetbtns{display:flex;gap:8px;margin-top:6px}.sheetbtns button{flex:1;border:0;border-radius:10px;padding:11px;font-size:14px;font-weight:700;cursor:pointer}#fclear{background:#eef2f7;color:#3b4a62}#fdone{background:#1f5c45;color:#fff}.clr{border:1px solid #cfd9e6;background:#fff;border-radius:7px;padding:2px 8px;font-size:12px;font-weight:700;color:#1f5c45;cursor:pointer;margin-left:6px}

@media(min-width:1000px){.wrap{max-width:1760px;padding:20px 28px 40px}.tabs{display:none}.desk{display:grid;grid-template-columns:minmax(0,3fr) minmax(380px,2fr);gap:20px;align-items:start}
.desk>section[hidden],.side>section[hidden]{display:block!important}.side{position:sticky;top:12px;display:flex;flex-direction:column;gap:12px}#map{height:calc(100vh - 470px);min-height:300px}.gr{margin:3px 0}
.row{padding:8px 0}#sheet{inset:0 0 0 auto;margin:0;height:100vh;max-height:none;width:400px;border-radius:18px 0 0 18px}}
</style></head><body><main class="wrap">
<div class="head"><div><h1>나들이 지도</h1><div class="sub" id="sub">불러오는 중…</div></div><button class="fbtn" id="fbtn" type="button">필터</button></div>
<nav class="tabs" role="tablist"><button type="button" data-tab="list" class="on">목록</button><button type="button" data-tab="gantt">일정</button><button type="button" data-tab="map">지도</button></nav>
<div class="active" id="active"></div>
<div class="desk"><section id="v-list"></section><div class="side">
<section id="v-gantt" hidden></section>
<section id="v-map" hidden><div id="map"></div><div class="legend" id="legend"></div></section></div></div>
<details class="more"><summary>자료 출처 · 안내</summary><p id="notice"></p></details>
<p class="lock">개인 링크입니다. 다른 사람에게 보내지 마세요.</p>
</main>
<dialog id="sheet"><h3>필터 <button type="button" class="chip" id="fx">닫기</button></h3>
<fieldset><legend>거리</legend><div class="chips" id="dist"></div></fieldset>
<fieldset><legend>종류</legend><div class="chips" id="kinds"></div></fieldset>
<div class="sheetbtns"><button type="button" id="fclear">모두 해제</button><button type="button" id="fdone">적용</button></div></dialog>
<dialog id="modal"><div id="modal-body"></div><div class="close"><button type="button" id="close">닫기</button></div></dialog><script>
(function(){
"use strict";
var KEYK=__OUT_K__;
var PH={open:["낚시·운영 중","#1e9e5e"],unconfirmed:["기간 중 · 낚시 확인 전","#5b62c9"],planned:["개장 예정","#2c6fd1"],waiting:["결빙 대기","#e08a12"],postponed:["연기","#e08a12"],cancelled:["취소","#8a94a3"],ended:["끝남","#8a94a3"],permanent:["상시","#7b52c7"]};
var st={data:[],kinds:{},kind:[],dist:"all",today:"",home:null,tab:"list"};var DESK=window.matchMedia("(min-width:1000px)");try{DESK.addEventListener("change",function(){render()})}catch(e){}
try{var SV=JSON.parse(localStorage.getItem("kr-outings-filter")||"null");if(SV){st.kind=SV.kind||[];st.dist=SV.dist||"all"}}catch(e){}
function el(t,c,x){var e=document.createElement(t);if(c)e.className=c;if(x!=null)e.textContent=String(x);return e}
function $(i){return document.getElementById(i)}
function esc(t){return String(t==null?"":t).replace(/[&<>"']/g,function(c){return{"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]})}
function md(d){return d?+d.slice(5,7)+"/"+ +d.slice(8,10):""}
function period(v){return v.start&&v.end?md(v.start)+"~"+md(v.end):(v.start?md(v.start)+"~":"기간 미확인")}
function addDays(d,n){var x=new Date(d+"T00:00:00Z");x.setUTCDate(x.getUTCDate()+n);return x.toISOString().slice(0,10)}
function weekend(){var t=st.today,dow=new Date(t+"T00:00:00Z").getUTCDay(),sat=dow===0?addDays(t,-1):addDays(t,6-dow);return [sat,addDays(sat,1)]}
function naver(v){return "https://map.naver.com/p/search/"+encodeURIComponent((v.region||"")+" "+(v.place||v.title))}
function mins(v){return v.drive_min!=null?v.drive_min:(v.km!=null?Math.round(v.km*1.35/70*60):null)}
function hm(m){if(m==null)return "시간?";var h=Math.floor(m/60),r=m%60;return (h?h+"시간":"")+(r?(h?" ":"")+r+"분":"")}
function smelt(v){return v.kind!=="icefish"?"":v.smelt===true?"빙어 있음":v.smelt===false?"빙어 없음"+(v.fish?"("+v.fish+")":""):""}
function short(t,n){t=String(t||"");return t.length>n?t.slice(0,n)+"…":t}
function ok(v){if(st.kind.length&&st.kind.indexOf(v.kind)<0)return false;var m=mins(v);if(st.dist==="near"&&!(m!=null&&m<=120))return false;if(st.dist==="far"&&!(m==null||m>120))return false;return true}
function live(v){return v.phase!=="cancelled"&&v.phase!=="ended"}
function onWeekend(v){var w=weekend();return v.phase==="permanent"||((!v.start||v.start<=w[1])&&(!v.end||v.end>=w[0]))}
function row(v,right){var r=el("div","row");r.tabIndex=0;var a=el("div");a.appendChild(el("div","ttl",v.title));
 a.appendChild(el("div","meta",[v.region,smelt(v),PH[v.phase]?PH[v.phase][0]:""].filter(Boolean).join(" · ")));if(v.status_note)a.appendChild(el("div","note",short(v.status_note,60)));r.appendChild(a);
 var b=el("div","right");b.appendChild(document.createTextNode(right[0]));b.appendChild(el("small","",right[1]));r.appendChild(b);r.onclick=function(){show(v)};r.onkeydown=function(e){if(e.key==="Enter")show(v)};return r}
function sec(root,title,small,xs,mk,empty,hi){var s=el("div","sec"+(hi?" hi":"")),h=el("h2");h.appendChild(document.createTextNode(title));h.appendChild(el("small","",small));s.appendChild(h);
 if(xs.length)xs.forEach(function(v){s.appendChild(mk(v))});else s.appendChild(el("div","empty",empty));root.appendChild(s)}
function byMin(a,b){var x=mins(a),y=mins(b);return (x==null?9999:x)-(y==null?9999:y)}
function paintList(xs){var root=$("v-list");root.replaceChildren();var w=weekend();
 var go=xs.filter(function(v){return (v.phase==="open"||v.phase==="permanent")&&onWeekend(v)}).sort(byMin);
 sec(root,"이번 주말 갈 수 있는 곳",md(w[0])+"~"+md(w[1])+" · "+go.length+"곳",go,function(v){return row(v,[hm(mins(v)),period(v)])},"아직 낚시·운영이 확인된 곳이 없습니다. 아래 결빙 대기·개장 예정을 보세요.",true);
 var wait=xs.filter(function(v){return v.phase==="waiting"||v.phase==="postponed"||v.phase==="unconfirmed"}).sort(byMin);
 sec(root,"결빙 대기 · 확인 전",wait.length+"곳",wait,function(v){return row(v,[hm(mins(v)),period(v)])},"없음");
 var plan=xs.filter(function(v){return v.phase==="planned"}).sort(function(a,b){return String(a.start).localeCompare(String(b.start))||byMin(a,b)});
 sec(root,"개장 예정 (빠른 순)",plan.length+"곳",plan,function(v){return row(v,[md(v.start)+" 시작",hm(mins(v))])},"없음");
 var off=xs.filter(function(v){return !live(v)});if(off.length){var d=el("details","off");d.appendChild(el("summary","","취소·끝남 "+off.length+"곳"));var s=el("div","sec");off.forEach(function(v){s.appendChild(row(v,[PH[v.phase][0],period(v)]))});d.appendChild(s);root.appendChild(d)}}
function paintGantt(xs){var root=$("v-gantt");root.replaceChildren();var t=st.today,from=t.slice(0,7)+"-01",y=+from.slice(0,4),m=+from.slice(5,7);
 var months=[0,1,2].map(function(i){var d=new Date(Date.UTC(y,m-1+i,1));return d.toISOString().slice(0,10)}),to=new Date(Date.UTC(y,m+2,1)).toISOString().slice(0,10);
 function pos(d){var a=Date.parse(from),b=Date.parse(to);return Math.max(0,Math.min(100,(Date.parse(d)-a)/(b-a)*100))}
 var box=el("div","gantt"),head=el("div","gm");head.appendChild(el("span","","가까운 순"));var mh=el("div","mh");months.forEach(function(d){mh.appendChild(el("span","",+d.slice(5,7)+"월"))});head.appendChild(mh);box.appendChild(head);
 xs.filter(live).sort(byMin).forEach(function(v){var r=el("div","gr");r.appendChild(el("div","gn",short(v.title.replace(/^\d{4}(~\d{4})?\s*/,"").replace(/^제?\d+회\s*/,""),14)));var tr=el("div","gt");
  if(v.start||v.end){var s=pos(v.start||from),e=pos(v.end||to),b=el("div","gb");b.style.left=s+"%";b.style.width=Math.max(1.5,e-s)+"%";b.style.background=(PH[v.phase]||["","#888"])[1];tr.appendChild(b)}
  var td=el("div","gtoday");td.style.left=pos(t)+"%";tr.appendChild(td);r.appendChild(tr);r.onclick=function(){show(v)};box.appendChild(r)});
 root.appendChild(box);var lg=el("div","legend");lg.innerHTML=["open","unconfirmed","waiting","planned"].map(function(k){return '<span class="dot" style="background:'+PH[k][1]+'"></span>'+PH[k][0]}).join("")+'<span class="dot" style="background:#e0245e;border-radius:1px;width:3px"></span>오늘';root.appendChild(lg)}
function popHtml(v){var p=PH[v.phase]||["",""];return '<div class="pop"><b>'+esc(v.title)+'</b><p><span class="tag st-'+v.phase+'">'+esc(p[0])+'</span>'+(smelt(v)?'<span class="tag">'+esc(smelt(v))+'</span>':'')+'</p>'+
 '<p>기간: '+esc(period(v))+'</p><p>장소: '+esc((v.region?v.region+" · ":"")+(v.place||""))+'</p><p>대전에서: '+esc(v.drive&&v.drive!=="미확인"?"차로 "+v.drive:"차로 시간 미확인")+(v.km!=null?" · 직선 "+v.km+"km":"")+'</p>'+(v.status_note?'<p>현재: '+esc(v.status_note)+'</p>':'')+'<p>요금: '+esc(v.cost)+'</p><p>아이: '+esc(v.kids)+'</p>'+
 '<p style="color:#7a8699">확인 '+esc(v.checked||"-")+' · '+esc(v.source||"")+'</p><div class="acts"><a target="_blank" rel="noopener noreferrer" href="'+esc(naver(v))+'">네이버 지도</a>'+(v.url?'<a class="off" target="_blank" rel="noopener noreferrer" href="'+esc(v.url)+'">공식·출처 ↗</a>':'')+'</div></div>'}
function show(v){$("modal-body").innerHTML=popHtml(v);$("modal").showModal()}
var map=null,layer=null;
function paintMap(xs){if(!window.L){$("legend").textContent="지도를 불러오지 못했습니다.";return}
 if(!map){map=L.map("map",{scrollWheelZoom:false}).setView([36.4,127.8],7);L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png",{maxZoom:18,attribution:"© OpenStreetMap"}).addTo(map);layer=L.layerGroup().addTo(map);
  L.marker([st.home.lat,st.home.lng],{icon:L.divIcon({className:"",iconSize:[16,16],html:'<div class="home"></div>'}),title:"대전"}).bindPopup("대전 (거리·시간 기준점)").addTo(map)}
 map.invalidateSize();layer.clearLayers();var pts=[[st.home.lat,st.home.lng]];
 xs.filter(live).forEach(function(v){if(v.lat==null)return;var p=PH[v.phase]||["","#888"],ic=(st.kinds[v.kind]||"📍").split(" ")[0];
  L.marker([v.lat,v.lng],{title:v.title,icon:L.divIcon({className:"",iconSize:[30,30],html:'<div class="pin" style="background:'+p[1]+'">'+ic+'</div>'})}).bindPopup(popHtml(v),{maxWidth:280,maxHeight:260,autoPanPadding:[12,12]}).addTo(layer);pts.push([v.lat,v.lng])});
 if(pts.length>1)map.fitBounds(pts,{padding:[30,30],maxZoom:10});
 $("legend").innerHTML=["open","unconfirmed","planned","waiting"].map(function(k){return '<span class="dot" style="background:'+PH[k][1]+'"></span>'+PH[k][0]}).join("")+'<span class="dot" style="background:#e0245e"></span>대전'}
function chips(id,opts,key,multi){var r=$(id);r.replaceChildren();opts.forEach(function(o){var on=multi?(o[0]==="all"?!st[key].length:st[key].indexOf(o[0])>=0):st[key]===o[0];var b=el("button","chip"+(on?" selected":""),o[1]);b.type="button";
 b.onclick=function(){if(multi){if(o[0]==="all")st[key]=[];else{var i=st[key].indexOf(o[0]);if(i>=0)st[key].splice(i,1);else st[key].push(o[0])}}else st[key]=o[0];chips(id,opts,key,multi);render()};r.appendChild(b)})}
var DIST=[["all","거리 전체"],["near","2시간 이내"],["far","2시간 넘음(1박 고려)"]],KOPTS=[];
function render(){try{localStorage.setItem("kr-outings-filter",JSON.stringify({kind:st.kind,dist:st.dist}))}catch(e){}var xs=st.data.filter(ok),k=st.kind.length+(st.dist!=="all"?1:0),fb=$("fbtn");fb.textContent=k?"필터 "+k:"필터";fb.className="fbtn"+(k?" on":"");
 $("active").textContent=k?"필터 적용 중: "+[st.dist!=="all"?DIST.filter(function(d){return d[0]===st.dist})[0][1]:"",st.kind.map(function(x){return st.kinds[x]||x}).join("·")].filter(Boolean).join(" / "):"";var ac=$("active");if(k){var cb=el("button","clr","해제");cb.type="button";cb.onclick=function(){$("fclear").onclick()};ac.appendChild(cb)}
 if(DESK.matches){paintList(xs);paintGantt(xs);paintMap(xs);return}if(st.tab==="list")paintList(xs);if(st.tab==="gantt")paintGantt(xs);if(st.tab==="map")paintMap(xs)}
function setTab(t){st.tab=t;document.querySelectorAll(".tabs button").forEach(function(b){b.className=b.dataset.tab===t?"on":""});$("v-list").hidden=t!=="list";$("v-gantt").hidden=t!=="gantt";$("v-map").hidden=t!=="map";render()}
document.querySelectorAll(".tabs button").forEach(function(b){b.onclick=function(){setTab(b.dataset.tab)}});
$("fbtn").onclick=function(){$("sheet").showModal()};$("fx").onclick=$("fdone").onclick=function(){$("sheet").close()};
$("fclear").onclick=function(){st.kind=[];st.dist="all";chips("dist",DIST,"dist",false);chips("kinds",KOPTS,"kind",true);render()};$("close").onclick=function(){$("modal").close()};
async function load(){try{var r=await fetch("/outings/places?k="+encodeURIComponent(KEYK),{cache:"no-store"});var p=await r.json();if(!r.ok||!p.ok)throw Error(p.error||("HTTP "+r.status));
 st.data=p.places||[];st.kinds=p.kinds||{};st.today=p.today;st.home=p.home;
 var ks=Object.keys(st.kinds).filter(function(k){return st.data.some(function(v){return v.kind===k})});st.kind=st.kind.filter(function(x){return ks.indexOf(x)>=0});KOPTS=[["all","전체"]].concat(ks.map(function(k){return [k,st.kinds[k]]}));
 chips("kinds",KOPTS,"kind",true);chips("dist",DIST,"dist",false);
 var lv=st.data.filter(live).length;$("sub").textContent="빙어·얼음낚시·아이 체험 · "+lv+"곳 · 갱신 "+String(p.updated||"-").slice(5,16).replace("T"," ");
 $("notice").textContent="판정 루틴이 하루 두 번 공식 공지·보도를 확인해 고칩니다. '낚시·운영 중'은 축제 개막이 아니라 얼음낚시·체험이 실제로 열린 것이 확인된 곳입니다. 얼음은 당일 바뀔 수 있으니 출발 전 공식 링크를 확인해 주세요. 차로 시간이 없으면 직선거리로 어림합니다.";
 render()}catch(e){$("v-list").replaceChildren(el("div","empty","자료를 불러오지 못했습니다: "+e.message))}}
load();
})();
</script></body></html>`;
async function outingsLink(env, origin, id) { return `${origin}/outings?k=${await sportsToken(env, id)}`; }
export async function outingsRoute(request, env, url) {
  const p = url.pathname;
  if (p === "/outings" || p === "/outings/") {
    if (!(await sportsAccess(env, url))) return sportsDenied();
    return new Response(OUTINGS_PAGE.replace("__OUT_K__", JSON.stringify(url.searchParams.get("k"))), { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "strict-origin-when-cross-origin", ...SP_NOINDEX } });
  }
  if (p === "/outings/places") {
    if (!(await sportsAccess(env, url))) return new Response(JSON.stringify({ ok: false, error: "개인 링크가 필요합니다" }), { status: 403, headers: { "Content-Type": "application/json; charset=utf-8", ...SP_NOINDEX } });
    return outingsPlaces(env);
  }
  if (p === "/outings/link" && request.method === "GET") {
    const auth = request.headers.get("authorization") || "";
    if (!env.SPORTS_ADMIN_KEY || auth !== "Bearer " + env.SPORTS_ADMIN_KEY) return new Response("forbidden", { status: 403 });
    return new Response(JSON.stringify({ ok: true, link: await outingsLink(env, url.origin, env.CHAT_ID) }), { headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...SP_NOINDEX } });
  }
  return null;
}

// ---------------------------------------------------------------- 어린이 정기 강좌(/classes) — 2026-12-12
// 집 근처 공공 기관(도서관·청소년수련관·문화의집·과학관·구청·가족센터·육아지원센터·문화원·평생학습관)의
// 몇 주~몇 달 반복되는 어린이 강좌. 하루짜리 행사는 텔레그램 알림(JOB10 등)이 맡는다.
// 자료: 공개 저장소 classes-feed/classes.json — 맥북 ~/work/scripts/kr_classes.py 가 매일 공개 공고만 모아 올린다.
// 아이 생년월·성별·집 동네는 비공개 상태 저장소(env.GH_REPO) state/kids.json 에만 두고, 판정은 여기서 해서 화면엔 ○·✗·? 만 보낸다.
// 링크 번호는 경기 달력과 같은 개인 번호(sportsToken).
const CLASSES_FEED = "https://raw.githubusercontent.com/hyuckkk/alert-collector/main/classes-feed/";
const CL_DT = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2})?$/;
const CL_HM = /^(\d{1,2}):(\d{2})$/;
const CL_TYPES = { library: "도서관", youth: "청소년 시설", science: "과학·문화·예술", office: "구청·주민센터", family: "가족·육아", lifelong: "평생학습·문화원", sports: "공공 체육센터", etc: "기타 공공" };
const CL_CATS = ["과학", "수학", "코딩·로봇", "미술·공예", "음악", "체육·놀이", "독서·글쓰기", "영어·외국어", "역사·문화", "요리", "생태·자연", "진로·체험", "기타"];
const CL_TOKEN = /^(유아([3-7])세|예비초1|초([1-6])|중([1-3])|고([1-3]))$/;
const CL_KIDW = /가족|어린이|아동|유아|초등|부모와|자녀|키즈|아이|엄마|아빠|청소년|학생|\d+\s*세|학년/;
const clNow = () => new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 16);
function clDt(v) { const s = String(v ?? "").trim().replace(" ", "T").slice(0, 16); return CL_DT.test(s) ? s : ""; }
function clDate(v) { const s = String(v ?? "").slice(0, 10); return SP_DATE.test(s) ? s : ""; }
function clHm(v) { const m = CL_HM.exec(String(v ?? "").trim()); return m && +m[1] < 24 ? m[1].padStart(2, "0") + ":" + m[2] : ""; }
// 그 날짜가 속한 학년도(3월 시작)
export function clSY(d) { const y = +d.slice(0, 4), m = +d.slice(5, 7); return m >= 3 ? y : y - 1; }
// 학년 축: 유아 N세반 = N-7(7세반 0), 초k = k, 중k = 6+k, 고k = 9+k. 그 학년도의 아이 위치 = 학년도 - 출생연도 - 6
export function clTokenLevel(t) {
  const m = CL_TOKEN.exec(String(t ?? "").replace(/\s/g, ""));
  if (!m) return null;
  if (m[2]) return +m[2] - 7;
  if (m[1] === "예비초1") return 0;
  if (m[3]) return +m[3];
  if (m[4]) return 6 + +m[4];
  return 9 + +m[5];
}
export function clKidLevel(birth, sy) { return sy - +String(birth).slice(0, 4) - 6; }
export function clLevelLabel(lv) { return lv >= 10 ? "고" + (lv - 9) : lv >= 7 ? "중" + (lv - 6) : lv >= 1 ? "초" + lv : (lv + 7) + "세"; }
// 만 나이(생일 날짜는 모르니 생일 달이면 두 값)
export function clManAges(birth, d) {
  const by = +birth.slice(0, 4), bm = +birth.slice(5, 7) || 0, y = +d.slice(0, 4), m = +d.slice(5, 7);
  if (!bm || m === bm) return [y - by - 1, y - by];
  return m > bm ? [y - by] : [y - by - 1];
}
// 여러 해석 값이 범위에 모두 들면 o, 모두 벗어나면 x, 엇갈리면 q
function clRange(vals, lo, hi) {
  const ins = vals.map((v) => (lo == null || v >= lo) && (hi == null || v <= hi));
  return ins.every(Boolean) ? "o" : ins.some(Boolean) ? "q" : "x";
}
// 한 아이 판정. cond 는 맥북 추출기가 공고 원문에서 뽑은 조건, ref 는 강좌 시작일(없으면 신청 시작일), home 은 비공개 설정.
export function clEval(kid, cond, ref, home) {
  const c = cond || {}, out = [];
  const add = (v, why) => out.push({ v, why });
  const birth = String(kid.birth || "");
  if (!/^\d{4}-\d{2}$/.test(birth)) return { v: "q", why: "아이 생년월 없음" };
  const R = clDate(ref) || clNow().slice(0, 10);
  // 출생 연도(가장 정확) → 학년 → 나이 순으로 하나만 쓴다
  if (c.birth && (c.birth.from || c.birth.to)) {
    const f = String(c.birth.from || "0000"), t = String(c.birth.to || "9999");
    const lo = f.length === 4 ? f + "-01" : f.slice(0, 7), hi = t.length === 4 ? t + "-12" : t.slice(0, 7);
    add(birth >= lo && birth <= hi ? "o" : "x", `${f.slice(0, 4)}~${t.slice(0, 4)}년생 대상`);
  } else if (c.grades && (c.grades.from || c.grades.to)) {
    const lo = clTokenLevel(c.grades.from), hi = clTokenLevel(c.grades.to);
    if ((c.grades.from && lo == null) || (c.grades.to && hi == null)) add("q", "학년 조건을 못 읽음");
    else {
      const pre = /예비/.test(String(c.grades.from) + String(c.grades.to));
      const y = Number(c.grades.year), sy0 = clSY(R);
      const sys = !pre && y >= 2020 && y <= 2035 ? [y] : (!pre && +R.slice(5, 7) <= 2 ? [sy0, sy0 + 1] : [sy0]);
      const v = clRange(sys.map((s) => clKidLevel(birth, s)), lo, hi);
      const lab = sys.map((s) => clLevelLabel(clKidLevel(birth, s))).join("→");
      add(v, `${lab} · 대상 ${c.grades.from || ""}~${c.grades.to || ""}` + (v === "q" && sys.length > 1 ? " (1~2월 강좌라 올해·새 학년 중 어느 기준인지 공고 확인)" : ""));
    }
  } else if (c.ages && (c.ages.min != null || c.ages.max != null)) {
    const D = clDate(c.ages.as_of) || R, by = +birth.slice(0, 4);
    const lo = c.ages.min == null ? null : +c.ages.min, hi = c.ages.max == null ? null : +c.ages.max;
    let vals = clManAges(birth, D);
    if (c.ages.kind === "연") vals = [+D.slice(0, 4) - by];
    else if (c.ages.kind === "세는") vals = [+D.slice(0, 4) - by + 1];
    else if (c.ages.kind !== "만") vals = [...vals, clSY(D) - by + 1, +D.slice(0, 4) - by + 1]; // '만' 없는 "N세"는 만 나이·연령반·세는 나이가 모두 맞아야 확정
    const v = clRange(vals, lo, hi);
    add(v, `${c.ages.kind === "만" ? "만 " : ""}${lo ?? ""}~${hi ?? ""}세 대상` + (v === "q" ? " (나이 기준 확인 필요)" : ""));
  } else if (!c.none) add("q", "대상 나이·학년 조건을 못 읽음");
  if (c.gender === "male" || c.gender === "female") add((c.gender === "male") === (kid.sex === "M") ? "o" : "x", c.gender === "male" ? "남자만" : "여자만");
  const res = Array.isArray(c.residence) ? c.residence.map((r) => String(r)).filter(Boolean) : [];
  if (res.length) {
    const h = home || {};
    const okRes = res.some((r) => /전국|제한\s*없/.test(r) || (h.gu && r.includes(h.gu)) || (h.dong && r.includes(h.dong)) || (/대전/.test(r) && !/동구|중구|서구|대덕구|유성구/.test(r)));
    add(okRes ? "o" : (h.gu ? "x" : "q"), "거주·재학: " + res.join(", "));
  }
  if (c.unclear) add("q", String(c.unclear).slice(0, 80));
  const x = out.find((a) => a.v === "x"), q = out.find((a) => a.v === "q");
  if (x) return { v: "x", why: x.why };
  if (q) return { v: "q", why: q.why };
  return { v: "o", why: out.map((a) => a.why).filter(Boolean).join(" · ") || "누구나" };
}
// 어른(부모)이 들을 수 있나: 성인·누구나 강좌만, 거주 조건은 아이와 같게
export function clEvalAdult(aud, cond, home) {
  if (aud !== "adult" && aud !== "all") return { v: "x", why: aud === "teen" ? "중고생 강좌" : "어린이 강좌" };
  const c = cond || {}, h = home || {};
  const res = Array.isArray(c.residence) ? c.residence.map(String).filter(Boolean) : [];
  if (res.length && !res.some((r) => /전국|제한\s*없/.test(r) || (h.gu && r.includes(h.gu)) || (h.dong && r.includes(h.dong)) || (/대전/.test(r) && !/동구|중구|서구|대덕구|유성구/.test(r))))
    return { v: h.gu ? "x" : "q", why: "거주·재학: " + res.join(", ") };
  if (c.unclear && aud === "adult") return { v: "q", why: String(c.unclear).slice(0, 80) };
  return { v: "o", why: aud === "all" ? "누구나" : "성인 강좌" };
}
// 신청 상태: soon(신청 전) · open(신청 중) · closed(신청 끝·운영 중) · tbd(신청 일정 미확인) · ended(끝남, 숨김)
export function clPhase(c, now) {
  const today = now.slice(0, 10);
  if (c.end && c.end < today) return "ended";
  if (!c.end && c.start && c.start < addDaysIso(today, -90)) return "ended";
  const as = c.apply_start ? (c.apply_start.length === 10 ? c.apply_start + "T00:00" : c.apply_start) : "";
  const ae = c.apply_end ? (c.apply_end.length === 10 ? c.apply_end + "T23:59" : c.apply_end) : "";
  if (c.rolling && (!ae || ae >= now)) return "open";
  if (as && as > now) return "soon";
  if (as) return ae ? (ae >= now ? "open" : "closed") : (c.start && c.start > today ? "open" : "closed");
  if (ae) return ae >= now ? "open" : "closed";
  return c.start && c.start <= today ? "closed" : "tbd";
}
function addDaysIso(d, n) { const x = new Date(d + "T00:00:00Z"); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); }
function clKm(a, b) {
  if (!a || !b || !Number.isFinite(+a.lat) || !Number.isFinite(+b.lat)) return null;
  const R = 6371, t = Math.PI / 180, dLa = (b.lat - a.lat) * t, dLo = (b.lng - a.lng) * t;
  const h = Math.sin(dLa / 2) ** 2 + Math.cos(a.lat * t) * Math.cos(b.lat * t) * Math.sin(dLo / 2) ** 2;
  return Math.round(20 * R * Math.asin(Math.sqrt(h))) / 10;
}
export function classesRow(c, kids, home, now) {
  const lat = Number(c.lat), lng = Number(c.lng);
  const geo = Number.isFinite(lat) && Number.isFinite(lng) && lat > 35.9 && lat < 36.8 && lng > 127 && lng < 127.7;
  const sched = (Array.isArray(c.schedule) ? c.schedule : []).slice(0, 12).map((s) => ({
    days: [...new Set((Array.isArray(s && s.days) ? s.days : []).map(Number).filter((d) => d >= 0 && d <= 6))],
    start: clHm(s && s.start), end: clHm(s && s.end), label: spStr(s && s.label, 30),
  })).filter((s) => s.days.length);
  const row = {
    id: spStr(c.id, 120), title: spStr(c.title, 140) || "강좌명 미확인",
    org: spStr(c.org, 60) || "기관 미확인", otype: CL_TYPES[c.org_type] ? c.org_type : "etc", gu: spStr(c.gu, 10),
    place: spStr(c.place, 100), address: spStr(c.address, 160), ...(geo ? { lat, lng } : {}),
    cat: CL_CATS.includes(c.category) ? c.category : "기타",
    schedule: sched, schedule_text: spStr(c.schedule_text, 160),
    dates: (Array.isArray(c.dates) ? c.dates : []).map(clDate).filter(Boolean).slice(0, 60),
    start: clDate(c.start), end: clDate(c.end), sessions: Number.isFinite(+c.sessions) && +c.sessions > 0 ? Math.round(+c.sessions) : null,
    apply_start: clDt(c.apply_start), apply_end: clDt(c.apply_end), apply_text: spStr(c.apply_text, 200), rolling: c.rolling === true,
    method: spStr(c.apply_method, 40), capacity: spStr(c.capacity, 40),
    fee: spStr(c.fee, 80) || "수강료 미확인", fee_extra: spStr(c.fee_extra, 80),
    price: /무료/.test(String(c.fee || "")) && !/\d[\d,]*\s*원/.test(String(c.fee || "")) ? "free" : /\d|유료/.test(String(c.fee || "")) ? "paid" : "unknown",
    target_text: spStr(c.target_text, 300), note: spStr(c.note, 200),
    url: /^https?:\/\//.test(String(c.url || "")) ? spStr(c.url, 500) : "", source: spStr(c.source_name || c.source, 60),
    first_seen: clDate(c.first_seen),
  };
  row.aud = ["kids", "teen", "adult", "all"].includes(c.audience) ? c.audience : "kids";
  // '누구나'라도 아이·가족 말이 전혀 없으면 어른 강좌로 본다(여성가족원 '대전시민' 요가 등이 아이 보기에 섞이던 것, 12-12)
  if (row.aud === "all" && !CL_KIDW.test(row.title + " " + row.target_text)) row.aud = "adult";
  row.grp = spStr(c.group, 80);
  row.phase = clPhase(row, now);
  row.km = geo && home ? clKm(home, { lat, lng }) : null;
  const ref = row.start || (row.apply_start || "").slice(0, 10) || now.slice(0, 10);
  row.kids = (kids || []).map((k) => (row.aud === "adult" ? { v: "x", why: "성인 강좌" } : row.aud === "teen" && !(c.cond && (c.cond.grades || c.cond.ages || c.cond.birth)) ? { v: "x", why: "중고생 강좌" } : clEval(k, c.cond, ref, home)));
  row.adult = clEvalAdult(row.aud, c.cond, home);
  return row;
}
let clKidsCache = { at: 0, data: null };
async function classesKids(env) {
  if (clKidsCache.data && Date.now() - clKidsCache.at < 300000) return clKidsCache.data;
  try {
    const r = await fetch(`https://api.github.com/repos/${env.GH_REPO}/contents/state/kids.json`, {
      headers: { authorization: `Bearer ${env.GH_TOKEN}`, accept: "application/vnd.github.raw+json", "user-agent": "telegram-relay-worker" } });
    if (r.ok) clKidsCache = { at: Date.now(), data: await r.json() };
  } catch {}
  return clKidsCache.data || { kids: [], home: null };
}
// 무료 요금제 CPU 10ms 안에 들게(1,500건이면 서버 계산 15~36ms, 12-12 실측): 워커는 무거운 자료를 풀지 않는다.
// /classes/data = 아이·집 설정(작음, 개인 링크만), /classes/feed = 공개 강좌 자료를 그대로 통과, 판정·상태 계산은 화면(브라우저)이 같은 함수로.
async function classesData(env) {
  const H = { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "private, no-store", ...SP_NOINDEX };
  const cfg = await classesKids(env), now = clNow(), sy = clSY(now.slice(0, 10));
  const kids = (Array.isArray(cfg.kids) ? cfg.kids : []).slice(0, 6).filter((k) => k && /^\d{4}-\d{2}$/.test(String(k.birth || "")))
    .map((k) => ({ label: spStr(k.label, 10) || "아이", birth: k.birth, sex: k.sex === "F" ? "F" : "M", grade: clLevelLabel(clKidLevel(k.birth, sy)) }));
  const h = cfg.home || {};
  const home = { gu: spStr(h.gu, 10), dong: spStr(h.dong, 10), ...(Number.isFinite(+h.lat) && h.lat ? { lat: +h.lat, lng: +h.lng } : {}) };
  return new Response(JSON.stringify({ ok: true, now, kids, home, types: CL_TYPES }), { headers: H });
}
async function classesFeed() {
  const r = await fetch(CLASSES_FEED + "classes.json?t=" + Math.floor(Date.now() / 600000), { cf: { cacheTtl: 600, cacheEverything: true } });
  if (!r.ok) return new Response(JSON.stringify({ ok: false, error: "classes.json HTTP " + r.status }), { status: 502, headers: { "Content-Type": "application/json; charset=utf-8", ...SP_NOINDEX } });
  return new Response(r.body, { headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "private, max-age=300", ...SP_NOINDEX } });
}
// 화면에 넣는 판정 함수 묶음(서버에서 시험한 함수 그대로)
export function classesLogic() {
  return ["const SP_DATE=" + SP_DATE + ";", "const CL_DT=" + CL_DT + ";", "const CL_HM=" + CL_HM + ";", "const CL_TOKEN=" + CL_TOKEN + ";", "const CL_KIDW=" + CL_KIDW + ";",
    "const CL_TYPES=" + JSON.stringify(CL_TYPES) + ";", "const CL_CATS=" + JSON.stringify(CL_CATS) + ";", "const spStr=" + spStr + ";", "const clNow=" + clNow + ";",
    clDt, clDate, clHm, clSY, clTokenLevel, clKidLevel, clLevelLabel, clManAges, clRange, clEval, clEvalAdult, clPhase, addDaysIso, clKm, classesRow]
    .map(String).join("\n");
}
async function classesLink(env, origin, id) { return `${origin}/classes?k=${await sportsToken(env, id)}`; }
export async function classesRoute(request, env, url) {
  const p = url.pathname;
  if (p === "/classes" || p === "/classes/") {
    if (!(await sportsAccess(env, url))) return sportsDenied();
    return new Response(CLASSES_PAGE.replace("__CL_K__", JSON.stringify(url.searchParams.get("k"))).replace("/*__CL_LOGIC__*/", () => classesLogic()), { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "strict-origin-when-cross-origin", ...SP_NOINDEX } });
  }
  if (p === "/classes/data") {
    if (!(await sportsAccess(env, url))) return new Response(JSON.stringify({ ok: false, error: "개인 링크가 필요합니다" }), { status: 403, headers: { "Content-Type": "application/json; charset=utf-8", ...SP_NOINDEX } });
    return classesData(env);
  }
  if (p === "/classes/feed") {
    if (!(await sportsAccess(env, url))) return new Response(JSON.stringify({ ok: false, error: "개인 링크가 필요합니다" }), { status: 403, headers: { "Content-Type": "application/json; charset=utf-8", ...SP_NOINDEX } });
    return classesFeed();
  }
  if (p === "/classes/link" && request.method === "GET") {
    const auth = request.headers.get("authorization") || "";
    if (!env.SPORTS_ADMIN_KEY || auth !== "Bearer " + env.SPORTS_ADMIN_KEY) return new Response("forbidden", { status: 403 });
    return new Response(JSON.stringify({ ok: true, link: await classesLink(env, url.origin, env.CHAT_ID) }), { headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...SP_NOINDEX } });
  }
  return null;
}
// 화면: Codex 자문 1안(신청 일정 중심) + 달력 탭에 2안 주간 시간표 + 목록 '기관별' 보기(3안), 2026-12-12
const CLASSES_PAGE = String.raw`<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><meta name="robots" content="noindex,nofollow,noarchive"><meta name="referrer" content="strict-origin-when-cross-origin"><link rel="stylesheet" href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css"><script src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js"></script><title>우리 동네 정기 강좌</title><style>
:root{font-family:system-ui,-apple-system,Segoe UI,Apple SD Gothic Neo,sans-serif;color:#172234;background:#f4f6fa}*{box-sizing:border-box}body{margin:0}.wrap{max-width:760px;margin:0 auto;padding:16px 12px 40px}
h1{font-size:22px;letter-spacing:-.6px;margin:0}.head{display:flex;justify-content:space-between;align-items:center;gap:10px}.sub{color:#6b7890;font-size:12px;margin-top:3px}.sub b{color:#c0392b}
.fbtn{border:1px solid #cfd9e6;background:#fff;border-radius:10px;padding:8px 12px;font-size:13px;font-weight:700;color:#24456b;cursor:pointer;white-space:nowrap}.fbtn.on{background:#24456b;color:#fff;border-color:#24456b}
.kidbar{display:flex;gap:6px;margin:12px 0 0;flex-wrap:wrap}.kid{border:1px solid #d5deea;background:#fff;color:#33445c;border-radius:20px;padding:7px 12px;font-size:13px;font-weight:700;cursor:pointer}.kid small{font-weight:500;color:#7a879a;margin-left:3px}.kid.on{background:#24456b;border-color:#24456b;color:#fff}.kid.on small{color:#cbd8ea}
.tabs{display:grid;grid-template-columns:repeat(3,1fr);background:#e7ecf3;border-radius:11px;padding:3px;margin:10px 0 10px}.tabs button{border:0;background:transparent;padding:8px 0;border-radius:9px;font-size:14px;font-weight:700;color:#5b6a80;cursor:pointer}.tabs button.on{background:#fff;color:#172234;box-shadow:0 1px 3px #0002}
.active{font-size:12px;color:#6b7890;margin:-2px 2px 8px}.seg{display:inline-flex;background:#e7ecf3;border-radius:9px;padding:2px;margin:0 0 8px}.seg button{border:0;background:transparent;padding:5px 11px;border-radius:7px;font-size:12px;font-weight:700;color:#5b6a80;cursor:pointer}.seg button.on{background:#fff;color:#172234;box-shadow:0 1px 2px #0002}
.sec{background:#fff;border:1px solid #dfe6ef;border-radius:14px;padding:2px 12px 6px;margin-bottom:12px}.sec h2{font-size:16px;margin:12px 0 4px;display:flex;justify-content:space-between;align-items:baseline;gap:8px}.sec h2 small{font-weight:500;color:#7a879a;font-size:12px}.sec.hi{border-color:#9fc3e6;background:#f5f9fe}
.dh{display:grid;grid-template-columns:minmax(0,1fr) 54px 50px 14px;gap:6px;align-items:end;font-size:12px;font-weight:800;color:#3c5a80;margin:10px 0 0;padding-top:8px;border-top:1px solid #eef2f7}.sec h2+.dh{border-top:0;padding-top:0}.dh .kh{font-weight:600;color:#97a3b4;font-size:11px;display:flex;justify-content:space-between;padding:0 2px}
.row{display:grid;grid-template-columns:44px minmax(0,1fr) 54px 50px 14px;gap:6px;align-items:center;min-height:44px;padding:6px 0;border-bottom:1px solid #f0f3f7;cursor:pointer}.row.open{border-bottom:0}
.tm{font-size:14px;font-weight:800;color:#24456b;font-variant-numeric:tabular-nums}.tm.q{color:#a3adbb;font-weight:600;font-size:12px}.tm.hot{color:#c0392b}
.ttl{font-size:14px;font-weight:650;line-height:1.35;min-width:0;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}.ttl a{color:#172234;text-decoration:none}.ttl a:hover{text-decoration:underline}.ttl .o2{font-size:12px;font-weight:500;color:#7a879a;margin-left:5px}
.mk{display:flex;justify-content:space-between;font-size:14px;font-weight:800;padding:0 2px}.mk .o{color:#1f8a4c}.mk .x{color:#c3cad4}.mk .q{color:#c98a12}.mk .sel{outline:2px solid #24456b33;border-radius:4px}
.tl{font-size:12px;color:#6b7890;text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums}.chev{color:#a3adbb;font-size:15px;text-align:center}
.det{background:#f7f9fc;border:1px solid #e3e9f1;border-radius:11px;padding:10px 12px;margin:0 0 8px;font-size:13px;line-height:1.55;color:#33445c}.det p{margin:0 0 3px}.det b{color:#172234}.det a{color:#1f6fb0;font-weight:650;text-decoration:none}
.why{margin-top:5px;display:grid;grid-template-columns:auto 1fr;gap:1px 8px;font-size:12.5px}.why .o{color:#1f8a4c;font-weight:800}.why .x{color:#9aa4b2;font-weight:800}.why .q{color:#c98a12;font-weight:800}
.btns{display:flex;flex-wrap:wrap;gap:6px;margin-top:8px}.btns a{background:#246eac;color:#fff!important;padding:7px 10px;border-radius:8px;font-size:12.5px}.btns a.nv{background:#03c75a}
.det details{margin-top:6px;font-size:12px;color:#5d6b82}.det summary{cursor:pointer;font-weight:700}
.empty{color:#7a879a;font-size:13px;padding:12px 2px}.more1{border:0;background:none;color:#1f6fb0;font-size:13px;font-weight:700;padding:8px 2px;cursor:pointer}
.og{font-size:13px;font-weight:800;color:#24456b;background:#eef3f9;border-radius:8px;padding:6px 9px;margin:12px 0 2px;display:flex;justify-content:space-between}.og a{color:#1f7a4a;font-weight:650;font-size:12px;text-decoration:none}
.cal{background:#fff;border:1px solid #dfe6ef;border-radius:14px;padding:12px}.calnav{display:flex;justify-content:space-between;align-items:center;margin-bottom:8px}.calnav b{font-size:15px}.calnav button{border:1px solid #d7e0ed;background:#fff;border-radius:9px;padding:6px 11px;cursor:pointer;font-size:14px}
.days{display:grid;grid-template-columns:repeat(7,1fr);gap:4px}.dhd{text-align:center;font-size:11px;color:#7a8799;padding-bottom:4px}.dhd:first-child{color:#df6565}.dhd:nth-child(7){color:#466fc3}
.day{border:1px solid transparent;background:#f6f8fb;border-radius:9px;min-height:58px;padding:4px 0;text-align:center;cursor:pointer;color:#364458;display:flex;flex-direction:column;align-items:center;gap:1px;font:inherit}.day.out{visibility:hidden}.day.past{opacity:.45}.day.today{border-color:#f0a35e}.day.chosen{border-color:#2c80c5;background:#ecf5ff}.day .n{font-size:12px;font-weight:700}.day .s{font-size:10.5px;font-weight:800;color:#c0392b}.day .e{font-size:10.5px;font-weight:800;color:#a8661a}.day .l{font-size:10.5px;color:#8a95a6}
.calopt{display:flex;justify-content:space-between;align-items:center;margin:8px 2px 0;font-size:12px;color:#6b7890}.calopt label{display:flex;gap:5px;align-items:center;cursor:pointer}.lg i{font-style:normal;font-weight:800}.lg .s{color:#c0392b}.lg .e{color:#a8661a}
.wk{background:#fff;border:1px solid #dfe6ef;border-radius:14px;padding:10px 10px 12px;overflow-x:auto}.wkin{position:relative;min-width:680px}.wkax{display:grid;margin-left:28px;font-size:10.5px;color:#8a95a6;height:16px;position:relative}.wkax span{position:absolute;transform:translateX(-50%)}
.wkr{display:flex;border-top:1px solid #eef2f7}.wkd{width:28px;flex:none;font-size:12px;font-weight:800;color:#4a5a72;padding-top:6px}.wkd.sat{color:#466fc3}.wkd.sun{color:#df6565}.wkl{position:relative;flex:1;min-height:30px}
.bar{position:absolute;height:24px;border-radius:6px;background:#dce8f6;border:1px solid #a9c4e4;color:#1d3d63;font-size:11px;font-weight:700;padding:3px 5px;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;cursor:pointer}.bar.act{background:#24456b;border-color:#24456b;color:#fff}
#gmap{height:62vh;min-height:360px;border-radius:12px;z-index:0}.mapnote{color:#6b7890;font-size:12px;margin:8px 2px}.pin{display:flex;align-items:center;justify-content:center;border-radius:50%;color:#fff;font-weight:800;font-size:12px;border:2px solid #fff;box-shadow:0 1px 4px #0006}.pop li{margin:2px 0}.pop ul{padding-left:16px;margin:4px 0}.nvb{display:inline-block;padding:6px 9px;border-radius:8px;font-weight:700;font-size:12px;text-decoration:none;background:#03c75a;color:#fff!important;margin:6px 0}
details.more{margin-top:14px;font-size:12px;color:#5d6b82}details.more summary{cursor:pointer;font-weight:700;color:#4a5a72;padding:6px 0}.src{line-height:1.7}.src b{color:#2c3a52}.lock{color:#8a95a6;font-size:11px;margin-top:10px}
#sheet{border:0;position:fixed;inset:auto 0 0 0;margin:0 auto;width:100%;max-width:760px;border-radius:18px 18px 0 0;max-height:84vh;overflow:auto;padding:16px 16px 22px;box-shadow:0 24px 80px #142a4b55}#sheet::backdrop{background:#15284690}#sheet h3{margin:0 0 12px;font-size:17px;display:flex;justify-content:space-between}fieldset{border:0;margin:0 0 14px;padding:0}legend{font-size:12px;font-weight:750;color:#526078;margin-bottom:8px}.chips{display:flex;gap:6px;flex-wrap:wrap}.chip{border:1px solid #dce4ee;background:#f8fafc;color:#3b4a62;padding:7px 10px;border-radius:9px;cursor:pointer;font-size:13px}.chip small{color:#8a95a6;margin-left:3px}.chip.selected{background:#e6f1fc;border-color:#3c82ce;color:#13538d;font-weight:800}
.sheetbtns{display:flex;gap:8px;margin-top:6px;position:sticky;bottom:-22px;background:#fff;padding:8px 0 0}.sheetbtns button{flex:1;border:0;border-radius:10px;padding:11px;font-size:14px;font-weight:700;cursor:pointer}#fclear{background:#eef2f7;color:#3b4a62}#fdone{background:#24456b;color:#fff}.clr{border:1px solid #cfd9e6;background:#fff;border-radius:7px;padding:2px 8px;font-size:12px;font-weight:700;color:#24456b;cursor:pointer;margin-left:6px}
@media(min-width:1000px){.wrap{max-width:1760px;padding:20px 28px 40px}.tabs{display:none}.desk{display:grid;grid-template-columns:minmax(0,1.75fr) minmax(360px,1fr);gap:20px;align-items:start}
.desk>section[hidden],.side>section[hidden]{display:block!important}.side{position:sticky;top:12px;display:flex;flex-direction:column;gap:12px;max-height:calc(100vh - 24px);overflow:auto}
.row,.dh{grid-template-columns:48px minmax(200px,1fr) 128px 132px 84px 56px 50px 12px}.row .xc,.dh .xc{display:block}.dh>span:first-child{grid-column:span 2}.ttl .o2{display:none}
.xc{font-size:12.5px;color:#4a5a72;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}#daylist{display:none}
#sheet{inset:0 0 0 auto;margin:0;height:100vh;max-height:none;width:420px;border-radius:18px 0 0 18px}#gmap{height:calc(100vh - 560px);min-height:280px}}
.xc{display:none}
.sc-adult .row,.sc-adult .dh{grid-template-columns:44px minmax(0,1fr) 34px 50px 14px}.sc-all .row,.sc-all .dh{grid-template-columns:44px minmax(0,1fr) 74px 50px 14px}
.row.grp .ttl{font-weight:750}.row.grp .ttl small{font-weight:500;color:#7a879a;margin-left:5px;font-size:12px}.gwrap{border-left:3px solid #dfe8f3;margin:0 0 6px 8px;padding-left:8px}
@media(min-width:1000px){.sc-adult .row,.sc-adult .dh{grid-template-columns:48px minmax(200px,1fr) 128px 132px 84px 34px 50px 12px}.sc-all .row,.sc-all .dh{grid-template-columns:48px minmax(200px,1fr) 128px 132px 84px 74px 50px 12px}}</style></head><body><main class="wrap sc-kids" id="main">
<div class="head"><div><h1>우리 동네 정기 강좌</h1><div class="sub" id="sub">불러오는 중…</div></div><button class="fbtn" id="fbtn" type="button">필터</button></div>
<div class="kidbar" id="kidbar"></div>
<nav class="tabs" role="tablist"><button type="button" data-tab="list" class="on">목록</button><button type="button" data-tab="cal">달력</button><button type="button" data-tab="map">지도</button></nav>
<div class="active" id="active"></div>
<div class="desk"><section id="v-list"></section><div class="side">
<section id="v-cal" hidden><div class="seg" id="calseg"><button type="button" data-m="month" class="on">신청 달력</button><button type="button" data-m="week">주간 시간표</button></div>
<div id="c-month"><div class="cal"><div class="calnav"><button id="prev" aria-label="이전 달">‹</button><b id="mlabel"></b><button id="next" aria-label="다음 달">›</button></div><div class="days" id="days"></div>
<div class="calopt"><span class="lg"><i class="s">시작</i> 신청 시작 · <i class="e">마감</i> 신청 마감</span><label><input type="checkbox" id="lessons">수업 함께 보기</label></div></div><div id="daylist" style="margin-top:12px"></div></div>
<div id="c-week" hidden><div class="wk"><div class="wkin" id="wkin"></div></div><p class="mapnote" id="wknote"></p></div></section>
<section id="v-map" hidden><div id="gmap"></div><p class="mapnote" id="map-note"></p></section></div></div>
<details class="more"><summary>자료 출처 · 안내</summary><div class="src" id="sources"></div><p>집 근처 공공 기관(도서관·평생학습원·청소년수련관·청소년문화의집·과학관·교육문화원·문화원·주민센터·공공 체육센터)의 여러 회차 강좌를 모았습니다. 처음엔 아이 강좌만 보이고, [어른] 칩이나 필터의 '대상'으로 어른 강좌를 볼 수 있습니다. 하루짜리 행사는 텔레그램 알림으로 갑니다. 아이 판정은 공고의 학년·나이·성별·거주 조건으로 자동 계산하며, 기준이 애매하면 ?(확인 필요)로 둡니다. 신청 일시·정원은 바뀔 수 있으니 신청 전에 원문을 확인해 주세요.</p></details>
<p class="lock">가족 전용 개인 링크입니다.</p>
</main>
<dialog id="sheet"><h3>필터 <button type="button" class="chip" id="fx">닫기</button></h3>
<fieldset><legend>대상</legend><div class="chips" id="f-scope"></div></fieldset>
<fieldset><legend>아이를 고른 뒤 확인 필요(?) 강좌도</legend><div class="chips"><button type="button" class="chip" id="qbtn"></button></div></fieldset>
<fieldset><legend>신청 상태</legend><div class="chips" id="f-phase"></div></fieldset>
<fieldset><legend>기관(센터)</legend><div class="chips" id="f-org"></div></fieldset>
<fieldset><legend>기관 종류</legend><div class="chips" id="f-otype"></div></fieldset>
<fieldset><legend>분야</legend><div class="chips" id="f-cat"></div></fieldset>
<fieldset><legend>요일</legend><div class="chips" id="f-day"></div></fieldset>
<fieldset><legend>수강료</legend><div class="chips" id="f-price"></div></fieldset>
<fieldset id="fs-dist"><legend>집에서 거리(직선)</legend><div class="chips" id="f-dist"></div></fieldset>
<div class="sheetbtns"><button type="button" id="fclear">모두 해제</button><button type="button" id="fdone">적용</button></div></dialog><script>
(function(){
"use strict";
/*__CL_LOGIC__*/
var KEYK=__CL_K__;
var S={scope:"kids",data:[],kids:[],types:{},kid:-1,showQ:false,phase:[],org:[],otype:[],cat:[],day:[],price:[],dist:[],view:"date",tab:"list",calMode:"month",lessons:false,calMonth:"",selected:"",open:"",openG:{},home:null,loading:true,firstOpen:true};
var WD=["일","월","화","수","목","금","토"],DESK=window.matchMedia("(min-width:1000px)");try{DESK.addEventListener("change",function(){render()})}catch(e){}
var PH=[["all","전체"],["soon","곧·이후 신청 시작"],["open","지금 신청 중"],["closed","운영 중(신청 끝)"],["tbd","신청 일정 미정"]];
var DAYS=[["all","전체"],["wk","평일"],["sat","토요일"],["sun","일요일"]],PRICES=[["all","전체"],["free","무료"],["paid","유료"],["unknown","미확인"]],DIST=[["all","전체"],["3","3km 안"],["6","6km 안"],["10","10km 안"]];
try{var SV=JSON.parse(localStorage.getItem("kr-classes-filter")||"null");if(SV){["phase","org","otype","cat","day","price","dist"].forEach(function(k){if(Array.isArray(SV[k]))S[k]=SV[k]});S.kid=typeof SV.kid==="number"?SV.kid:-1;S.scope=["kids","adult","all"].indexOf(SV.scope)>=0?SV.scope:"kids";S.showQ=!!SV.showQ;S.view=SV.view==="org"?"org":"date";S.lessons=!!SV.lessons}}catch(e){}
function el(t,c,x){var n=document.createElement(t);if(c)n.className=c;if(x!=null)n.textContent=String(x);return n}
function $(i){return document.getElementById(i)}
function esc(t){return String(t==null?"":t).replace(/[&<>"']/g,function(c){return{"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]})}
function nowS(){return new Date(Date.now()+9*3600000).toISOString().slice(0,16)}
function today(){return nowS().slice(0,10)}
function addDays(d,n){var x=new Date(d+"T00:00:00Z");x.setUTCDate(x.getUTCDate()+n);return x.toISOString().slice(0,10)}
function monthAdd(v,n){var a=v.split("-").map(Number);return new Date(Date.UTC(a[0],a[1]-1+n,1)).toISOString().slice(0,7)}
function wd(d){return new Date(d.slice(0,10)+"T00:00:00Z").getUTCDay()}
function md(d){return d?(+d.slice(5,7))+"/"+(+d.slice(8,10)):""}
function mdw(d){return md(d)+" ("+WD[wd(d)]+")"}
function hm(d){return d&&d.length>10?d.slice(11,16):""}
function dStr(y,m,d){return y+"-"+String(m).padStart(2,"0")+"-"+String(d).padStart(2,"0")}
function naver(v){return "https://map.naver.com/p/search/"+encodeURIComponent((/대전|세종/.test(v.org)?"":"대전 ")+v.org)}
function kidOk(v){if(S.scope==="all")return true;if(S.scope==="adult")return v.aud==="adult"||v.aud==="all";if(v.aud!=="kids"&&v.aud!=="all")return false;if(S.kid<0||!v.kids[S.kid])return true;var r=v.kids[S.kid].v;return r==="o"||(S.showQ&&r==="q")}
function who(){return S.scope==="adult"?[{label:"어른",i:-2}]:S.kids.map(function(k,i){return{label:k.label,i:i}}).concat(S.scope==="all"?[{label:"어른",i:-2}]:[])}
function verd(v,i){return i===-2?(v.adult||{v:"x"}):(v.kids[i]||{v:"q"})}
function days(v){var s={};v.schedule.forEach(function(x){x.days.forEach(function(d){s[d]=1})});v.dates.forEach(function(d){s[wd(d)]=1});return s}
function dayOk(v){if(!S.day.length)return true;var s=days(v);return S.day.some(function(k){return k==="wk"?[1,2,3,4,5].some(function(d){return s[d]}):k==="sat"?s[6]:s[0]})}
function phaseKey(v){return v.phase==="soon"?"soon":v.phase}
function pass(v,skip){return (skip==="kid"||kidOk(v))&&(skip==="phase"||!S.phase.length||S.phase.indexOf(phaseKey(v))>=0)&&(skip==="org"||!S.org.length||S.org.indexOf(v.org)>=0)&&(skip==="otype"||!S.otype.length||S.otype.indexOf(v.otype)>=0)&&(skip==="cat"||!S.cat.length||S.cat.indexOf(v.cat)>=0)&&(skip==="day"||dayOk(v))&&(skip==="price"||!S.price.length||S.price.indexOf(v.price)>=0)&&(skip==="dist"||!S.dist.length||(v.km!=null&&v.km<=Math.max.apply(null,S.dist.map(Number))))}
function filtered(){return S.data.filter(function(v){return pass(v)})}
function nf(){return S.phase.length+S.org.length+S.otype.length+S.cat.length+S.day.length+S.price.length+S.dist.length}
function sched(v){if(v.schedule.length){var g={},o=[];v.schedule.forEach(function(x){var d=x.days.slice().sort(function(a,b){return(a||7)-(b||7)}).map(function(i){return WD[i]}).join("·");var k=(x.label?x.label+" ":"")+d;if(!(k in g)){g[k]=[];o.push(k)}g[k].push(x)});return o.map(function(k){var xs=g[k];if(xs.length===1){var x=xs[0];return k+(x.start?" "+x.start+(x.end?"~"+x.end:""):"")}return k+" "+xs.map(function(x){return x.start||"?"}).join("·")}).join(" / ")}return v.schedule_text||(v.dates.length?v.dates.slice(0,6).map(md).join(", ")+(v.dates.length>6?" 외":""):"요일·시간 미확인")}
function period(v){return v.start||v.end?(md(v.start)||"?")+"~"+(md(v.end)||"?")+(v.sessions?" ("+v.sessions+"회)":""):(v.sessions?v.sessions+"회":"기간 미확인")}
function applyTxt(v){if(v.rolling)return "상시 접수"+(v.apply_end?" ~"+md(v.apply_end):"");if(!v.apply_start&&!v.apply_end)return v.apply_text||"신청 일정 미확인";return (v.apply_start?mdw(v.apply_start)+(hm(v.apply_start)?" "+hm(v.apply_start):""):"?")+" ~ "+(v.apply_end?mdw(v.apply_end)+(hm(v.apply_end)?" "+hm(v.apply_end):""):"?")}
function marks(v){var m=el("div","mk");who().forEach(function(w){var r=verd(v,w.i);var s=el("span",r.v+(S.kid===w.i&&S.scope==="kids"?" sel":""),r.v==="o"?"○":r.v==="x"?"✗":"?");s.title=w.label+": "+(r.why||"");m.appendChild(s)});return m}
function head(t){var h=el("div","dh");h.appendChild(el("span","",t));["기관","요일·시간","수강료"].forEach(function(x){h.appendChild(el("span","xc",x))});var kh=el("span","kh");who().forEach(function(w){kh.appendChild(el("span","",w.i===-2?(S.scope==="adult"?"어른":"어"):w.label.slice(0,1)))});h.appendChild(kh);h.appendChild(el("span",""));h.appendChild(el("span",""));return h}
function row(v,lead,hot,tail){var w=el("div");var r=el("div","row"+(S.open===v.id?" open":""));r.tabIndex=0;r.dataset.id=v.id;
 r.appendChild(el("span","tm"+(lead?"":" q")+(hot?" hot":""),lead||"–"));var t=el("div","ttl");if(v.url){var a=el("a","",v.title);a.href=v.url;a.target="_blank";a.rel="noopener noreferrer";a.onclick=function(e){e.stopPropagation()};t.appendChild(a)}else t.appendChild(document.createTextNode(v.title));t.appendChild(el("span","o2",v.org.replace(/^(유성구|서구)\s+/,"")));t.title=v.title+" · "+v.org;r.appendChild(t);
 r.appendChild(el("span","xc",v.org));r.appendChild(el("span","xc",sched(v)));r.appendChild(el("span","xc",v.price==="free"?"무료":v.fee.replace(/수강료\s*/,"")));
 r.appendChild(marks(v));r.appendChild(el("span","tl",tail||""));r.appendChild(el("span","chev",S.open===v.id?"⌄":"›"));
 r.onclick=function(){S.open=S.open===v.id?"":v.id;S.firstOpen=false;render()};r.onkeydown=function(e){if(e.key==="Enter")r.onclick()};w.appendChild(r);if(S.open===v.id)w.appendChild(detail(v));return w}
function detail(v){var d=el("div","det");var p1=el("p");var b=el("b","",v.org);p1.appendChild(b);if(v.place)p1.appendChild(document.createTextNode(" · "+v.place));if(v.km!=null)p1.appendChild(document.createTextNode(" · 집에서 "+v.km+"km"));d.appendChild(p1);
 d.appendChild(el("p","",sched(v)+" · "+period(v)));d.appendChild(el("p","",v.fee+(v.fee_extra?" · "+v.fee_extra:"")));
 var p4=el("p");p4.appendChild(el("b","","신청 "));p4.appendChild(document.createTextNode(applyTxt(v)+(v.method?" · "+v.method:"")+(v.capacity?" · "+v.capacity:"")));d.appendChild(p4);
 var ws=who();if(ws.length){var w=el("div","why");ws.forEach(function(x){var r=verd(v,x.i);w.appendChild(el("span",r.v,x.label+" "+(r.v==="o"?"○":r.v==="x"?"✗":"?")));w.appendChild(el("span","",r.why||""))});d.appendChild(w)}
 if(v.note)d.appendChild(el("p","",v.note));
 var bt=el("div","btns");if(v.url){var a=el("a","","원문 보기 ↗");a.href=v.url;a.target="_blank";a.rel="noopener noreferrer";bt.appendChild(a)}var n=el("a","nv","네이버 지도");n.href=naver(v);n.target="_blank";n.rel="noopener noreferrer";bt.appendChild(n);d.appendChild(bt);
 if(v.target_text||v.apply_text){var dt=el("details");dt.appendChild(el("summary","","대상·신청 원문"));if(v.target_text)dt.appendChild(el("p","","대상: "+v.target_text));if(v.apply_text)dt.appendChild(el("p","","신청: "+v.apply_text));dt.appendChild(el("p","","출처: "+(v.source||"-")+(v.first_seen?" · "+md(v.first_seen)+" 처음 수집":"")));d.appendChild(dt)}
 return d}
function groupBy(items,keyf){var g={},order=[];items.forEach(function(v){var k=keyf(v);if(!(k in g)){g[k]=[];order.push(k)}g[k].push(v)});return order.map(function(k){return[k,g[k]]})}
function grow(xs,key,lead,hot,tail,name){var w=el("div"),v0=xs[0],open=S.openG[key];var r=el("div","row grp");r.tabIndex=0;r.appendChild(el("span","tm"+(lead?"":" q")+(hot?" hot":""),lead||"–"));var t=el("div","ttl",name||v0.grp);t.appendChild(el("small","",xs.length+(v0.otype==="sports"?"개 반":"개 강좌")));r.appendChild(t);
 r.appendChild(el("span","xc",v0.org));r.appendChild(el("span","xc",""));r.appendChild(el("span","xc",""));var m=el("div","mk");who().forEach(function(x){var vs=xs.map(function(v){return verd(v,x.i).v}),b=vs.indexOf("o")>=0?"o":vs.indexOf("q")>=0?"q":"x";m.appendChild(el("span",b,b==="o"?"○":b==="x"?"✗":"?"))});r.appendChild(m);r.appendChild(el("span","tl",tail||""));r.appendChild(el("span","chev",open?"⌄":"›"));
 r.onclick=function(){S.openG[key]=!open;render()};w.appendChild(r);if(open){var g=el("div","gwrap");xs.forEach(function(v){g.appendChild(row(v,"",false,""))});w.appendChild(g)}return w}
function section(root,title,small,items,keyf,headf,leadf,tailf,hotf){if(!items.length)return 0;var s=el("div","sec"),h=el("h2");h.appendChild(document.createTextNode(title));h.appendChild(el("small","",small||items.length+"건"));s.appendChild(h);
 groupBy(items,keyf).forEach(function(a){s.appendChild(head(headf(a[0],a[1])));var done={},cnt={};a[1].forEach(function(v){var k=v.org+"|"+(v.apply_start||"");cnt[k]=(cnt[k]||0)+1});
 var gk=function(v){if(v.grp)return v.grp;var k=v.org+"|"+(v.apply_start||"");return cnt[k]>=4?v.org+(v.apply_start?" 강좌 접수":" 강좌"):""};
 a[1].forEach(function(v){var g=gk(v);if(g){if(done[g])return;done[g]=1;var xs=a[1].filter(function(x){return gk(x)===g});if(!v.grp)xs.forEach(function(x){x._g=g});if(xs.length>1){s.appendChild(grow(xs,a[0]+"|"+g,leadf(v),hotf&&hotf(v),tailf(v),g));return}}if(S.firstOpen&&!S.open){S.open=v.id}s.appendChild(row(v,leadf(v),hotf&&hotf(v),tailf(v)))})});root.appendChild(s);return items.length}
function paintList(items){var root=$("v-list");root.replaceChildren();var sg=el("div","seg");[["date","신청일순"],["org","기관별"]].forEach(function(a){var b=el("button",S.view===a[0]?"on":"",a[1]);b.type="button";b.onclick=function(){S.view=a[0];render()};sg.appendChild(b)});root.appendChild(sg);
 var t=today(),now=nowS(),wk=addDays(t,7);
 if(S.selected){var sx=dayItems(items,S.selected),ss=el("div","sec hi"),sh=el("h2");sh.appendChild(document.createTextNode("선택한 날짜 "+mdw(S.selected)));var cx=el("button","clr","해제");cx.type="button";cx.onclick=function(){S.selected="";render()};sh.appendChild(cx);ss.appendChild(sh);
  [["신청 시작",sx.start],["신청 마감",sx.end],["수업",sx.lesson]].forEach(function(a){if(!a[1].length)return;ss.appendChild(head(a[0]+" "+a[1].length+"건"));a[1].forEach(function(v){ss.appendChild(row(v,a[0]==="신청 시작"?hm(v.apply_start):a[0]==="신청 마감"?hm(v.apply_end):lessonTime(v,S.selected),a[0]==="신청 시작",""))})});
  if(!sx.start.length&&!sx.end.length&&!sx.lesson.length)ss.appendChild(el("div","empty","이 날짜엔 신청·수업 일정이 없습니다."));root.appendChild(ss)}
 if(!items.length){root.appendChild(el("div","sec")).appendChild(el("div","empty",S.data.length?"조건에 맞는 강좌가 없습니다. 아이 칩이나 필터를 풀어 보세요.":"아직 모은 강좌가 없습니다."));return}
 if(S.view==="org"){var orgs=groupBy(items.slice().sort(function(a,b){return a.org.localeCompare(b.org,"ko")||rank(a)-rank(b)||key(a).localeCompare(key(b))}),function(v){return v.org});
  var s=el("div","sec"),h=el("h2");h.appendChild(document.createTextNode("기관별"));h.appendChild(el("small","",orgs.length+"곳 · "+items.length+"건"));s.appendChild(h);
  orgs.forEach(function(o){var og=el("div","og");og.appendChild(el("span","",o[0]+" · "+o[1].length+"건"));var a=el("a","","지도");a.href=naver(o[1][0]);a.target="_blank";a.rel="noopener noreferrer";og.appendChild(a);s.appendChild(og);s.appendChild(head(""));
   o[1].forEach(function(v){s.appendChild(row(v,v.phase==="soon"?md(v.apply_start):v.phase==="open"?"신청중":v.phase==="closed"?"운영":"미정",v.phase==="open",v.phase==="soon"?hm(v.apply_start):v.phase==="open"&&v.apply_end?"~"+md(v.apply_end):v.end?"~"+md(v.end):""))})});root.appendChild(s);return}
 var soon=items.filter(function(v){return v.phase==="soon"&&v.apply_start.slice(0,10)<=wk}).sort(function(a,b){return a.apply_start.localeCompare(b.apply_start)});
 var open=items.filter(function(v){return v.phase==="open"}).sort(function(a,b){return (a.apply_end||"9999").localeCompare(b.apply_end||"9999")});
 var later=items.filter(function(v){return v.phase==="soon"&&v.apply_start.slice(0,10)>wk}).sort(function(a,b){return a.apply_start.localeCompare(b.apply_start)});
 var rest=items.filter(function(v){return v.phase==="closed"||v.phase==="tbd"}).sort(function(a,b){return (a.phase==="tbd"?0:1)-(b.phase==="tbd"?0:1)||(a.start||"9999").localeCompare(b.start||"9999")});
 var n=0;n+=section(root,"곧 신청 시작","7일 안 · "+soon.length+"건",soon,function(v){return v.apply_start.slice(0,10)},function(k){return mdw(k)},function(v){return hm(v.apply_start)},function(v){return v.apply_end?"~"+md(v.apply_end):""},function(v){return /선착/.test(v.method)});
 n+=section(root,"지금 신청 중","마감 가까운 순 · "+open.length+"건",open,function(v){return v.apply_end?v.apply_end.slice(0,10):"~"},function(k){return k==="~"?"마감일 미확인·상시":mdw(k)+" 마감"},function(v){return hm(v.apply_end)||(v.apply_end?"종일":"")},function(v){return v.start?md(v.start)+"~":""},function(v){return v.apply_end&&v.apply_end.slice(0,10)<=addDays(t,2)});
 n+=section(root,"이후 신청 예정",later.length+"건",later,function(v){return v.apply_start.slice(0,10)},function(k){return mdw(k)},function(v){return hm(v.apply_start)},function(v){return v.apply_end?"~"+md(v.apply_end):""});
 var tbd=rest.filter(function(v){return v.phase==="tbd"}),run=rest.filter(function(v){return v.phase==="closed"});
 n+=section(root,"신청 일정 미정",tbd.length+"건",tbd,function(){return ""},function(){return "공고만 있고 신청 날짜가 없음"},function(){return ""},function(v){return v.start?md(v.start)+"~":""});
 n+=section(root,"운영 중 · 신청 끝",run.length+"건",run,function(){return ""},function(){return "다음 기수 모집 때 위로 올라옵니다"},function(){return ""},function(v){return v.end?"~"+md(v.end):""});
 if(S.kid>=0&&!S.showQ){var qn=S.data.filter(function(v){return pass(v,"kid")&&v.kids[S.kid]&&v.kids[S.kid].v==="q"}).length;if(qn){var mb=el("button","more1","확인 필요(?) "+qn+"건도 보기");mb.type="button";mb.onclick=function(){S.showQ=true;render()};root.appendChild(mb)}}}
function rank(v){return {soon:0,open:1,tbd:2,closed:3}[v.phase]||4}
function key(v){return v.apply_start||v.apply_end||v.start||"9999"}
function runsOn(v,d){if(v.start&&d<v.start)return false;if(v.end&&d>v.end)return false;if(!v.start&&!v.end&&!v.dates.length)return false;if(v.dates.length)return v.dates.indexOf(d)>=0;var w=wd(d);return v.schedule.some(function(x){return x.days.indexOf(w)>=0})}
function lessonTime(v,d){var w=wd(d);var x=v.schedule.filter(function(s){return s.days.indexOf(w)>=0})[0];return x&&x.start?x.start:""}
function dayItems(items,d){return{start:items.filter(function(v){return v.apply_start&&v.apply_start.slice(0,10)===d}),end:items.filter(function(v){return v.apply_end&&v.apply_end.slice(0,10)===d&&!v.rolling}),lesson:S.lessons||DESK.matches?items.filter(function(v){return runsOn(v,d)}):[]}}
function paintCal(items){$("c-month").hidden=S.calMode!=="month";$("c-week").hidden=S.calMode!=="week";document.querySelectorAll("#calseg button").forEach(function(b){b.className=b.dataset.m===S.calMode?"on":""});$("lessons").checked=S.lessons;
 if(S.calMode==="week"){paintWeek(items);return}
 var m=S.calMonth,a=m.split("-").map(Number),y=a[0],mo=a[1],first=new Date(Date.UTC(y,mo-1,1)).getUTCDay(),n=new Date(Date.UTC(y,mo,0)).getUTCDate(),t=today();
 $("mlabel").textContent=y+"년 "+mo+"월";var g=$("days");g.replaceChildren();WD.forEach(function(w){g.appendChild(el("div","dhd",w))});
 for(var i=0;i<Math.ceil((first+n)/7)*7;i++){var day=i-first+1,ok=day>=1&&day<=n,date=ok?dStr(y,mo,day):"";var b=el("button","day"+(ok?"":" out")+(date&&date<t?" past":"")+(date===t?" today":"")+(date===S.selected?" chosen":""));b.type="button";b.disabled=!ok;b.appendChild(el("span","n",ok?day:""));
  if(ok){var di=dayItems(items,date);if(di.start.length)b.appendChild(el("span","s","시작 "+di.start.length));if(di.end.length)b.appendChild(el("span","e","마감 "+di.end.length));if(S.lessons&&di.lesson.length)b.appendChild(el("span","l","수업 "+di.lesson.length));(function(d){b.onclick=function(){S.selected=S.selected===d?"":d;render()}})(date)}g.appendChild(b)}
 var dl=$("daylist");dl.replaceChildren();if(S.selected&&!DESK.matches){var sx=dayItems(items,S.selected),s=el("div","sec"),h=el("h2");h.appendChild(document.createTextNode(mdw(S.selected)));s.appendChild(h);
  [["신청 시작",sx.start],["신청 마감",sx.end],["수업",sx.lesson]].forEach(function(a){if(!a[1].length)return;s.appendChild(head(a[0]+" "+a[1].length+"건"));a[1].forEach(function(v){s.appendChild(row(v,a[0]==="신청 시작"?hm(v.apply_start):a[0]==="신청 마감"?hm(v.apply_end):lessonTime(v,S.selected),a[0]==="신청 시작",""))})});
  if(!sx.start.length&&!sx.end.length&&!sx.lesson.length)s.appendChild(el("div","empty","이 날짜엔 신청"+(S.lessons?"·수업":"")+" 일정이 없습니다."));dl.appendChild(s)}else if(!DESK.matches)dl.appendChild(el("p","mapnote","날짜를 누르면 그날 신청 시작·마감"+(S.lessons?"·수업":"")+"이 아래에 나옵니다."))}
function toMin(h){var a=h.split(":");return +a[0]*60+ +a[1]}
function paintWeek(items){var root=$("wkin");root.replaceChildren();var t=today();var xs=items.filter(function(v){return v.phase!=="ended"&&v.schedule.some(function(x){return x.start})});
 var lo=24*60,hi=0;xs.forEach(function(v){v.schedule.forEach(function(x){if(!x.start)return;var s=toMin(x.start),e=x.end?toMin(x.end):s+60;lo=Math.min(lo,s);hi=Math.max(hi,e)})});
 if(!xs.length){root.appendChild(el("div","empty","요일·시간이 있는 강좌가 없습니다."));$("wknote").textContent="";return}
 lo=Math.floor(lo/60)*60;hi=Math.ceil(hi/60)*60;if(hi-lo<240)hi=lo+240;var span=hi-lo;
 var ax=el("div","wkax");for(var h=lo;h<=hi;h+=60){var sp=el("span","",(h/60)+"시");sp.style.left=((h-lo)/span*100)+"%";ax.appendChild(sp)}root.appendChild(ax);
 [1,2,3,4,5,6,0].forEach(function(d){var r=el("div","wkr");r.appendChild(el("div","wkd"+(d===6?" sat":d===0?" sun":""),WD[d]));var lane=el("div","wkl");var ends=[];
  var bars=[];xs.forEach(function(v){v.schedule.forEach(function(x){if(x.start&&x.days.indexOf(d)>=0)bars.push([toMin(x.start),x.end?toMin(x.end):toMin(x.start)+60,v])})});bars.sort(function(a,b){return a[0]-b[0]});
  bars.forEach(function(b){var li=0;while(ends[li]!=null&&ends[li]>b[0])li++;ends[li]=b[1];var v=b[2];var e=el("div","bar"+(v.phase==="soon"||v.phase==="open"?" act":""),v.title);e.style.left=((b[0]-lo)/span*100)+"%";e.style.width="calc("+((b[1]-b[0])/span*100)+"% - 2px)";e.style.top=(3+li*27)+"px";e.title=v.title+" · "+v.org+" · "+sched(v);e.onclick=function(){S.open=v.id;S.firstOpen=false;if(!DESK.matches)setTab("list");else render();setTimeout(function(){var n=document.querySelector('.row[data-id="'+(window.CSS&&CSS.escape?CSS.escape(v.id):v.id)+'"]');if(n)n.scrollIntoView({block:"center"})},50)};lane.appendChild(e)});
  lane.style.height=(Math.max(1,ends.length)*27+6)+"px";r.appendChild(lane);root.appendChild(r)});
 $("wknote").textContent="지금 보이는 "+xs.length+"개 강좌의 요일·시간입니다. 진한 막대는 곧 신청·신청 중인 강좌. 막대를 누르면 목록에서 자세히 보여 줍니다."+(S.kid<0?" 아이 칩을 고르면 그 아이 것만 남습니다.":"")}
var gmap=null,glayer=null;
function paintMap(items){if(!window.L){$("map-note").textContent="지도를 불러오지 못했습니다.";return}
 if(!gmap){gmap=L.map("gmap",{scrollWheelZoom:false}).setView([36.36,127.35],12);L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png",{maxZoom:18,attribution:"© OpenStreetMap"}).addTo(gmap);glayer=L.layerGroup().addTo(gmap)}
 gmap.invalidateSize();glayer.clearLayers();var groups={},off=0;items.forEach(function(v){if(typeof v.lat!=="number"){off++;return}(groups[v.org]=groups[v.org]||[]).push(v)});
 var pts=[],A='target="_blank" rel="noopener noreferrer"',PL={soon:"신청 예정",open:"신청 중",closed:"운영 중",tbd:"일정 미정"};
 Object.keys(groups).forEach(function(k){var g=groups[k],v=g[0],n=g.length,act=g.filter(function(x){return x.phase==="soon"||x.phase==="open"}).length,size=Math.min(24+n*2,42);pts.push([v.lat,v.lng]);
  var html='<div class="pop"><b>'+esc(k)+'</b>'+(v.km!=null?' · 집에서 '+v.km+'km':'')+'<br><a class="nvb" '+A+' href="'+esc(naver(v))+'">네이버 지도</a><ul>'+g.slice(0,8).map(function(x){return "<li>"+esc((PL[x.phase]||"")+" · "+x.title)+"</li>"}).join("")+"</ul>"+(n>8?"외 "+(n-8)+"건":"")+"</div>";
  var icon=L.divIcon({className:"",iconSize:[size,size],html:'<div class="pin" style="width:'+size+'px;height:'+size+'px;background:'+(act?"#c0392b":"#7f8c8d")+'">'+n+"</div>"});
  L.marker([v.lat,v.lng],{icon:icon,title:k}).bindPopup(html,{maxWidth:280,autoPan:true}).addTo(glayer)});
 if(S.home)L.circleMarker([S.home.lat,S.home.lng],{radius:6,color:"#24456b",weight:2,fillColor:"#fff",fillOpacity:1}).bindTooltip("집 근처").addTo(glayer);
 if(pts.length)gmap.fitBounds(pts.concat(S.home?[[S.home.lat,S.home.lng]]:[]),{padding:[30,30],maxZoom:14});
 $("map-note").textContent="기관 "+pts.length+"곳 · 숫자는 강좌 수, 빨간 핀은 곧 신청·신청 중 강좌가 있는 곳."+(off?" 좌표 없는 "+off+"건은 빠짐.":"")}
function chips(id,opts,k,counts){var root=$(id);root.replaceChildren();opts.forEach(function(a){var sel=S[k],on=a[0]==="all"?!sel.length:sel.indexOf(a[0])>=0;var b=el("button","chip"+(on?" selected":""),a[1]);if(counts&&a[0]!=="all")b.appendChild(el("small","",counts[a[0]]||0));b.type="button";b.onclick=function(){if(a[0]==="all")S[k]=[];else{var i=sel.indexOf(a[0]);if(i>=0)sel.splice(i,1);else sel.push(a[0]);if(sel.length===opts.length-1)S[k]=[]}render()};root.appendChild(b)})}
function cnt(skip,f){var c={};S.data.forEach(function(v){if(!pass(v,skip))return;[].concat(f(v)).forEach(function(x){c[x]=(c[x]||0)+1})});return c}
function paintSheet(){var sr=$("f-scope");sr.replaceChildren();[["kids","아이 강좌"],["adult","어른 강좌"],["all","아이와 어른"]].forEach(function(a){var b=el("button","chip"+(S.scope===a[0]?" selected":""),a[1]);b.type="button";b.onclick=function(){setScope(a[0],-1)};sr.appendChild(b)});var oc=cnt("org",function(v){return v.org}),orgs=Object.keys(S.data.reduce(function(a,v){a[v.org]=1;return a},{})).sort(function(a,b){return (oc[b]||0)-(oc[a]||0)||a.localeCompare(b,"ko")});
 chips("f-phase",PH,"phase",cnt("phase",phaseKey));chips("f-org",[["all","전체"]].concat(orgs.map(function(o){return[o,o]})),"org",oc);
 var ts=Object.keys(S.types).filter(function(k){return S.data.some(function(v){return v.otype===k})});chips("f-otype",[["all","전체"]].concat(ts.map(function(k){return[k,S.types[k]]})),"otype",cnt("otype",function(v){return v.otype}));
 var cats=Array.from(new Set(S.data.map(function(v){return v.cat})));chips("f-cat",[["all","전체"]].concat(cats.map(function(c){return[c,c]})),"cat",cnt("cat",function(v){return v.cat}));
 chips("f-day",DAYS,"day");chips("f-price",PRICES,"price",cnt("price",function(v){return v.price}));$("fs-dist").hidden=!S.home;if(S.home)chips("f-dist",DIST,"dist");
 var q=$("qbtn");q.className="chip"+(S.showQ?" selected":"");q.textContent=S.showQ?"확인 필요도 보는 중":"확인 필요(?)도 보기"}
$("qbtn").onclick=function(){S.showQ=!S.showQ;render()};
function setScope(sc,kid){S.scope=sc;S.kid=kid;S.open="";S.firstOpen=true;render()}
function paintKids(){var root=$("kidbar");root.replaceChildren();$("main").className="wrap sc-"+S.scope;var all=el("button","kid"+(S.scope==="kids"&&S.kid<0?" on":""),"아이 전체");all.type="button";all.onclick=function(){setScope("kids",-1)};root.appendChild(all);
 S.kids.forEach(function(k,i){var b=el("button","kid"+(S.scope==="kids"&&S.kid===i?" on":""),k.label);b.appendChild(el("small","",k.grade));b.type="button";b.onclick=function(){setScope("kids",S.scope==="kids"&&S.kid===i?-1:i)};root.appendChild(b)});
 var ad=el("button","kid"+(S.scope==="adult"?" on":""),"어른");ad.type="button";ad.onclick=function(){setScope(S.scope==="adult"?"kids":"adult",-1)};root.appendChild(ad)}
function short(t){t=String(t).replace(/https?:\/\/\S+/g,"").replace(/\s+/g," ").trim();return t.length>70?t.slice(0,70)+"…":t}
function paintSources(rep){var root=$("sources");root.replaceChildren();if(!rep.length){root.textContent="출처 기록 없음";return}
 var ok=rep.filter(function(r){return r.ok}),bad=rep.filter(function(r){return !r.ok});var a=el("p");a.appendChild(el("b","","넣은 곳: "));a.appendChild(document.createTextNode(ok.map(function(r){return (r.name||r.source)+" "+(r.count||0)+"건"}).join(" · ")||"없음"));root.appendChild(a);
 if(bad.length){var b=el("p");b.appendChild(el("b","","못 넣은 곳: "));b.appendChild(document.createTextNode(bad.map(function(r){return (r.name||r.source)+"("+short(r.note||"이유 미상")+")"}).join(" · ")));root.appendChild(b)}}
function render(){try{localStorage.setItem("kr-classes-filter",JSON.stringify({phase:S.phase,org:S.org,otype:S.otype,cat:S.cat,day:S.day,price:S.price,dist:S.dist,kid:S.kid,scope:S.scope,showQ:S.showQ,view:S.view,lessons:S.lessons}))}catch(e){}
 paintKids();paintSub();if(S.loading){$("v-list").replaceChildren(el("div","empty","강좌 불러오는 중…"));return}
 var items=filtered(),k=nf(),fb=$("fbtn");fb.textContent=k?"필터 "+k:"필터";fb.className="fbtn"+(k?" on":"");
 var ac=$("active");ac.replaceChildren();if(k){ac.appendChild(document.createTextNode("필터 적용 중: "+[S.phase.map(function(p){return({soon:"신청 예정",open:"신청 중",closed:"운영 중",tbd:"일정 미정"})[p]}).join("·"),S.org.join("·"),S.otype.map(function(t){return S.types[t]}).join("·"),S.cat.join("·"),S.day.map(function(d){return({wk:"평일",sat:"토",sun:"일"})[d]}).join("·"),S.price.map(function(p){return({free:"무료",paid:"유료",unknown:"요금 미확인"})[p]}).join("·"),S.dist.length?Math.max.apply(null,S.dist.map(Number))+"km 안":""].filter(Boolean).join(" / ")+" · "+items.length+"건"));var cb=el("button","clr","해제");cb.type="button";cb.onclick=function(){$("fclear").onclick()};ac.appendChild(cb)}
 if(S.open&&!items.some(function(v){return v.id===S.open}))S.open="";
 paintSheet();
 if(DESK.matches){paintList(items);paintCal(items);paintMap(items);if(gmap)setTimeout(function(){gmap.invalidateSize()},60);return}
 if(S.tab==="list")paintList(items);if(S.tab==="cal")paintCal(items);if(S.tab==="map")paintMap(items)}
function paintSub(){if(S.loading)return;var t=today(),xs=S.data.filter(kidOk),soon30=xs.filter(function(v){return v.phase==="soon"&&v.apply_start.slice(0,10)<=addDays(t,30)}).length,opn=xs.filter(function(v){return v.phase==="open"}).length;
 var sub=$("sub");sub.replaceChildren();sub.appendChild(el("b","","30일 안 신청 시작 "+soon30));sub.appendChild(document.createTextNode(" · 신청 중 "+opn+" · "+({kids:"아이",adult:"어른",all:"전체"})[S.scope]+" "+xs.length+"건 · 갱신 "+String(S.updated||"-").slice(5,16).replace("T"," ")))}
function setTab(t){S.tab=t;document.querySelectorAll(".tabs button").forEach(function(b){b.className=b.dataset.tab===t?"on":""});$("v-list").hidden=t!=="list";$("v-cal").hidden=t!=="cal";$("v-map").hidden=t!=="map";render()}
document.querySelectorAll(".tabs button").forEach(function(b){b.onclick=function(){setTab(b.dataset.tab)}});
document.querySelectorAll("#calseg button").forEach(function(b){b.onclick=function(){S.calMode=b.dataset.m;render()}});
$("lessons").onchange=function(){S.lessons=this.checked;render()};
$("prev").onclick=function(){var m=monthAdd(S.calMonth,-1);if(m<monthAdd(today().slice(0,7),-1))return;S.calMonth=m;S.selected="";render()};
$("next").onclick=function(){var m=monthAdd(S.calMonth,1);if(m>monthAdd(today().slice(0,7),6))return;S.calMonth=m;S.selected="";render()};
$("fbtn").onclick=function(){$("sheet").showModal()};$("fx").onclick=$("fdone").onclick=function(){$("sheet").close()};
$("fclear").onclick=function(){S.phase=[];S.org=[];S.otype=[];S.cat=[];S.day=[];S.price=[];S.dist=[];render()};
async function load(){try{var rs=await Promise.all([fetch("/classes/data?k="+encodeURIComponent(KEYK),{cache:"no-store"}),fetch("/classes/feed?k="+encodeURIComponent(KEYK))]);var p=await rs[0].json(),f=await rs[1].json();if(!rs[0].ok||!p.ok)throw Error(p.error||("HTTP "+rs[0].status));if(!rs[1].ok||!Array.isArray(f.classes))throw Error(f.error||("자료 HTTP "+rs[1].status));
 var now=clNow(),seen={},rows=[];f.classes.slice(0,4000).forEach(function(c){if(!c||!c.id||seen[c.id])return;var r=classesRow(c,p.kids,p.home,now);if(r.phase==="ended")return;seen[c.id]=1;rows.push(r)});
 p.classes=rows;p.updated=f.updated;p.report=f.report||[];
 S.data=p.classes||[];S.kids=p.kids||[];S.types=p.types||{};S.home=p.home&&p.home.lat?{lat:p.home.lat,lng:p.home.lng}:null;if(S.kid>=S.kids.length)S.kid=-1;var orgset={};S.data.forEach(function(v){orgset[v.org]=1});S.org=S.org.filter(function(o){return orgset[o]});
 S.updated=p.updated||"-";
 paintSources(p.report||[])}catch(e){S.data=[];$("sub").textContent="자료 불러오기 실패: "+e.message}finally{S.loading=false;render()}}
S.calMonth=today().slice(0,7);render();load();
})();
</script></body></html>`;

// ---------------------------------------------------------------- 예술 대회 달력(/contests) — 2026-12-12
// 대전·세종에서 열리거나 대전·세종 기관이 여는 음악·국악·무용 콩쿨, 합창·동요·연극 경연, 그리기·사생·서예·글짓기 대회.
// 자료: 공개 저장소 contests-feed/contests.json — 맥북 ~/work/scripts/kr_contests.py 가 매일 공개 공고만 모아 올린다.
// 아이 판정은 강좌 달력과 같은 규칙(clEval, 비공개 state/kids.json). 링크 번호는 경기 달력과 같은 개인 번호.
const CONTESTS_FEED = "https://raw.githubusercontent.com/hyuckkk/alert-collector/main/contests-feed/";
const CT_FIELDS = ["피아노", "현악", "관악·타악", "성악", "작곡·실용음악", "음악 종합", "국악", "무용", "합창·동요", "연극·뮤지컬",
  "그리기·사생", "포스터·만화", "서예", "공예·조형", "사진·영상", "글짓기·백일장", "기타"];
// 화면 필터용 큰 묶음
const CT_GROUP = { "피아노": "음악", "현악": "음악", "관악·타악": "음악", "성악": "음악", "작곡·실용음악": "음악", "음악 종합": "음악",
  "국악": "국악", "무용": "무용", "합창·동요": "합창·동요", "연극·뮤지컬": "연극·뮤지컬",
  "그리기·사생": "미술", "포스터·만화": "미술", "서예": "미술", "공예·조형": "미술", "사진·영상": "미술", "글짓기·백일장": "글짓기", "기타": "기타" };
const CT_FORMATS = ["현장", "출품", "영상", "혼합"];
// 접수 상태: soon(접수 전) · open(접수 중) · closed(접수 끝, 대회 남음) · tbd(접수 일정 미확인, 대회 남음) · past(다 끝남)
export function ctPhase(c, now) {
  const today = now.slice(0, 10);
  const ends = c.rounds.map((r) => r.end || r.start).filter(Boolean);
  const lastDay = [...ends, (c.apply_end || "").slice(0, 10)].filter(Boolean).sort().pop() || "";
  if (lastDay && lastDay < today) return "past";
  const as = c.apply_start ? (c.apply_start.length === 10 ? c.apply_start + "T00:00" : c.apply_start) : "";
  const ae = c.apply_end ? (c.apply_end.length === 10 ? c.apply_end + "T23:59" : c.apply_end) : "";
  if (as && as > now) return "soon";
  if (ae) return ae >= now ? "open" : "closed";
  if (as) return "open";
  return "tbd";
}
export function contestsRow(c, kids, home, now) {
  const rounds = (Array.isArray(c.rounds) ? c.rounds : []).slice(0, 8).map((r) => {
    const lat = Number(r && r.lat), lng = Number(r && r.lng);
    const geo = Number.isFinite(lat) && Number.isFinite(lng) && lat > 35.9 && lat < 36.9 && lng > 126.9 && lng < 127.8;
    const start = clDate(r && r.start), end = clDate(r && r.end) || start;
    return { label: spStr(r && r.label, 30) || "대회", start, end: end && end >= start ? end : start, place: spStr(r && r.place, 100),
      address: spStr(r && r.address, 160), city: spStr(r && r.city, 20), ...(geo ? { lat, lng } : {}) };
  }).filter((r) => r.start || r.place);
  const fields = [...new Set((Array.isArray(c.fields) ? c.fields : []).filter((f) => CT_FIELDS.includes(f)))];
  const row = {
    id: spStr(c.id, 140), title: spStr(c.title, 140) || "대회명 미확인",
    fields: fields.length ? fields : ["기타"], groups: [...new Set((fields.length ? fields : ["기타"]).map((f) => CT_GROUP[f] || "기타"))],
    format: CT_FORMATS.includes(c.format) ? c.format : "현장", region: c.region === "세종" ? "세종" : "대전",
    rounds, apply_start: clDt(c.apply_start), apply_end: clDt(c.apply_end), method: spStr(c.apply_method, 60),
    fee: spStr(c.fee, 80), price: /무료/.test(String(c.fee || "")) && !/\d[\d,]*\s*(원|만)/.test(String(c.fee || "")) ? "free" : /\d|유료/.test(String(c.fee || "")) ? "paid" : "unknown",
    target_text: spStr(c.target_text, 300), kids_ok: c.kids_ok !== false, audience: spStr(c.audience, 100), host: spStr(c.host, 80),
    prize: spStr(c.prize, 80), result_date: clDate(c.result_date), note: spStr(c.note, 200),
    url: /^https?:\/\//.test(String(c.url || "")) ? spStr(c.url, 500) : "", source: spStr(c.source_name || c.source, 60),
    also: (Array.isArray(c.also) ? c.also : []).slice(0, 4).filter((a) => a && /^https?:\/\//.test(String(a.url || ""))).map((a) => ({ url: spStr(a.url, 500), source: spStr(a.source_name, 60) })),
    first_seen: clDate(c.first_seen),
  };
  row.phase = ctPhase(row, now);
  const today = now.slice(0, 10);
  const up = rounds.filter((r) => (r.end || r.start) >= today && r.start).map((r) => r.start).sort();
  row.next = up[0] || "";                                  // 다음 대회일(오늘 진행 중이면 그날 시작일)
  row.first = rounds.map((r) => r.start).filter(Boolean).sort()[0] || "";
  const loc = rounds.find((r) => r.lat != null);
  row.km = loc && home ? clKm(home, loc) : null;
  const ref = row.first || (row.apply_end || "").slice(0, 10) || today;
  row.kids = (kids || []).map((k) => row.kids_ok ? clEval(k, c.cond, ref, home) : { v: "x", why: "유치·초등부 없음(중고·일반부만)" });
  return row;
}
// 판정은 브라우저에서(강좌 달력과 같은 이유: 무료 요금제 CPU 10ms 한도). 아이 정보는 개인 링크로만 나간다.
async function contestsData(env) { return classesData(env); }
async function contestsFeed() {
  const r = await fetch(CONTESTS_FEED + "contests.json?t=" + Math.floor(Date.now() / 600000), { cf: { cacheTtl: 600, cacheEverything: true } });
  if (!r.ok) return new Response(JSON.stringify({ ok: false, error: "contests.json HTTP " + r.status }), { status: 502, headers: { "Content-Type": "application/json; charset=utf-8", ...SP_NOINDEX } });
  return new Response(r.body, { headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "private, max-age=300", ...SP_NOINDEX } });
}
export function contestsLogic() {
  return [classesLogic(), "const CT_FIELDS=" + JSON.stringify(CT_FIELDS) + ";", "const CT_GROUP=" + JSON.stringify(CT_GROUP) + ";", "const CT_FORMATS=" + JSON.stringify(CT_FORMATS) + ";",
    String(ctPhase), String(contestsRow)].join("\n");
}
async function contestsLink(env, origin, id) { return `${origin}/contests?k=${await sportsToken(env, id)}`; }
export async function contestsRoute(request, env, url) {
  const p = url.pathname;
  if (p === "/contests" || p === "/contests/") {
    if (!(await sportsAccess(env, url))) return sportsDenied();
    return new Response(CONTESTS_PAGE.replace("__CT_K__", JSON.stringify(url.searchParams.get("k"))).replace("/*__CT_LOGIC__*/", () => contestsLogic()), { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "strict-origin-when-cross-origin", ...SP_NOINDEX } });
  }
  if (p === "/contests/data") {
    if (!(await sportsAccess(env, url))) return new Response(JSON.stringify({ ok: false, error: "개인 링크가 필요합니다" }), { status: 403, headers: { "Content-Type": "application/json; charset=utf-8", ...SP_NOINDEX } });
    return contestsData(env);
  }
  if (p === "/contests/feed") {
    if (!(await sportsAccess(env, url))) return new Response(JSON.stringify({ ok: false, error: "개인 링크가 필요합니다" }), { status: 403, headers: { "Content-Type": "application/json; charset=utf-8", ...SP_NOINDEX } });
    return contestsFeed();
  }
  if (p === "/contests/link" && request.method === "GET") {
    const auth = request.headers.get("authorization") || "";
    if (!env.SPORTS_ADMIN_KEY || auth !== "Bearer " + env.SPORTS_ADMIN_KEY) return new Response("forbidden", { status: 403 });
    return new Response(JSON.stringify({ ok: true, link: await contestsLink(env, url.origin, env.CHAT_ID) }), { headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...SP_NOINDEX } });
  }
  return null;
}

// 화면: Codex 자문(2026-12-12) 1안 "주말 + 마감순"(추천) 기본, 2안 "개최일순"은 목록 보기 전환으로 둘 다 둠(사용자 고른 뒤 정리).
const CONTESTS_PAGE = String.raw`<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><meta name="robots" content="noindex,nofollow,noarchive"><meta name="referrer" content="strict-origin-when-cross-origin"><link rel="stylesheet" href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css"><script src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js"></script><title>대전·세종 예술 대회</title><style>
:root{font-family:system-ui,-apple-system,Segoe UI,Apple SD Gothic Neo,sans-serif;color:#172234;background:#f4f6fa}*{box-sizing:border-box}body{margin:0}.wrap{max-width:760px;margin:0 auto;padding:16px 12px 40px}
h1{font-size:22px;letter-spacing:-.6px;margin:0}.head{display:flex;justify-content:space-between;align-items:center;gap:10px}.sub{color:#6b7890;font-size:12px;margin-top:3px}.sub a{color:#c0392b;font-weight:800;text-decoration:none}.sub a:hover{text-decoration:underline}
.fbtn{border:1px solid #cfd9e6;background:#fff;border-radius:10px;padding:8px 12px;font-size:13px;font-weight:700;color:#24456b;cursor:pointer;white-space:nowrap}.fbtn.on{background:#24456b;color:#fff;border-color:#24456b}
.kidbar{display:flex;gap:6px;margin:12px 0 0;flex-wrap:wrap}.kid{border:1px solid #d5deea;background:#fff;color:#33445c;border-radius:20px;padding:7px 12px;font-size:13px;font-weight:700;cursor:pointer}.kid small{font-weight:500;color:#7a879a;margin-left:3px}.kid.on{background:#24456b;border-color:#24456b;color:#fff}.kid.on small{color:#cbd8ea}
.tabs{display:grid;grid-template-columns:repeat(3,1fr);background:#e7ecf3;border-radius:11px;padding:3px;margin:10px 0 10px}.tabs button{border:0;background:transparent;padding:8px 0;border-radius:9px;font-size:14px;font-weight:700;color:#5b6a80;cursor:pointer}.tabs button.on{background:#fff;color:#172234;box-shadow:0 1px 3px #0002}
.active{font-size:12px;color:#6b7890;margin:-2px 2px 8px}.seg{display:inline-flex;background:#e7ecf3;border-radius:9px;padding:2px;margin:0 0 8px}.seg button{border:0;background:transparent;padding:5px 11px;border-radius:7px;font-size:12px;font-weight:700;color:#5b6a80;cursor:pointer}.seg button.on{background:#fff;color:#172234;box-shadow:0 1px 2px #0002}
.sec{background:#fff;border:1px solid #dfe6ef;border-radius:14px;padding:2px 12px 6px;margin-bottom:20px}.sec h2{font-size:16px;margin:12px 0 4px;display:flex;justify-content:space-between;align-items:baseline;gap:8px}.sec h2 small{font-weight:500;color:#7a879a;font-size:12px}.sec.hi{border-color:#9fc3e6;background:#f5f9fe}.sec.dl{border-color:#efc9a6}
.dh{display:grid;grid-template-columns:minmax(0,1fr) 34px 54px 14px;gap:6px;align-items:end;font-size:12px;font-weight:800;color:#3c5a80;margin:10px 0 0;padding-top:8px;border-top:1px solid #eef2f7}.sec h2+.dh{border-top:0;padding-top:0}.dh .kh{font-weight:600;color:#97a3b4;font-size:11px;display:flex;justify-content:space-between;padding:0 2px}.dh.hot{color:#c0392b}
.row{display:grid;grid-template-columns:44px minmax(0,1fr) 34px 54px 14px;gap:6px;align-items:center;min-height:44px;padding:6px 0;border-bottom:1px solid #f0f3f7;cursor:pointer}.row.open{border-bottom:0}.row.sel{background:#f1f6fc}
.tm{font-size:13.5px;font-weight:800;color:#24456b;font-variant-numeric:tabular-nums;white-space:nowrap}.tm.q{color:#a3adbb;font-weight:600;font-size:12px}.tm.hot{color:#c0392b}.tm.st{font-size:12.5px;color:#4a5a72}
.ttl{font-size:14.5px;font-weight:650;line-height:1.35;min-width:0;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}.ttl a{color:#172234;text-decoration:none}.ttl a:hover{text-decoration:underline}.ttl .o2{font-size:12px;font-weight:500;color:#7a879a;margin-left:5px}
.fm{font-size:11.5px;font-weight:700;color:#5b6a80;text-align:center;white-space:nowrap}.fm.ex{color:#7d4fb0}
.mk{display:flex;justify-content:space-between;font-size:14px;font-weight:800;padding:0 2px}.mk .o{color:#1f8a4c}.mk .x{color:#c3cad4}.mk .q{color:#c98a12}.mk .sel{outline:2px solid #24456b33;border-radius:4px}
.chev{color:#a3adbb;font-size:15px;text-align:center}.fmh{visibility:hidden;text-align:center}
.det{background:#f7f9fc;border:1px solid #e3e9f1;border-radius:11px;padding:10px 12px;margin:0 0 8px;font-size:13px;line-height:1.55;color:#33445c}.det p{margin:0 0 3px}.det b{color:#172234}.det a{color:#1f6fb0;font-weight:650;text-decoration:none}.det h3{font-size:15px;margin:0 0 6px;line-height:1.35}
.rd{display:grid;grid-template-columns:auto 1fr;gap:2px 8px;margin:4px 0 6px}.rd .d{font-weight:800;color:#24456b;white-space:nowrap;font-variant-numeric:tabular-nums}.rd .d.p{color:#9aa4b2}
.why{margin-top:5px;display:grid;grid-template-columns:auto 1fr;gap:1px 8px;font-size:12.5px}.why .o{color:#1f8a4c;font-weight:800}.why .x{color:#9aa4b2;font-weight:800}.why .q{color:#c98a12;font-weight:800}
.btns{display:flex;flex-wrap:wrap;gap:6px;margin-top:8px}.btns a{background:#246eac;color:#fff!important;padding:7px 10px;border-radius:8px;font-size:12.5px}.btns a.nv{background:#03c75a}.btns a.al{background:#e7ecf3;color:#24456b!important}
.det details{margin-top:6px;font-size:12px;color:#5d6b82}.det summary{cursor:pointer;font-weight:700}
.empty{color:#7a879a;font-size:13px;padding:12px 2px}.more1{border:0;background:none;color:#1f6fb0;font-size:13px;font-weight:700;padding:8px 2px;cursor:pointer}.clr2{border:1px solid #cfd9e6;background:#fff;border-radius:8px;padding:5px 10px;font-size:12px;font-weight:700;color:#24456b;cursor:pointer;margin-left:6px}
.cal{background:#fff;border:1px solid #dfe6ef;border-radius:14px;padding:12px}.calnav{display:flex;justify-content:space-between;align-items:center;margin-bottom:8px}.calnav b{font-size:15px}.calnav button{border:1px solid #d7e0ed;background:#fff;border-radius:9px;padding:6px 11px;cursor:pointer;font-size:14px}
.days{display:grid;grid-template-columns:repeat(7,1fr);gap:4px}.dhd{text-align:center;font-size:11px;color:#7a8799;padding-bottom:4px}.dhd:first-child{color:#df6565}.dhd:nth-child(7){color:#466fc3}
.day{border:1px solid transparent;background:#f6f8fb;border-radius:9px;min-height:58px;padding:4px 0;text-align:center;cursor:pointer;color:#364458;display:flex;flex-direction:column;align-items:center;gap:1px;font:inherit}.day.out{visibility:hidden}.day.past{opacity:.45}.day.today{border-color:#f0a35e}.day.chosen{border-color:#2c80c5;background:#ecf5ff}.day .n{font-size:12px;font-weight:700}.day .e{font-size:10.5px;font-weight:800;color:#b5651d}.day .v{font-size:10.5px;font-weight:800;color:#1f63a6}
.calopt{margin:8px 2px 0;font-size:12px;color:#6b7890}.lg i{font-style:normal;font-weight:800}.lg .e{color:#b5651d}.lg .v{color:#1f63a6}
#gmap{height:62vh;min-height:360px;border-radius:12px;z-index:0}.mapnote{color:#6b7890;font-size:12px;margin:8px 2px}.pin{display:flex;align-items:center;justify-content:center;border-radius:50%;color:#fff;font-weight:800;font-size:12px;border:2px solid #fff;box-shadow:0 1px 4px #0006}.pop li{margin:2px 0}.pop ul{padding-left:16px;margin:4px 0}.nvb{display:inline-block;padding:6px 9px;border-radius:8px;font-weight:700;font-size:12px;text-decoration:none;background:#03c75a;color:#fff!important;margin:6px 0}
details.more,details.past{margin-top:14px;font-size:12px;color:#5d6b82}details.more summary,details.past summary{cursor:pointer;font-weight:700;color:#4a5a72;padding:6px 0}details.past .sec{margin-top:6px}.src{line-height:1.7}.src b{color:#2c3a52}.lock{color:#8a95a6;font-size:11px;margin-top:10px}
#sheet{border:0;position:fixed;inset:auto 0 0 0;margin:0 auto;width:100%;max-width:760px;border-radius:18px 18px 0 0;max-height:84vh;overflow:auto;padding:16px 16px 22px;box-shadow:0 24px 80px #142a4b55}#sheet::backdrop{background:#15284690}#sheet h3{margin:0 0 12px;font-size:17px;display:flex;justify-content:space-between}fieldset{border:0;margin:0 0 14px;padding:0}legend{font-size:12px;font-weight:750;color:#526078;margin-bottom:8px}.chips{display:flex;gap:6px;flex-wrap:wrap}.chip{border:1px solid #dce4ee;background:#f8fafc;color:#3b4a62;padding:7px 10px;border-radius:9px;cursor:pointer;font-size:13px}.chip small{color:#8a95a6;margin-left:3px}.chip.selected{background:#e6f1fc;border-color:#3c82ce;color:#13538d;font-weight:800}
.sheetbtns{display:flex;gap:8px;margin-top:6px;position:sticky;bottom:-22px;background:#fff;padding:8px 0 0}.sheetbtns button{flex:1;border:0;border-radius:10px;padding:11px;font-size:14px;font-weight:700;cursor:pointer}#fclear{background:#eef2f7;color:#3b4a62}#fdone{background:#24456b;color:#fff}.clr{border:1px solid #cfd9e6;background:#fff;border-radius:7px;padding:2px 8px;font-size:12px;font-weight:700;color:#24456b;cursor:pointer;margin-left:6px}
#sidedet{display:none}
@media(min-width:1000px){.wrap{max-width:1760px;padding:20px 28px 40px}.tabs{display:none}.desk{display:grid;grid-template-columns:minmax(0,1.75fr) minmax(380px,1fr);gap:20px;align-items:start}
.desk>section[hidden],.side>section[hidden]{display:block!important}.side{position:sticky;top:12px;display:flex;flex-direction:column;gap:12px;max-height:calc(100vh - 24px);overflow:auto}
.row,.dh{grid-template-columns:48px minmax(140px,1fr) 84px minmax(90px,130px) 66px 66px 36px 54px 10px;gap:6px}.row .xc,.dh .xc{display:block}.dh>span:first-child{grid-column:span 2}.ttl .o2{display:none}
.xc{font-size:12.5px;color:#4a5a72;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-variant-numeric:tabular-nums}.xc.hot{color:#c0392b;font-weight:800}#daylist{display:none}
#sidedet{display:block}.fmh{visibility:visible}#sidedet .det{margin:0;background:#fff;border-color:#9fc3e6}.row .det{display:none}
#sheet{inset:0 0 0 auto;margin:0;height:100vh;max-height:none;width:420px;border-radius:18px 0 0 18px}#gmap{height:calc(100vh - 640px);min-height:260px}}
.xc{display:none}</style></head><body><main class="wrap">
<div class="head"><div><h1>대전·세종 예술 대회</h1><div class="sub" id="sub">불러오는 중…</div></div><button class="fbtn" id="fbtn" type="button">필터</button></div>
<div class="kidbar" id="kidbar"></div>
<nav class="tabs" role="tablist"><button type="button" data-tab="list" class="on">목록</button><button type="button" data-tab="cal">달력</button><button type="button" data-tab="map">지도</button></nav>
<div class="active" id="active"></div>
<div class="desk"><section id="v-list"></section><div class="side"><div id="sidedet"></div>
<section id="v-cal" hidden><div class="cal"><div class="calnav"><button id="prev" aria-label="이전 달">‹</button><b id="mlabel"></b><button id="next" aria-label="다음 달">›</button></div><div class="days" id="days"></div>
<div class="calopt"><span class="lg"><i class="e">마감</i> 접수 마감 · <i class="v">개최</i> 대회·본선·시상 날</span></div></div><div id="daylist" style="margin-top:12px"></div></section>
<section id="v-map" hidden><div id="gmap"></div><p class="mapnote" id="map-note"></p></section></div></div>
<details class="more"><summary>자료 출처 · 안내</summary><div class="src" id="sources"></div><p>대전·세종에서 열리거나 대전·세종 기관이 여는 음악·국악·무용 콩쿨, 합창·동요·연극 경연, 그리기·사생·서예·글짓기 대회를 모았습니다. 출품·영상 접수형은 개최일 대신 접수 마감일로 보여 줍니다. 아이 판정은 공고의 학년·나이·거주 조건으로 자동 계산하며, 기준이 애매하면 ?(확인 필요)로 둡니다. 날짜·장소·참가비는 공고를 GPT가 옮겨 적은 것이라 신청 전에 원문을 꼭 확인해 주세요.</p></details>
<p class="lock">가족 전용 개인 링크입니다.</p>
</main>
<dialog id="sheet"><h3>필터 <button type="button" class="chip" id="fx">닫기</button></h3>
<fieldset><legend>아이를 고른 뒤 확인 필요(?) 대회도</legend><div class="chips"><button type="button" class="chip" id="qbtn"></button></div></fieldset>
<fieldset><legend>분야</legend><div class="chips" id="f-grp"></div></fieldset>
<fieldset><legend>방식</legend><div class="chips" id="f-fmt"></div></fieldset>
<fieldset><legend>지역</legend><div class="chips" id="f-reg"></div></fieldset>
<fieldset><legend>접수 상태</legend><div class="chips" id="f-phase"></div></fieldset>
<fieldset><legend>참가비</legend><div class="chips" id="f-price"></div></fieldset>
<fieldset><legend>보기</legend><div class="chips"><button type="button" class="chip" id="audbtn"></button><button type="button" class="chip" id="pastbtn"></button></div></fieldset>
<div class="sheetbtns"><button type="button" id="fclear">모두 해제</button><button type="button" id="fdone">적용</button></div></dialog><script>
(function(){
"use strict";
/*__CT_LOGIC__*/
var KEYK=__CT_K__;
var S={data:[],kids:[],kid:-1,showQ:false,grp:[],fmt:[],reg:[],phase:[],price:[],aud:false,past:false,view:"dl",tab:"list",calMonth:"",selected:"",open:"",home:null,loading:true,firstOpen:true};
var WD=["일","월","화","수","목","금","토"],DESK=window.matchMedia("(min-width:1000px)");try{DESK.addEventListener("change",function(){render()})}catch(e){}
var GRPS=["음악","국악","무용","합창·동요","연극·뮤지컬","미술","글짓기","기타"],FMTS=[["all","전체"],["현장","현장 대회"],["출품","작품 출품"],["영상","영상 접수"],["혼합","예선 영상·본선 현장"]];
var REGS=[["all","전체"],["대전","대전"],["세종","세종"]],PH=[["all","전체"],["open","접수 중"],["soon","접수 전"],["closed","접수 끝·대회 남음"],["tbd","접수 일정 미확인"]],PRICES=[["all","전체"],["free","무료"],["paid","유료"],["unknown","미확인"]];
try{var SV=JSON.parse(localStorage.getItem("kr-contests-filter")||"null");if(SV){["grp","fmt","reg","phase","price"].forEach(function(k){if(Array.isArray(SV[k]))S[k]=SV[k]});S.kid=typeof SV.kid==="number"?SV.kid:-1;S.showQ=!!SV.showQ;S.aud=!!SV.aud;S.past=!!SV.past;S.view=SV.view==="ev"?"ev":"dl"}}catch(e){}
function el(t,c,x){var n=document.createElement(t);if(c)n.className=c;if(x!=null)n.textContent=String(x);return n}
function $(i){return document.getElementById(i)}
function esc(t){return String(t==null?"":t).replace(/[&<>"']/g,function(c){return{"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]})}
function nowS(){return new Date(Date.now()+9*3600000).toISOString().slice(0,16)}
function today(){return nowS().slice(0,10)}
function addDays(d,n){var x=new Date(d+"T00:00:00Z");x.setUTCDate(x.getUTCDate()+n);return x.toISOString().slice(0,10)}
function monthAdd(v,n){var a=v.split("-").map(Number);return new Date(Date.UTC(a[0],a[1]-1+n,1)).toISOString().slice(0,7)}
function wd(d){return new Date(d.slice(0,10)+"T00:00:00Z").getUTCDay()}
function md(d){return d?(+d.slice(5,7))+"/"+(+d.slice(8,10)):""}
function mdw(d){return md(d)+"("+WD[wd(d)]+")"}
function hm(d){return d&&d.length>10?d.slice(11,16):""}
function dStr(y,m,d){return y+"-"+String(m).padStart(2,"0")+"-"+String(d).padStart(2,"0")}
function naverQ(q,reg){return "https://map.naver.com/p/search/"+encodeURIComponent((/대전|세종/.test(q)?"":reg+" ")+q)}
// 주말·다음 주 범위
function wkRange(){var t=today(),w=wd(t);var a=w===6?t:w===0?t:addDays(t,6-w),b=w===0?t:addDays(a,1);return[a,b]}
function nextWk(){var r=wkRange();return[addDays(r[1],1),addDays(r[1],7)]}
function kidV(v,i){return(v.kids[i]||{v:"q"}).v}
function kidOk(v){if(S.kid<0||!v.kids[S.kid])return true;var r=kidV(v,S.kid);return r==="o"||(S.showQ&&r==="q")}
// 마감 목록에 올릴 대회: 고른 아이(전체면 아무 아이나)가 참가 가능
function canEnter(v){if(!S.kids.length)return v.kids_ok;if(S.kid>=0){var r=kidV(v,S.kid);return r==="o"||(S.showQ&&r==="q")}return v.kids.some(function(k){return k.v==="o"||(S.showQ&&k.v==="q")})}
function pass(v,skip){return (skip==="kid"||kidOk(v))&&(skip==="grp"||!S.grp.length||v.groups.some(function(g){return S.grp.indexOf(g)>=0}))&&(skip==="fmt"||!S.fmt.length||S.fmt.indexOf(v.format)>=0)&&(skip==="reg"||!S.reg.length||S.reg.indexOf(v.region)>=0)&&(skip==="phase"||!S.phase.length||S.phase.indexOf(v.phase)>=0)&&(skip==="price"||!S.price.length||S.price.indexOf(v.price)>=0)&&(skip==="aud"||!S.aud||!!v.audience)}
function filtered(){return S.data.filter(function(v){return pass(v)})}
function nf(){return S.grp.length+S.fmt.length+S.reg.length+S.phase.length+S.price.length+(S.aud?1:0)}
function fshort(v){var f=v.fields[0]||"";return f==="음악 종합"?"음악":f.split("·")[0]}
function onDay(v,d){return v.rounds.filter(function(r){return r.start&&r.start<=d&&(r.end||r.start)>=d})}
function roundsIn(v,a,b){return v.rounds.filter(function(r){return r.start&&r.start<=b&&(r.end||r.start)>=a})}
function stage(r){return (r.label||"대회").replace(/\s+/g,"").slice(0,4)}
function aeD(v){return v.apply_end?v.apply_end.slice(0,10):""}
function aeTxt(v){if(!v.apply_start&&!v.apply_end)return "접수 일정 미확인";return (v.apply_start?mdw(v.apply_start)+(hm(v.apply_start)?" "+hm(v.apply_start):""):"")+" ~ "+(v.apply_end?mdw(v.apply_end)+(hm(v.apply_end)?" "+hm(v.apply_end):""):"?")}
function aeCol(v){return v.phase==="soon"?md(v.apply_start)+"~":v.phase==="open"?(v.apply_end?"~"+md(v.apply_end):"접수 중"):v.phase==="closed"?"접수 끝":v.phase==="past"?"끝남":"미확인"}
function evCol(v){var t=today();var r=v.rounds.filter(function(x){return x.start&&(x.end||x.start)>=t})[0]||v.rounds.filter(function(x){return x.start})[0];if(!r)return v.format==="출품"||v.format==="영상"?"출품형":"미확인";return md(r.start)+(r.end&&r.end!==r.start?"~"+md(r.end):"")}
function placeCol(v){var r=v.rounds.filter(function(x){return x.place})[0];return (v.region)+(r?" · "+r.place:"")}
function marks(v){var m=el("div","mk");S.kids.forEach(function(k,i){var r=v.kids[i]||{v:"q"};var s=el("span",r.v+(S.kid===i?" sel":""),r.v==="o"?"○":r.v==="x"?"✗":"?");s.title=k.label+": "+(r.why||"");s.setAttribute("aria-label",k.label+(r.v==="o"?" 참가 가능":r.v==="x"?" 참가 불가":" 확인 필요"));m.appendChild(s)});return m}
function head(t,hot){var h=el("div","dh"+(hot?" hot":""));h.appendChild(el("span","",t));["분야","지역·장소","접수 마감","개최일"].forEach(function(x){h.appendChild(el("span","xc",x))});var kh=el("span","kh");S.kids.forEach(function(k){kh.appendChild(el("span","",k.label.slice(0,1)))});h.appendChild(el("span","fmh","방식"));h.appendChild(kh);h.appendChild(el("span",""));return h}
function row(v,lead,leadCls){var w=el("div");var r=el("div","row"+(S.open===v.id?(DESK.matches?" sel":" open"):""));r.tabIndex=0;r.dataset.id=v.id;
 r.appendChild(el("span","tm"+(leadCls?" "+leadCls:"")+(lead?"":" q"),lead||"–"));var t=el("div","ttl");if(v.url){var a=el("a","",v.title);a.href=v.url;a.target="_blank";a.rel="noopener noreferrer";a.onclick=function(e){e.stopPropagation()};t.appendChild(a)}else t.appendChild(document.createTextNode(v.title));
 t.appendChild(el("span","o2",fshort(v)+" · "+v.region));t.title=v.title;r.appendChild(t);
 r.appendChild(el("span","xc",v.fields.join("·")));r.appendChild(el("span","xc",placeCol(v)));var ae=el("span","xc"+(v.phase==="open"&&aeD(v)&&aeD(v)<=addDays(today(),2)?" hot":""),aeCol(v));r.appendChild(ae);r.appendChild(el("span","xc",evCol(v)));
 r.appendChild(el("span","fm"+(v.format!=="현장"?" ex":""),v.format==="혼합"?"혼합":v.format));
 r.appendChild(marks(v));r.appendChild(el("span","chev",S.open===v.id?"⌄":"›"));
 r.onclick=function(){S.open=S.open===v.id&&!DESK.matches?"":v.id;S.firstOpen=false;render();if(DESK.matches&&gmap)focusMap(v)};r.onkeydown=function(e){if(e.key==="Enter")r.onclick()};w.appendChild(r);if(S.open===v.id&&!DESK.matches)w.appendChild(detail(v));return w}
function detail(v){var d=el("div","det");if(DESK.matches)d.appendChild(el("h3","",v.title));
 var p0=el("p");p0.appendChild(el("b","",v.fields.join("·")));p0.appendChild(document.createTextNode(" · "+({"현장":"현장 대회","출품":"작품 출품","영상":"영상 접수","혼합":"예선 영상·본선 현장"})[v.format]+" · "+v.region+(v.km!=null?" · 집에서 "+v.km+"km":"")));d.appendChild(p0);
 if(v.rounds.length){var rd=el("div","rd"),t=today();v.rounds.forEach(function(r){rd.appendChild(el("span","d"+((r.end||r.start)<t?" p":""),r.start?mdw(r.start)+(r.end&&r.end!==r.start?"~"+md(r.end):""):"날짜 미확인"));var s=el("span");s.appendChild(document.createTextNode((r.label||"대회")+(r.place?" · ":"")));if(r.place){var a=el("a","",r.place);a.href=naverQ(r.place,r.city||v.region);a.target="_blank";a.rel="noopener noreferrer";s.appendChild(a)}rd.appendChild(s)});d.appendChild(rd)}
 var p4=el("p");p4.appendChild(el("b","","접수 "));p4.appendChild(document.createTextNode(aeTxt(v)+(v.method?" · "+v.method:"")));d.appendChild(p4);
 if(v.fee)d.appendChild(el("p","","참가비 "+v.fee));if(v.audience)d.appendChild(el("p","","관람: "+v.audience));if(v.prize||v.host)d.appendChild(el("p","",[v.prize?"상: "+v.prize:"",v.host?"주최: "+v.host:""].filter(Boolean).join(" · ")));if(v.result_date)d.appendChild(el("p","","결과 발표 "+mdw(v.result_date)));
 if(S.kids.length){var w=el("div","why");S.kids.forEach(function(k,i){var r=v.kids[i]||{v:"q",why:""};w.appendChild(el("span",r.v,k.label+" "+(r.v==="o"?"○":r.v==="x"?"✗":"?")));w.appendChild(el("span","",r.why||""))});d.appendChild(w)}
 if(v.note)d.appendChild(el("p","",v.note));
 var bt=el("div","btns");if(v.url){var a=el("a","","원문 보기 ↗");a.href=v.url;a.target="_blank";a.rel="noopener noreferrer";bt.appendChild(a)}var pr=v.rounds.filter(function(x){return x.place})[0];if(pr){var n=el("a","nv","네이버 지도");n.href=naverQ(pr.place,pr.city||v.region);n.target="_blank";n.rel="noopener noreferrer";bt.appendChild(n)}
 v.also.forEach(function(x){var a=el("a","al",x.source||"다른 출처");a.href=x.url;a.target="_blank";a.rel="noopener noreferrer";bt.appendChild(a)});d.appendChild(bt);
 if(v.target_text){var dt=el("details");dt.appendChild(el("summary","","대상 원문"));dt.appendChild(el("p","",v.target_text));dt.appendChild(el("p","","출처: "+(v.source||"-")+(v.first_seen?" · "+md(v.first_seen)+" 처음 수집":"")));d.appendChild(dt)}
 return d}
function groupBy(items,keyf){var g={},order=[];items.forEach(function(v){var k=keyf(v);if(!(k in g)){g[k]=[];order.push(k)}g[k].push(v)});return order.map(function(k){return[k,g[k]]})}
// 구역: rows = [[그룹 제목, [[대회, 앞칸, 앞칸 모양]...]]...]
function section(root,id,title,small,groups,cls,hotHead){var n=groups.reduce(function(a,g){return a+g[1].length},0);if(!n)return 0;var s=el("div","sec"+(cls?" "+cls:""));s.id=id;var h=el("h2");h.appendChild(document.createTextNode(title));h.appendChild(el("small","",small));s.appendChild(h);
 groups.forEach(function(g){s.appendChild(head(g[0],hotHead&&hotHead(g[0])));g[1].forEach(function(x){if(S.firstOpen&&!S.open)S.open=x[0].id;s.appendChild(row(x[0],x[1],x[2]))})});root.appendChild(s);return n}
function byDate(items,a,b){var map={};items.forEach(function(v){roundsIn(v,a,b).forEach(function(r){var d=r.start<a?a:r.start;(map[d]=map[d]||[]);if(!map[d].some(function(x){return x[0]===v}))map[d].push([v,stage(r),"st"])})});return Object.keys(map).sort().map(function(d){return[mdw(d),map[d]]})}
function byDeadline(items){return groupBy(items.slice().sort(function(a,b){return (a.apply_end||"9999").localeCompare(b.apply_end||"9999")}),function(v){return aeD(v)||"~"}).map(function(g){return[g[0]==="~"?"마감일 미확인":mdw(g[0])+" 마감",g[1].map(function(v){return[v,v.phase==="soon"?md(v.apply_start)+"~":(hm(v.apply_end)||"종일"),v.phase==="soon"?"st":""]})]})}
function emptyNear(root,items,title,note){var t=today();var nx=items.map(function(v){var r=v.rounds.filter(function(x){return x.start&&x.start>=t})[0];return r?[r.start,v,r]:null}).filter(Boolean).sort(function(a,b){return a[0].localeCompare(b[0])});var s=el("div","sec");var h=el("h2");h.appendChild(document.createTextNode(title));s.appendChild(h);s.appendChild(el("div","empty",note));
 if(nx.length){var d0=nx[0][0];s.appendChild(head("가장 가까운 일정 "+mdw(d0)));nx.filter(function(x){return x[0]===d0}).forEach(function(x){s.appendChild(row(x[1],stage(x[2]),"st"))})}root.appendChild(s)}
function paintList(items){var root=$("v-list");root.replaceChildren();var sg=el("div","seg");[["dl","주말 + 마감순"],["ev","개최일순"]].forEach(function(a){var b=el("button",S.view===a[0]?"on":"",a[1]);b.type="button";b.onclick=function(){S.view=a[0];S.open="";S.firstOpen=true;render()};sg.appendChild(b)});root.appendChild(sg);
 var t=today(),wk=wkRange(),nw=nextWk(),live=items.filter(function(v){return v.phase!=="past"}),past=items.filter(function(v){return v.phase==="past"});
 if(S.selected){var sx=dayItems(items,S.selected),ss=el("div","sec hi"),sh=el("h2");sh.appendChild(document.createTextNode("선택한 날짜 "+mdw(S.selected)));var cx=el("button","clr","해제");cx.type="button";cx.onclick=function(){S.selected="";render()};sh.appendChild(cx);ss.appendChild(sh);
  if(sx.dl.length){ss.appendChild(head("접수 마감 "+sx.dl.length+"건",function(){return true}));sx.dl.forEach(function(v){ss.appendChild(row(v,hm(v.apply_end)||"종일","hot"))})}
  if(sx.ev.length){ss.appendChild(head("개최 일정 "+sx.ev.length+"건"));sx.ev.forEach(function(x){ss.appendChild(row(x[0],stage(x[1]),"st"))})}
  if(!sx.dl.length&&!sx.ev.length)ss.appendChild(el("div","empty","이 날짜엔 마감·개최 일정이 없습니다."));root.appendChild(ss)}
 if(!items.length){var e=el("div","sec");var em=el("div","empty",S.data.length?"선택한 조건에 맞는 대회가 없습니다.":"아직 모은 대회가 없습니다.");if(S.data.length&&(nf()||S.kid>=0)){var b=el("button","clr2","필터 초기화");b.type="button";b.onclick=function(){$("fclear").onclick();S.kid=-1;render()};em.appendChild(b)}e.appendChild(em);root.appendChild(e);return}
 var wkItems=byDate(live,wk[0],wk[1]),wkTitle=wd(t)===0||wd(t)===6?"이번 주말":"이번 주말 "+md(wk[0])+"~"+md(wk[1]);
 if(wkItems.length)section(root,"s-wk",wkTitle,wkItems.reduce(function(a,g){return a+g[1].length},0)+"건",wkItems,"hi");else emptyNear(root,live,wkTitle,"이번 주말에 확인된 대회가 없습니다.");
 var enter=live.filter(function(v){return canEnter(v)&&(v.phase==="open"||v.phase==="soon")});
 if(S.view==="dl"){
  var d7=enter.filter(function(v){return v.phase==="open"&&aeD(v)&&aeD(v)<=addDays(t,7)});
  section(root,"s-dl",S.kid>=0?S.kids[S.kid].label+" 7일 안 접수 마감":"우리 아이 7일 안 접수 마감",d7.length+"건 · 마감 가까운 순",byDeadline(d7),"dl",function(g){return g.indexOf(md(t)+"(")===0});
  var nwI=byDate(live,nw[0],nw[1]);section(root,"s-nw","다음 주 개최 "+md(nw[0])+"~"+md(nw[1]),nwI.reduce(function(a,g){return a+g[1].length},0)+"건",nwI);
  var laterDl=enter.filter(function(v){return d7.indexOf(v)<0});section(root,"s-ldl","이후 접수 마감",laterDl.length+"건",byDeadline(laterDl));
  var laterEv=byDate(live,addDays(nw[1],1),"9999-12-31");section(root,"s-lev","이후 개최",laterEv.reduce(function(a,g){return a+g[1].length},0)+"건",laterEv);
 }else{
  var nwI2=byDate(live,nw[0],nw[1]);section(root,"s-nw","다음 주 개최 "+md(nw[0])+"~"+md(nw[1]),nwI2.reduce(function(a,g){return a+g[1].length},0)+"건",nwI2);
  var ex=enter.filter(function(v){return v.format==="출품"||v.format==="영상"});section(root,"s-ex","출품·영상 접수",ex.length+"건 · 마감 가까운 순",byDeadline(ex),"dl");
  var lev=byDate(live,addDays(nw[1],1),"9999-12-31");section(root,"s-lev","이후 개최",lev.reduce(function(a,g){return a+g[1].length},0)+"건",lev);
 }
 var tbd=live.filter(function(v){return !v.rounds.some(function(r){return r.start&&(r.end||r.start)>=t})&&!(canEnter(v)&&(v.phase==="open"||v.phase==="soon"))});
 section(root,"s-tbd","날짜 미확인·접수 끝",tbd.length+"건",[["다음 공고가 나오면 위로 올라옵니다",tbd.map(function(v){return[v,aeCol(v),""]})]]);
 if(S.kid>=0&&!S.showQ){var qn=S.data.filter(function(v){return v.phase!=="past"&&pass(v,"kid")&&v.kids[S.kid]&&v.kids[S.kid].v==="q"}).length;if(qn){var mb=el("button","more1","확인 필요(?) "+qn+"건도 보기");mb.type="button";mb.onclick=function(){S.showQ=true;render()};root.appendChild(mb)}}
 if(past.length){var pd=el("details","past");if(S.past)pd.open=true;pd.ontoggle=function(){S.past=pd.open;try{localStorage.setItem("kr-contests-filter",JSON.stringify(saved()))}catch(e){}};pd.appendChild(el("summary","","지난 대회 "+past.length+"건 — 같은 대회가 해마다 비슷한 때 열립니다"));
  var pg=groupBy(past.slice().sort(function(a,b){return (b.first||aeD(b)).localeCompare(a.first||aeD(a))}),function(v){return (v.first||aeD(v)).slice(0,7)});var ps=el("div","sec");pg.forEach(function(g){var a=g[0].split("-");ps.appendChild(head(a[0]+"년 "+(+a[1])+"월"));g[1].forEach(function(v){ps.appendChild(row(v,v.first?md(v.first):md(aeD(v)),"st"))})});pd.appendChild(ps);root.appendChild(pd)}}
function dayItems(items,d){return{dl:items.filter(function(v){return aeD(v)===d&&canEnter(v)}),ev:items.map(function(v){var r=onDay(v,d)[0];return r?[v,r]:null}).filter(Boolean)}}
function paintCal(items){var m=S.calMonth,a=m.split("-").map(Number),y=a[0],mo=a[1],first=new Date(Date.UTC(y,mo-1,1)).getUTCDay(),n=new Date(Date.UTC(y,mo,0)).getUTCDate(),t=today();
 $("mlabel").textContent=y+"년 "+mo+"월";var g=$("days");g.replaceChildren();WD.forEach(function(w){g.appendChild(el("div","dhd",w))});
 for(var i=0;i<Math.ceil((first+n)/7)*7;i++){var day=i-first+1,ok=day>=1&&day<=n,date=ok?dStr(y,mo,day):"";var b=el("button","day"+(ok?"":" out")+(date&&date<t?" past":"")+(date===t?" today":"")+(date===S.selected?" chosen":""));b.type="button";b.disabled=!ok;b.appendChild(el("span","n",ok?day:""));
  if(ok){var di=dayItems(items,date);if(di.dl.length)b.appendChild(el("span","e","마감 "+di.dl.length));if(di.ev.length)b.appendChild(el("span","v","개최 "+di.ev.length));b.setAttribute("aria-label",mo+"월 "+day+"일 접수 마감 "+di.dl.length+"건 개최 "+di.ev.length+"건");(function(d){b.onclick=function(){S.selected=S.selected===d?"":d;render()}})(date)}g.appendChild(b)}
 var dl=$("daylist");dl.replaceChildren();if(S.selected&&!DESK.matches){var sx=dayItems(items,S.selected),s=el("div","sec"),h=el("h2");h.appendChild(document.createTextNode(mdw(S.selected)));s.appendChild(h);
  if(sx.dl.length){s.appendChild(head("접수 마감 "+sx.dl.length+"건",true));sx.dl.forEach(function(v){s.appendChild(row(v,hm(v.apply_end)||"종일","hot"))})}
  if(sx.ev.length){s.appendChild(head("개최 일정 "+sx.ev.length+"건"));sx.ev.forEach(function(x){s.appendChild(row(x[0],stage(x[1]),"st"))})}
  if(!sx.dl.length&&!sx.ev.length)s.appendChild(el("div","empty","이 날짜엔 마감·개최 일정이 없습니다."));dl.appendChild(s)}else if(!DESK.matches)dl.appendChild(el("p","mapnote","날짜를 누르면 그날 접수 마감과 개최 일정이 나뉘어 아래에 나옵니다."))}
var gmap=null,glayer=null,gmarks={};
function venues(items){var g={};items.forEach(function(v){v.rounds.forEach(function(r){if(typeof r.lat!=="number")return;var k=r.lat.toFixed(4)+","+r.lng.toFixed(4);g[k]=g[k]||{lat:r.lat,lng:r.lng,place:r.place,city:r.city||v.region,list:[]};if(!g[k].list.some(function(x){return x[0]===v}))g[k].list.push([v,r])})});return g}
function paintMap(items){if(!window.L){$("map-note").textContent="지도를 불러오지 못했습니다.";return}
 if(!gmap){gmap=L.map("gmap",{scrollWheelZoom:false}).setView([36.4,127.3],11);L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png",{maxZoom:18,attribution:"© OpenStreetMap"}).addTo(gmap);glayer=L.layerGroup().addTo(gmap)}
 gmap.invalidateSize();glayer.clearLayers();gmarks={};var live=items.filter(function(v){return v.phase!=="past"}),G=venues(live),pts=[],off=live.filter(function(v){return !v.rounds.some(function(r){return typeof r.lat==="number"})}).length,A='target="_blank" rel="noopener noreferrer"';
 Object.keys(G).forEach(function(k){var g=G[k],n=g.list.length,size=Math.min(24+n*2,42);pts.push([g.lat,g.lng]);var soon=g.list.some(function(x){var t=today();return x[1].start&&x[1].start<=addDays(t,14)&&(x[1].end||x[1].start)>=t});
  var html='<div class="pop"><b>'+esc(g.place||"장소")+'</b><br><a class="nvb" '+A+' href="'+esc(naverQ(g.place||"",g.city))+'">네이버 지도</a><ul>'+g.list.slice(0,8).map(function(x){return "<li>"+esc((x[1].start?md(x[1].start)+" ":"")+(x[1].label||"")+" · "+x[0].title)+"</li>"}).join("")+"</ul>"+(n>8?"외 "+(n-8)+"건":"")+"</div>";
  var icon=L.divIcon({className:"",iconSize:[size,size],html:'<div class="pin" style="width:'+size+'px;height:'+size+'px;background:'+(soon?"#c0392b":"#2f6fae")+'">'+n+"</div>"});
  gmarks[k]=L.marker([g.lat,g.lng],{icon:icon,title:g.place||""}).bindPopup(html,{maxWidth:280,autoPan:true}).addTo(glayer)});
 if(S.home)L.circleMarker([S.home.lat,S.home.lng],{radius:6,color:"#24456b",weight:2,fillColor:"#fff",fillOpacity:1}).bindTooltip("집 근처").addTo(glayer);
 if(pts.length)gmap.fitBounds(pts.concat(S.home?[[S.home.lat,S.home.lng]]:[]),{padding:[30,30],maxZoom:13});
 $("map-note").textContent="장소 "+pts.length+"곳 · 숫자는 대회 수, 빨간 핀은 2주 안에 대회가 열리는 곳."+(off?" 장소 좌표가 없는 "+off+"건(출품형 포함)은 빠짐.":"")}
function focusMap(v){var r=v.rounds.filter(function(x){return typeof x.lat==="number"})[0];if(!r||!gmap)return;var k=r.lat.toFixed(4)+","+r.lng.toFixed(4);gmap.setView([r.lat,r.lng],14);if(gmarks[k])gmarks[k].openPopup()}
function chips(id,opts,k,counts){var root=$(id);root.replaceChildren();opts.forEach(function(a){var sel=S[k],on=a[0]==="all"?!sel.length:sel.indexOf(a[0])>=0;var b=el("button","chip"+(on?" selected":""),a[1]);if(counts&&a[0]!=="all")b.appendChild(el("small","",counts[a[0]]||0));b.type="button";b.onclick=function(){if(a[0]==="all")S[k]=[];else{var i=sel.indexOf(a[0]);if(i>=0)sel.splice(i,1);else sel.push(a[0]);if(sel.length===opts.length-1)S[k]=[]}render()};root.appendChild(b)})}
function cnt(skip,f){var c={};S.data.forEach(function(v){if(v.phase==="past"||!pass(v,skip))return;[].concat(f(v)).forEach(function(x){c[x]=(c[x]||0)+1})});return c}
function paintSheet(){var gc=cnt("grp",function(v){return v.groups});chips("f-grp",[["all","전체"]].concat(GRPS.filter(function(g){return S.data.some(function(v){return v.groups.indexOf(g)>=0})}).map(function(g){return[g,g]})),"grp",gc);
 chips("f-fmt",FMTS,"fmt",cnt("fmt",function(v){return v.format}));chips("f-reg",REGS,"reg",cnt("reg",function(v){return v.region}));chips("f-phase",PH,"phase",cnt("phase",function(v){return v.phase}));chips("f-price",PRICES,"price",cnt("price",function(v){return v.price}));
 var q=$("qbtn");q.className="chip"+(S.showQ?" selected":"");q.textContent=S.showQ?"확인 필요도 보는 중":"확인 필요(?)도 보기";
 var au=$("audbtn");au.className="chip"+(S.aud?" selected":"");au.textContent="관람 안내 있는 대회만";var pb=$("pastbtn");pb.className="chip"+(S.past?" selected":"");pb.textContent="지난 대회 펼쳐 두기"}
$("qbtn").onclick=function(){S.showQ=!S.showQ;render()};$("audbtn").onclick=function(){S.aud=!S.aud;render()};$("pastbtn").onclick=function(){S.past=!S.past;render()};
function paintKids(){var root=$("kidbar");root.replaceChildren();if(!S.kids.length)return;var all=el("button","kid"+(S.kid<0?" on":""),"전체");all.type="button";all.onclick=function(){S.kid=-1;S.open="";S.firstOpen=true;render()};root.appendChild(all);
 S.kids.forEach(function(k,i){var b=el("button","kid"+(S.kid===i?" on":""),k.label);b.appendChild(el("small","",k.grade));b.type="button";b.onclick=function(){S.kid=S.kid===i?-1:i;S.open="";S.firstOpen=true;render()};root.appendChild(b)})}
function short(t){t=String(t).replace(/https?:\/\/\S+/g,"").replace(/\s+/g," ").trim();return t.length>70?t.slice(0,70)+"…":t}
function paintSources(rep){var root=$("sources");root.replaceChildren();if(!rep.length){root.textContent="출처 기록 없음";return}
 var ok=rep.filter(function(r){return r.ok}),bad=rep.filter(function(r){return !r.ok});var a=el("p");a.appendChild(el("b","","읽은 곳: "));a.appendChild(document.createTextNode(ok.map(function(r){return (r.name||r.source)+" "+(r.count||0)+"건"+(r.listed!=null?"(글 "+r.listed+")":"")}).join(" · ")||"없음"));root.appendChild(a);
 if(bad.length){var b=el("p");b.appendChild(el("b","","못 읽은 곳: "));b.appendChild(document.createTextNode(bad.map(function(r){return (r.name||r.source)+"("+short(r.note||"이유 미상")+")"}).join(" · ")));root.appendChild(b)}}
function saved(){return{grp:S.grp,fmt:S.fmt,reg:S.reg,phase:S.phase,price:S.price,kid:S.kid,showQ:S.showQ,aud:S.aud,past:S.past,view:S.view}}
function paintSide(items){var sd=$("sidedet");sd.replaceChildren();if(!DESK.matches)return;var v=items.filter(function(x){return x.id===S.open})[0];if(!v){sd.appendChild(el("div","det","목록에서 대회를 고르면 여기에 일정·접수·대상이 나옵니다."));return}sd.appendChild(detail(v))}
function render(){try{localStorage.setItem("kr-contests-filter",JSON.stringify(saved()))}catch(e){}
 paintKids();if(S.loading){$("v-list").replaceChildren(el("div","empty","대회 불러오는 중…"));return}
 var items=filtered(),k=nf(),fb=$("fbtn");fb.textContent=k?"필터 "+k:"필터";fb.className="fbtn"+(k?" on":"");
 var ac=$("active");ac.replaceChildren();if(k){ac.appendChild(document.createTextNode("필터 적용 중: "+[S.grp.join("·"),S.fmt.join("·"),S.reg.join("·"),S.phase.map(function(p){return({open:"접수 중",soon:"접수 전",closed:"접수 끝",tbd:"미확인"})[p]}).join("·"),S.price.map(function(p){return({free:"무료",paid:"유료",unknown:"참가비 미확인"})[p]}).join("·"),S.aud?"관람 안내 있음":""].filter(Boolean).join(" / ")+" · "+items.length+"건"));var cb=el("button","clr","해제");cb.type="button";cb.onclick=function(){$("fclear").onclick()};ac.appendChild(cb)}
 if(S.open&&!items.some(function(v){return v.id===S.open}))S.open="";
 paintSheet();
 if(DESK.matches){paintList(items);paintSide(items);paintCal(items);paintMap(items);if(gmap)setTimeout(function(){gmap.invalidateSize()},60);return}
 if(S.tab==="list")paintList(items);if(S.tab==="cal")paintCal(items);if(S.tab==="map")paintMap(items)}
function setTab(t){S.tab=t;document.querySelectorAll(".tabs button").forEach(function(b){b.className=b.dataset.tab===t?"on":""});$("v-list").hidden=t!=="list";$("v-cal").hidden=t!=="cal";$("v-map").hidden=t!=="map";render()}
document.querySelectorAll(".tabs button").forEach(function(b){b.onclick=function(){setTab(b.dataset.tab)}});
$("prev").onclick=function(){var m=monthAdd(S.calMonth,-1);if(m<monthAdd(today().slice(0,7),-13))return;S.calMonth=m;S.selected="";render()};
$("next").onclick=function(){var m=monthAdd(S.calMonth,1);if(m>monthAdd(today().slice(0,7),12))return;S.calMonth=m;S.selected="";render()};
$("fbtn").onclick=function(){$("sheet").showModal()};$("fx").onclick=$("fdone").onclick=function(){$("sheet").close()};
$("fclear").onclick=function(){S.grp=[];S.fmt=[];S.reg=[];S.phase=[];S.price=[];S.aud=false;render()};
async function load(){try{var rs=await Promise.all([fetch("/contests/data?k="+encodeURIComponent(KEYK),{cache:"no-store"}),fetch("/contests/feed?k="+encodeURIComponent(KEYK))]);var p=await rs[0].json(),f=await rs[1].json();if(!rs[0].ok||!p.ok)throw Error(p.error||("HTTP "+rs[0].status));if(!rs[1].ok||!Array.isArray(f.contests))throw Error(f.error||("자료 HTTP "+rs[1].status));
 var now=clNow(),seen={},rows=[];f.contests.slice(0,4000).forEach(function(c){if(!c||!c.id||seen[c.id])return;seen[c.id]=1;rows.push(contestsRow(c,p.kids,p.home,now))});p.updated=f.updated;p.report=f.report||[];
 S.data=rows;S.kids=p.kids||[];S.home=p.home&&p.home.lat?{lat:p.home.lat,lng:p.home.lng}:null;if(S.kid>=S.kids.length)S.kid=-1;
 var t=today(),live=S.data.filter(function(v){return v.phase!=="past"}),d7=live.filter(function(v){return canEnter(v)&&v.phase==="open"&&aeD(v)&&aeD(v)<=addDays(t,7)}).length,wk=wkRange(),wn=live.filter(function(v){return roundsIn(v,wk[0],wk[1]).length}).length;
 var sub=$("sub");sub.replaceChildren();var a=el("a","","우리 아이 7일 안 마감 "+d7+"건");a.href="#s-dl";a.onclick=function(e){e.preventDefault();S.view="dl";if(!DESK.matches)setTab("list");else render();setTimeout(function(){var n=$("s-dl");if(n)n.scrollIntoView({behavior:"smooth",block:"start"})},40)};sub.appendChild(a);
 sub.appendChild(document.createTextNode(" · 이번 주말 "+wn+" · 앞으로 "+live.length+"건 · 갱신 "+String(p.updated||"-").slice(5,16).replace("T"," ")));
 paintSources(p.report||[])}catch(e){S.data=[];$("sub").textContent="자료 불러오기 실패: "+e.message}finally{S.loading=false;render()}}
S.calMonth=today().slice(0,7);render();load();
})();
</script></body></html>`;

// 매주 토요일 09:02(KST) 베네핏봇(sale)으로 소유자·수신자 각자에게 경기 달력 개인 링크(2026-12-07 사용자 지시, 미국 토요일 안내와 같은 방식)
// 무료 요금제 예약 5개 한도라 따로 예약을 만들지 않고 매시 2분 예약 안에서 토요일 00시(UTC)=09시(KST)일 때만 보낸다.
export const isSportsWeeklyTime = (d = new Date()) => d.getUTCDay() === 6 && d.getUTCHours() === 0;
export async function sportsWeekly(env, ownerOnly = false) {
  if (env.SENDER_PAUSED === "1") return { skipped: "paused" };
  const origin = env.ORIGIN || lastOrigin || "https://telegram-relay.jinhyuck77-b13.workers.dev";
  const tok = token(env, "sale");
  if (!tok || !env.HOOK_SECRET) return { skipped: "no token" };
  let n = 0;
  try {
    const month = seoulToday().slice(0, 7), to = spMonthShift(month, 2) + "-01";
    const feed = await spFeed("games.json");
    n = (feed.games || []).filter((g) => g && g.date < to && (g.end_date || g.date) >= seoulToday()).length;
  } catch {}
  let ids = [String(env.CHAT_ID)];
  if (!ownerOnly) try {
    const r = await fetch(`https://api.github.com/repos/${env.GH_REPO}/contents/state/recipients.json`, {
      headers: { authorization: `Bearer ${env.GH_TOKEN}`, accept: "application/vnd.github.raw+json", "user-agent": "telegram-relay-worker" } });
    if (r.ok) for (const x of ((await r.json()).sale || [])) if (x && x.chat_id) ids.push(String(x.chat_id));
  } catch {}
  ids = [...new Set(ids.filter((x) => x && x !== "undefined"))];
  let sent = 0, failed = 0;
  for (const id of ids) {
    const text = (ownerOnly ? "[시험 발송]\n" : "") + "<b>이번 주 경기 달력 · 나들이 지도 · 정기 강좌 · 예술 대회</b>\n\n" +
      "경기 달력: 대전 경기·대회" + (n ? ` ${n}건 (이번 달·다음 달)` : "") + "\n" + (await sportsLink(env, origin, id)) + "\n\n" +
      "나들이 지도: 전국 빙어·얼음낚시·아이 체험\n" + (await outingsLink(env, origin, id)) + "\n\n" +
      "정기 강좌: 동네 공공 기관 강좌의 신청 일정\n" + (await classesLink(env, origin, id)) + "\n\n" +
      "예술 대회: 대전·세종 콩쿨·그리기·글짓기 대회의 접수 마감과 대회 날짜\n" + (await contestsLink(env, origin, id)) + "\n\n" +
      "링크가 필요하면 봇에 \"운동\", \"지도\", \"강좌\", \"대회\"라고 보내 주세요.";
    const r = await tg(tok, "sendMessage", { chat_id: id, text, parse_mode: "HTML", disable_web_page_preview: true });
    if (r.ok) sent++; else failed++;
  }
  return { at: nowIso(), sent, failed, events: n };
}
let lastSportsWeekly = null;
let lastMerge = null;
let lastTick = null;
let lastStatus = null;
export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil((async () => {
      if (event.cron === "2 * * * *") {
        SUB = 0; await ensureWebhooks(env);
        if (isSportsWeeklyTime(new Date(event.scheduledTime || Date.now()))) { SUB = 0; lastSportsWeekly = await sportsWeekly(env).catch((e) => ({ error: String(e) })); }
        return;
      } // hourly, own invocation
      if (event.cron === "17,47 * * * *") { lastTick = await tickCollector(env, "fetch").catch((e) => ({ error: String(e) })); return; }
      if (event.cron === "1-59/5 * * * *") { lastMerge = await mergeClaudeBranches(env).catch((e) => ({ error: String(e) })); return; }
      if (event.cron === "7 * * * *") { lastTick = await tickCollector(env, "discover").catch((e) => ({ error: String(e) })); return; }
      try { lastStatus = await run(env); } catch (e) { lastStatus = { build: BUILD, at: nowIso(), error: String(e && e.message).slice(0, 200) }; }
    })());
  },
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/frame" || url.pathname.startsWith("/frame/")) return frameRoute(request, env, url);
    if (url.pathname === "/frame2" || url.pathname.startsWith("/frame2/")) return frameTwo(request, env, url);
    lastOrigin = url.origin;
    if (url.pathname === "/health") {
      const full = env.HOOK_SECRET && url.searchParams.get("key") === env.HOOK_SECRET;
      const body = full ? { ok: true, build: BUILD, last: lastStatus, tick: lastTick, merge: lastMerge, sports_weekly: lastSportsWeekly } : { ok: true, build: BUILD };
      return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
    }
    if (url.pathname === "/run" && url.searchParams.get("key") === env.HOOK_SECRET) {
      const r = await run(env).catch((e) => ({ error: String(e && e.message) })); lastStatus = r;
      return new Response(JSON.stringify(r, null, 2), { headers: { "content-type": "application/json" } });
    }
    if (url.pathname === "/robots.txt" || url.pathname.startsWith("/sports")) {
      const res = await sportsRoute(request, env, url);
      if (res) return res;
    }
    if (url.pathname.startsWith("/outings")) {
      const res = await outingsRoute(request, env, url);
      if (res) return res;
    }
    if (url.pathname.startsWith("/classes")) {
      const res = await classesRoute(request, env, url);
      if (res) return res;
    }
    if (url.pathname.startsWith("/contests")) {
      const res = await contestsRoute(request, env, url);
      if (res) return res;
    }
    const m = url.pathname.match(/^\/hook\/(show|sale|military|fireworks|dam|invest|leisure)$/);
    if (m && request.method === "POST") {
      if (request.headers.get("x-telegram-bot-api-secret-token") !== env.HOOK_SECRET) return new Response("forbidden", { status: 403 });
      let upd; try { upd = await request.json(); } catch { return new Response("bad json", { status: 400 }); }
      try {
        if (upd.callback_query) { upd.callback_query._update_id = upd.update_id; await handleCallback(env, m[1], upd.callback_query); }
        else if (upd.message) { upd.message._update_id = upd.update_id; await handleMessage(env, m[1], upd.message); }
      } catch (e) { console.log("handler error"); }
      return new Response("ok");
    }
    return new Response("not found", { status: 404 });
  },
};

// Each action records the actual photo shown. Position is never inferred from arrival order.
function frStep(s,op) {
  if(!op || !/^[0-9a-f]{24}$/.test(op.id) || op.n!==s.pos || !Number.isInteger(op.n))return false;
  const i=s.pos-1, v=s.votes[i], last=s.votes.length;
  if(['y','n','m'].includes(op.k)){
    s.votes[i]=op.k;
    if(s.pos<last)s.pos++;
    else if(s.votes.includes('-'))s.pos=1+s.votes.indexOf('-');
  }else if(op.k==='cancel' && v!=='-')s.votes[i]='-';
  else if(op.k==='prev' && s.pos>1)s.pos--;
  else if(op.k==='next' && v!=='-' && s.pos<last)s.pos++;
  else return false;
  s.ops.push({id:op.id,n:op.n,k:op.k});
  return true;
}
// Owner-only public-practice mini app. This isolated route never handles other notifications.
const frBranch = 'frame-public-practice-v1';
const frPage = "<!doctype html>\n<html lang=\"ko\">\n<head>\n<meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width,initial-scale=1,viewport-fit=cover\">\n<title>스마트 액자 · 사진 평가</title>\n<script src=\"https://telegram.org/js/telegram-web-app.js?65\"></script>\n<style>\n*{box-sizing:border-box}\n:root{font-family:-apple-system,BlinkMacSystemFont,\"Apple SD Gothic Neo\",\"Noto Sans KR\",sans-serif;color:#f8faf9;background:#101313;color-scheme:dark}\nbody{margin:0}\nmain{padding: max(12px,env(safe-area-inset-top)) 14px max(12px,env(safe-area-inset-bottom));margin:auto;height:100vh;height:100dvh;max-width:720px;display:flex;flex-direction:column;gap:12px}\nheader,footer,.sub,.nav,.ratings{display:flex;align-items:center;gap:8px}\nheader{justify-content:space-between;font-size:14px;font-weight:650;padding:3px 2px 0}\n.brand{display:flex;align-items:center;gap:7px;color:#d9ede5}\nsvg{width:21px;height:21px;stroke:currentColor;fill:none;stroke-width:1.8;stroke-linejoin:round;stroke-linecap:round}\n#count{font-variant-numeric:tabular-nums;font-weight:500}\n.track{height:4px;background:#333837;border-radius:4px}\n#bar{background:#86e5bb;border-radius:4px;height:100%;width:0}\n#stage{flex:1;min-height:100px;position:relative;display:grid;place-items:center;overflow:hidden;isolation:isolate;border-radius:14px;background:#080a0a}\n#stage img{width:100%;height:100%;object-fit:contain;position:absolute}\n#info{line-height:1.6;color:#bebfbe;text-align:center;font-size:15px;padding:0 15px}\n[hidden]{display:none!important}\n.sub{justify-content:space-between;flex-wrap:wrap}\nh1{font-size:18px;margin:0;font-weight:650;letter-spacing:-.5px}\n#progress,#sync{font-size:13px;color:#b8c6c2;font-variant-numeric:tabular-nums}\nbutton{border:0;border-radius:14px;color:inherit;background:#272c2c;font:inherit;font-weight:600;white-space:nowrap;touch-action:manipulation;cursor:pointer;-webkit-tap-highlight-color:transparent}\nbutton:active:not(:disabled){transform:scale(.97)}\nbutton:disabled{opacity:.36;cursor:default}\n.ratings button{flex:1;display:flex;align-items:center;justify-content:center;flex-direction:column;gap:5px;min-height:76px;font-size:clamp(13px,3.8vw,16px);letter-spacing:-.5px}\n#y{background:#9cebc9;color:#0a3426}\n#n svg{color:#ffa69d}\n.ratings button[aria-pressed=true]{outline:2px solid #fff;outline-offset:-4px}\n.nav button{background:#202424;flex:1;font-size:14px;height:42px}\n#cancel{flex:1.35}\nfooter{justify-content:center;min-height:20px;text-align:center}\n#retry{padding:8px 12px;font-size:13px}\n#sync.warn{color:#ffd296}\n@media(max-height:620px){main{gap:7px;padding:8px 12px}.ratings button{min-height:54px;flex-direction:row;font-size:13px;gap:3px}.ratings svg{width:16px}.nav button{height:36px}h1{font-size:16px}}\n@media(orientation:landscape) and (max-height:520px){main{display:grid;grid-template-columns:1fr minmax(290px,40%);grid-template-rows:auto auto 1fr auto auto auto;max-width:1050px}#stage{grid-column:1;grid-row:1/7}header,.track,.sub,.ratings,.nav,footer{grid-column:2}.sub{align-self:end}}\n</style>\n</head><body>\n<main>\n<header><span class=\"brand\"><svg viewBox=\"0 0 24 24\"><rect x=\"2.5\" y=\"4\" width=\"19\" height=\"16\" rx=\"3\"/><circle cx=\"8\" cy=\"10\" r=\"1.5\"/><path d=\"m4 18 5-4 3 2 4-5 5 6\"/></svg>스마트 액자</span><span id=\"count\"></span></header>\n<div class=\"track\"><div id=\"bar\"></div></div>\n<div id=\"stage\"><div id=\"info\">평가 기록을 불러오는 중입니다.</div></div>\n<div class=\"sub\"><h1 id=\"title\">액자에 넣을까요?</h1><span id=\"progress\"></span></div>\n<div class=\"ratings\">\n<button id=\"y\" disabled><svg viewBox=\"0 0 24 24\"><path d=\"M20.5 5.8a5.4 5.4 0 0 0-7.6 0l-.9.9-.9-.9a5.4 5.4 0 0 0-7.6 7.6L12 21l8.5-7.6a5.4 5.4 0 0 0 0-7.6Z\"/></svg>좋아요</button>\n<button id=\"n\" disabled><svg viewBox=\"0 0 24 24\"><path d=\"m5 5 14 14M19 5 5 19\"/></svg>별로예요</button>\n<button id=\"m\" disabled><svg viewBox=\"0 0 24 24\"><path d=\"M4 12h16\"/></svg>상관없어요</button>\n</div>\n<div class=\"nav\"><button id=\"prev\" disabled>‹ 이전</button><button id=\"cancel\" disabled>평가 취소</button><button id=\"next\" disabled>다음 ›</button></div>\n<footer><span id=\"sync\" role=\"status\"></span><button id=\"retry\" hidden>다시 시도</button></footer>\n</main>\n<script>\n// Each action records the actual photo shown. Position is never inferred from arrival order.\nfunction frStep(s,op) {\n  if(!op || !/^[0-9a-f]{24}$/.test(op.id) || op.n!==s.pos || !Number.isInteger(op.n))return false;\n  const i=s.pos-1, v=s.votes[i], last=s.votes.length;\n  if(['y','n','m'].includes(op.k)){\n    s.votes[i]=op.k;\n    if(s.pos<last)s.pos++;\n    else if(s.votes.includes('-'))s.pos=1+s.votes.indexOf('-');\n  }else if(op.k==='cancel' && v!=='-')s.votes[i]='-';\n  else if(op.k==='prev' && s.pos>1)s.pos--;\n  else if(op.k==='next' && v!=='-' && s.pos<last)s.pos++;\n  else return false;\n  s.ops.push({id:op.id,n:op.n,k:op.k});\n  return true;\n}\n\n'use strict';\nconst el=id=>document.getElementById(id), mini=window.Telegram?.WebApp;\nconst auth=mini?.initData||new URLSearchParams(location.hash.slice(1)).get('tgWebAppData');\nconst actions=['y','n','m','prev','cancel','next'], ratings=actions.slice(0,3);\nlet live=null,base=0,pending=[],storageKey='',image=null,blocked=false,sending=false,wait=0,timer,lastTap=-1000;\nconst images=new Map(),packs=new Map();\nfunction status(t,w=false){el('sync').textContent=t;el('sync').classList.toggle('warn',w);el('retry').hidden=!w}\nfunction fail(t){blocked=true;actions.forEach(k=>el(k).disabled=true);status(t,true)}\nasync function api(name,data={}){\n  const ctl=new AbortController(),timeout=setTimeout(()=>ctl.abort(),18000);\n  try{\n    const body=JSON.stringify(data);\n    const r=await fetch('/frame/'+name,{method:'POST',headers:{'x-frame-init':auth,'Content-Type':'application/json'},body,signal:ctl.signal,cache:'no-store',keepalive:name==='save'&&body.length<60000});\n    if(!r.ok)throw Object.assign(Error('request'),{code:r.status});\n    return await r.json();\n  }finally{clearTimeout(timeout)}\n}\nfunction pack(k){\n  if(packs.has(k))return packs.get(k);\n  const p=api('pack/'+k).then(list=>{\n    const tasks=list.map((b,j)=>{\n      const n=6*k+j+1, img=new Image();\n      img.alt='평가 사진 '+n;\n      img.src='data:image/webp;base64,'+b;\n      images.set(n,img);\n      return img.decode().then(()=>{if(live.pos===n)show()});\n    });\n    return Promise.all(tasks);\n  }).catch(e=>{\n    packs.delete(k);\n    if(Math.floor((live.pos-1)/6)===k && !image){\n      el('info').textContent='사진을 불러오지 못했습니다.';\n      status(e.code===403?'댐봇에서 다시 열어 주세요.':'연결을 확인해 주세요.',true);\n    }\n  });\n  packs.set(k,p);return p;\n}\nfunction show(){\n  const n=live.pos, total=live.votes.length, vote=live.votes[n-1], done=live.votes.filter(v=>v!=='-').length;\n  el('count').textContent='사진 '+n+' / '+total;\n  el('bar').style.width=100*done/total+'%';\n  el('progress').textContent=done+'장 평가 완료';\n  el('title').textContent=total===done?'모두 평가했습니다':vote==='-'?'액자에 넣을까요?':'평가를 바꿀까요?';\n  const ready=images.get(n);\n  if(image!==ready){image?.remove();image=null}\n  if(ready?.complete && ready.naturalWidth){\n    if(image!==ready){image=ready;el('stage').append(image)}\n    el('info').hidden=true;\n  }else{\n    el('info').hidden=false;\n    el('info').textContent='사진을 준비하고 있습니다.';\n  }\n  for(const k of ratings){el(k).disabled=blocked||!image;el(k).setAttribute('aria-pressed',vote===k?'true':'false')}\n  el('prev').disabled=blocked||n===1;\n  el('next').disabled=blocked||n===total||vote==='-';\n  el('cancel').disabled=blocked||!image||vote==='-';\n  const current=Math.floor((n-1)/6);\n  pack(current);\n  if(6*(current+1)<total)pack(current+1);\n  if(n>1 && n%6===1 && image)pack(current-1);\n}\nfunction persist(offset,queue){\n  if(queue.length)localStorage.setItem(storageKey,JSON.stringify({offset,queue}));\n  else localStorage.removeItem(storageKey);\n}\nfunction queueSave(ms){\n  clearTimeout(timer);\n  if(pending.length&&!sending&&!blocked)timer=setTimeout(flush,ms);\n}\nasync function flush(){\n  if(sending||!pending.length||blocked)return;\n  sending=true;\n  const batch=pending.slice(),offset=base;\n  try{\n    const a=await api('save',{offset,ops:batch});\n    if(a.offset!==offset+batch.length)throw Object.assign(Error(),{code:409});\n    base=a.offset;pending.splice(0,batch.length);persist(base,pending);wait=0;\n    status(pending.length?'휴대폰에 저장됨 · 동기화 중':'저장 완료');\n  }catch(e){\n    if([409,422].includes(e.code))fail('다른 화면에서 변경되었습니다. 다시 확인해 주세요.');\n    else if(e.code===403)fail('댐봇에서 다시 열면 저장을 이어갑니다.');\n    else {wait=Math.min(30000,wait?wait*2:1500);status('휴대폰에 저장됨 · 연결 대기',true)}\n  }finally{sending=false;queueSave(wait||100)}\n}\nfunction act(k){\n  const now=performance.now();\n  if(!live||blocked||el(k).disabled||now-lastTap<145)return;\n  const op={k,n:live.pos,id:Array.from(crypto.getRandomValues(new Uint8Array(12)),b=>b.toString(16).padStart(2,'0')).join('')};\n  try{persist(base,[...pending,op])}catch(e){fail('휴대폰 저장 공간을 확인해 주세요.');return}\n  if(!frStep(live,op)){persist(base,pending);return}\n  lastTap=now;pending.push(op);show();\n  status('휴대폰에 저장됨 · 동기화 중');\n  if(!sending&&!wait&&pending.length===1)queueSave(250);\n}\nasync function start(){\n  mini?.ready();mini?.expand();\n  if(!auth){el('info').textContent='댐봇의 평가 시작 버튼으로 열어 주세요.';return}\n  try{\n    live=await api('open');\n    storageKey='frame-pending-'+live.deck;\n    base=live.ops.length;\n    const saved=JSON.parse(localStorage.getItem(storageKey)||'null');\n    if(saved){\n      if(saved.offset>base)throw Error('conflict');\n      for(const [i,op] of saved.queue.entries()){\n        if(saved.offset+i<base){if(live.ops[saved.offset+i].id!==op.id)throw Error('conflict')}\n        else if(frStep(live,op))pending.push(op);\n        else throw Error('conflict');\n      }\n      persist(base,pending);\n    }\n    show();status(pending.length?'휴대폰에 저장됨 · 동기화 중':'저장 완료');queueSave(0);\n  }catch(e){\n    el('info').textContent=e.code===403?'댐봇에서 평가 시작을 다시 눌러 주세요.':e.message==='conflict'?'다른 기기와 진행 기록이 다릅니다. 미전송 기록을 보관했습니다.':'평가 기록을 열지 못했습니다.';\n    fail('평가 기록을 유지하고 있습니다.');\n  }\n}\nactions.forEach(k=>el(k).onclick=()=>act(k));\nel('retry').onclick=()=>{if(blocked||!live)location.reload();else{show();flush()}};\naddEventListener('online',()=>{if(live&&!blocked){show();flush()}});\nfunction leaving(){if(!wait)flush()}\ndocument.addEventListener('visibilitychange',()=>{if(document.hidden)leaving()});\naddEventListener('pagehide',leaving);\nstart();\n</script></body></html>\n";
const frBytes = x => new TextEncoder().encode(x);
const frHex = bytes => Array.from(new Uint8Array(bytes),b=>b.toString(16).padStart(2,'0')).join('');
const frError = status => { throw Object.assign(new Error('frame'),{status}) };
function frResponse(obj,status=200) {
  return Response.json(obj,{status,headers:{'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff'}});
}
async function frHmacKey(bytes,uses){
  return crypto.subtle.importKey('raw',bytes,{name:'HMAC',hash:'SHA-256'},false,uses);
}
async function frHmac(key,txt){
  return crypto.subtle.sign('HMAC',await frHmacKey(key,['sign']),frBytes(txt));
}
async function frOwner(env,raw) {
  if(!raw || raw.length>8192 || !env.TOKEN_DAM || !env.CHAT_ID)return false;
  const p=new URLSearchParams(raw), hash=p.get('hash');
  if(new Set(p.keys()).size!==Array.from(p).length || !/^[0-9a-f]{64}$/.test(hash||''))return false;
  const age=Date.now()/1000-Number(p.get('auth_date'));
  if(!Number.isFinite(age)||age < -30 || age>3600*8)return false;
  p.delete('hash');p.sort();
  const check=Array.from(p,([k,v])=>k+'='+v).join('\n');
  const secret=await frHmac(frBytes('WebAppData'),env.TOKEN_DAM);
  const valid=await crypto.subtle.verify('HMAC',await frHmacKey(secret,['verify']),
      Uint8Array.from(hash.match(/../g),x=>parseInt(x,16)),frBytes(check));
  if(!valid)return false;
  try{
    const u=JSON.parse(p.get('user'));
    return u.id>0 && !u.is_bot && String(u.id)===String(env.CHAT_ID);
  }catch{return false}
}
async function frBox(env,value,read=false) {
  const raw=await frHmac(frBytes(env.TOKEN_DAM),'frame-public-practice-v1/ratings/storage');
  const key=await crypto.subtle.importKey('raw',raw,'AES-GCM',false,['encrypt','decrypt']);
  const iv=read?Uint8Array.from(atob(value.iv),x=>x.charCodeAt(0)):crypto.getRandomValues(new Uint8Array(12));
  const opts={name:'AES-GCM',iv,additionalData:frBytes(frBranch)};
  if(read){
    const data=Uint8Array.from(atob(value.sealed),x=>x.charCodeAt(0));
    return JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt(opts,key,data)));
  }
  const c=new Uint8Array(await crypto.subtle.encrypt(opts,key,frBytes(JSON.stringify(value))));
  let bin='';
  for(let i=0;i<c.length;i+=8192)bin+=String.fromCharCode(...c.subarray(i,i+8192));
  return {iv:btoa(String.fromCharCode(...iv)),sealed:btoa(bin)};
}
function frStorage(env){
  async function call(file,method='GET',body=null,raw=false){
    const url='https://api.github.com/repos/'+env.GH_REPO+'/contents/frame/'+file+(method==='GET'?'?ref='+frBranch:'');
    // This Worker's compatibility date supports manual mode. Never follow redirects with credentials.
    const r=await fetch(url,{method,redirect:'manual',
      headers:{Authorization:'Bearer '+env.GH_TOKEN,'User-Agent':'practice-relay',
        Accept:raw?'application/vnd.github.raw+json':'application/vnd.github+json','Content-Type':'application/json'},
      ...(body?{body:JSON.stringify(body)}:{})});
    if(!r.ok)frError(r.status===409||r.status===422?409:r.status===404?404:503);
    return r;
  }
  return {
    async read(file){
      const x=await (await call(file)).json();
      if(!x.content||!x.sha||x.encoding!=='base64')frError(503);
      return {data:JSON.parse(b64decode(x.content)),sha:x.sha};
    },
    async write(data,sha){
      const x=await (await call('state.json','PUT',{message:'Update practice state [skip ci]',branch:frBranch,
        content:b64encode(JSON.stringify(data)),...(sha?{sha}:{})})).json();
      if(!x.content?.sha)frError(503);
      return x.content.sha;
    },
    async pack(n){
      const file=await call('packs/'+n+'.json','GET',null,true);
      return new Response(file.body,{headers:{'Content-Type':'application/json','Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff'}});
    }
  };
}
async function frStart(env,db,cfg,body,origin){
  if(!/^[1-9][0-9]*$/.test(String(env.CHAT_ID)) || String(body.owner)!==String(env.CHAT_ID) ||
     !env.TOKEN_DAM || body.deck!==cfg.deck || !Array.isArray(body.votes) || body.votes.length!==cfg.count ||
     !body.votes.every(v=>['y','m','n','-'].includes(v)) ||
     !Number.isInteger(body.pos)||body.pos<1||body.pos>cfg.count)frError(422);
  const s={deck:cfg.deck,pos:body.pos,votes:body.votes,ops:[]};
  if(typeof body.preview!=='string'||body.preview.length>2000000)frError(422);
  const raw=atob(body.preview),photo=new Uint8Array(raw.length);
  for(let i=0;i<raw.length;i++)photo[i]=raw.charCodeAt(i);
  if(photo[0]!==255||photo[1]!==216||frHex(await crypto.subtle.digest('SHA-256',photo))!==cfg.publicJpeg[s.pos-1])frError(422);
  const fd=new FormData();
  fd.set('chat_id',String(env.CHAT_ID));fd.set('disable_notification','true');fd.set('protect_content','true');
  fd.set('caption','스마트 액자 · 사진 평가\n'+s.votes.filter(x=>x!=='-').length+'장 평가 완료. '+s.pos+'번째 사진부터 이어서 보세요.\n버튼을 누르면 최신 진행 위치에서 열립니다.');
  fd.set('reply_markup',JSON.stringify({inline_keyboard:[[{text:'사진 평가 시작',web_app:{url:origin+'/frame'}}]]}));
  fd.set('photo',new Blob([photo],{type:'image/jpeg'}),'practice.jpg');
  // A create-only reservation survives a Worker restart and an ambiguous response.
  const box=await frBox(env,s);
  const sha=await db.write({phase:'reserved',box});
  const r=await fetch('https://api.telegram.org/bot'+env.TOKEN_DAM+'/sendPhoto',{method:'POST',body:fd,redirect:'manual'});
  if(!r.ok)frError(502);
  const t=await r.json(), m=t.result;
  if(!r.ok || !t.ok || !m?.photo?.length || m.chat?.type!=='private' || String(m.chat.id)!==String(env.CHAT_ID)
     || !(m.message_id>0) || m.reply_markup?.inline_keyboard?.[0]?.[0]?.web_app?.url!==origin+'/frame')frError(502);
  await db.write({phase:'sent',box},sha);
  return frResponse({ok:true,phase:'sent',pos:s.pos});
}
async function frameRoute(request,env,url){
  try{
    const path=url.pathname;
    if(path==='/frame' && request.method==='GET'){
      return new Response(frPage,{headers:{'Content-Type':'text/html;charset=utf-8','Referrer-Policy':'no-referrer',
        'Cache-Control':'no-store','X-Content-Type-Options':'nosniff',
        'Content-Security-Policy':"default-src 'none'; img-src data:; connect-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline' https://telegram.org/js/; base-uri 'none'; form-action 'none'; frame-ancestors 'self' https://web.telegram.org https://*.telegram.org"}});
    }
    if(request.method!=='POST' || !/^application\/json\b/.test(request.headers.get('content-type')||'') ||
       (request.headers.has('origin')&&request.headers.get('origin')!==url.origin))frError(403);
    if(!env.TOKEN_DAM||!env.GH_TOKEN||!env.GH_REPO||!env.CHAT_ID)frError(503);
    const db=frStorage(env), admin=['/frame/start','/frame/pull','/frame/check'].includes(path);
    const group=path.match(/^\/frame\/pack\/(0|[1-9]\d{0,3})$/);
    if(admin){
      const key=request.headers.get('x-frame-key')||'';
      if(!/^[0-9a-f]{64}$/.test(key))frError(403);
      const a=frHex(await crypto.subtle.digest('SHA-256',frBytes(key)));
      const cfg=(await db.read('config.json')).data;
      if(a!==(path==='/frame/start'?cfg.invite:cfg.reader))frError(403);
      if(path==='/frame/check'){
        const probe=await request.json();
        if(String(probe.owner)!==String(env.CHAT_ID)||probe.deck!==cfg.deck||
           !Number.isInteger(probe.pos)||probe.pos<1||probe.pos>cfg.count)frError(403);
        const pack=await db.pack(Math.floor((probe.pos-1)/6));
        const digest=frHex(await crypto.subtle.digest('SHA-256',await pack.arrayBuffer()));
        const profile=await fetch('https://api.telegram.org/bot'+env.TOKEN_DAM+'/getMe',
            {method:'POST',redirect:'manual'});
        if(!profile.ok)frError(502);
        const bot=await profile.json();
        if(!bot.ok||!bot.result?.is_bot)frError(502);
        return frResponse({ok:true,digest});
      }
      if(path==='/frame/start')return await frStart(env,db,cfg,await request.json(),url.origin);
    }else{
      if(!await frOwner(env,request.headers.get('x-frame-init')))frError(403);
      if(group)return await db.pack(group[1]);
      if(!['/frame/save','/frame/open'].includes(path))frError(404);
    }
    const {data,sha}=await db.read('state.json');
    if(data.phase!=='sent')frError(503);
    const s=await frBox(env,data.box,true);
    if(path!=='/frame/save')return frResponse(s);
    const body=await request.json();
    if(!Number.isSafeInteger(body.offset)||body.offset<0||!Array.isArray(body.ops)||!body.ops.length)frError(422);
    if(body.offset>s.ops.length)frError(503);
    const len=s.ops.length,ids=new Set(s.ops.map(x=>x.id));
    for(const [i,op] of body.ops.entries()){
      const pos=body.offset+i;
      if(pos<len){
        const prior=s.ops[pos];
        if(prior.id!==op.id||prior.n!==op.n||prior.k!==op.k)frError(409);
        continue;
      }
      if(ids.has(op.id)||!frStep(s,op))frError(422);
      ids.add(op.id);
    }
    if(s.ops.length>len){
      try{await db.write({phase:'sent',box:await frBox(env,s)},sha)}
      catch(e){if(e.status===409)frError(503);throw e}
    }
    return frResponse({offset:body.offset+body.ops.length});
  }catch(e){return frResponse({ok:false},e.status||503)}
}

// Second public practice deck. State, invitation and queues stay separate.
function frameTwo(request,env,url){
// Each action records the actual photo shown. Position is never inferred from arrival order.
function frStep(s,op) {
  if(!op || !/^[0-9a-f]{24}$/.test(op.id) || op.n!==s.pos || !Number.isInteger(op.n))return false;
  const i=s.pos-1, v=s.votes[i], last=s.votes.length;
  if(['y','n','m'].includes(op.k)){
    s.votes[i]=op.k;
    if(s.pos<last)s.pos++;
    else if(s.votes.includes('-'))s.pos=1+s.votes.indexOf('-');
  }else if(op.k==='cancel' && v!=='-')s.votes[i]='-';
  else if(op.k==='prev' && s.pos>1)s.pos--;
  else if(op.k==='next' && v!=='-' && s.pos<last)s.pos++;
  else return false;
  s.ops.push({id:op.id,n:op.n,k:op.k});
  return true;
}
// Owner-only public-practice mini app. This isolated route never handles other notifications.
const frBranch = 'frame-public-practice-v2';
const frPage = "<!doctype html>\n<html lang=\"ko\">\n<head>\n<meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width,initial-scale=1,viewport-fit=cover\">\n<title>스마트 액자 · 2차 사진 평가</title>\n<script src=\"https://telegram.org/js/telegram-web-app.js?65\"></script>\n<style>\n*{box-sizing:border-box}\n:root{font-family:-apple-system,BlinkMacSystemFont,\"Apple SD Gothic Neo\",\"Noto Sans KR\",sans-serif;color:#f8faf9;background:#101313;color-scheme:dark}\nbody{margin:0}\nmain{padding: max(12px,env(safe-area-inset-top)) 14px max(12px,env(safe-area-inset-bottom));margin:auto;height:100vh;height:100dvh;max-width:720px;display:flex;flex-direction:column;gap:12px}\nheader,footer,.sub,.nav,.ratings{display:flex;align-items:center;gap:8px}\nheader{justify-content:space-between;font-size:14px;font-weight:650;padding:3px 2px 0}\n.brand{display:flex;align-items:center;gap:7px;color:#d9ede5}\nsvg{width:21px;height:21px;stroke:currentColor;fill:none;stroke-width:1.8;stroke-linejoin:round;stroke-linecap:round}\n#count{font-variant-numeric:tabular-nums;font-weight:500}\n.track{height:4px;background:#333837;border-radius:4px}\n#bar{background:#86e5bb;border-radius:4px;height:100%;width:0}\n#stage{flex:1;min-height:100px;position:relative;display:grid;place-items:center;overflow:hidden;isolation:isolate;border-radius:14px;background:#080a0a}\n#stage img{width:100%;height:100%;object-fit:contain;position:absolute}\n#info{line-height:1.6;color:#bebfbe;text-align:center;font-size:15px;padding:0 15px}\n[hidden]{display:none!important}\n.sub{justify-content:space-between;flex-wrap:wrap}\nh1{font-size:18px;margin:0;font-weight:650;letter-spacing:-.5px}\n#progress,#sync{font-size:13px;color:#b8c6c2;font-variant-numeric:tabular-nums}\nbutton{border:0;border-radius:14px;color:inherit;background:#272c2c;font:inherit;font-weight:600;white-space:nowrap;touch-action:manipulation;cursor:pointer;-webkit-tap-highlight-color:transparent}\nbutton:active:not(:disabled){transform:scale(.97)}\nbutton:disabled{opacity:.36;cursor:default}\n.ratings button{flex:1;display:flex;align-items:center;justify-content:center;flex-direction:column;gap:5px;min-height:76px;font-size:clamp(13px,3.8vw,16px);letter-spacing:-.5px}\n#y{background:#9cebc9;color:#0a3426}\n#n svg{color:#ffa69d}\n.ratings button[aria-pressed=true]{outline:2px solid #fff;outline-offset:-4px}\n.nav button{background:#202424;flex:1;font-size:14px;height:42px}\n#cancel{flex:1.35}\nfooter{justify-content:center;min-height:20px;text-align:center}\n#retry{padding:8px 12px;font-size:13px}\n#sync.warn{color:#ffd296}\n@media(max-height:620px){main{gap:7px;padding:8px 12px}.ratings button{min-height:54px;flex-direction:row;font-size:13px;gap:3px}.ratings svg{width:16px}.nav button{height:36px}h1{font-size:16px}}\n@media(orientation:landscape) and (max-height:520px){main{display:grid;grid-template-columns:1fr minmax(290px,40%);grid-template-rows:auto auto 1fr auto auto auto;max-width:1050px}#stage{grid-column:1;grid-row:1/7}header,.track,.sub,.ratings,.nav,footer{grid-column:2}.sub{align-self:end}}\n</style>\n</head><body>\n<main>\n<header><span class=\"brand\"><svg viewBox=\"0 0 24 24\"><rect x=\"2.5\" y=\"4\" width=\"19\" height=\"16\" rx=\"3\"/><circle cx=\"8\" cy=\"10\" r=\"1.5\"/><path d=\"m4 18 5-4 3 2 4-5 5 6\"/></svg>액자 · 2차 평가</span><span id=\"count\"></span></header>\n<div class=\"track\"><div id=\"bar\"></div></div>\n<div id=\"stage\"><div id=\"info\">평가 기록을 불러오는 중입니다.</div></div>\n<div class=\"sub\"><h1 id=\"title\">액자에 넣을까요?</h1><span id=\"progress\"></span></div>\n<div class=\"ratings\">\n<button id=\"y\" disabled><svg viewBox=\"0 0 24 24\"><path d=\"M20.5 5.8a5.4 5.4 0 0 0-7.6 0l-.9.9-.9-.9a5.4 5.4 0 0 0-7.6 7.6L12 21l8.5-7.6a5.4 5.4 0 0 0 0-7.6Z\"/></svg>좋아요</button>\n<button id=\"n\" disabled><svg viewBox=\"0 0 24 24\"><path d=\"m5 5 14 14M19 5 5 19\"/></svg>별로예요</button>\n<button id=\"m\" disabled><svg viewBox=\"0 0 24 24\"><path d=\"M4 12h16\"/></svg>상관없어요</button>\n</div>\n<div class=\"nav\"><button id=\"prev\" disabled>‹ 이전</button><button id=\"cancel\" disabled>평가 취소</button><button id=\"next\" disabled>다음 ›</button></div>\n<footer><span id=\"sync\" role=\"status\"></span><button id=\"retry\" hidden>다시 시도</button></footer>\n</main>\n<script>\n// Each action records the actual photo shown. Position is never inferred from arrival order.\nfunction frStep(s,op) {\n  if(!op || !/^[0-9a-f]{24}$/.test(op.id) || op.n!==s.pos || !Number.isInteger(op.n))return false;\n  const i=s.pos-1, v=s.votes[i], last=s.votes.length;\n  if(['y','n','m'].includes(op.k)){\n    s.votes[i]=op.k;\n    if(s.pos<last)s.pos++;\n    else if(s.votes.includes('-'))s.pos=1+s.votes.indexOf('-');\n  }else if(op.k==='cancel' && v!=='-')s.votes[i]='-';\n  else if(op.k==='prev' && s.pos>1)s.pos--;\n  else if(op.k==='next' && v!=='-' && s.pos<last)s.pos++;\n  else return false;\n  s.ops.push({id:op.id,n:op.n,k:op.k});\n  return true;\n}\n\n'use strict';\nconst el=id=>document.getElementById(id), mini=window.Telegram?.WebApp;\nconst auth=mini?.initData||new URLSearchParams(location.hash.slice(1)).get('tgWebAppData');\nconst actions=['y','n','m','prev','cancel','next'], ratings=actions.slice(0,3);\nlet live=null,base=0,pending=[],storageKey='',image=null,blocked=false,sending=false,wait=0,timer,lastTap=-1000;\nconst images=new Map(),packs=new Map();\nfunction status(t,w=false){el('sync').textContent=t;el('sync').classList.toggle('warn',w);el('retry').hidden=!w}\nfunction fail(t){blocked=true;actions.forEach(k=>el(k).disabled=true);status(t,true)}\nasync function api(name,data={}){\n  const ctl=new AbortController(),timeout=setTimeout(()=>ctl.abort(),18000);\n  try{\n    const body=JSON.stringify(data);\n    const r=await fetch('/frame2/'+name,{method:'POST',headers:{'x-frame-init':auth,'Content-Type':'application/json'},body,signal:ctl.signal,cache:'no-store',keepalive:name==='save'&&body.length<60000});\n    if(!r.ok)throw Object.assign(Error('request'),{code:r.status});\n    return await r.json();\n  }finally{clearTimeout(timeout)}\n}\nfunction pack(k){\n  if(packs.has(k))return packs.get(k);\n  const p=api('pack/'+k).then(list=>{\n    if(packs.get(k)!==p)return;\n    if(!Array.isArray(list)||list.length!==Math.min(6,live.votes.length-6*k))throw Error('pack');\n    const tasks=list.map((b,j)=>{\n      const n=6*k+j+1, img=new Image();\n      img.alt='평가 사진 '+n;\n      img.src='data:image/webp;base64,'+b;\n      images.set(n,img);\n      return img.decode().then(()=>{if(live.pos===n)show()});\n    });\n    return Promise.all(tasks);\n  }).catch(e=>{\n    if(packs.get(k)!==p)return;\n    packs.delete(k);\n    if(Math.floor((live.pos-1)/6)===k && !image){\n      el('info').textContent='사진을 불러오지 못했습니다.';\n      status(e.code===403?'댐봇에서 다시 열어 주세요.':'연결을 확인해 주세요.',true);\n    }\n  });\n  packs.set(k,p);return p;\n}\nfunction show(){\n  const n=live.pos, total=live.votes.length, vote=live.votes[n-1], done=live.votes.filter(v=>v!=='-').length;\n  el('count').textContent='사진 '+n+' / '+total;\n  el('bar').style.width=100*done/total+'%';\n  el('progress').textContent=done+'장 평가 완료';\n  el('title').textContent=total===done?'모두 평가했습니다':vote==='-'?'액자에 넣을까요?':'평가를 바꿀까요?';\n  const ready=images.get(n);\n  if(image!==ready){image?.remove();image=null}\n  if(ready?.complete && ready.naturalWidth){\n    if(image!==ready){image=ready;el('stage').append(image)}\n    el('info').hidden=true;\n  }else{\n    el('info').hidden=false;\n    el('info').textContent='사진을 준비하고 있습니다.';\n  }\n  for(const k of ratings){el(k).disabled=blocked||!image;el(k).setAttribute('aria-pressed',vote===k?'true':'false')}\n  el('prev').disabled=blocked||n===1;\n  el('next').disabled=blocked||n===total||vote==='-';\n  el('cancel').disabled=blocked||!image||vote==='-';\n  const current=Math.floor((n-1)/6);\n  for(const k of packs.keys()){\n    if(k<current-1 || k>current+2){\n      packs.delete(k);\n      for(let j=1;j<=6;j++)images.delete(k*6+j);\n    }\n  }\n  pack(current);\n  if(6*(current+1)<total)pack(current+1);\n  if(image && 6*(current+2)<total)pack(current+2);\n  if(n>1 && n%6===1 && image)pack(current-1);\n}\nfunction persist(offset,queue){\n  if(queue.length)localStorage.setItem(storageKey,JSON.stringify({offset,queue}));\n  else localStorage.removeItem(storageKey);\n}\nfunction queueSave(ms){\n  clearTimeout(timer);\n  if(pending.length&&!sending&&!blocked)timer=setTimeout(flush,ms);\n}\nasync function flush(){\n  if(sending||!pending.length||blocked)return;\n  sending=true;\n  const batch=pending.slice(),offset=base;\n  try{\n    const a=await api('save',{offset,ops:batch});\n    if(a.offset!==offset+batch.length)throw Object.assign(Error(),{code:409});\n    base=a.offset;pending.splice(0,batch.length);persist(base,pending);wait=0;\n    status(pending.length?'휴대폰에 저장됨 · 동기화 중':'저장 완료');\n  }catch(e){\n    if([409,422].includes(e.code))fail('다른 화면에서 변경되었습니다. 다시 확인해 주세요.');\n    else if(e.code===403)fail('댐봇에서 다시 열면 저장을 이어갑니다.');\n    else {wait=Math.min(30000,wait?wait*2:1500);status('휴대폰에 저장됨 · 연결 대기',true)}\n  }finally{sending=false;queueSave(wait||100)}\n}\nfunction act(k){\n  const now=performance.now();\n  if(!live||blocked||el(k).disabled||now-lastTap<145)return;\n  const op={k,n:live.pos,id:Array.from(crypto.getRandomValues(new Uint8Array(12)),b=>b.toString(16).padStart(2,'0')).join('')};\n  try{persist(base,[...pending,op])}catch(e){fail('휴대폰 저장 공간을 확인해 주세요.');return}\n  if(!frStep(live,op)){persist(base,pending);return}\n  lastTap=now;pending.push(op);show();\n  status('휴대폰에 저장됨 · 동기화 중');\n  if(!sending&&!wait&&pending.length===1)queueSave(250);\n}\nasync function start(){\n  mini?.ready();mini?.expand();\n  if(!auth){el('info').textContent='댐봇의 평가 시작 버튼으로 열어 주세요.';return}\n  try{\n    live=await api('open');\n    if(live.votes.length!==200)throw Error('round');\n    storageKey='frame2-pending-'+live.deck;\n    base=live.ops.length;\n    const saved=JSON.parse(localStorage.getItem(storageKey)||'null');\n    if(saved){\n      if(saved.offset>base)throw Error('conflict');\n      for(const [i,op] of saved.queue.entries()){\n        if(saved.offset+i<base){if(live.ops[saved.offset+i].id!==op.id)throw Error('conflict')}\n        else if(frStep(live,op))pending.push(op);\n        else throw Error('conflict');\n      }\n      persist(base,pending);\n    }\n    show();status(pending.length?'휴대폰에 저장됨 · 동기화 중':'저장 완료');queueSave(0);\n  }catch(e){\n    el('info').textContent=e.code===403?'댐봇에서 평가 시작을 다시 눌러 주세요.':e.message==='conflict'?'다른 기기와 진행 기록이 다릅니다. 미전송 기록을 보관했습니다.':'평가 기록을 열지 못했습니다.';\n    fail('평가 기록을 유지하고 있습니다.');\n  }\n}\nactions.forEach(k=>el(k).onclick=()=>act(k));\nel('retry').onclick=()=>{if(blocked||!live)location.reload();else{show();flush()}};\naddEventListener('online',()=>{if(live&&!blocked){show();flush()}});\nfunction leaving(){if(!wait)flush()}\ndocument.addEventListener('visibilitychange',()=>{if(document.hidden)leaving()});\naddEventListener('pagehide',leaving);\nstart();\n</script></body></html>\n";
const frBytes = x => new TextEncoder().encode(x);
const frHex = bytes => Array.from(new Uint8Array(bytes),b=>b.toString(16).padStart(2,'0')).join('');
const frError = status => { throw Object.assign(new Error('frame'),{status}) };
function frResponse(obj,status=200) {
  return Response.json(obj,{status,headers:{'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff'}});
}
async function frHmacKey(bytes,uses){
  return crypto.subtle.importKey('raw',bytes,{name:'HMAC',hash:'SHA-256'},false,uses);
}
async function frHmac(key,txt){
  return crypto.subtle.sign('HMAC',await frHmacKey(key,['sign']),frBytes(txt));
}
async function frOwner(env,raw) {
  if(!raw || raw.length>8192 || !env.TOKEN_DAM || !env.CHAT_ID)return false;
  const p=new URLSearchParams(raw), hash=p.get('hash');
  if(new Set(p.keys()).size!==Array.from(p).length || !/^[0-9a-f]{64}$/.test(hash||''))return false;
  const age=Date.now()/1000-Number(p.get('auth_date'));
  if(!Number.isFinite(age)||age < -30 || age>3600*8)return false;
  p.delete('hash');p.sort();
  const check=Array.from(p,([k,v])=>k+'='+v).join('\n');
  const secret=await frHmac(frBytes('WebAppData'),env.TOKEN_DAM);
  const valid=await crypto.subtle.verify('HMAC',await frHmacKey(secret,['verify']),
      Uint8Array.from(hash.match(/../g),x=>parseInt(x,16)),frBytes(check));
  if(!valid)return false;
  try{
    const u=JSON.parse(p.get('user'));
    return u.id>0 && !u.is_bot && String(u.id)===String(env.CHAT_ID);
  }catch{return false}
}
async function frBox(env,value,read=false) {
  const raw=await frHmac(frBytes(env.TOKEN_DAM),'frame-public-practice-v2/ratings/storage');
  const key=await crypto.subtle.importKey('raw',raw,'AES-GCM',false,['encrypt','decrypt']);
  const iv=read?Uint8Array.from(atob(value.iv),x=>x.charCodeAt(0)):crypto.getRandomValues(new Uint8Array(12));
  const opts={name:'AES-GCM',iv,additionalData:frBytes(frBranch)};
  if(read){
    const data=Uint8Array.from(atob(value.sealed),x=>x.charCodeAt(0));
    return JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt(opts,key,data)));
  }
  const c=new Uint8Array(await crypto.subtle.encrypt(opts,key,frBytes(JSON.stringify(value))));
  let bin='';
  for(let i=0;i<c.length;i+=8192)bin+=String.fromCharCode(...c.subarray(i,i+8192));
  return {iv:btoa(String.fromCharCode(...iv)),sealed:btoa(bin)};
}
function frStorage(env){
  async function call(file,method='GET',body=null,raw=false){
    const url='https://api.github.com/repos/'+env.GH_REPO+'/contents/frame/'+file+(method==='GET'?'?ref='+frBranch:'');
    // This Worker's compatibility date supports manual mode. Never follow redirects with credentials.
    const r=await fetch(url,{method,redirect:'manual',
      headers:{Authorization:'Bearer '+env.GH_TOKEN,'User-Agent':'practice-relay',
        Accept:raw?'application/vnd.github.raw+json':'application/vnd.github+json','Content-Type':'application/json'},
      ...(body?{body:JSON.stringify(body)}:{})});
    if(!r.ok)frError(r.status===409||r.status===422?409:r.status===404?404:503);
    return r;
  }
  return {
    async read(file){
      const x=await (await call(file)).json();
      if(!x.content||!x.sha||x.encoding!=='base64')frError(503);
      return {data:JSON.parse(b64decode(x.content)),sha:x.sha};
    },
    async write(data,sha){
      const x=await (await call('state.json','PUT',{message:'Update practice state [skip ci]',branch:frBranch,
        content:b64encode(JSON.stringify(data)),...(sha?{sha}:{})})).json();
      if(!x.content?.sha)frError(503);
      return x.content.sha;
    },
    async pack(n){
      const file=await call('packs/'+n+'.json','GET',null,true);
      return new Response(file.body,{headers:{'Content-Type':'application/json','Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff'}});
    }
  };
}
async function frStart(env,db,cfg,body,origin){
  if(!/^[1-9][0-9]*$/.test(String(env.CHAT_ID)) || String(body.owner)!==String(env.CHAT_ID) ||
     !env.TOKEN_DAM || body.deck!==cfg.deck || !Array.isArray(body.votes) || body.votes.length!==cfg.count ||
     !body.votes.every(v=>['y','m','n','-'].includes(v)) ||
     !Number.isInteger(body.pos)||body.pos<1||body.pos>cfg.count)frError(422);
  const s={deck:cfg.deck,pos:body.pos,votes:body.votes,ops:[]};
  if(typeof body.preview!=='string'||body.preview.length>2000000)frError(422);
  const raw=atob(body.preview),photo=new Uint8Array(raw.length);
  for(let i=0;i<raw.length;i++)photo[i]=raw.charCodeAt(i);
  if(photo[0]!==255||photo[1]!==216||frHex(await crypto.subtle.digest('SHA-256',photo))!==cfg.publicJpeg[s.pos-1])frError(422);
  const fd=new FormData();
  fd.set('chat_id',String(env.CHAT_ID));fd.set('disable_notification','true');fd.set('protect_content','true');
  fd.set('caption','스마트 액자 · 2차 사진 평가 (200장)\n가족사진이라고 생각하고 골라 주세요. 언제든 이어서 평가할 수 있어요.');
  fd.set('reply_markup',JSON.stringify({inline_keyboard:[[{text:'2차 사진 평가 시작',web_app:{url:origin+'/frame2'}}]]}));
  fd.set('photo',new Blob([photo],{type:'image/jpeg'}),'practice.jpg');
  // A create-only reservation survives a Worker restart and an ambiguous response.
  const box=await frBox(env,s);
  const sha=await db.write({phase:'reserved',box});
  const r=await fetch('https://api.telegram.org/bot'+env.TOKEN_DAM+'/sendPhoto',{method:'POST',body:fd,redirect:'manual'});
  if(!r.ok)frError(502);
  const t=await r.json(), m=t.result;
  if(!r.ok || !t.ok || !m?.photo?.length || m.chat?.type!=='private' || String(m.chat.id)!==String(env.CHAT_ID)
     || !(m.message_id>0) || m.reply_markup?.inline_keyboard?.[0]?.[0]?.web_app?.url!==origin+'/frame2')frError(502);
  await db.write({phase:'sent',box},sha);
  return frResponse({ok:true,phase:'sent',pos:s.pos});
}
async function frameRoute(request,env,url){
  try{
    const path=url.pathname;
    if(path==='/frame2' && request.method==='GET'){
      return new Response(frPage,{headers:{'Content-Type':'text/html;charset=utf-8','Referrer-Policy':'no-referrer',
        'Cache-Control':'no-store','X-Content-Type-Options':'nosniff',
        'Content-Security-Policy':"default-src 'none'; img-src data:; connect-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline' https://telegram.org/js/; base-uri 'none'; form-action 'none'; frame-ancestors 'self' https://web.telegram.org https://*.telegram.org"}});
    }
    if(request.method!=='POST' || !/^application\/json\b/.test(request.headers.get('content-type')||'') ||
       (request.headers.has('origin')&&request.headers.get('origin')!==url.origin))frError(403);
    if(!env.TOKEN_DAM||!env.GH_TOKEN||!env.GH_REPO||!env.CHAT_ID)frError(503);
    const db=frStorage(env), admin=['/frame2/start','/frame2/pull','/frame2/check'].includes(path);
    const group=path.match(/^\/frame2\/pack\/(0|[1-9]\d{0,3})$/);
    if(admin){
      const key=request.headers.get('x-frame-key')||'';
      if(!/^[0-9a-f]{64}$/.test(key))frError(403);
      const a=frHex(await crypto.subtle.digest('SHA-256',frBytes(key)));
      const cfg=(await db.read('config.json')).data;
      if(cfg.count!==200||cfg.publicJpeg?.length!==200)frError(503);
      if(a!==(path==='/frame2/start'?cfg.invite:cfg.reader))frError(403);
      if(path==='/frame2/check'){
        const probe=await request.json();
        if(String(probe.owner)!==String(env.CHAT_ID)||probe.deck!==cfg.deck||
           !Number.isInteger(probe.pos)||probe.pos<1||probe.pos>cfg.count)frError(403);
        const pack=await db.pack(Math.floor((probe.pos-1)/6));
        const digest=frHex(await crypto.subtle.digest('SHA-256',await pack.arrayBuffer()));
        const profile=await fetch('https://api.telegram.org/bot'+env.TOKEN_DAM+'/getMe',
            {method:'POST',redirect:'manual'});
        if(!profile.ok)frError(502);
        const bot=await profile.json();
        if(!bot.ok||!bot.result?.is_bot)frError(502);
        return frResponse({ok:true,digest});
      }
      if(path==='/frame2/start')return await frStart(env,db,cfg,await request.json(),url.origin);
    }else{
      if(!await frOwner(env,request.headers.get('x-frame-init')))frError(403);
      if(group){if(+group[1]>=34)frError(404);return await db.pack(group[1]);}
      if(!['/frame2/save','/frame2/open'].includes(path))frError(404);
    }
    const {data,sha}=await db.read('state.json');
    if(data.phase!=='sent')frError(503);
    const s=await frBox(env,data.box,true);
    if(s.votes?.length!==200)frError(503);
    if(path!=='/frame2/save')return frResponse(s);
    const body=await request.json();
    if(!Number.isSafeInteger(body.offset)||body.offset<0||!Array.isArray(body.ops)||!body.ops.length)frError(422);
    if(body.offset>s.ops.length)frError(503);
    const len=s.ops.length,ids=new Set(s.ops.map(x=>x.id));
    for(const [i,op] of body.ops.entries()){
      const pos=body.offset+i;
      if(pos<len){
        const prior=s.ops[pos];
        if(prior.id!==op.id||prior.n!==op.n||prior.k!==op.k)frError(409);
        continue;
      }
      if(ids.has(op.id)||!frStep(s,op))frError(422);
      ids.add(op.id);
    }
    if(s.ops.length>len){
      try{await db.write({phase:'sent',box:await frBox(env,s)},sha)}
      catch(e){if(e.status===409)frError(503);throw e}
    }
    return frResponse({offset:body.offset+body.ops.length});
  }catch(e){return frResponse({ok:false},e.status||503)}
}

return frameRoute(request,env,url);
}
