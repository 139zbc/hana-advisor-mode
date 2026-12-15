/**
 * app-contract/casual-driver.ts — generated from shared/app-contract/casual-driver.ts
 * by `node scripts/sync-app-sdk.mjs`. Do not edit by hand; edit the source
 * and re-run the sync script instead.
 */
import type { SectionId } from "../casual-protocol-sections.js";
export type CasualDriverAudienceV2 = "owner" | "guest" | "group";
export type CasualDriverPacingModeV2 = "host-sleep" | "emit-delay-hint" | "none";
export type CasualDriverIngestModeV2 = "reply" | "context-only";
export type CasualDriverFileKindV2 = "image" | "video" | "audio" | "file";
export type CasualDriverInboundAttachmentV2 = {
    /** Absolute path to a regular file inside this App's own `dataDir` (`{HANA_HOME}/app-data/{appId}`). */
    path: string;
    name?: string;
    mime?: string;
    /** Optional transcript for inbound audio/voice messages (sanitized, max 4000 chars). */
    transcript?: string;
} | {
    /** Base64-encoded file bytes (for small payloads under the 1 MiB IPC frame cap; use `path` for larger files). */
    dataBase64: string;
    name?: string;
    mime?: string;
    /** Optional transcript for inbound audio/voice messages (sanitized, max 4000 chars). */
    transcript?: string;
};
export type CasualDriverOutboundItemV2 = {
    kind: "text";
    text: string;
} | {
    kind: "file";
    fileId: string;
    fileKind: CasualDriverFileKindV2;
    name: string;
    mime: string;
    /** Staged copy inside `{HANA_HOME}/app-data/{appId}/casual-driver/outbound/...`, readable inside the App sandbox. */
    filePath: string;
    sizeBytes: number;
} | {
    kind: "voice";
    fileId: string;
    text: string;
    name: string;
    mime: string;
    /** Staged audio copy inside `{HANA_HOME}/app-data/{appId}/casual-driver/outbound/...`. */
    filePath: string;
    sizeBytes: number;
} | {
    kind: "sticker";
    stickerId: string;
    note?: string;
    name?: string;
    mime?: string;
    filePath?: string;
    sizeBytes?: number;
} | {
    kind: "card";
    cardId: string;
    title?: string;
    fileId?: string;
    filePath?: string;
    sizeBytes?: number;
};
export interface CasualDriverContextRecipeV2 {
    /** Whether to include agent persona (subject to audience policy). */
    persona?: boolean;
    /** Memory read scope; guest and group are always forced to "none". */
    memoryRead?: "none" | "public" | "owner";
    /** Memory write permission; only active for owner + app/casual.driver.memory_write. */
    memoryWrite?: boolean;
    /** Optional host tool allowlist for owner audience; guest and group are always locked to []. */
    tools?: readonly string[];
    /** Maximum bubbles per turn (clamped by host; default 3 for guest/group, 5 for owner, max 6). */
    maxBubblesPerTurn?: number;
    /** Override for maximum chat_say calls per round. */
    turnSaysLast?: number;
    /** Untrusted external channel scene context (wrapped verbatim by host). */
    channelHint?: string;
    /** Alias for channelHint. */
    channelContext?: string;
    /** Bubble pacing strategy ("host-sleep" | "emit-delay-hint" | "none"). */
    pacingMode?: CasualDriverPacingModeV2;
    /** Allow silent skip without plain-reply correction (defaults true for group). */
    allowSilentSkip?: boolean;
    /** Expose chat_react alongside chat_say. */
    enableReact?: boolean;
    /** Per-thread inbound coalescing window in milliseconds. */
    mergeWindowMs?: number;
    /** Number of recent entries included in a new segment opening block. */
    openingRecentCount?: number;
    /** Protocol sections to omit (s01-safety and core s02-tools can never be excluded). */
    excludeSections?: readonly SectionId[];
    /** Allowed chat_say item kinds for this channel (defaults to ["text"]). */
    supportedItemKinds?: readonly ("text" | "file" | "card" | "sticker" | "voice")[];
}
export interface CasualDriverOpenThreadInputV2 {
    threadId: string;
    agentId?: string;
    audience: CasualDriverAudienceV2;
    /** Channel identifier, e.g. "qq:c2c" / "qq:group". */
    channel: string;
    /** Optional display title for logs and state queries. */
    title?: string;
    recipe?: CasualDriverContextRecipeV2;
}
export interface CasualDriverInboundMessageV2 {
    messageId: string;
    senderId: string;
    senderName?: string;
    text: string;
    timestampMs?: number;
    /** "context-only" records into the thread log without triggering a reply turn. */
    mode?: CasualDriverIngestModeV2;
    /** Shorthand for mode: "context-only". */
    contextOnly?: boolean;
    /** Whether the agent was explicitly mentioned/addressed. */
    mentioned?: boolean;
    /** Optional inbound attachments (max 8 per message). */
    attachments?: readonly CasualDriverInboundAttachmentV2[];
}
export interface CasualDriverIngestResultV2 {
    accepted: boolean;
    threadId: string;
    turnId?: string;
    skipped?: boolean;
    skipReason?: "context_only" | "coalesced" | "muted" | "rate_limited";
}
export interface CasualDriverThreadStateV2 {
    threadId: string;
    agentId: string;
    audience: CasualDriverAudienceV2;
    channel: string;
    title?: string | null;
    activeSegmentId: string | null;
    pendingCount: number;
    running: boolean;
    updatedAtMs: number;
}
export type CasualDriverEventV2 = {
    type: "turn_started";
    threadId: string;
    turnId: string;
    segmentId: string;
    timestampMs: number;
} | {
    type: "bubble";
    threadId: string;
    turnId: string;
    index: number;
    totalHint?: number;
    text: string;
    item: CasualDriverOutboundItemV2;
    delayMs: number;
    timestampMs: number;
} | {
    type: "reaction";
    threadId: string;
    turnId: string;
    targetMessageId: string | null;
    emoji: string | null;
    timestampMs: number;
} | {
    type: "turn_silent";
    threadId: string;
    turnId: string;
    reason: "silent" | "no_reply";
    timestampMs: number;
} | {
    type: "turn_skipped";
    threadId: string;
    turnId: string;
    reason: "silent" | "no_reply" | "aborted";
    timestampMs: number;
} | {
    type: "turn_done";
    threadId: string;
    turnId: string;
    bubbleCount: number;
    timestampMs: number;
} | {
    type: "error";
    threadId: string;
    turnId?: string;
    code: "PERMISSION_REVOKED" | "RATE_LIMITED" | "INTERNAL" | "ABORTED";
    message: string;
    timestampMs: number;
} | {
    type: "revoked";
    threadId?: string;
    capability: string;
    timestampMs: number;
};
export type CasualDriverDeliveryItemKindV2 = "text" | "file" | "image" | "card" | "markdown";
export interface CasualDriverDeliveryTargetRegistrationV2 {
    /** Target identifier unique within this App (`/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/`). Canonical target is `app:<appId>:<id>`. */
    id: string;
    /** Human-readable display label (1–80 chars, single-line). */
    label: string;
    /** Optional short description for target selection (max 200 chars). */
    description?: string;
    /** Optional Agent ID scoping; omit to expose the target to all Agents. */
    agentId?: string;
    /** Item kinds accepted by this target's handler (defaults to ["text"]). */
    supportedItemKinds?: readonly CasualDriverDeliveryItemKindV2[];
    /** Optional casual-driver threadId echoed back in delivery requests for App-side correlation. */
    threadId?: string;
}
export type CasualDriverDeliveryRequestItemV2 = {
    kind: "text";
    text: string;
} | {
    kind: "file" | "image";
    fileKind: CasualDriverFileKindV2;
    name: string;
    mime: string;
    /** Temporary staged copy inside `{HANA_HOME}/app-data/{appId}/casual-driver/outbound/...`. Read/upload before the handler resolves; deleted in host finally. */
    filePath: string;
    sizeBytes: number;
} | {
    kind: "card";
    cardId: string;
    title?: string;
    filePath?: string;
    sizeBytes?: number;
};
export interface CasualDriverDeliverySourceV2 {
    surface: "voice_call" | "bridge" | "session" | "system" | "app";
    callId?: string;
    sessionId?: string;
    appId?: string;
}
export interface CasualDriverDeliveryRequestV2 {
    deliveryId: string;
    targetId: string;
    canonicalTarget: string;
    agentId: string;
    title?: string;
    threadId?: string;
    items: readonly CasualDriverDeliveryRequestItemV2[];
    source: CasualDriverDeliverySourceV2;
    timestampMs: number;
}
export interface CasualDriverDeliveryHandlerResultV2 {
    ok?: boolean;
    externalMessageId?: string;
    error?: string;
}
export type CasualDriverDeliveryHandlerV2 = (request: CasualDriverDeliveryRequestV2) => Promise<CasualDriverDeliveryHandlerResultV2 | void> | CasualDriverDeliveryHandlerResultV2 | void;
export interface CasualDriverDeliveryTargetInfoV2 {
    target: string;
    kind: "casual" | "desktop_notification" | "bridge" | "app";
    label: string;
    description?: string;
    available: boolean;
    supportedItemKinds: readonly CasualDriverDeliveryItemKindV2[];
    platform?: string;
    appId?: string;
    targetId?: string;
    agentId?: string;
    requiresReplyContext?: boolean;
    reason?: string;
}
export type CasualDriverOutboundSendItemV2 = {
    type: "text";
    text: string;
} | {
    type: "file" | "image";
    /** Absolute path to a regular file inside this App's own `dataDir` (`{HANA_HOME}/app-data/{appId}`). */
    path?: string;
    /** Base64-encoded bytes (under the 1 MiB IPC frame cap; prefer `path` for larger files). */
    dataBase64?: string;
    /** Public http or https URL (fetched via the host's outbound address guard). */
    url?: string;
    name?: string;
    mime?: string;
};
export interface CasualDriverDeliverInputV2 {
    /** Target: "casual", "desktop_notification", a built-in Bridge platform, or "app:<appId>:<targetId>". */
    target: string;
    items: readonly CasualDriverOutboundSendItemV2[];
    title?: string;
    agentId?: string;
}
export interface CasualDriverDeliverResultV2 {
    ok: boolean;
    target: string;
    sentCount: number;
    externalMessageId?: string;
    entryIds?: readonly string[];
    error?: string;
    errorCode?: string;
}
export declare function isValidDeliveryTargetId(id: string): boolean;
export declare function formatAppDeliveryTarget(appId: string, targetId: string): string;
export declare function parseAppDeliveryTarget(target: string): {
    appId: string;
    targetId: string;
    canonicalTarget: string;
} | null;
export interface AppCasualDriverV2 {
    openThread(input: CasualDriverOpenThreadInputV2): Promise<CasualDriverThreadStateV2>;
    ingest(threadId: string, message: CasualDriverInboundMessageV2): Promise<CasualDriverIngestResultV2>;
    subscribe(threadId: string | "*", listener: (event: CasualDriverEventV2) => void): Promise<() => void>;
    closeThread(threadId: string): Promise<void>;
    getThreadState(threadId: string): Promise<CasualDriverThreadStateV2 | null>;
    listThreads(): Promise<readonly CasualDriverThreadStateV2[]>;
    registerDeliveryTarget(target: CasualDriverDeliveryTargetRegistrationV2, handler: CasualDriverDeliveryHandlerV2): Promise<() => void>;
    listDeliveryTargets(agentId?: string): Promise<readonly CasualDriverDeliveryTargetInfoV2[]>;
    deliver(input: CasualDriverDeliverInputV2): Promise<CasualDriverDeliverResultV2>;
}
//# sourceMappingURL=casual-driver.d.ts.map