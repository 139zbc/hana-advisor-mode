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
export const CHALKBOARD_CASUAL_PAGE_PREFIX = "page-casual:";
const CASUAL_PAGE_CARD_KINDS = ["chat", "preview", "terminal", "workspace"];
const CARD_ID_PREFIX = "card:page:";
export function isValidCasualAgentId(agentId) {
    return typeof agentId === "string" && agentId.length > 0 && !/[\s:/]/.test(agentId);
}
/** 助手的闲聊页 id。agentId 含 `:`、`/`、空白或为空时抛错。 */
export function casualPageId(agentId) {
    if (!isValidCasualAgentId(agentId)) {
        throw new TypeError(`casualPageId: invalid agentId ${JSON.stringify(agentId)}`);
    }
    return `${CHALKBOARD_CASUAL_PAGE_PREFIX}${agentId}`;
}
/** 闲聊页 id 对应的 agentId；不是闲聊页 id（或 agentId 非法）返回 null。 */
export function parseCasualPageId(pageId) {
    if (typeof pageId !== "string" || !pageId.startsWith(CHALKBOARD_CASUAL_PAGE_PREFIX))
        return null;
    const agentId = pageId.slice(CHALKBOARD_CASUAL_PAGE_PREFIX.length);
    return isValidCasualAgentId(agentId) ? agentId : null;
}
export function isCasualPageId(pageId) {
    return parseCasualPageId(pageId) !== null;
}
/** 闲聊页上某张卡的实例 id。 */
export function casualPageCardId(pageId, kind) {
    if (!isCasualPageId(pageId))
        throw new TypeError(`casualPageCardId: not a casual page id ${JSON.stringify(pageId)}`);
    return `${CARD_ID_PREFIX}${pageId}:${kind}`;
}
/** `casualPageCardId` 的逆：卡 id 不是闲聊页上的卡时返回 null。 */
export function parseCasualPageCardId(cardId) {
    if (typeof cardId !== "string" || !cardId.startsWith(CARD_ID_PREFIX))
        return null;
    const rest = cardId.slice(CARD_ID_PREFIX.length);
    const split = rest.lastIndexOf(":");
    if (split <= 0)
        return null;
    const pageId = rest.slice(0, split);
    const kind = rest.slice(split + 1);
    const agentId = parseCasualPageId(pageId);
    if (!agentId || !CASUAL_PAGE_CARD_KINDS.includes(kind))
        return null;
    return { pageId: pageId, agentId, kind: kind };
}
//# sourceMappingURL=casual-page.js.map