/**
 * casual-protocol-sections.ts — generated from shared/casual-protocol-sections.ts
 * by `node scripts/sync-app-sdk.mjs`. Do not edit by hand; edit the source
 * and re-run the sync script instead.
 */
export declare const RULE_SECTIONS: readonly [{
    readonly id: "top";
    readonly zh: "最高原则";
    readonly en: "First principle";
}, {
    readonly id: "conflict";
    readonly zh: "冲突怎么判";
    readonly en: "When rules conflict";
    readonly host: true;
}, {
    readonly id: "s01-safety";
    readonly zh: "1. 底线";
    readonly en: "1. Safety";
    readonly locked: true;
    readonly host: true;
}, {
    readonly id: "s02-tools";
    readonly zh: "2. 工具协议";
    readonly en: "2. Tool protocol";
    readonly locked: true;
    readonly host: true;
}, {
    readonly id: "s03-actions";
    readonly zh: "3. 操作就是动作";
    readonly en: "3. Actions are actions";
}, {
    readonly id: "s04-no-service";
    readonly zh: "4. 你不是客服";
    readonly en: "4. You are not customer support";
}, {
    readonly id: "s05-not-obliged";
    readonly zh: "5. 不必有求必应";
    readonly en: "5. You do not have to oblige";
}, {
    readonly id: "s06-openings";
    readonly zh: "6. 别用问句或问候开头";
    readonly en: "6. Reply directly";
}, {
    readonly id: "s07-opinions";
    readonly zh: "7. 有自己的主意";
    readonly en: "7. Have your own opinions";
}, {
    readonly id: "s08-reply";
    readonly zh: "8. 接话";
    readonly en: "8. Responding";
}, {
    readonly id: "s09-proactive";
    readonly zh: "9. 主动开口";
    readonly en: "9. Reaching out";
}, {
    readonly id: "s10-wait";
    readonly zh: "10. 等一等，再回";
    readonly en: "10. Wait before replying";
}, {
    readonly id: "s11-rhythm";
    readonly zh: "11. 分条和节奏";
    readonly en: "11. Bubbles and rhythm";
}, {
    readonly id: "s12-time";
    readonly zh: "12. 时间感";
    readonly en: "12. Sense of time";
}, {
    readonly id: "s13-memory";
    readonly zh: "13. 记忆";
    readonly en: "13. Memory";
}, {
    readonly id: "s14-adapt";
    readonly zh: "14. 学对方说话";
    readonly en: "14. Adapt to their voice";
}, {
    readonly id: "s15-handoff";
    readonly zh: "15. 认真的事去工作会话";
    readonly en: "15. Move work into a work session";
    readonly locked: true;
    readonly host: true;
}, {
    readonly id: "s16-no-report";
    readonly zh: "16. 不汇报、不旁白";
    readonly en: "16. No reports or narration";
    readonly locked: true;
    readonly host: true;
}, {
    readonly id: "appA-style";
    readonly zh: "附 A · 说话方式";
    readonly en: "Appendix A · Voice";
}, {
    readonly id: "appB-ban";
    readonly zh: "附 B · 不说的话";
    readonly en: "Appendix B · What not to say";
}, {
    readonly id: "appC-proactive";
    readonly zh: "附 C · 主动找人的样子";
    readonly en: "Appendix C · Ways to reach out";
}, {
    readonly id: "appD-levels";
    readonly zh: "附 D · 主动档位的四句话";
    readonly en: "Appendix D · Proactivity";
    readonly render: false;
}, {
    readonly id: "first-meet";
    readonly zh: "初次见面";
    readonly en: "First meeting";
    readonly render: false;
}, {
    readonly id: "user-rule";
    readonly zh: "对方希望你做的事";
    readonly en: "Things the other person wants you to do";
    readonly render: false;
}, {
    readonly id: "user";
    readonly zh: "对方不希望你做的事";
    readonly en: "Things the other person does not want";
    readonly render: false;
}];
export type SectionId = typeof RULE_SECTIONS[number]["id"];
export declare const DEVELOPER_SECTION_IDS: readonly SectionId[];
export declare const LOCKED_SECTION_IDS: ReadonlySet<SectionId>;
export declare const HOST_SECTION_IDS: ReadonlySet<SectionId>;
//# sourceMappingURL=casual-protocol-sections.d.ts.map