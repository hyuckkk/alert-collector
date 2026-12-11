// 2026-12-12 친구 봇: 할인만 고르고, '우리 가족:' 줄을 지우고, 남은 가족 문장을 잡는지
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os"; import { join } from "node:path";
const dir = mkdtempSync(join(tmpdir(), "fr-")); const f = join(dir, "w.mjs");
writeFileSync(f, readFileSync(new URL("../worker.js", import.meta.url), "utf8"));
const { friendPick, friendText, friendLeak } = await import(f);
const fail = (m, x) => { console.error("FAIL", m, x ?? ""); process.exit(1); };
const d = (text, o = {}) => ({ text, items: [{ event_id: "sale:2026:x" }], ...o });

if (!friendPick(d("[페이백] 밀양 네이처에코리움 입장료 전액 환급"), "sale")) fail("페이백은 감");
if (!friendPick(d("영광 반값여행 9차 신청"), "sale")) fail("반값여행은 감");
if (!friendPick(d("[선착순·추첨] 고향사랑기부 연말 이벤트"), "sale")) fail("고향사랑기부는 감");
if (friendPick(d("[접수 예정] 고흥 가족 우주과학 캠프"), "sale")) fail("가족 캠프는 안 감");
if (friendPick(d("[할인] 초등 겨울방학 과학교실 50% 할인"), "sale")) fail("아이 대상은 할인이어도 안 감");
if (friendPick(d("[무료] 국립전북기상과학관 크리스마스"), "sale")) fail("무료 행사는 안 감(사용자 미결정)");
if (friendPick(d("에어프레미아 블랙프라이데이 할인"), "sale")) fail("항공은 안 감");
if (friendPick(d("겨울 특가", { items: [{ event_id: "sale:flight:x" }] }), "sale")) fail("항공 event_id 는 안 감");
if (friendPick(d("에어프레미아 할인", { friend: true }), "sale")) fail("friend:true 여도 항공은 안 감");
if (!friendPick(d("[접수 예정] 무언가", { friend: true }), "sale")) fail("friend:true 는 감");
if (friendPick(d("[할인] 숙박 쿠폰", { friend: false }), "sale")) fail("friend:false 는 안 감");
if (friendPick(d("[할인] 숙박 쿠폰", { owner_only: true }), "sale")) fail("소유자 전용은 안 감");
if (friendPick(d("[할인] 불꽃 명당"), "fireworks")) fail("혜택·레저 봇만");
if (!friendPick(d("[요금 확정] 얼음낚시 25,000원, 상품권 15,000원 환급"), "leisure")) fail("레저 환급은 감");

const t = "[페이백] 입장료 환급\n\n**100% 환급**\n\n비용: 1만 원\n우리 가족: 아이 셋 모두 가능\n**우리 가족:** 다섯 명 가능\n거리: 약 1시간\n\n[안내](https://a.b)";
const ft = friendText(t);
if (/우리 가족/.test(ft)) fail("우리 가족 줄 지움", ft);
if (!/거리: 약 1시간/.test(ft) || !/\[안내\]/.test(ft)) fail("다른 줄은 남음", ft);
if (/\n{3,}/.test(ft)) fail("빈 줄 정리", ft);
if (friendLeak(ft)) fail("지운 뒤엔 금지어 없음", friendLeak(ft));
if (friendLeak("입장료는 성인 1만 원이라 우리 가족 다섯 명이면 3만 8천 원") === null) fail("본문 속 가족 문장 잡음");
if (friendLeak("선착순 450명, 1인 1회") !== null) fail("일반 문장은 통과");
if (friendLeak("가족 단체 5인까지 최대 50만원, 부부가 각자 기부 가능 여부 미확인") !== null) fail("공식 안내 문장은 통과");
if (/우리 가족/.test(friendText("제목\n👨‍👩‍👧‍👦 우리 가족  부부 각자 참여 가능\n끝"))) fail("그림 문자로 시작하는 가족 줄도 지움");
if (!/\[안내\]/.test(friendText("제목\n[안내](https://a.b)"))) fail("링크 줄은 남음");
if (!friendPick(d("🚨 선착순/예산소진 · 11월 30일(월) 09:00 신청 시작\n\n📌 강진 반값여행 4차"), "sale")) fail("ChatGPT 서식: 둘째 줄 제목으로 판단");
if (friendPick(d("🚨 예약 마감 11월 30일(월)\n\n📌 파라타항공 인천~LA 특가"), "sale")) fail("ChatGPT 서식 항공도 제외");
if (!friendPick(d("[페이백] 밀양 입장료 전액 환급\n\n**100% 돌려줍니다**\n\n입장료는 성인 1만 원, 청소년·어린이 6천 원"), "sale")) fail("본문의 어린이 요금 문장으로 빼지 않음");
console.log("ok friend");
