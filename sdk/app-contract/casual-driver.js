const DELIVERY_TARGET_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const APP_DELIVERY_APP_ID_RE = /^[^:\s/\\]{1,128}$/;
export function isValidDeliveryTargetId(id) {
    return typeof id === "string" && DELIVERY_TARGET_ID_RE.test(id);
}
function isValidAppDeliveryAppId(appId) {
    return typeof appId === "string" && appId !== "." && appId !== ".." && APP_DELIVERY_APP_ID_RE.test(appId);
}
export function formatAppDeliveryTarget(appId, targetId) {
    if (!isValidAppDeliveryAppId(appId)) {
        throw new Error(`Invalid appId for delivery target: ${String(appId)}`);
    }
    if (!isValidDeliveryTargetId(targetId)) {
        throw new Error(`Invalid delivery target id: ${String(targetId)}`);
    }
    return `app:${appId}:${targetId}`;
}
export function parseAppDeliveryTarget(target) {
    if (typeof target !== "string" || !target.startsWith("app:"))
        return null;
    const rest = target.slice(4);
    const sep = rest.indexOf(":");
    if (sep <= 0 || sep !== rest.lastIndexOf(":"))
        return null;
    const appId = rest.slice(0, sep);
    const targetId = rest.slice(sep + 1);
    if (!isValidAppDeliveryAppId(appId) || !isValidDeliveryTargetId(targetId))
        return null;
    return { appId, targetId, canonicalTarget: `app:${appId}:${targetId}` };
}
//# sourceMappingURL=casual-driver.js.map