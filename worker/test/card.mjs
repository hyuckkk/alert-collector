// 12-08 카드 실적: 아내(allow)만 답, 다른 사람은 null(평소 처리), 오래된 자료 경고
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os"; import { join } from "node:path";
const dir = mkdtempSync(join(tmpdir(), "cp-")); const f = join(dir, "w.mjs");
writeFileSync(f, readFileSync(new URL("../worker.js", import.meta.url), "utf8"));
const W = await import(f);
const fail = (m, x) => { console.error("FAIL", m, x ?? ""); process.exit(1); };
for (const t of ["카드", "/카드", "/카드 실적", "카드 실적", "카드실적", "카드 한도", "/card", "실적", "카드 실적 확인"]) if (!W.CARD_PERF_RE.test(t)) fail("명령 인식", t);
for (const t of ["카드 실적 알려줘 그리고 다른 것", "확인", "/sports"]) if (W.CARD_PERF_RE.test(t)) fail("다른 말은 아님", t);
const now = Date.parse("2026-12-08T10:00:00+09:00");
const d = { allow: ["111"], at: "2026-12-08T07:47:00+09:00", text: "KB 카드 실적" };
if (W.cardPerfReply(d, 111, now) !== "KB 카드 실적") fail("아내는 답");
if (W.cardPerfReply(d, 222, now) !== null) fail("다른 사람은 null");
if (W.cardPerfReply(null, 111, now) !== null) fail("자료 없으면 null");
if (W.cardPerfReply(d, 999, now, "999") !== "KB 카드 실적") fail("소유자는 답");
if (!W.cardPerfReply({ ...d, at: "2026-12-06T07:47:00+09:00" }, 111, now).includes("⚠️")) fail("오래되면 경고");
// 2027-01-01 카드 이름만 보내면 그 카드만
for (const [t, cat, w] of [["KB", "sale", "kb"], ["국민카드", "sale", "kb"], ["KB국민카드", "sale", "kb"], ["신한 카드", "invest", "sh"], ["현대카드", "invest", "hd"], ["현대", "sale", "hd"],
  ["현대", "invest", null], ["카드", "sale", null], ["현대카드 추천", "sale", null]]) if (W.cardPerfOne(t, cat) !== w) fail("카드 이름", [t, cat, W.cardPerfOne(t, cat)]);
const dc = { ...d, cards: { hd: "현대만" } };
if (W.cardPerfReply(dc, 111, now, "", "hd") !== "현대만") fail("그 카드만");
if (W.cardPerfReply(d, 111, now, "", "hd") !== "KB 카드 실적") fail("카드별 글이 없으면 전체");
if (W.cardPerfReply(dc, 222, now, "", "hd") !== null) fail("다른 사람은 null(카드 이름)");
// 2027-01-01 굵은 글씨판
const dh = { ...dc, html: { text: "<b>전체</b>", cards: { hd: "<b>현대</b>" } } }, vh = W.cardPerfView(dh);
if (vh.opt.parse_mode !== "HTML" || W.cardPerfReply(vh.data, 111, now) !== "<b>전체</b>" || W.cardPerfReply(vh.data, 111, now, "", "hd") !== "<b>현대</b>") fail("굵은 글씨판");
if (W.cardPerfReply(vh.data, 222, now) !== null) fail("굵은 글씨판도 다른 사람은 null");
if (W.cardPerfView(d).opt.parse_mode || W.cardPerfView(d).data !== d || W.cardPerfView(null).data !== null) fail("html 없으면 보통 글");
console.log("card ok");
