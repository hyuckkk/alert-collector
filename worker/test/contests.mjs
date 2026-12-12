// 12-12 대전·세종 예술 대회(/contests): 접수 상태·행 정리·아이 판정·접근·봇 짧은 말
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os"; import { join } from "node:path";
const dir = mkdtempSync(join(tmpdir(), "ct-")); const f = join(dir, "w.mjs");
writeFileSync(f, readFileSync(new URL("../worker.js", import.meta.url), "utf8"));
const W = await import(f);
const fail = (m, x) => { console.error("FAIL", m, JSON.stringify(x ?? "")); process.exit(1); };
// 가짜 아이(실제 아이 정보는 비공개 저장소에만)
const A = { birth: "2016-05", sex: "M" }, B = { birth: "2018-10", sex: "F" };
const home = { gu: "유성구", dong: "가상동", lat: 36.35, lng: 127.34 };
const now = "2026-12-12T13:00";
const R = (c) => W.contestsRow(c, [A, B], home, now);
// 접수 상태
const ph = (c) => R({ id: "p", title: "t", ...c }).phase;
if (ph({ apply_start: "2026-12-20", apply_end: "2027-01-10", rounds: [{ label: "본선", start: "2027-01-20" }] }) !== "soon") fail("접수 전");
if (ph({ apply_start: "2026-12-01", apply_end: "2026-12-12", rounds: [{ start: "2027-01-20" }] }) !== "open") fail("마감 당일은 접수 중");
if (ph({ apply_end: "2026-12-05", rounds: [{ start: "2026-12-20" }] }) !== "closed") fail("접수 끝·대회 남음");
if (ph({ rounds: [{ start: "2027-02-01" }] }) !== "tbd") fail("접수 일정 미확인");
if (ph({ apply_end: "2026-11-01", rounds: [{ start: "2026-11-20", end: "2026-11-21" }] }) !== "past") fail("끝남");
if (ph({ format: "출품", apply_start: "2026-12-01", apply_end: "2026-12-30" }) !== "open") fail("출품형 접수 중");
// 행 정리(잘못된 값 막기)
const row = R({ id: "x", title: "제1회 가상 콩쿠르", fields: ["피아노", "없는분야"], format: "이상한", region: "부산", url: "javascript:alert(1)", fee: "무료",
  rounds: [{ label: "예선", start: "2027-01-09", end: "2027-01-08", place: "가상홀", lat: 36.36, lng: 127.38 }, { label: "본선", start: "2027-01-20", lat: 0, lng: 0 }],
  apply_end: "2026-12-30 18:00", cond: { grades: { from: "초1", to: "초3" } }, kids_ok: true });
if (row.url !== "" || row.format !== "현장" || row.region !== "대전" || row.price !== "free" || row.apply_end !== "2026-12-30T18:00") fail("행 정리", row);
if (JSON.stringify(row.fields) !== '["피아노"]' || JSON.stringify(row.groups) !== '["음악"]') fail("분야 정리", row.fields);
if (row.rounds[0].end !== "2027-01-09" || row.rounds[1].lat !== undefined || row.next !== "2027-01-09" || row.km == null) fail("단계 정리", row.rounds);
// 아이 판정: 대회일(1월)이면 1~2월 규칙 — 초4→초5(A)는 x, 초2→초3(B)은 o
if (row.kids.map((k) => k.v).join("") !== "xo") fail("행 아이 판정", row.kids);
// 중고·일반부만이면 모두 ✗
if (R({ id: "y", title: "t", kids_ok: false, cond: { none: true }, rounds: [{ start: "2027-03-01" }] }).kids.map((k) => k.v).join("") !== "xx") fail("유치·초등부 없음");
// 봇 짧은 말
const K = (t) => W.linkKinds(t).join(",");
if (K("대회") !== "contests" || K("콩쿨") !== "contests" || K("/contests") !== "contests" || K("그림 대회") !== "contests") fail("대회 → 예술 대회 달력");
if (K("강좌") !== "classes" || K("경기") !== "sports" || K("달력") !== "calendars" || K("확인")) fail("다른 말과 섞임");
// 접근: 개인 번호 없으면 403, 있으면 자료(아이 정보는 판정 결과만)
const env = { HOOK_SECRET: "s3cret", CHAT_ID: "111", GH_REPO: "x/y", GH_TOKEN: "t", SPORTS_ADMIN_KEY: "adm" };
const feed = { updated: "2026-12-12T05:00:00+09:00", contests: [
  { id: "a", title: "가상 어린이 그림대회", fields: ["그리기·사생"], format: "출품", region: "세종", apply_start: "2026-12-01", apply_end: "2026-12-20", cond: { grades: { from: "유아5세", to: "초6" } }, kids_ok: true, url: "https://example.org/a" },
  { id: "b", title: "지난 콩쿠르", fields: ["피아노"], rounds: [{ start: "2026-05-01" }], region: "대전" }], report: [{ source: "x", ok: true, count: 1 }] };
const kidsFile = { kids: [{ label: "첫째", ...A }, { label: "둘째", ...B }], home };
globalThis.fetch = async (u) => {
  u = String(u);
  if (u.includes("recipients.json")) return new Response(JSON.stringify({ sale: [{ chat_id: 222 }] }));
  if (u.includes("kids.json")) return new Response(JSON.stringify(kidsFile));
  if (u.includes("contests.json")) return new Response(JSON.stringify(feed));
  return new Response("{}", { status: 404 });
};
const tok = await W.sportsToken(env, "222");
const go = (path) => W.default.fetch(new Request("https://w.example" + path), env, {});
if ((await go("/contests")).status !== 403 || (await go("/contests/data?k=" + "A".repeat(24))).status !== 403) fail("번호 없으면 막힘");
const page = await go("/contests?k=" + tok);
const html = await page.text();
if (page.status !== 200 || !html.includes("대전·세종 예술 대회") || !html.includes("noindex") || html.includes("__CT_K__")) fail("화면");
const d = await (await go("/contests/data?k=" + tok)).json();
if (!d.ok || d.kids.length !== 2) fail("아이 정보(판정은 화면에서)", d);
const fd = await (await go("/contests/feed?k=" + tok)).json();
if (!Array.isArray(fd.contests) || fd.contests.length !== 2) fail("자료 파일 전달", fd);
if ((await go("/contests/feed?k=" + "A".repeat(24))).status !== 403) fail("자료 파일도 번호 필요");
if (!html.includes("function contestsRow") || !html.includes("function clEval")) fail("판정 함수가 화면에 안 들어감");
// 화면과 같은 계산
const rows = fd.contests.map((c) => W.contestsRow(c, d.kids, d.home, now));
if (rows[0].phase !== "open" || rows[1].phase !== "past" || rows[0].kids.map((k) => k.v).join("") !== "oo") fail("화면 계산", rows);
if ((await W.default.fetch(new Request("https://w.example/contests/link", { headers: { authorization: "Bearer adm" } }), env, {})).status !== 200) fail("관리 키 링크");
console.log("contests ok");
