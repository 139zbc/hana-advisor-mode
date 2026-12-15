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
import { CHALKBOARD_CHAT_PAGE_ID } from '../chalkboard-layout.js';
export declare const CHALKBOARD_HOME_MANAGER_KINDS: readonly ["automation", "capabilities", "card-center", "studio", "extensions", "matters"];
export type ChalkboardHomeManagerKind = (typeof CHALKBOARD_HOME_MANAGER_KINDS)[number];
/** 单卡占满的四个新管理页（`matters` 沿用双卡模板、`studio` 沿用独立 studio surface）。 */
export type ChalkboardSingleCardHomeManagerKind = Exclude<ChalkboardHomeManagerKind, 'matters' | 'studio'>;
/** 管理页 kind 对应的 page id；`matters` 与 `studio` 沿用既有保留 id。 */
export declare function homeManagerPageId(kind: ChalkboardHomeManagerKind): string;
/** 四个单卡管理页对应的卡定义 id（`hana.manager.<kind>`）。 */
export declare function homeManagerCardDefinitionId(kind: ChalkboardSingleCardHomeManagerKind): string;
/** 四个单卡管理页上主卡的实例 id（`card:page:<pageId>:main`）。 */
export declare function homeManagerPageCardId(pageId: string): string;
/** `homeManagerPageCardId` 的逆：卡 id 不是四个单卡管理页的主卡时返回 null。 */
export declare function parseHomeManagerPageCardId(cardId: unknown): {
    pageId: string;
    kind: ChalkboardSingleCardHomeManagerKind;
} | null;
/** 解析主页管理页 id；仅识别六个已定义 kind 的 page id，其余一律返回 null。 */
export declare function parseHomeManagerPageId(pageId: string | null | undefined): ChalkboardHomeManagerKind | null;
/** 该页是否隶属于主页（闲聊页或主页管理页）。 */
export declare function isHomeAttachedPageId(pageId: string | null | undefined): boolean;
/** 主页隶属页对应的宿主页 id（恒为主页聊天页）。 */
export declare function homeAttachedHostPageId(_pageId: string): typeof CHALKBOARD_CHAT_PAGE_ID;
//# sourceMappingURL=home-attached-page.d.ts.map