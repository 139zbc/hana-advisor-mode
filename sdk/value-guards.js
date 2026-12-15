/**
 * value-guards.ts — generated from shared/value-guards.ts
 * by `node scripts/sync-app-sdk.mjs`. Do not edit by hand; edit the source
 * and re-run the sync script instead.
 */
/**
 * Pure runtime value-guard and narrowing primitives shared across core, server,
 * lib, and desktop renderer. Zero Node built-ins and zero external dependencies.
 */
/** True when `value` is a non-null, non-array object. */
export function isRecord(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
/**
 * True when `value` is a plain object (`Object.prototype` or `null` prototype),
 * excluding arrays, class instances, Date, Map, Set, RegExp, etc.
 */
export function isPlainObject(value) {
    if (!isRecord(value))
        return false;
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
}
/** Narrow `value` to a non-null, non-array record, or return `null`. */
export function asRecord(value) {
    return isRecord(value) ? value : null;
}
/** Safe own-property check that works on null-prototype and shadowed objects. */
export function hasOwn(obj, key) {
    return Object.prototype.hasOwnProperty.call(obj, key);
}
/**
 * Returns `value.trim()` if `value` is a string containing at least one
 * non-whitespace character; otherwise returns `null`.
 */
export function nonEmptyString(value) {
    if (typeof value !== "string")
        return null;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
}
/**
 * Type guard: true when `value` is a string containing at least one
 * non-whitespace character (`value.trim().length > 0`).
 */
export function isNonEmptyString(value) {
    return typeof value === "string" && value.trim().length > 0;
}
/** Extract a human-readable message from an unknown thrown value. */
export function errorMessage(error) {
    return error instanceof Error ? error.message : String(error);
}
/** Extract a string `.code` property from an unknown error/object, or return `null`. */
export function errorCode(error) {
    if (typeof error !== "object" || error === null)
        return null;
    const code = error.code;
    return typeof code === "string" ? code : null;
}
/** Return `value` when it is a finite number, otherwise `fallback` (default `0`). */
export function finiteNumber(value, fallback = 0) {
    return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}
/** Coerce `value` via `Number(value)` and return `Math.floor(n)` when finite and `> 0`, else `null`. */
export function positiveInteger(value) {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
}
/** Format a byte count into `B`, `KB`, or `MB` (binary 1024 base, 1 decimal place for KB/MB). */
export function formatBytes(bytes) {
    if (bytes < 1024)
        return `${bytes} B`;
    if (bytes < 1024 * 1024)
        return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
/** Clamp `value` into the inclusive `[min, max]` range. */
export function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
}
//# sourceMappingURL=value-guards.js.map