/**
 * app-contract/composer.ts — generated from shared/app-contract/composer.ts
 * by `node scripts/sync-app-sdk.mjs`. Do not edit by hand; edit the source
 * and re-run the sync script instead.
 */
/** Host limit for a single `ctx.composer.insertText` text payload (UTF-8 bytes). */
export declare const APP_COMPOSER_INSERT_MAX_BYTES: number;
export interface HanaPluginComposerInsertRequestV2 {
    readonly sessionId: string;
    readonly text: string;
    readonly dictationId?: string;
    readonly final?: boolean;
}
export interface HanaPluginComposerInsertResultV2 {
    readonly accepted: true;
}
export interface HanaPluginComposerV2 {
    insertText(request: HanaPluginComposerInsertRequestV2): Promise<HanaPluginComposerInsertResultV2>;
}
/** Validate and normalize a `ctx.composer.insertText` request before RPC or host emission. */
export declare function validateComposerInsertRequest(request: unknown): HanaPluginComposerInsertRequestV2;
//# sourceMappingURL=composer.d.ts.map