/**
 * app-contract/desktop-observe.ts — generated from shared/app-contract/desktop-observe.ts
 * by `node scripts/sync-app-sdk.mjs`. Do not edit by hand; edit the source
 * and re-run the sync script instead.
 */
/** 读取这台电脑的前台应用、窗口标题、去掉查询串的网址与在场状态。默认拒绝；内置 App 也不自动授予。 */
export declare const APP_DESKTOP_OBSERVE_CAPABILITY: "app/desktop.observe";
export declare const APP_DESKTOP_OBSERVE_CAPABILITY_WORDS: readonly ["app/desktop.observe"];
export interface AppDesktopObserveStatus {
    supported: boolean;
    available: boolean;
    reason: string | null;
    permissions: ReadonlyArray<{
        name: string;
        granted: boolean;
    }>;
    capabilities: {
        foregroundApp: boolean;
        windowTitle: boolean;
        browserUrl: boolean;
        coverage: "all" | "x11-clients-only";
    } | null;
    presenceSource: "shell" | "none";
    running: boolean;
}
/**
 * 与宿主的 DesktopSample 同形，已经过宿主的最小化（第七节第 4 条）：
 * 网址没有问号与井号后面的部分；内置敏感应用与认得出来的无痕窗口，标题与网址是 null、状态是 "redacted"。
 * 宿主盖章 device 与 provider，App 不能改。
 */
export interface AppDesktopSample {
    schemaVersion: 1;
    epoch: string;
    seq: number;
    at: string;
    device: {
        nodeId: string;
    };
    provider: {
        id: string;
        version: string | null;
    };
    foreground: {
        app: {
            id: string | null;
            name: string | null;
            pid: number | null;
        } | null;
        window: {
            id: string | null;
            title: string | null;
        } | null;
        url: string | null;
        fields: {
            app: string;
            title: string;
            url: string;
        };
    } | null;
    presence: {
        idleSeconds: number | null;
        locked: boolean | null;
        source: "shell" | "none";
    };
    agentAttribution: "matched" | "ambiguous" | "none";
    agentAction: {
        markId: string;
        leaseId: string | null;
        sessionId: string | null;
        agentId: string | null;
        toolCallId: string | null;
        providerId: string;
        actionType: string;
        inputMode: "background" | "foreground-input";
    } | null;
    userInput: "seen" | "none" | "unknown";
    error: {
        code: string;
        message: string;
    } | null;
}
export interface AppDesktopObserve {
    status(): Promise<AppDesktopObserveStatus>;
    start(options?: {
        intervalMs?: number;
    }): Promise<{
        epoch: string;
        intervalMs: number;
    }>;
    read(query?: {
        epoch?: string;
        afterSeq?: number;
        limit?: number;
    }): Promise<{
        epoch: string;
        samples: AppDesktopSample[];
        nextSeq: number;
        gap: boolean;
        running: boolean;
    }>;
    stop(): Promise<void>;
}
//# sourceMappingURL=desktop-observe.d.ts.map