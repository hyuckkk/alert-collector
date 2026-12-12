// 12-12 어린이 정기 강좌(/classes): 아이별 판정·신청 상태·접근·봇 짧은 말
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os"; import { join } from "node:path";
const dir = mkdtempSync(join(tmpdir(), "cls-")); const f = join(dir, "w.mjs");
writeFileSync(f, readFileSync(new URL("../worker.js", import.meta.url), "utf8"));
const W = await import(f);
const fail = (m, x) => { console.error("FAIL", m, JSON.stringify(x ?? "")); process.exit(1); };
// 가짜 아이(실제 아이 정보는 비공개 저장소에만): 2016.05생 남, 2018.10생 여, 2021.02생 남
const A = { birth: "2016-05", sex: "M" }, B = { birth: "2018-10", sex: "F" }, C = { birth: "2021-02", sex: "M" };
const home = { gu: "유성구", dong: "가상동" };
const ev = (k, cond, ref) => W.clEval(k, cond, ref, home).v;
// 학년 축
if (W.clTokenLevel("초3") !== 3 || W.clTokenLevel("유아7세") !== 0 || W.clTokenLevel("유아5세") !== -2 || W.clTokenLevel("예비초1") !== 0 || W.clTokenLevel("중1") !== 7 || W.clTokenLevel("초 7") !== null) fail("학년 토큰");
if (W.clKidLevel("2016-05", 2026) !== 4 || W.clKidLevel("2021-02", 2026) !== -1) fail("아이 학년");
if (W.clLevelLabel(4) !== "초4" || W.clLevelLabel(-1) !== "6세" || W.clLevelLabel(0) !== "7세") fail("학년 이름");
if (W.clSY("2027-02-10") !== 2026 || W.clSY("2027-03-02") !== 2027) fail("학년도");
// 학년 조건(3월 이후 강좌 = 그 학년도)
const g13 = { grades: { from: "초1", to: "초3" } };
if (ev(A, g13, "2026-04-04") !== "x" || ev(B, g13, "2026-04-04") !== "o" || ev(C, g13, "2026-04-04") !== "x") fail("초1~3 봄 강좌");
// 1~2월 강좌는 올해·새 학년이 엇갈리면 확인 필요, 같으면 확정
if (ev(A, { grades: { from: "초1", to: "초4" } }, "2027-01-09") !== "q") fail("겨울 강좌 초4→초5 엇갈림");
if (ev(B, g13, "2027-01-09") !== "o") fail("겨울 강좌 초2→초3 둘 다 안");
// 기준 연도를 공고가 밝히면 그 해
if (ev(A, { grades: { from: "초1", to: "초4", year: 2026 } }, "2027-01-09") !== "o") fail("2026 기준 초4");
if (ev(A, { grades: { from: "초1", to: "초4", year: 2027 } }, "2027-01-09") !== "x") fail("2027 기준 초5");
// 예비 초1 = 지금 7세반
if (ev({ birth: "2020-07", sex: "F" }, { grades: { from: "예비초1", to: "예비초1" } }, "2027-01-09") !== "o") fail("예비 초1");
if (ev(B, { grades: { from: "예비초1", to: "예비초1" } }, "2027-01-09") !== "x") fail("초2는 예비 초1 아님");
// 유아 연령반
if (ev(C, { grades: { from: "유아5세", to: "유아7세" } }, "2026-05-01") !== "o") fail("6세반은 5~7세 안");
// 나이: 만 나이(생일 달이면 두 값)
if (ev(B, { ages: { min: 6, max: 8, kind: "만" } }, "2026-05-01") !== "o") fail("만 7세");
if (ev(B, { ages: { min: 8, max: 10, kind: "만" } }, "2026-10-15") !== "q") fail("생일 달 만 나이 애매");
// '만' 없는 N세: 만 나이와 연령반이 모두 맞아야 확정
if (ev(C, { ages: { min: 5, max: 7 } }, "2026-05-01") !== "o") fail("N세 둘 다 안");
if (ev(B, { ages: { min: 5, max: 7 } }, "2026-05-01") !== "q") fail("N세 엇갈림(만 7, 연령반 9)");
// 세는 나이(학생교육문화원 등)
if (ev(B, { ages: { min: 9, max: 10, kind: "세는" } }, "2026-05-01") !== "o" || ev(B, { ages: { min: 6, max: 8, kind: "세는" } }, "2026-05-01") !== "x") fail("세는 나이");
// 출생 연도가 가장 정확
if (ev(A, { birth: { from: "2016", to: "2018" }, grades: { from: "초1", to: "초2" } }, "2026-04-01") !== "o") fail("출생연도 우선");
// 성별·거주지
if (ev(B, { none: true, gender: "male" }, "2026-04-01") !== "x" || ev(A, { none: true, gender: "male" }, "2026-04-01") !== "o") fail("성별");
if (ev(A, { none: true, residence: ["유성구"] }, "2026-04-01") !== "o" || ev(A, { none: true, residence: ["서구"] }, "2026-04-01") !== "x" || ev(A, { none: true, residence: ["대전시"] }, "2026-04-01") !== "o") fail("거주지");
if (ev(A, {}, "2026-04-01") !== "q" || ev(A, null, "2026-04-01") !== "q" || ev(A, { none: true }, "2026-04-01") !== "o") fail("조건 없음/못 읽음");
if (ev(A, { none: true, unclear: "공고에 대상 없음" }, "2026-04-01") !== "q") fail("추출기가 애매하다고 한 것");
// 신청 상태
const now = "2026-12-12T13:00";
const P = (c) => W.clPhase(c, now);
if (P({ apply_start: "2026-12-20T10:00", apply_end: "2026-12-27", start: "2027-01-10", end: "2027-02-28" }) !== "soon") fail("신청 전");
if (P({ apply_start: "2026-12-10", apply_end: "2026-12-12", start: "2027-01-10" }) !== "open") fail("마감일 당일은 신청 중");
if (P({ apply_start: "2026-12-01", apply_end: "2026-12-05", start: "2026-12-06", end: "2027-01-31" }) !== "closed") fail("신청 끝·운영 중");
if (P({ start: "2027-01-10", end: "2027-02-28" }) !== "tbd") fail("신청 일정 미정");
if (P({ apply_start: "2026-11-01", end: "2026-12-11" }) !== "ended") fail("끝남");
if (P({ rolling: true, end: "2027-06-30" }) !== "open") fail("상시 접수");
if (P({ apply_start: "2026-12-01", start: "2027-03-02" }) !== "open") fail("마감 없음 + 시작 전 = 신청 중");
// 행 정리(잘못된 값 막기)
const row = W.classesRow({ id: "x", title: "t", org: "o", org_type: "zzz", category: "없는분야", url: "javascript:alert(1)", lat: 0, lng: 0,
  schedule: [{ days: [1, 3, 9], start: "4:00", end: "25:00" }], fee: "무료", apply_start: "2026-12-20 10:00", cond: g13, start: "2027-03-05" }, [A, B], home, now);
