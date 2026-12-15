import { randomUUID } from "node:crypto";
import { isAppRpcBulkCleanupDetails, restoreAppRpcErrorMetadata, } from "./rpc-error.js";
const MAX_PENDING = 128;
const MAX_MESSAGE_BYTES = 32 * 1024 * 1024;
const MAX_CASUAL_DRIVER_PAYLOAD_BYTES = 1_048_576;
const HTTP_READ = "http.body.read";
const HTTP_CANCEL = "http.body.cancel";
const CASUAL_DRIVER_SUBSCRIBE = "app.casualDriver.subscribe";
const CASUAL_DRIVER_UNSUBSCRIBE = "app.casualDriver.unsubscribe";
const CALLBACK_CASUAL_DRIVER_EVENT = "callback.casualDriver.event";
const CASUAL_DRIVER_REGISTER_DELIVERY = "app.casualDriver.registerDeliveryTarget";
const CASUAL_DRIVER_UNREGISTER_DELIVERY = "app.casualDriver.unregisterDeliveryTarget";
const CALLBACK_CASUAL_DRIVER_DELIVER = "callback.casualDriver.deliver";
const DEFAULT_CALL_TIMEOUT_MS = 30_000;
const STREAM_READ_TIMEOUT_MS = 24 * 60 * 60 * 1000;
function isRecord(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
function checkedJsonBytes(value) {
    let text;
    try {
        text = JSON.stringify(value);
    }
    catch {
        throw Object.assign(new Error("Managed runtime IPC message is not JSON serializable"), { code: "APP_RUNTIME_IPC_INVALID" });
    }
    if (Buffer.byteLength(text) > MAX_MESSAGE_BYTES) {
        throw Object.assign(new Error("Managed runtime IPC message exceeds the 32 MiB limit"), { code: "APP_RUNTIME_IPC_TOO_LARGE" });
    }
}
function checkedCasualArg(value, label) {
    let encoded;
    try {
        encoded = JSON.stringify(value);
    }
    catch {
        throw Object.assign(new Error(`${label} must be JSON-safe.`), { code: "APP_RUNTIME_IPC_INVALID" });
    }
    if (encoded === undefined) {
        throw Object.assign(new Error(`${label} must be JSON-safe.`), { code: "APP_RUNTIME_IPC_INVALID" });
    }
    if (Buffer.byteLength(encoded) > MAX_CASUAL_DRIVER_PAYLOAD_BYTES) {
        throw Object.assign(new Error(`${label} must be JSON-safe and at most 1 MiB.`), { code: "APP_RUNTIME_IPC_TOO_LARGE" });
    }
    return value;
}
function restoreError(error) {
    const result = new Error(typeof error.message === "string" ? error.message : "Managed runtime host call failed");
    if (typeof error.data?.name === "string")
        result.name = error.data.name;
    if (typeof error.data?.code === "string")
        result.code = error.data.code;
    if (typeof error.data?.appId === "string")
        result.appId = error.data.appId;
    restoreAppRpcErrorMetadata(result, error.data);
    if (error.data?.code === "APP_MEDIA_BULK_CLEANUP_PARTIAL" && isAppRpcBulkCleanupDetails(error.data.details)) {
        result.details = {
            removedTaskIds: [...error.data.details.removedTaskIds],
            failedTaskId: error.data.details.failedTaskId,
        };
    }
    return result;
}
function isWireResponse(value) {
    return isRecord(value)
        && typeof value.status === "number"
        && Array.isArray(value.headers)
        && (typeof value.bodyBase64 === "string" || typeof value.bodyStreamId === "string");
}
class RuntimeIpcClient {
    nextId = 1;
    callbackSeq = 0;
    clientId = randomUUID();
    pending = new Map();
    activeBodyIds = new Set();
    casualListeners = new Map();
    deliveryHandlers = new Map();
    closed = false;
    onMessageBound = (message) => this.onMessage(message);
    onDisconnectBound = () => this.close("Managed runtime IPC disconnected");
    constructor() {
        if (typeof process.send !== "function") {
            throw Object.assign(new Error("connectAppRuntime() is available only inside a Node managed runtime"), { code: "APP_RUNTIME_IPC_UNAVAILABLE" });
        }
        process.on("message", this.onMessageBound);
        process.once("disconnect", this.onDisconnectBound);
    }
    takePending(id) {
        const pending = this.pending.get(id);
        if (!pending)
            return undefined;
        this.pending.delete(id);
        if (pending.timer)
            clearTimeout(pending.timer);
        pending.signal?.removeEventListener("abort", pending.abort);
        return pending;
    }
    call(method, params, timeoutMs = DEFAULT_CALL_TIMEOUT_MS, signal) {
        if (this.closed)
            return Promise.reject(new Error("Managed runtime IPC is closed"));
        if (this.pending.size >= MAX_PENDING) {
            return Promise.reject(Object.assign(new Error("Managed runtime IPC concurrency limit reached"), { code: "APP_RUNTIME_IPC_BUSY" }));
        }
        const id = `${this.clientId}:${this.nextId++}`;
        const packet = { jsonrpc: "2.0", id, method, params };
        try {
            checkedJsonBytes(packet);
        }
        catch (error) {
            return Promise.reject(error);
        }
        return new Promise((resolve, reject) => {
            let timer = null;
            if (timeoutMs !== null) {
                timer = setTimeout(() => {
                    const pending = this.takePending(id);
                    if (!pending)
                        return;
                    pending.reject(Object.assign(new Error(`Managed runtime IPC ${method} timed out after ${timeoutMs}ms`), { code: "APP_RUNTIME_IPC_TIMEOUT" }));
                }, timeoutMs);
                timer.unref?.();
            }
            const abort = () => {
                const pending = this.takePending(id);
                if (pending)
                    pending.reject(Object.assign(new Error(`Managed runtime IPC ${method} was cancelled`), { code: "APP_RUNTIME_IPC_CANCELLED" }));
            };
            this.pending.set(id, { resolve, reject, timer, signal, abort });
            if (signal?.aborted) {
                abort();
                return;
            }
            signal?.addEventListener("abort", abort, { once: true });
            try {
                process.send?.(packet);
            }
            catch (error) {
                this.takePending(id)?.reject(error);
            }
        });
    }
    registerBody(id) { this.activeBodyIds.add(id); }
    releaseBody(id, notifyHost) {
        if (!this.activeBodyIds.delete(id) || !notifyHost || this.closed)
            return;
        this.notify(HTTP_CANCEL, { id });
    }
    async subscribeCasualDriver(threadId, listener) {
        if (this.closed) {
            throw new Error("casualDriver.subscribe cannot complete after managed runtime IPC closed");
        }
        if (typeof listener !== "function") {
            throw new Error("casualDriver.subscribe listener must be a function");
        }
        if (typeof threadId !== "string" || !threadId) {
            throw new Error("threadId is required");
        }
        const handleId = `casual-driver:${this.clientId}:${++this.callbackSeq}`;
        this.casualListeners.set(handleId, listener);
        try {
            await this.call(CASUAL_DRIVER_SUBSCRIBE, { handleId, threadId });
        }
        catch (error) {
            this.casualListeners.delete(handleId);
            throw error;
        }
        if (this.closed || this.casualListeners.get(handleId) !== listener) {
            this.casualListeners.delete(handleId);
            this.notify(CASUAL_DRIVER_UNSUBSCRIBE, { handleId });
            throw new Error("casualDriver.subscribe ended before host acknowledgement");
        }
        return () => {
            if (!this.casualListeners.delete(handleId))
                return;
            if (!this.closed) {
                this.notify(CASUAL_DRIVER_UNSUBSCRIBE, { handleId });
            }
        };
    }
    async registerDeliveryTarget(target, handler) {
        if (this.closed) {
            throw new Error("casualDriver.registerDeliveryTarget cannot complete after managed runtime IPC closed");
        }
        if (typeof handler !== "function") {
            throw new Error("casualDriver.registerDeliveryTarget handler must be a function");
        }
        const safeTarget = checkedCasualArg(target, "casualDriver.registerDeliveryTarget arg[0]");
        const handleId = `casual-delivery:${this.clientId}:${++this.callbackSeq}`;
        this.deliveryHandlers.set(handleId, handler);
        try {
            await this.call(CASUAL_DRIVER_REGISTER_DELIVERY, { handleId, target: safeTarget });
        }
        catch (error) {
            this.deliveryHandlers.delete(handleId);
            throw error;
        }
        if (this.closed || this.deliveryHandlers.get(handleId) !== handler) {
            this.deliveryHandlers.delete(handleId);
            this.notify(CASUAL_DRIVER_UNREGISTER_DELIVERY, { handleId });
            throw new Error("casualDriver.registerDeliveryTarget ended before host acknowledgement");
        }
        return () => {
            if (!this.deliveryHandlers.delete(handleId))
                return;
            if (!this.closed) {
                this.notify(CASUAL_DRIVER_UNREGISTER_DELIVERY, { handleId });
            }
        };
    }
    close(reason = "Managed runtime IPC closed") {
        if (this.closed)
            return;
        // Send cancellation notifications while the fd is still usable; these do
        // not create pending replies and therefore cannot hold shutdown open.
        for (const id of [...this.activeBodyIds])
            this.releaseBody(id, true);
        for (const handleId of [...this.casualListeners.keys()]) {
            this.casualListeners.delete(handleId);
            this.notify(CASUAL_DRIVER_UNSUBSCRIBE, { handleId });
        }
        for (const handleId of [...this.deliveryHandlers.keys()]) {
            this.deliveryHandlers.delete(handleId);
            this.notify(CASUAL_DRIVER_UNREGISTER_DELIVERY, { handleId });
        }
        this.closed = true;
        process.off("message", this.onMessageBound);
        process.off("disconnect", this.onDisconnectBound);
        for (const pending of this.pending.values()) {
            if (pending.timer)
                clearTimeout(pending.timer);
            pending.signal?.removeEventListener("abort", pending.abort);
            pending.reject(new Error(reason));
        }
        this.pending.clear();
    }
    reply(id, payload) {
        if (id === undefined || id === null)
            return;
        const packet = { jsonrpc: "2.0", id, ...payload };
        try {
            checkedJsonBytes(packet);
            process.send?.(packet);
        }
        catch {
            // Best-effort reply; transport shutdown will reject any pending host call.
        }
    }
    onMessage(raw) {
        if (this.closed || !isRecord(raw) || raw.jsonrpc !== "2.0")
            return;
        try {
            checkedJsonBytes(raw);
        }
        catch {
            this.close("Managed runtime IPC received an invalid message");
            return;
        }
        if (typeof raw.method === "string") {
            if (raw.method === CALLBACK_CASUAL_DRIVER_DELIVER) {
                const params = isRecord(raw.params) ? raw.params : null;
                const handleId = typeof params?.handleId === "string" ? params.handleId : "";
                if (!handleId.startsWith(`casual-delivery:${this.clientId}:`))
                    return;
                if (!isRecord(params?.request) || typeof params.request.deliveryId !== "string") {
                    this.reply(raw.id, { error: { code: -32602, message: "casualDriver delivery request payload is invalid" } });
                    return;
                }
                const handler = this.deliveryHandlers.get(handleId);
                if (!handler) {
                    this.reply(raw.id, { result: { ok: false, error: "Delivery handler is no longer registered" } });
                    return;
                }
                void Promise.resolve()
                    .then(() => handler(params.request))
                    .then((res) => {
                    const payload = res === undefined ? { ok: true } : checkedCasualArg(res, "casualDriver delivery result");
                    this.reply(raw.id, { result: payload });
                }, (error) => {
                    this.reply(raw.id, {
                        error: {
                            code: -32603,
                            message: error instanceof Error ? error.message : String(error),
                        },
                    });
                });
                return;
            }
            if (raw.method !== CALLBACK_CASUAL_DRIVER_EVENT)
                return;
            const params = isRecord(raw.params) ? raw.params : null;
            const handleId = typeof params?.handleId === "string" ? params.handleId : "";
            if (!handleId.startsWith(`casual-driver:${this.clientId}:`))
                return;
            if (!isRecord(params?.event) || typeof params.event.type !== "string") {
                this.reply(raw.id, { error: { code: -32602, message: "casualDriver event payload is invalid" } });
                return;
            }
            const listener = this.casualListeners.get(handleId);
            if (listener) {
                try {
                    listener(params.event);
                }
                catch (error) {
                    this.reply(raw.id, {
                        error: {
                            code: -32603,
                            message: error instanceof Error ? error.message : String(error),
                        },
                    });
                    return;
                }
            }
            this.reply(raw.id, { result: null });
            return;
        }
        if (typeof raw.id !== "string")
            return;
        const pending = this.takePending(raw.id);
        if (!pending)
            return;
        if (isRecord(raw.error)) {
            pending.reject(restoreError(raw.error));
            return;
        }
        pending.resolve(raw.result);
    }
    notify(method, params) {
        const packet = { jsonrpc: "2.0", method, params };
        try {
            checkedJsonBytes(packet);
            process.send?.(packet);
        }
        catch {
            // Shutdown must not leave a local exception after best-effort cleanup.
        }
    }
}
function responseFromWire(client, wire) {
    if (!wire.bodyStreamId) {
        return new Response(wire.bodyBase64 ? Buffer.from(wire.bodyBase64, "base64") : null, {
            status: wire.status,
            statusText: wire.statusText,
            headers: [...wire.headers],
        });
    }
    let ended = false;
    let readAbort = null;
    const streamId = wire.bodyStreamId;
    client.registerBody(streamId);
    const body = new ReadableStream({
        async pull(controller) {
            if (ended)
                return;
            try {
                readAbort = new AbortController();
                const next = await client.call(HTTP_READ, { id: streamId }, STREAM_READ_TIMEOUT_MS, readAbort.signal);
                readAbort = null;
                if (next.done === true) {
                    ended = true;
                    client.releaseBody(streamId, false);
                    controller.close();
                    return;
                }
                if (typeof next.bytes !== "string")
                    throw new Error("Invalid managed runtime HTTP stream chunk");
                const bytes = Buffer.from(next.bytes, "base64");
                if (bytes.byteLength > 64 * 1024)
                    throw new Error("Managed runtime HTTP stream chunk exceeds 64 KiB");
                controller.enqueue(bytes);
            }
            catch (error) {
                readAbort = null;
                ended = true;
                client.releaseBody(streamId, true);
                controller.error(error);
            }
        },
        async cancel() {
            if (ended)
                return;
            ended = true;
            readAbort?.abort();
            client.releaseBody(streamId, true);
        },
    }, { highWaterMark: 0 });
    return new Response(body, { status: wire.status, statusText: wire.statusText, headers: [...wire.headers] });
}
/** Connect to the parent-owned IPC channel from inside `runtime: "node"` only. */
export function connectAppRuntime() {
    const client = new RuntimeIpcClient();
    const withOptionalTail = (args, value) => value === undefined ? args : [...args, value];
    const call = (domain, method, args) => client.call("app.domain.call", { domain, method, args }, (domain === "tasks" && method === "retry") || (domain === "models" && method === "utility") ? null : undefined);
    const response = async (domain, method, args) => {
        const result = await call(domain, method, args);
        if (!isWireResponse(result))
            throw new Error(`Managed runtime ${domain}.${method} did not return an HTTP response`);
        return responseFromWire(client, result);
    };
    return {
        tasks: {
            create: (input) => call("tasks", "create", [input]),
            get: (taskId, options) => call("tasks", "get", withOptionalTail([taskId], options)),
            list: (options) => call("tasks", "list", withOptionalTail([], options)),
            update: (taskId, patch, options) => call("tasks", "update", withOptionalTail([taskId, patch], options)),
            complete: (taskId, result, options) => call("tasks", "complete", withOptionalTail([taskId, result], options)),
            fail: (taskId, error, options) => call("tasks", "fail", withOptionalTail([taskId, error], options)),
            cancel: (taskId, reason = "canceled", options) => call("tasks", "cancel", withOptionalTail([taskId, reason], options)),
            requestApproval: (input) => call("tasks", "requestApproval", [input]),
            respondApproval: (input) => call("tasks", "respondApproval", [input]),
            watch: (taskId, options) => response("tasks", "watch", withOptionalTail([taskId], options)),
            schedule: (input) => call("tasks", "schedule", [input]),
            getSchedule: (id, options) => call("tasks", "getSchedule", withOptionalTail([id], options)),
            listSchedules: (options) => call("tasks", "listSchedules", withOptionalTail([], options)),
            updateSchedule: (id, patch, options) => call("tasks", "updateSchedule", withOptionalTail([id, patch], options)),
            pauseSchedule: (id, options) => call("tasks", "pauseSchedule", withOptionalTail([id], options)),
            resumeSchedule: (id, options) => call("tasks", "resumeSchedule", withOptionalTail([id], options)),
            unschedule: (id, options) => call("tasks", "unschedule", withOptionalTail([id], options)),
            retry: (id, options) => call("tasks", "retry", withOptionalTail([id], options)),
            abort: (id, reason = "aborted", options) => call("tasks", "abort", withOptionalTail([id, reason], options)),
            recycle: (id, options) => call("tasks", "recycle", withOptionalTail([id], options)),
            getDelivery: (id, options) => call("tasks", "getDelivery", withOptionalTail([id], options)),
        },
        models: {
            list: () => call("models", "list", []),
            stream: (input) => response("models", "stream", [input]),
            utility: (input) => call("models", "utility", [input]),
            cancel: (requestId) => call("models", "cancel", [requestId]),
        },
        media: {
            listTasks: (options) => call("media", "listTasks", withOptionalTail([], options)),
            getTask: (taskId, options) => call("media", "getTask", withOptionalTail([taskId], options)),
            getTaskResources: (taskId, options) => call("media", "getTaskResources", withOptionalTail([taskId], options)),
            updateTask: (taskId, patch, options) => call("media", "updateTask", withOptionalTail([taskId, patch], options)),
            cancelTask: (taskId, options) => call("media", "cancelTask", withOptionalTail([taskId], options)),
            retryTask: (taskId, options) => call("media", "retryTask", withOptionalTail([taskId], options)),
            removeTask: (taskId, options) => call("media", "removeTask", withOptionalTail([taskId], options)),
            removeUnfavorited: (options) => call("media", "removeUnfavorited", withOptionalTail([], options)),
            listAdapters: () => call("media", "listAdapters", []),
            addModel: (providerId, capability, model) => call("media", "addModel", [providerId, capability, model]),
            updateModel: (providerId, capability, modelId, patch) => call("media", "updateModel", [providerId, capability, modelId, patch]),
            removeModel: (providerId, capability, modelId) => call("media", "removeModel", [providerId, capability, modelId]),
        },
        network: { fetch: (url, init) => response("network", "fetch", [url, init]) },
        casualDriver: {
            openThread: async (input) => call("casualDriver", "openThread", [checkedCasualArg(input, "casualDriver.openThread arg[0]")]),
            ingest: async (threadId, message) => call("casualDriver", "ingest", [
                checkedCasualArg(threadId, "casualDriver.ingest arg[0]"),
                checkedCasualArg(message, "casualDriver.ingest arg[1]"),
            ]),
            subscribe: (threadId, listener) => client.subscribeCasualDriver(threadId, listener),
            closeThread: async (threadId) => {
                await call("casualDriver", "closeThread", [checkedCasualArg(threadId, "casualDriver.closeThread arg[0]")]);
            },
            getThreadState: async (threadId) => call("casualDriver", "getThreadState", [checkedCasualArg(threadId, "casualDriver.getThreadState arg[0]")]),
            listThreads: async () => call("casualDriver", "listThreads", []),
            registerDeliveryTarget: (target, handler) => client.registerDeliveryTarget(target, handler),
            listDeliveryTargets: async (agentId) => call("casualDriver", "listDeliveryTargets", agentId === undefined ? [] : [checkedCasualArg(agentId, "casualDriver.listDeliveryTargets arg[0]")]),
            deliver: async (input) => call("casualDriver", "deliver", [checkedCasualArg(input, "casualDriver.deliver arg[0]")]),
        },
        close: () => client.close(),
    };
}
//# sourceMappingURL=runtime-client.js.map