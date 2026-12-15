/** Emit onto the local desktop `app_event` channel. Default deny. */
export declare const APP_EVENTS_EMIT_CAPABILITY = "app/events.emit";
export declare const APP_LOOM_PRODUCE_CAPABILITY = "app/loom.produce";
export declare const APP_LOOM_CONTRIBUTE_MEMORY_CAPABILITY = "app/loom.contribute:agent-memory";
export declare const APP_SETTING_ONLY_CAPABILITIES: ReadonlySet<string>;
/** Shared by the permissions route and the settings list. */
export declare function hasAgentMemoryPoint(points: readonly string[] | undefined): boolean;
export declare const APP_GRANTABLE_CAPABILITIES: ReadonlySet<string>;
//# sourceMappingURL=app-grantable-capabilities.d.ts.map