if (row.url !== "" || row.lat !== undefined || row.otype !== "etc" || row.cat !== "기타" || row.price !== "free" || row.apply_start !== "2026-12-20T10:00") fail("행 정리", row);
if (JSON.stringify(row.schedule) !== JSON.stringify([{ days: [1, 3], start: "04:00", end: "", label: "" }])) fail("일정 정리", row.schedule);
if (row.kids.map((k) => k.v).join("") !== "xo") fail("행 아이 판정(2027 학년도 초5·초3)", row.kids);
// 어른 강좌: 아이는 ✗, 어른은 거주 조건만
const ad = W.classesRow({ id: "ad", title: "요가", org: "o", audience: "adult", cond: { none: false, residence: ["유성구"] }, start: "2027-01-05" }, [A], home, now);
if (ad.aud !== "adult" || ad.kids[0].v !== "x" || ad.adult.v !== "o") fail("어른 강좌", ad);
if (W.clEvalAdult("adult", { residence: ["서구"] }, home).v !== "x" || W.clEvalAdult("kids", {}, home).v !== "x" || W.clEvalAdult("all", { none: true }, home).v !== "o") fail("어른 판정");
if (W.classesRow({ id: "z", title: "t", org: "o", cond: g13 }, [B], home, now).aud !== "kids") fail("예전 자료는 어린이 강좌");
// 누구나 강좌라도 아이 말이 없으면 어른 강좌로
if (W.classesRow({ id: "y", title: "요가", org: "o", audience: "all", target_text: "대전시민", cond: { none: true } }, [A], home, now).aud !== "adult") fail("누구나+아이 말 없음 → 어른");
if (W.classesRow({ id: "f", title: "가족 보드게임", org: "o", audience: "all", cond: { none: true } }, [A], home, now).aud !== "all") fail("가족 강좌는 누구나");
// 봇 짧은 말
const K = (t) => W.linkKinds(t).join(",");
if (K("강좌") !== "classes" || K("수업") !== "classes" || K("/classes") !== "classes" || K("어린이 강좌") !== "classes") fail("강좌 → 강좌 달력");
if (K("운동 강좌") !== "sports,classes" || K("체험") !== "outings" || K("확인")) fail("다른 말과 섞임");
// 접근: 개인 번호 없으면 403, 있으면 자료(아이 정보는 판정 결과만)
const env = { HOOK_SECRET: "s3cret", CHAT_ID: "111", GH_REPO: "x/y", GH_TOKEN: "t", SPORTS_ADMIN_KEY: "adm" };
const feed = { updated: "2026-12-12T05:00:00+09:00", classes: [
  { id: "a", title: "주말 과학교실", org: "가상도서관", org_type: "library", category: "과학", start: "2027-01-10", end: "2027-02-28", apply_start: "2026-12-20T10:00", apply_end: "2026-12-27", cond: g13, schedule: [{ days: [6], start: "10:00", end: "11:30" }], fee: "무료", url: "https://example.org/a" },
  { id: "b", title: "끝난 강좌", org: "가상도서관", start: "2026-09-01", end: "2026-11-30" }], report: [{ source: "x", ok: true, count: 1 }] };
