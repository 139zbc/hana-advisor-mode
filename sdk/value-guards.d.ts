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
export declare function isRecord(value: unknown): value is Record<string, unknown>;
/**
 * True when `value` is a plain object (`Object.prototype` or `null` prototype),
 * excluding arrays, class instances, Date, Map, Set, RegExp, etc.
 */
export declare function isPlainObject(value: unknown): value is Record<string, unknown>;
/** Narrow `value` to a non-null, non-array record, or return `null`. */
export declare function asRecord(value: unknown): Record<string, unknown> | null;
/** Safe own-property check that works on null-prototype and shadowed objects. */
export declare function hasOwn(obj: object, key: PropertyKey): boolean;
/**
 * Returns `value.trim()` if `value` is a string containing at least one
 * non-whitespace character; otherwise returns `null`.
 */
export declare function nonEmptyString(value: unknown): string | null;
/**
 * Type guard: true when `value` is a string containing at least one
 * non-whitespace character (`value.trim().length > 0`).
 */
export declare function isNonEmptyString(value: unknown): value is string;
/** Extract a human-readable message from an unknown thrown value. */
export declare function errorMessage(error: unknown): string;
/** Extract a string `.code` property from an unknown error/object, or return `null`. */
export declare function errorCode(error: unknown): string | null;
/** Return `value` when it is a finite number, otherwise `fallback` (default `0`). */
export declare function finiteNumber(value: unknown, fallback?: number): number;
/** Coerce `value` via `Number(value)` and return `Math.floor(n)` when finite and `> 0`, else `null`. */
export declare function positiveInteger(value: unknown): number | null;
/** Format a byte count into `B`, `KB`, or `MB` (binary 1024 base, 1 decimal place for KB/MB). */
export declare function formatBytes(bytes: number): string;
/** Clamp `value` into the inclusive `[min, max]` range. */
export declare function clamp(value: number, min: number, max: number): number;
//# sourceMappingURL=value-guards.d.ts.map