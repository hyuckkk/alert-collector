// 12-14 한 건짜리 [👍 좋아요][👎 싫어요] → 소유자 👍이면 [📅 일정 추가], 아내 쪽은 달력 X / 날짜 읽기 / 모음 리포트
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os"; import { join } from "node:path";
const dir = mkdtempSync(join(tmpdir(), "thb-")); const f = join(dir, "w.mjs");
writeFileSync(f, readFileSync(new URL("../worker.js", import.meta.url), "utf8"));
const W = await import(f);
const fail = (m, x) => { console.error("FAIL", m, JSON.stringify(x ?? "")); process.exit(1); };
const D = W.gcalDates;
const cases = [
  ["2026-12-19 14:00~18:00", "20261219T050000Z/20261219T090000Z"],
  ["2026-11-28 ~ 2026-11-29", "20261128/20261130"],
  ["2026-12-12 ~ 2026-12-13 11:00~17:00", "20261212/20261214"],
  ["2026-10-01~2026-11-30", "20261001/20261201"],
  ["2026-10-10 15:00 / 10-11 11:00, 14:00", "20261010T060000Z/20261010T080000Z"],
  ["2026-12-25", "20261225/20261226"],
  ["2026-12-20 08:00", "20261219T230000Z/20261220T010000Z"],
  ["2026-12-31", "20261231/20270101"],
  ["2026-10-05 (저녁, 시각 미확인)", "20261005/20261006"],
  ["2026-10-13 ~ 2026-10-16 (10:00/11:10)", "20261013/20261017"],
  ["날짜 미확인", null],
];
for (const [i, o] of cases) if (D(i) !== o) fail("날짜 " + i, D(i));
const u = new URL(W.gcalUrl({ title: "**별별동지축제**", date: "2026-12-19 14:00~18:00", location: "유교전통의례관", source_url: "https://a.b/c" }));
if (u.searchParams.get("text") !== "별별동지축제" || u.searchParams.get("dates") !== "20261219T050000Z/20261219T090000Z" || u.searchParams.get("ctz") !== "Asia/Seoul" || !u.searchParams.get("details").includes("https://a.b/c")) fail("달력 링크", u.href);
// 눌러 보기
const calls = []; let kbHit = 0;
globalThis.fetch = async (url, o = {}) => {
  url = String(url);
  if (url.includes("api.telegram.org")) { calls.push({ m: url.split("/").pop(), b: JSON.parse(o.body || "{}") }); return new Response(JSON.stringify({ ok: true, result: {} })); }
  if (url.includes("/state/kb/n00010.json")) { kbHit++; return new Response(JSON.stringify({ titles: ["별별동지축제"], cal: null, items: [{ title: "별별동지축제", date: "2026-12-19 14:00~18:00", location: "유교전통의례관", source_url: "" }] })); }
  if (url.includes("/state/recipients.json")) return new Response(JSON.stringify({ sale: [{ chat_id: 2, name: "가족B" }] }));
  if (url.includes("/state/reactions/") && o.method === "PUT") return new Response("{}", { status: 201 });
  return new Response("{}", { status: 404 });
};
const env = { CHAT_ID: "1", HOOK_SECRET: "s", TOKEN_SALE: "t", GH_REPO: "x/y", GH_TOKEN: "g" };
const one = () => ({ inline_keyboard: [[{ text: "좋아요", callback_data: "ack:n00010:1" }, { text: "싫어요", callback_data: "mute:n00010:1" }]] });
const press = async (data, from, markup, text = "") => {
  calls.length = 0;
  await W.default.fetch(new Request("https://w/hook/sale", { method: "POST", headers: { "x-telegram-bot-api-secret-token": "s" },
    body: JSON.stringify({ update_id: 5, callback_query: { id: "q", data, from: { id: from }, message: { message_id: 7, chat: { id: from }, text, reply_markup: markup } } }) }), env, {});
  const e = calls.find((c) => c.m === "editMessageReplyMarkup"); if (!e) fail("버튼을 다시 안 그림: " + data, calls);
  return e.b.reply_markup.inline_keyboard;
};
let k = await press("ack:n00010:1", 1, one());
if (calls.some((c) => c.m === "answerCallbackQuery" && c.b.text)) fail("누를 때 위에 뜨는 설명 글 없어야", calls);
if (k.length !== 1 || k[0][0].text !== "✓ 좋아요" || k[0][1].text !== "일정 추가" || !/dates=20261219T050000Z/.test(k[0][1].url)) fail("소유자 👍 → 📅", k);
k = await press("unack:n00010:1", 1, { inline_keyboard: k });
if (k[0][0].text !== "좋아요" || k[0][1].text !== "싫어요") fail("👍 취소하면 처음으로(📅 사라짐)", k);
k = await press("ack:n00010:1", 2, one());
if (k[0].length !== 2 || k[0][0].text !== "✓ 좋아요" || k[0][1].text !== "일정 추가") fail("12-16부터 아내 쪽 좋아요에도 일정 추가", k);
k = await press("mute:n00010:1", 1, one());
if (k[0].length !== 1 || k[0][0].text !== "✓ 싫어요") fail("👎", k);
// 12-14 전 알림(kb 파일 없음): 메시지 글에서 제목·날짜
k = await press("ack:n00099:1", 1, { inline_keyboard: [[{ text: "✅ 확인", callback_data: "ack:n00099:1" }, { text: "🚫 관심없음", callback_data: "mute:n00099:1" }]] },
  "🎭 대전 어린이 공연\n\n일시: 2026-12-20 11:00\n장소: 평송");
