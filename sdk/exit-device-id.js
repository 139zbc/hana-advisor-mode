/**
 * exit-device-id.ts — generated from shared/exit-device-id.ts
 * by `node scripts/sync-app-sdk.mjs`. Do not edit by hand; edit the source
 * and re-run the sync script instead.
 */
/**
 * The shape of a device id that may be written into a `/remote/<deviceId>` path or recorded in a terminal card's
 * binding. The same rule the node link applies to a device id in a frame (`packages/bridge-client/src/node-link/
 * presence.ts`, `core/node-link-listener.ts`): 1 to 128 visible ASCII characters. Real ids are issued by the
 * account service, so no narrower set is assumed.
 *
 * On top of it, `.` and `..` are refused: `encodeURIComponent` escapes `/ ? # %`, but a path segment of `.` or
 * `..` is left alone and a URL is normalised by dropping or climbing over it, so the request would land on another
 * route of the local server.
 */
const DEVICE_ID_PATTERN = /^[\x21-\x7e]{1,128}$/;
export function isExitDeviceId(value) {
    return typeof value === 'string' && DEVICE_ID_PATTERN.test(value) && value !== '.' && value !== '..';
}
//# sourceMappingURL=exit-device-id.js.map