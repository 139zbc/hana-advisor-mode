/**
 * app-contract/audio.ts — generated from shared/app-contract/audio.ts
 * by `node scripts/sync-app-sdk.mjs`. Do not edit by hand; edit the source
 * and re-run the sync script instead.
 */
export interface HanaPluginAudioChunkInputV2 {
    readonly sessionId: string;
    readonly streamId: string;
    readonly mimeType: string;
    readonly dataBase64: string;
    readonly messageId?: string;
    readonly seq?: number;
    readonly final?: boolean;
}
export interface HanaPluginAudioStopInputV2 {
    readonly sessionId?: string;
    readonly streamId?: string;
}
/**
 * Controlled desktop audio playback channel. Enforces `app/audio.play`,
 * session activation, Agent enablement, MIME, and chunk budgets server-side.
 */
export interface HanaPluginAudioV2 {
    enqueue(input: HanaPluginAudioChunkInputV2): Promise<{
        accepted: true;
        streamId: string;
    }>;
    stop(input?: HanaPluginAudioStopInputV2): Promise<{
        stopped: true;
    }>;
}
//# sourceMappingURL=audio.d.ts.map