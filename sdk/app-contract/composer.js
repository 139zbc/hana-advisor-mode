/**
 * app-contract/composer.ts — generated from shared/app-contract/composer.ts
 * by `node scripts/sync-app-sdk.mjs`. Do not edit by hand; edit the source
 * and re-run the sync script instead.
 */
/** Host limit for a single `ctx.composer.insertText` text payload (UTF-8 bytes). */
export const APP_COMPOSER_INSERT_MAX_BYTES = 64 * 1024;
const COMPOSER_ID_MAX_CHARS = 128;
const ALLOWED_INSERT_KEYS = new Set(["sessionId", "text", "dictationId", "final"]);
const utf8Encoder = new TextEncoder();
/** Validate and normalize a `ctx.composer.insertText` request before RPC or host emission. */
export function validateComposerInsertRequest(request) {
    if (typeof request !== "object" || request === null || Array.isArray(request)) {
        throw new Error("ctx.composer.insertText: request must be a plain object");
    }
    const obj = request;
    for (const key of Object.keys(obj)) {
        if (!ALLOWED_INSERT_KEYS.has(key)) {
            throw new Error(`ctx.composer.insertText: unknown request field "${key}"`);
        }
    }
    const rawSessionId = obj.sessionId;
    if (typeof rawSessionId !== "string" || !rawSessionId.trim() || rawSessionId.trim().length > COMPOSER_ID_MAX_CHARS) {
        throw new Error(`ctx.composer.insertText: sessionId must be a non-empty string (<= ${COMPOSER_ID_MAX_CHARS} chars)`);
    }
    const text = obj.text;
    if (typeof text !== "string") {
        throw new Error("ctx.composer.insertText: text must be a string");
    }
    if (utf8Encoder.encode(text).byteLength > APP_COMPOSER_INSERT_MAX_BYTES) {
        throw new Error(`ctx.composer.insertText: text exceeds maximum size of 64 KiB (${APP_COMPOSER_INSERT_MAX_BYTES} bytes)`);
    }
    let dictationId;
    if (obj.dictationId !== undefined) {
        if (typeof obj.dictationId !== "string" || !obj.dictationId.trim() || obj.dictationId.trim().length > COMPOSER_ID_MAX_CHARS) {
            throw new Error(`ctx.composer.insertText: dictationId must be a non-empty string (<= ${COMPOSER_ID_MAX_CHARS} chars)`);
        }
        dictationId = obj.dictationId.trim();
    }
    let finalValue;
    if (obj.final !== undefined) {
        if (typeof obj.final !== "boolean") {
            throw new Error("ctx.composer.insertText: final must be a boolean");
        }
        finalValue = obj.final;
    }
    return {
        sessionId: rawSessionId.trim(),
        text,
        ...(dictationId !== undefined ? { dictationId } : {}),
        ...(finalValue !== undefined ? { final: finalValue } : {}),
    };
}
//# sourceMappingURL=composer.js.map