// 12-07 대전 경기 달력: '멀다' 판정, 개인 링크(소유자·수신자만), 두 달 자료 거르기
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os"; import { join } from "node:path";
const dir = mkdtempSync(join(tmpdir(), "sp-")); const f = join(dir, "w.mjs");
writeFileSync(f, readFileSync(new URL("../worker.js", import.meta.url), "utf8"));
const W = await import(f);
const fail = (m, x) => { console.error("FAIL", m, x ?? ""); process.exit(1); };
const far = JSON.parse(readFileSync(new URL("../../sports-feed/far_areas.json", import.meta.url), "utf8"));
const L = (g) => W.farLabel(far, g);
if (!L({ gu: "중구", dong: "대사동", location: "대전충무체육관" })) fail("충무체육관은 이름으로 멀다");
if (!L({ gu: "중구", dong: "부사동", location: "어떤 체육관" })) fail("부사동은 멀다");
if (L({ gu: "중구", dong: "은행동", location: "중구 체육관" })) fail("중구 다른 동은 가깝다");
if (!L({ gu: "유성구", dong: "송강동", hdong: "구즉동", location: "x" })) fail("구즉동(행정동)은 멀다");
if (!L({ gu: "유성구", dong: "탑립동", location: "x" })) fail("탑립동은 멀다");
if (L({ gu: "유성구", dong: "노은동", location: "대전월드컵경기장" })) fail("월드컵경기장(노은동)은 가깝다");
if (!L({ gu: "대덕구", location: "x" }) || !L({ gu: "동구", location: "x" })) fail("대덕구·동구 전체는 멀다");
if (L({ gu: "서구", location: "x" }) || L({ gu: "계룡시", location: "x" })) fail("서구·계룡은 가깝다");
if (!L({ address: "대전 동구 가양동 123", location: "x" })) fail("구 정보 없으면 주소 글자로");
const r = W.sportsRow({ date: "2026-12-13", level: "pro", sport: "배구", title: "삼성화재 vs 대한항공", home: "삼성화재", away: "대한항공", location: "대전충무체육관", gu: "중구", dong: "대사동", lat: 36.32, lng: 127.42, cost: "유료(예매)" }, far);
if (!r.far || r.price !== "paid" || r.meet || r.lat !== 36.32) fail("배구 행", r);
const t = W.sportsRow({ date: "2026-12-12", end_date: "2026-12-13", sport: "태권도", title: "대전시장배 태권도대회", location: "한밭체육관" }, far);
if (!t.martial || !t.meet || t.grade !== "event" || t.end_date !== "2026-12-13") fail("태권도 대회 행", t);
// 개인 링크
const env = { HOOK_SECRET: "s3cret", CHAT_ID: "111", GH_REPO: "x/y", GH_TOKEN: "t", SPORTS_ADMIN_KEY: "adm" };
const games = { updated: "2026-12-07T10:00+09:00", report: [{ source: "kovo", ok: true, count: 1 }], games: [
  { date: "2026-12-13", level: "pro", sport: "배구", title: "삼성화재 vs 대한항공", home: "삼성화재", away: "대한항공", location: "대전충무체육관", gu: "중구", dong: "대사동" },
  { date: "2027-01-31", end_date: "2027-02-01", level: "event", sport: "유도", title: "유도대회", location: "갈마체육관", gu: "서구" },
  { date: "2027-02-01", level: "event", sport: "탁구", title: "2월 대회", location: "x", gu: "서구" },
  { date: "2026-11-30", level: "event", sport: "탁구", title: "11월 대회", location: "x", gu: "서구" }] };
