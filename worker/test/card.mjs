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
console.log("card ok");
