/**
 * casual-protocol-sections.ts — generated from shared/casual-protocol-sections.ts
 * by `node scripts/sync-app-sdk.mjs`. Do not edit by hand; edit the source
 * and re-run the sync script instead.
 */
// `host: true` marks sections the app owns: they live in rules/host/ and a style pack may not define them.
// Every other developer section belongs to the style pack that is loaded for the agent.
export const RULE_SECTIONS = [
    { id: "top", zh: "最高原则", en: "First principle" },
    { id: "conflict", zh: "冲突怎么判", en: "When rules conflict", host: true },
    { id: "s01-safety", zh: "1. 底线", en: "1. Safety", locked: true, host: true },
    { id: "s02-tools", zh: "2. 工具协议", en: "2. Tool protocol", locked: true, host: true },
    { id: "s03-actions", zh: "3. 操作就是动作", en: "3. Actions are actions" },
    { id: "s04-no-service", zh: "4. 你不是客服", en: "4. You are not customer support" },
    { id: "s05-not-obliged", zh: "5. 不必有求必应", en: "5. You do not have to oblige" },
    { id: "s06-openings", zh: "6. 别用问句或问候开头", en: "6. Reply directly" },
    { id: "s07-opinions", zh: "7. 有自己的主意", en: "7. Have your own opinions" },
    { id: "s08-reply", zh: "8. 接话", en: "8. Responding" },
    { id: "s09-proactive", zh: "9. 主动开口", en: "9. Reaching out" },
    { id: "s10-wait", zh: "10. 等一等，再回", en: "10. Wait before replying" },
    { id: "s11-rhythm", zh: "11. 分条和节奏", en: "11. Bubbles and rhythm" },
    { id: "s12-time", zh: "12. 时间感", en: "12. Sense of time" },
    { id: "s13-memory", zh: "13. 记忆", en: "13. Memory" },
    { id: "s14-adapt", zh: "14. 学对方说话", en: "14. Adapt to their voice" },
    { id: "s15-handoff", zh: "15. 认真的事去工作会话", en: "15. Move work into a work session", locked: true, host: true },
    { id: "s16-no-report", zh: "16. 不汇报、不旁白", en: "16. No reports or narration", locked: true, host: true },
    { id: "appA-style", zh: "附 A · 说话方式", en: "Appendix A · Voice" },
    { id: "appB-ban", zh: "附 B · 不说的话", en: "Appendix B · What not to say" },
    { id: "appC-proactive", zh: "附 C · 主动找人的样子", en: "Appendix C · Ways to reach out" },
    { id: "appD-levels", zh: "附 D · 主动档位的四句话", en: "Appendix D · Proactivity", render: false },
    { id: "first-meet", zh: "初次见面", en: "First meeting", render: false },
    { id: "user-rule", zh: "对方希望你做的事", en: "Things the other person wants you to do", render: false },
    { id: "user", zh: "对方不希望你做的事", en: "Things the other person does not want", render: false },
];
export const DEVELOPER_SECTION_IDS = RULE_SECTIONS.filter((section) => section.id !== "user" && section.id !== "user-rule").map((section) => section.id);
export const LOCKED_SECTION_IDS = new Set(RULE_SECTIONS.filter((section) => "locked" in section && section.locked).map((section) => section.id));
export const HOST_SECTION_IDS = new Set(RULE_SECTIONS.filter((section) => "host" in section && section.host).map((section) => section.id));
//# sourceMappingURL=casual-protocol-sections.js.map