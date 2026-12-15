// 12-15 묶음 알림도 글 안 회색 버튼: 행사 블록마다 버튼, 누르면 그 행사만 바뀜, 본인 좋아요면 그 행사 날짜 줄에 일정 추가
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os"; import { join } from "node:path";
const dir = mkdtempSync(join(tmpdir(), "mrich-")); const f = join(dir, "w.mjs");
writeFileSync(f, readFileSync(new URL("../worker.js", import.meta.url), "utf8"));
const W = await import(f);
const fail = (m, x) => { console.error("FAIL", m, JSON.stringify(x ?? "")); process.exit(1); };
const txt = "[대전·세종 예술 대회] 새 대회·바뀐 일정 2건\n\n**1. 전국음악 경연대회 (주최 A)** (음악 종합, 현장)\n대회 5/15 문화원 공연장\n접수 일정 미확인\n[원문](https://a.b/1)\n\n**2. 피아노 콩쿨 (주최 B)** (피아노, 현장)\n대회 5/22 문화원 공연장\n접수 일정 미확인\n[원문](https://a.b/2)\n\n예술 대회 달력에도 넣었습니다.";
const items = [{ title: "전국음악 경연대회 (주최 A)", date: "2027-05-15", location: "문화원" }, { title: "피아노 콩쿨 (주최 B)", date: "2027-05-22", location: "문화원" }];
const body = W.richBodyMulti(txt, items);
let h = W.richMulti("n00050", items, body, "00", true);
const ps = h.split("</p>");
if (!ps[1].includes('data="ack:n00050:1-00"') || !ps[2].includes('data="ack:n00050:2-00"') || ps[3].includes("tg-button")) fail("행사 블록마다 버튼", ps);
if (h.includes("⁣") || h.includes("일정 추가")) fail("처음엔 자리표시·일정 추가 없음", h);
h = W.richMulti("n00050", items, body, "10", true);
const b1 = h.split("</p>")[1];
if (!/대회 5\/15 문화원 공연장  <tg-button type="url"[^>]*>일정 추가/.test(b1) || !b1.includes('data="unack:n00050:1-10"') || !b1.includes("의견이 전달됐어요")) fail("1번 좋아요 → 날짜 줄 일정 추가", b1);
if (!h.split("</p>")[2].includes('data="mute:n00050:2-10"')) fail("2번은 그대로", h);
if (W.richMulti("n00050", items, body, "10", false).includes("일정 추가")) fail("아내 쪽 일정 추가 X");
// 글 하나에 섞인 형식 → 맨 아래 행사마다 제목+버튼
const prose = "[예매 시작] 공연 안내\n\n**12월 11일 예매**\n\n설명 문단입니다.\n\n[보도](https://a.b)";
const it2 = [{ title: "디 어워즈 인천", date: "2027-01-16" }, { title: "가요대제전", date: "2026-12-31" }];
h = W.richMulti("n00051", it2, W.richBodyMulti(prose, it2), "02", true);
const tail = h.split("</p>").slice(-3);
if (!tail[0].includes("<b>디 어워즈 인천</b><br>") || !tail[0].includes("ack:n00051:1-02") || !tail[1].includes("unmute:n00051:2-02")) fail("섞인 형식은 맨 아래", tail);
// 누르기: 2번 좋아요 → 상태 "12"로 다시 그림
const calls = [];
globalThis.fetch = async (url, o = {}) => {
  url = String(url);
  if (url.includes("api.telegram.org")) { calls.push({ m: url.split("/").pop(), b: JSON.parse(o.body || "{}") }); return new Response(JSON.stringify({ ok: true, result: {} })); }
  if (url.includes("/state/kb/n00050.json")) return new Response(JSON.stringify({ titles: items.map((x) => x.title), items, rich: true, body }));
  if (url.includes("/state/reactions/") && o.method === "PUT") { calls.push({ m: "save", b: JSON.parse(atob(JSON.parse(o.body).content)) }); return new Response("{}", { status: 201 }); }
  return new Response("{}", { status: 404 });
};
const env = { CHAT_ID: "1", HOOK_SECRET: "s", TOKEN_LEISURE: "t", GH_REPO: "x/y", GH_TOKEN: "g" };
await W.default.fetch(new Request("https://w/hook/leisure", { method: "POST", headers: { "x-telegram-bot-api-secret-token": "s" },
  body: JSON.stringify({ update_id: 6, callback_query: { id: "q", data: "ack:n00050:2-10", from: { id: 1 }, message: { message_id: 9, chat: { id: 1 }, rich_message: { blocks: [] } } } }) }), env, {});
const ed = calls.find((c) => c.m === "editMessageText"), sv = calls.find((c) => c.m === "save");
if (!ed || !ed.b.rich_message.html.includes("unack:n00050:2-11") || !ed.b.rich_message.html.includes("unack:n00050:1-11")) fail("누르면 두 행사 상태 유지", calls);
if (!sv || sv.b.item_no !== 2 || sv.b.user_state !== "ACKNOWLEDGED") fail("2번 행사로 저장", sv);
console.log("ok multi rich");