globalThis.fetch = async (u) => {
  u = String(u);
  if (u.includes("recipients.json")) return new Response(JSON.stringify({ show: [{ chat_id: 222 }] }));
  if (u.includes("games.json")) return new Response(JSON.stringify(games));
  if (u.includes("far_areas.json")) return new Response(JSON.stringify(far));
  return new Response("nf", { status: 404 });
};
const go = (path, init) => W.sportsRoute(new Request("https://w.example" + path, init), env, new URL("https://w.example" + path));
if ((await go("/sports")).status !== 403) fail("번호 없으면 403");
if ((await go("/sports?k=AAAAAAAAAAAAAAAAAAAAAAAA")).status !== 403) fail("틀린 번호 403");
const kOwner = await W.sportsToken(env, "111"), kRec = await W.sportsToken(env, "222"), kOther = await W.sportsToken(env, "333");
if ((await go("/sports?k=" + kOwner)).status !== 200) fail("소유자 200");
if ((await go("/sports?k=" + kRec)).status !== 200) fail("수신자 200");
if ((await go("/sports?k=" + kOther)).status !== 403) fail("수신자 아닌 사람 403");
const page = await (await go("/sports?k=" + kOwner)).text();
if (!/noindex/.test(page) || /__SPORTS_K__/.test(page) || page.includes("111")) fail("페이지: noindex·번호 치환·채팅번호 노출 없음");
const ev = await (await go("/sports/events?k=" + kRec + "&month=2026-12")).json();
if (!ev.ok || ev.events.length !== 2 || ev.events[0].far === "" || ev.events[1].far !== "") fail("12~1월 두 건, 배구 멀다", ev);
if ((await go("/sports/events?month=2026-12")).status !== 403) fail("자료도 번호 필요");
if ((await go("/sports/link")).status !== 403) fail("링크 키 없으면 403");
const ln = await (await go("/sports/link", { headers: { authorization: "Bearer adm" } })).json();
if (!ln.link.endsWith("/sports?k=" + kOwner)) fail("소유자 링크", ln);
if (!(await (await go("/robots.txt")).text()).includes("Disallow: /")) fail("robots");
console.log("ok sports");
// 주간 안내: 베네핏봇(sale) 토큰으로 소유자+sale 수신자 각자 링크, 다른 봇 수신자에겐 안 감
{
  const sent = [];
  const wenv = { ...env, TOKEN_SALE: "tok", GH_REPO: "x/y" };
  globalThis.fetch = async (u, o) => {
    u = String(u);
    if (u.includes("recipients.json")) return new Response(JSON.stringify({ sale: [{ chat_id: 222 }], show: [{ chat_id: 333 }] }));
    if (u.includes("games.json")) return new Response(JSON.stringify({ games: [{ date: "2099-01-01" }] }));
    if (u.includes("api.telegram.org/bottok/sendMessage")) { sent.push(JSON.parse(o.body)); return new Response(JSON.stringify({ ok: true, result: {} })); }
    return new Response("nf", { status: 404 });
  };
  const res = await W.sportsWeekly(wenv);
  const ids = sent.map((x) => String(x.chat_id)).sort();
  if (res.sent !== 2 || ids.join() !== "111,222") fail("주간 안내 받는 사람", { res, ids });
  if (!sent[0].text.includes("/sports?k=" + (await W.sportsToken(wenv, sent[0].chat_id)))) fail("각자 본인 링크", sent[0].text);
  if (!W.isSportsWeeklyTime(new Date("2026-12-12T00:02:00Z")) || W.isSportsWeeklyTime(new Date("2026-12-12T01:02:00Z")) || W.isSportsWeeklyTime(new Date("2026-12-13T00:02:00Z"))) fail("토요일 09시(KST) 한 번만");
  if ((await W.sportsWeekly({ ...wenv, SENDER_PAUSED: "1" })).skipped !== "paused") fail("발송 멈춤이면 안 보냄");
  sent.length = 0;
  const one = await W.sportsWeekly(wenv, true);
  if (one.sent !== 1 || String(sent[0].chat_id) !== "111" || !sent[0].text.startsWith("[시험 발송]") || !sent[0].text.includes("/outings?k=") || sent[0].parse_mode !== "HTML") fail("시험 발송은 소유자에게만", { one, sent });
  if ((await W.sportsRoute(new Request("https://w.example/sports/weekly-test", { method: "POST" }), wenv, new URL("https://w.example/sports/weekly-test"))).status !== 403) fail("시험 발송은 관리 키 필요");
  console.log("ok sports weekly");
}
