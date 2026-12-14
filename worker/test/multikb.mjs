// 12-12 여러 건 묶음 알림 버튼(Codex 2안) → 12-14 [👍👎 고르기][○○ 달력] → 펼치면 [n 👍 · 이름][👎] → [닫기]
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os"; import { join } from "node:path";
const dir = mkdtempSync(join(tmpdir(), "mkb-")); const f = join(dir, "w.mjs");
writeFileSync(f, readFileSync(new URL("../worker.js", import.meta.url), "utf8"));
const W = await import(f);
const fail = (m, x) => { console.error("FAIL", m, JSON.stringify(x ?? "")); process.exit(1); };
// 어느 달력인지
if (W.calKind([{ event_id: "leisure:2026:contest-국제영재-12" }, { event_id: "leisure:2026:contest-한독-12" }]) !== "contests") fail("대회 → 대회 달력");
if (W.calKind(["leisure:2026:djsc-펜싱-1212", "leisure:2026:djsc-넷볼-1212"]) !== "sports") fail("대전시체육회 → 경기 달력");
if (W.calKind(["leisure:2026:watch-cc-H4-1212", "leisure:2026:watch-cc-탁구-1223"]) !== null) fail("충청권 전국대회는 달력에 없어 버튼 X");
if (W.calKind(["sale:2026:asan-hometown-1215", "sale:2026:gongju-12"]) !== null) fail("혜택 묶음은 달력 버튼 없음");
// 처음 모양: 한 줄 (12-14 좋아요·싫어요로)
const cal = { text: "대회 달력", url: "https://x/contests?k=a" };
let k = W.multiCollapsed("n00001", 8, 0, cal).inline_keyboard;
if (k.length !== 1 || k[0].length !== 2 || k[0][0].text !== "행사 고르기" || k[0][0].callback_data !== "open:n00001:8-0-0" || !k[0][1].url) fail("처음 한 줄", k);
if (W.multiCollapsed("n00001", 8, 2 ** 7 + 2 ** 2, null, 1).inline_keyboard[0][0].callback_data !== "open:n00001:8-132-1") fail("접어도 누른 상태는 데이터에");
// 펼친 모양
k = W.multiExpanded("n00001", 8, 2 ** 7, ["국제영재음악콩쿠르", "제5회 한독음협콩쿠르 대전충청지부"], cal).inline_keyboard;
if (k.length !== 9 || k[0][0].text !== "1 좋아요 · 국제영재음악콩쿠르" || k[0][1].text !== "싫어요" || k[1][0].text !== "2 좋아요 · 제5회 한독음협콩쿠르 대전충…" || k[2][0].text !== "3 좋아요") fail("펼친 이름 버튼", k.slice(0, 3));
if (k[7][0].text !== "8 ✓ 싫어요" || k[7][0].callback_data !== "unmute:n00001:8" || k[8][0].callback_data !== "close:n00001:0" || !k[8][1].url) fail("싫어요 항목·닫기 줄", k.slice(7));
// 눌러 보기: 웹훅으로 펼치기 → 3번 싫어요 → 2번 좋아요(소유자: 📅) → 닫기
const calls = []; let saved = 0;
const kbFile = { titles: ["가", "나", "다 대회", "라", "마", "바", "사", "아"], cal: "contests",
  items: ["가", "나", "다 대회", "라", "마", "바", "사", "아"].map((t, i) => ({ title: t, date: `2026-12-${20 + i} 10:00`, location: "대전", source_url: "https://s" })) };
globalThis.fetch = async (u, o = {}) => {
  u = String(u);
  if (u.includes("api.telegram.org")) { calls.push({ m: u.split("/").pop(), b: JSON.parse(o.body || "{}") }); return new Response(JSON.stringify({ ok: true, result: {} })); }
  if (u.includes("/state/kb/n00001.json")) return new Response(JSON.stringify(kbFile));
  if (u.includes("/state/reactions/") && o.method === "PUT") { saved++; return new Response("{}", { status: 201 }); }
  return new Response("{}", { status: 404 });
};
const env = { CHAT_ID: "1", HOOK_SECRET: "s", TOKEN_LEISURE: "t", GH_REPO: "x/y", GH_TOKEN: "g" };
let markup = W.multiCollapsed("n00001", 8, 0, cal);
const press = async (data) => {
  calls.length = 0;
  await W.default.fetch(new Request("https://w/hook/leisure", { method: "POST", headers: { "x-telegram-bot-api-secret-token": "s" },
    body: JSON.stringify({ update_id: 5, callback_query: { id: "q", data, from: { id: 1 }, message: { message_id: 7, chat: { id: 1 }, reply_markup: markup } } }) }), env, {});
  const e = calls.find((c) => c.m === "editMessageReplyMarkup"); if (!e) fail("버튼을 다시 안 그림: " + data, calls);
  markup = e.b.reply_markup; return markup.inline_keyboard;
};
k = await press("open:n00001:8-0-0");
if (k.length !== 9 || k[2][0].text !== "3 좋아요 · 다 대회" || k[8][0].text !== "접기" || k[8][1].url !== cal.url) fail("펼치기", k);
k = await press("mute:n00001:3");
if (k[2][0].text !== "3 ✓ 싫어요 · 다 대회" || k[2][0].callback_data !== "unmute:n00001:3" || k.length !== 9 || saved !== 1) fail("싫어요 → 👎함·저장", { k: k[2], saved });
k = await press("ack:n00001:2");
if (k[1][0].text !== "2 ✓ 좋아요 · 나" || k[1][1].text !== "일정 추가" || k[1][0].callback_data !== "unack:n00001:2" || !/calendar\.google\.com.*dates=20261221T010000Z/.test(k[1][1].url || "") || saved !== 2) fail("좋아요 → 👍함 + 📅", k[1]);
k = await press("close:n00001:0");
if (k.length !== 1 || k[0][0].text !== "행사 고르기" || k[0][0].callback_data !== "open:n00001:8-4-2" || k[0][1].url !== cal.url) fail("닫기(구글 달력 링크를 대회 달력으로 착각하면 안 됨)", k);
k = await press("open:n00001:8-4-2");
if (k[2][0].text !== "3 ✓ 싫어요 · 다 대회" || k[1][0].text !== "2 ✓ 좋아요 · 나" || !k[1][1]) fail("다시 펼치면 누른 상태 그대로", k.slice(1, 3));
// 예전 모양(항목마다 ✅·🚫) 알림: 같은 줄을 새 글자로
markup = { inline_keyboard: [[{ text: "✅ 확인 1", callback_data: "ack:n00002:1" }, { text: "🚫 관심없음 1", callback_data: "mute:n00002:1" }], [{ text: "✅ 확인 2", callback_data: "ack:n00002:2" }, { text: "🚫 관심없음 2", callback_data: "mute:n00002:2" }]] };
k = await press("mute:n00002:2");
if (k.length !== 2 || k[1][0].text !== "✓ 싫어요 2" || k[0].length !== 2) fail("예전 모양 알림 누름", k);
console.log("OK 묶음 버튼");