const kidsFile = { kids: [{ label: "첫째", ...A }, { label: "둘째", ...B }], home: { gu: "유성구", dong: "가상동", lat: 36.35, lng: 127.34 } };
globalThis.fetch = async (u) => {
  u = String(u);
  if (u.includes("recipients.json")) return new Response(JSON.stringify({ sale: [{ chat_id: 222 }] }));
  if (u.includes("kids.json")) return new Response(JSON.stringify(kidsFile));
  if (u.includes("classes.json")) return new Response(JSON.stringify(feed));
  return new Response("{}", { status: 404 });
};
const tok = await W.sportsToken(env, "222");
const go = (path) => W.default.fetch(new Request("https://w.example" + path), env, {});
if ((await go("/classes")).status !== 403 || (await go("/classes/data?k=" + "A".repeat(24))).status !== 403) fail("번호 없으면 막힘");
const page = await go("/classes?k=" + tok);
const html = await page.text();
if (page.status !== 200 || !html.includes("우리 동네 정기 강좌") || !html.includes("noindex") || html.includes("__CL_K__")) fail("화면");
// 12-12 CPU 한도 때문에 판정은 브라우저에서: /classes/data 는 아이 설정만(개인 링크), /classes/feed 는 공개 자료 통과
const d = await (await go("/classes/data?k=" + tok)).json();
if (!d.ok || d.kids.length !== 2 || d.kids[0].birth !== "2016-05" || d.kids[0].grade !== "초4" || d.classes) fail("아이 설정", d);
const fd = await (await go("/classes/feed?k=" + tok)).json();
if (!Array.isArray(fd.classes) || fd.classes.length !== 2) fail("자료 통과", fd);
if ((await go("/classes/feed")).status !== 403) fail("자료도 개인 링크만");
// 화면에 넣는 함수 묶음이 서버 함수와 같은 결과를 내는지
const L = new Function(W.classesLogic() + "\nreturn { classesRow, clPhase };")();
const nowS = "2026-12-12T13:00";
const rows = fd.classes.map((c) => L.classesRow(c, d.kids, d.home, nowS)).filter((r) => r.phase !== "ended");
const srv = fd.classes.map((c) => W.classesRow(c, d.kids, d.home, nowS)).filter((r) => r.phase !== "ended");
if (rows.length !== 1 || rows[0].id !== "a" || JSON.stringify(rows) !== JSON.stringify(srv)) fail("화면 계산 = 서버 계산", { rows, srv });
if (!html.includes("function classesRow") || html.includes("__CL_LOGIC__")) fail("화면에 판정 함수가 들어감");
if ((await W.default.fetch(new Request("https://w.example/classes/link", { headers: { authorization: "Bearer adm" } }), env, {})).status !== 200) fail("관리 키 링크");
console.log("classes ok");