const uu = new URL(k[0][1].url);
if (uu.searchParams.get("text") !== "대전 어린이 공연" || uu.searchParams.get("dates") !== "20261220T020000Z/20261220T040000Z") fail("예전 알림 글에서 달력 링크", uu.href);
// 모음 리포트: 상황 따라(12-15)
const D12 = Date.parse("2026-12-15T03:00:00Z"), J1 = Date.parse("2027-01-01T00:30:00Z");
const v = (id, at, vote = "down", who = "owner", cat = "show") => ({ at, event_id: id, category: cat, title: "행사 " + id, date: "2026-12-21", vote, who });
let fb = {}, r;
// ① 드물 때: 30일 안에 2개 이하면 누를 때마다 바로
({ fb, report: r } = W.fbMerge(fb, [v("a1", "2026-12-15T12:00:00+09:00")], D12));
if (!r || !r.startsWith("싫어요 · 행사 a1 — 진혁\n이 보고는 진혁 님만 받습니다.") || !r.includes("진혁 님만 이 행사 알림을 더 이상 받지 않습니다.") || !r.includes("Claude 대화창") || fb.pending.length) fail("드물면 바로", { r, fb });
({ fb, report: r } = W.fbMerge(fb, [v("a2", "2026-12-15T12:10:00+09:00", "up")], D12));
if (!r || r !== "좋아요 · 행사 a2 — 진혁\n이 보고는 진혁 님만 받습니다.") fail("두 번째도 바로(좋아요만이면 끝 문장 X)", r);
// ② 보통: 3번째부터는 모아 둠, 같은 달엔 안 보냄
for (let i = 3; i <= 8; i++) ({ fb, report: r } = W.fbMerge(fb, [v("a" + i, "2026-12-20T12:00:00+09:00")], D12));
if (r || fb.pending.length !== 6) fail("자주 누르면 모아 둠", fb);
({ fb, report: r } = W.fbMerge(fb, [{ event_id: "a8", vote: "undo", who: "owner" }], D12));
if (fb.pending.length !== 5) fail("취소하면 빠짐");
({ fb, report: r } = W.fbMerge(fb, [v("w1", "2026-12-28T12:00:00+09:00", "up", "가족B", "sale")], D12));
({ fb, report: r } = W.fbMerge(fb, [], J1));
if (!r || !r.startsWith("12월 좋아요·싫어요 6건\n이 보고는 진혁 님만 받습니다.\n\n싫어요 5건\n행사 a3 — 진혁") || !r.includes("좋아요 1건\n행사 w1 — 가족B") || fb.pending.length) fail("1월 1일에 12월 모음", { r, fb });
({ fb, report: r } = W.fbMerge(fb, [], J1 + 3600000));
if (r) fail("같은 달 두 번 안 보냄");
// 월초인데 3개 미만이면 넘김
let g = { report_month: "2026-12", pending: [v("b1", "2026-12-20T12:00:00+09:00"), v("b2", "2026-12-21T12:00:00+09:00")], reported: Array.from({ length: 5 }, (_, i) => v("old" + i, "2026-12-10T12:00:00+09:00")) };
({ fb: g, report: r } = W.fbMerge(g, [], J1));
if (r || g.pending.length !== 2 || g.report_month !== "2027-01") fail("3개 미만이면 다음 달로", g);
// ③ 많을 때: 20개면 바로
let hh = { report_month: "2026-12", pending: Array.from({ length: 19 }, (_, i) => v("c" + i, "2026-12-14T12:00:00+09:00")), reported: [] };
({ fb: hh, report: r } = W.fbMerge(hh, [v("c19", "2026-12-15T12:00:00+09:00")], D12));
if (!r || !r.includes("좋아요·싫어요 20건") || hh.pending.length) fail("20개면 바로", r);
// 본문 그대로 글 안 버튼으로
const txt = "**공주 겨울 축제**\n\n일시: 12.19(토) 14:00\n장소: [공주 문화원](https://a.b/c)\n\n우리 가족: 아이 셋 가능";
const body = W.richBody(txt);
let full = W.richFull("n00020", 1, { title: "공주 겨울 축제", date: "2026-12-19 14:00" }, body, "ACKNOWLEDGED", true);
if (!/일시: 12\.19\(토\) 14:00  <tg-button type="url"[^>]*>일정 추가<\/tg-button><br>장소: <a href="https:\/\/a\.b\/c">/.test(full) || !full.includes("의견이 전달됐어요") || full.includes("⁣")) fail("본문 날짜 줄 옆 일정 추가", full);
full = W.richFull("n00020", 1, { title: "x" }, body, "NONE", true);
if (full.includes("일정 추가") || full.includes("⁣") || !full.includes('data="ack:n00020:1"')) fail("누르기 전엔 일정 추가 없음", full);
full = W.richFull("n00020", 1, { title: "x", date: "2026-12-19" }, W.richBody("**제목만**\n\n설명 줄"), "ACKNOWLEDGED", true);
if (!/<p><tg-button type="url"[^>]*>일정 추가<\/tg-button><\/p><p><tg-button type="callback_data"/.test(full)) fail("날짜 줄 없으면 버튼 줄 위", full);
console.log("ok thumbs");
// 12-15 글 안 버튼(Rich Message) 데모
const it0 = { title: "별별동지축제", date: "2026-12-19 14:00~18:00", location: "유교전통의례관", source_url: "" };
let h = W.richHtml("n00010", 1, it0, "NONE", true);
if (!h.includes('data="ack:n00010:1"') || !h.includes('data="mute:n00010:1"') || h.includes("일정 추가") || h.includes("전달")) fail("데모 처음", h);
h = W.richHtml("n00010", 1, it0, "ACKNOWLEDGED", true);
if (!h.includes('data="unack:n00010:1"') || !h.includes("의견이 전달됐어요") || !h.includes("일정 추가") || h.includes('data="mute')) fail("데모 좋아요(본인)", h);
if (W.richHtml("n00010", 1, it0, "ACKNOWLEDGED", false).includes("일정 추가")) fail("데모 좋아요(아내)엔 일정 추가 X");
h = W.richHtml("n00010", 1, it0, "MUTED", true);
if (!h.includes('data="unmute:n00010:1"') || h.includes("일정 추가") || h.includes('data="ack')) fail("데모 싫어요", h);
calls.length = 0;
await W.default.fetch(new Request("https://w/hook/sale", { method: "POST", headers: { "x-telegram-bot-api-secret-token": "s" },
  body: JSON.stringify({ update_id: 6, callback_query: { id: "q", data: "ack:n00010:1", from: { id: 1 }, message: { message_id: 9, chat: { id: 1 }, rich_message: { blocks: [] } } } }) }), env, {});
