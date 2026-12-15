import { type ChalkboardHomeManagerKind } from './home-attached-page.js';
import type { ChalkboardLayoutDocument, ChalkboardSurfaceCapabilities } from './layout-document.js';
export declare const CHALKBOARD_LAYOUT_CODE_CHAT_CARD_ID = "card:code-chat";
export declare const CHALKBOARD_LAYOUT_CODE_WORKSPACE_CARD_ID = "card:code-workspace-desk";
/** Code 页自己的终端卡实例（定义仍是终端卡，身份与首页的 card:terminal 分开）。 */
export declare const CHALKBOARD_LAYOUT_CODE_TERMINAL_CARD_ID = "card:code-terminal";
/** Code 页的改动卡实例：只在新建 Code 页模板时放入，之后由菜单开关，不随 reconcile 回填。 */
export declare const CHALKBOARD_LAYOUT_CODE_CHANGES_CARD_ID = "card:code-changes";
export declare const CHALKBOARD_LAYOUT_CODE_ACTIONS_CARD_ID = "card:code-actions";
export declare const CHALKBOARD_LAYOUT_HOME_SURFACE_ID = "surface:home";
export declare const CHALKBOARD_LAYOUT_HOME_CHAT_CARD_ID = "card:home-chat";
export declare const CHALKBOARD_LAYOUT_WORKSPACE_CARD_ID = "card:workspace-desk";
export declare const CHALKBOARD_LAYOUT_TERMINAL_CARD_ID = "card:terminal";
export declare const CHALKBOARD_LAYOUT_CHANNEL_CHAT_CARD_ID = "card:page:page-channels:chat";
export declare const CHALKBOARD_LAYOUT_CHANNEL_STACK_CARD_ID = "card:page:page-channels:stack";
export declare const CHALKBOARD_LAYOUT_MATTER_MANAGER_CARD_ID = "card:page:page-matters:manager";
export declare const CHALKBOARD_LAYOUT_MATTER_PAGE_CARD_ID = "card:page:page-matters:page";
export type ChalkboardPageTemplateSpec = {
    kind: 'empty-page';
    pageId: string;
    title?: string | null;
    shape?: string | null;
} | {
    kind: 'channels';
} | {
    kind: 'matters';
} | {
    kind: 'code';
} | {
    kind: 'casual';
    agentId: string;
} | {
    kind: 'home-manager';
    manager: ChalkboardHomeManagerKind;
};
/**
 * Home surface 的能力集是跨呈现的唯一定义源：桌面出厂文档和手机档案文档
 * 都用它声明各自的 home surface，禁止在别处复制字面量。
 */
export declare const CHALKBOARD_LAYOUT_HOME_SURFACE_CAPABILITIES: ChalkboardSurfaceCapabilities;
/** @deprecated Old page fixture id; read-time migration folds this into the Preview page card. */
export declare const CHALKBOARD_LAYOUT_STUDIO_HOME_CARD_ID = "card:studio-home";
export declare const CHALKBOARD_LAYOUT_STUDIO_PAGE_CARD_ID = "card:studio-page";
export declare const CHALKBOARD_LAYOUT_STUDIO_PAGE_CARD_NODE_ID = "node:studio-window:page";
export declare const STUDIO_PAGE_MIGRATED_TABS_KEY = "studioPageTabs";
export type StudioPageMigratedTab = {
    kind: 'library';
} | {
    kind: 'folder';
    mountId: string;
};
export declare const CHALKBOARD_LAYOUT_STUDIO_SURFACE_CAPABILITIES: ChalkboardSurfaceCapabilities;
export declare function chalkboardLayoutPageSurfaceId(pageId: string): string;
export declare function createDefaultChalkboardLayoutDocument(now?: number): ChalkboardLayoutDocument;
/**
 * Read-time migration: the Studio surface's page fixture is one Preview card.
 * Older documents used a home card (sometimes in a hidden-titlebar slot) and
 * extra Studio cards to the right; those become tabs of the page card.
 */
export declare function migrateChalkboardStudioHomePage(doc: ChalkboardLayoutDocument): ChalkboardLayoutDocument;
export declare function ensureChalkboardStudioSurface(doc: ChalkboardLayoutDocument): ChalkboardLayoutDocument;
export declare function ensureChalkboardPageTemplate(doc: ChalkboardLayoutDocument, spec: ChalkboardPageTemplateSpec, now?: number): ChalkboardLayoutDocument;
/**
 * 主页管理页模板：
 * - `matters` 委托既有事务页模板（UT2-5 再合并）；
 * - `studio` 走专有的 `CHALKBOARD_STUDIO_SURFACE_ID`（不建重复普通 `page` surface）；
 * - 其余四个单卡管理页建 `kind: 'page', role: 'persistent'`，根节点下只有一张占满的主卡。
 */
export declare function ensureHomeManagerPageTemplate(doc: ChalkboardLayoutDocument, manager: ChalkboardHomeManagerKind, now?: number): ChalkboardLayoutDocument;
/** The same persistent home surface, with no cards selected for its initial contents. */
export declare function createEmptyChalkboardLayoutDocument(): ChalkboardLayoutDocument;
/**
 * 读时幂等迁移：旧事务页是「左固定列表卡 + 右详情页卡」两卡分栏。
 * 合一后页卡 `CHALKBOARD_LAYOUT_MATTER_PAGE_CARD_ID` 裁掉，管理卡占满整页。
 */
export declare function migrateChalkboardMattersPage(doc: ChalkboardLayoutDocument): ChalkboardLayoutDocument;
/** Code uses the home composition with its own card and node identities. */
export declare function ensureCodePageTemplate(doc: ChalkboardLayoutDocument, now?: number): ChalkboardLayoutDocument;
/**
 * 助手的闲聊页：照 Code 页的写法从默认首页模板生成，聊天卡换成本页的闲聊卡、工作台换成本页自己的一张，
 * 卡 id 与节点 id 都带页名，与主页、Code 页和别的闲聊页互不相干。已存在就原样返回。
 */
export declare function ensureCasualPageTemplate(doc: ChalkboardLayoutDocument, agentId: string, now?: number): ChalkboardLayoutDocument;
//# sourceMappingURL=layout-document-factory.d.ts.map