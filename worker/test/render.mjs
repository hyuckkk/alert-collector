// 12-10 알림 서식(GPT 검토 반영): 첫 줄 굵게, **굵게**, [이름](주소) 링크, 옛 🚨·📌 줄 굵게, HTML 이스케이프
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os"; import { join } from "node:path";
const dir = mkdtempSync(join(tmpdir(), "rd-")); const f = join(dir, "w.mjs");
writeFileSync(f, readFileSync(new URL("../worker.js", import.meta.url), "utf8"));
const { renderHtml } = await import(f);
const fail = (m, x) => { console.error("FAIL", m, x ?? ""); process.exit(1); };
const a = renderHtml("[접수 예정] 고흥 우주캠프\n\n**12월 14일(월) 오후 2시 접수 시작**\n\n일시: 1월 13일 <토>\n\n[캠프 예약](https://a.example/r?x=1&y=2) | [지도](https://map.naver.com/p/search/고흥)");
if (!a.startsWith("<b>[접수 예정] 고흥 우주캠프</b>")) fail("첫 줄 굵게", a);
if (!a.includes("<b>12월 14일(월) 오후 2시 접수 시작</b>") || a.includes("<b><b>")) fail("**굵게**", a);
if (!a.includes("일시: 1월 13일 &lt;토&gt;")) fail("이스케이프", a);
if (!a.includes('<a href="https://a.example/r?x=1&amp;y=2">캠프 예약</a>') || !a.includes(">지도</a>")) fail("이름 링크", a);
const b = renderHtml("🚨 취소\n\n📌 옛 행사\n📅 일시  12/1");
if (!b.startsWith("<b>🚨 취소</b>") || !b.includes("<b>📌 옛 행사</b>") || b.includes("<b>📅")) fail("옛 서식", b);
if (renderHtml("\n\n제목\n본문").split("\n")[2] !== "<b>제목</b>") fail("앞 빈 줄 건너뛰고 첫 글 줄");
console.log("render ok");
const { plainText } = await import(f);
if (plainText("**접수 시작**\n[신청](https://a.example/x) | [지도](https://m.example/y)") !== "접수 시작\n신청 https://a.example/x | 지도 https://m.example/y") fail("꾸밈 없는 글", plainText("**접수 시작**\n[신청](https://a.example/x) | [지도](https://m.example/y)"));
console.log("plain ok");