const ed = calls.find((c) => c.m === "editMessageText");
if (!ed || !ed.b.rich_message.html.includes("의견이 전달됐어요") || calls.some((c) => c.m === "answerCallbackQuery" && c.b.text)) fail("데모 누르면 같은 메시지 고침", calls);
console.log("ok rich demo");

// 12-16 장소 같이 보이고, 버튼 시험 항목은 빠지고, 이유 짐작 문구 없음
{ const loc = { ...v("c1", "2026-12-15T12:00:00+09:00"), location: "세종 이응다리(금강보행교) 남측광장 / 조치원역 광장" };
  const tst = { ...v("thumbs-test-1", "2026-12-15T12:00:00+09:00", "up"), event_id: "sale:2026:thumbs-test-1" };
  let h, rr; ({ fb: h, report: rr } = W.fbMerge({}, [tst, loc], D12));
  if (!rr || rr.includes("thumbs") || rr.includes("나이가") || !rr.startsWith("싫어요 · 행사 c1 — 진혁")) fail("12-16 보고 모양", rr); }
// 실제 제목 줄이기 + 아내가 누른 것
{ let h, rr; ({ fb: h, report: rr } = W.fbMerge({}, [{ ...v("s1", "2026-12-15T12:00:00+09:00"), category: "sale", title: "2026 세종 성탄트리 점등식 및 성탄절 시민문화축제 (이응다리·조치원역)", who: "진희 윤" }], D12));
  if (!rr.startsWith("싫어요 · 세종 성탄트리 점등식 및 성탄절 시민문화축제 — 진희\n") || !rr.includes("진희 님만 이 행사 알림")) fail("실제 제목·아내", rr);
  console.log(rr); }
console.log("thumbs OK");
