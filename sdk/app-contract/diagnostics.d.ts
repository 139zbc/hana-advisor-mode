/**
 * app-contract/diagnostics.ts — generated from shared/app-contract/diagnostics.ts
 * by `node scripts/sync-app-sdk.mjs`. Do not edit by hand; edit the source
 * and re-run the sync script instead.
 */
export declare const APP_DIAGNOSTICS_PROVIDE_CAPABILITY: "app/diagnostics.provide";
export interface WriteDiagnosticsProviderDeclarationV2 {
    readonly id: string;
    readonly title?: string;
    readonly extensions: readonly string[];
    readonly timeoutMs?: number;
}
export type WriteDiagnosticsWorkspaceV2 = {
    cwd: string | null;
    folders: string[];
};
export type WriteDiagnosticsRequestV2 = {
    providerId: string;
    trigger: {
        kind: "tool-write";
        toolName: "edit" | "write";
        toolCallId: string;
    };
    session: {
        sessionId: string;
        sessionPath: string | null;
        agentId: string;
    };
    workspace: WriteDiagnosticsWorkspaceV2;
    files: Array<{
        path: string;
        content: string;
        previousContent: string | null;
    }>;
    deadline: number;
    signal: AbortSignal;
};
export type DiagnosticV2 = {
    range: {
        start: {
            line: number;
            character: number;
        };
        end: {
            line: number;
            character: number;
        };
    };
    severity: "error" | "warning" | "information" | "hint";
    message: string;
    source?: string;
    code?: string | number;
};
export type WriteDiagnosticsResultV2 = undefined | {
    files: Array<{
        path: string;
        diagnostics: DiagnosticV2[];
        baseline?: DiagnosticV2[];
    }>;
};
export type WriteDiagnosticsHandlerV2 = (request: WriteDiagnosticsRequestV2) => WriteDiagnosticsResultV2 | Promise<WriteDiagnosticsResultV2>;
export interface HanaPluginDiagnosticsV2 {
    readonly register: (providerId: string, handler: WriteDiagnosticsHandlerV2) => () => void;
}
//# sourceMappingURL=diagnostics.d.ts.map