/**
 * chalkboard-layout/home-attached-page.ts — generated from shared/chalkboard-layout/home-attached-page.ts
 * by `node scripts/sync-app-sdk.mjs`. Do not edit by hand; edit the source
 * and re-run the sync script instead.
 */
/**
 * 主页隶属页规则：闲聊页与各管理页（事务、工作室、自动化、能力、卡片中心、扩展）
 * 统一视作"隶属主页聊天页"的附属页——不进主窗口页导航条、活动页上报时折回主页、
 * 从主会话切换离开时收起。
 *
 * 本文件刻意不放进协议模块 `shared/chalkboard-layout.ts`：新增规则 helper 不改布局档案的协议来源。
 */
import { CHALKBOARD_CHAT_PAGE_ID, CHALKBOARD_MATTERS_PAGE_ID, CHALKBOARD_STUDIO_PAGE_ID, } from '../chalkboard-layout.js';
import { isCasualPageId } from './casual-page.js';
export const CHALKBOARD_HOME_MANAGER_KINDS = [
    'automation',
    'capabilities',
    'card-center',
    'studio',
    'extensions',
    'matters',
];
const SINGLE_CARD_HOME_MANAGER_KINDS = new Set([
    'automation',
    'capabilities',
    'card-center',
    'extensions',
]);
function isSingleCardHomeManagerKind(kind) {
    return kind !== null && SINGLE_CARD_HOME_MANAGER_KINDS.has(kind);
}
const HOME_MANAGER_PAGE_PREFIX = 'page-home:';
const HOME_MANAGER_CARD_PREFIX = 'card:page:';
const HOME_MANAGER_CARD_SUFFIX = ':main';
/** 管理页 kind 对应的 page id；`matters` 与 `studio` 沿用既有保留 id。 */
export function homeManagerPageId(kind) {
    if (kind === 'matters')
        return CHALKBOARD_MATTERS_PAGE_ID;
    if (kind === 'studio')
        return CHALKBOARD_STUDIO_PAGE_ID;
    return `${HOME_MANAGER_PAGE_PREFIX}${kind}`;
}
/** 四个单卡管理页对应的卡定义 id（`hana.manager.<kind>`）。 */
export function homeManagerCardDefinitionId(kind) {
    return `hana.manager.${kind}`;
}
/** 四个单卡管理页上主卡的实例 id（`card:page:<pageId>:main`）。 */
export function homeManagerPageCardId(pageId) {
    const kind = parseHomeManagerPageId(pageId);
    if (!isSingleCardHomeManagerKind(kind)) {
        throw new TypeError(`homeManagerPageCardId: not a single-card home manager page id ${JSON.stringify(pageId)}`);
    }
    return `${HOME_MANAGER_CARD_PREFIX}${pageId}${HOME_MANAGER_CARD_SUFFIX}`;
}
/** `homeManagerPageCardId` 的逆：卡 id 不是四个单卡管理页的主卡时返回 null。 */
export function parseHomeManagerPageCardId(cardId) {
    if (typeof cardId !== 'string' || !cardId.startsWith(HOME_MANAGER_CARD_PREFIX) || !cardId.endsWith(HOME_MANAGER_CARD_SUFFIX)) {
        return null;
    }
    const pageId = cardId.slice(HOME_MANAGER_CARD_PREFIX.length, cardId.length - HOME_MANAGER_CARD_SUFFIX.length);
    const kind = parseHomeManagerPageId(pageId);
    if (!isSingleCardHomeManagerKind(kind))
        return null;
    return { pageId, kind };
}
const HOME_MANAGER_KIND_BY_PAGE_ID = new Map(CHALKBOARD_HOME_MANAGER_KINDS.map((kind) => [homeManagerPageId(kind), kind]));
/** 解析主页管理页 id；仅识别六个已定义 kind 的 page id，其余一律返回 null。 */
export function parseHomeManagerPageId(pageId) {
    if (typeof pageId !== 'string')
        return null;
    return HOME_MANAGER_KIND_BY_PAGE_ID.get(pageId) ?? null;
}
/** 该页是否隶属于主页（闲聊页或主页管理页）。 */
export function isHomeAttachedPageId(pageId) {
    return isCasualPageId(pageId) || parseHomeManagerPageId(pageId) !== null;
}
/** 主页隶属页对应的宿主页 id（恒为主页聊天页）。 */
export function homeAttachedHostPageId(_pageId) {
    return CHALKBOARD_CHAT_PAGE_ID;
}
//# sourceMappingURL=home-attached-page.js.map