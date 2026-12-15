/**
 * annotations.ts — generated from shared/annotations.ts
 * by `node scripts/sync-app-sdk.mjs`. Do not edit by hand; edit the source
 * and re-run the sync script instead.
 */
/**
 * Workspace-backed resources are the first durable annotation target. The
 * explicit mount identity is intentional: callers must never substitute the
 * active cwd, focused card, or a renderer-local file path.
 */
export interface WorkspaceAnnotationResourceRef {
    kind: 'mount';
    mountId: string;
    path: string;
}
/** Canonical Resource identity used when a file has no Workspace mount. */
export interface CanonicalAnnotationResourceRef {
    kind: 'resource';
    resourceId: string;
}
export declare const PERSONAL_ANNOTATION_WORKSPACE_ID: "personal";
//# sourceMappingURL=annotations.d.ts.map