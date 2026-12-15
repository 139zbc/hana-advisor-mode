/**
 * app-casual-driver-capabilities.ts — generated from shared/app-casual-driver-capabilities.ts
 * by `node scripts/sync-app-sdk.mjs`. Do not edit by hand; edit the source
 * and re-run the sync script instead.
 */
/**
 * Capability words for the v2 App Casual Driver (`ctx.casualDriver`).
 *
 * `app/casual.driver.owner` is a setting-only capability (`APP_SETTING_ONLY_CAPABILITIES`):
 * manifests cannot declare or auto-request it; users must toggle it manually in Security settings.
 */
export declare const APP_CASUAL_DRIVER_USE_CAPABILITY: "app/casual.driver.use";
export declare const APP_CASUAL_DRIVER_OWNER_CAPABILITY: "app/casual.driver.owner";
export declare const APP_CASUAL_DRIVER_MEMORY_READ_CAPABILITY: "app/casual.driver.memory_read";
export declare const APP_CASUAL_DRIVER_MEMORY_WRITE_CAPABILITY: "app/casual.driver.memory_write";
export declare const APP_CASUAL_DRIVER_TOOLS_CAPABILITY: "app/casual.driver.tools";
export declare const APP_CASUAL_DRIVER_DELIVERY_PROVIDE_CAPABILITY: "app/casual.driver.delivery.provide";
export declare const APP_CASUAL_DRIVER_DELIVERY_SEND_CAPABILITY: "app/casual.driver.delivery.send";
export declare const APP_CASUAL_DRIVER_GRANTABLE_CAPABILITY_WORDS: readonly ["app/casual.driver.use", "app/casual.driver.memory_read", "app/casual.driver.memory_write", "app/casual.driver.tools", "app/casual.driver.delivery.provide", "app/casual.driver.delivery.send"];
export declare const APP_CASUAL_DRIVER_ALL_CAPABILITY_WORDS: readonly ["app/casual.driver.use", "app/casual.driver.owner", "app/casual.driver.memory_read", "app/casual.driver.memory_write", "app/casual.driver.tools", "app/casual.driver.delivery.provide", "app/casual.driver.delivery.send"];
export type AppCasualDriverGrantableCapability = (typeof APP_CASUAL_DRIVER_GRANTABLE_CAPABILITY_WORDS)[number];
export type AppCasualDriverCapability = (typeof APP_CASUAL_DRIVER_ALL_CAPABILITY_WORDS)[number];
//# sourceMappingURL=app-casual-driver-capabilities.d.ts.map