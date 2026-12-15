/**
 * chalkboard-layout/casual-page.ts — generated from shared/chalkboard-layout/casual-page.ts
 * by `node scripts/sync-app-sdk.mjs`. Do not edit by hand; edit the source
 * and re-run the sync script instead.
 */
/**
 * 每个助手的闲聊各占一页：页 id、页内卡 id 的构造与解析。
 *
 * 页 id 是 `page-casual:<agentId>`，页内的卡 id 是 `card:page:<pageId>:<kind>`。
 * agentId 会进页 id、卡 id 与 DOM 属性，所以只接受不含分隔符（`:`、`/`）与空白的非空串，
 * 非法一律抛错，不做改写。
 *
 * 本文件刻意不放进协议模块 `shared/chalkboard-layout.ts`：新增 helper 不改布局档案的协议来源。
 */
export declare const CHALKBOARD_CASUAL_PAGE_PREFIX = "page-casual:";
export type ChalkboardCasualPageId = `page-casual:${string}`;
/** 闲聊页上的卡：闲聊卡本身，与可开关的三件套面板。 */
export type ChalkboardCasualPageCardKind = "chat" | "preview" | "terminal" | "workspace";
export declare function isValidCasualAgentId(agentId: unknown): agentId is string;
/** 助手的闲聊页 id。agentId 含 `:`、`/`、空白或为空时抛错。 */
export declare function casualPageId(agentId: string): ChalkboardCasualPageId;
/** 闲聊页 id 对应的 agentId；不是闲聊页 id（或 agentId 非法）返回 null。 */
export declare function parseCasualPageId(pageId: unknown): string | null;
export declare function isCasualPageId(pageId: unknown): pageId is ChalkboardCasualPageId;
/** 闲聊页上某张卡的实例 id。 */
export declare function casualPageCardId(pageId: ChalkboardCasualPageId, kind: ChalkboardCasualPageCardKind): string;
/** `casualPageCardId` 的逆：卡 id 不是闲聊页上的卡时返回 null。 */
export declare function parseCasualPageCardId(cardId: unknown): {
    pageId: ChalkboardCasualPageId;
    agentId: string;
    kind: ChalkboardCasualPageCardKind;
} | null;
//# sourceMappingURL=casual-page.d.ts.map