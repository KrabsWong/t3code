import {
  getE2eeTunnelKey,
  getOrCreateE2eeTunnel,
  type E2eeClientTunnel,
} from "@t3tools/client-runtime/e2ee";
import {
  concatBytes,
  decodeBase64,
  isE2eeEndpointUrl,
  parseE2eeEndpointUrl,
  type E2eeEndpoint,
} from "@t3tools/shared/e2ee";
import { useSyncExternalStore } from "react";

interface NativeSubscription {
  remove(): void;
}

interface T3E2eeLoopbackProxyNative {
  ensureProxy(tunnelKey: string): Promise<number>;
  sendHttpHead(
    requestId: string,
    status: number,
    headers: ReadonlyArray<ReadonlyArray<string>>,
    isBodyless: boolean,
  ): void;
  sendHttpChunk(requestId: string, data: Uint8Array): void;
  finishHttp(requestId: string, error: string | null): void;
  wsOpened(streamId: string, protocolName: string | null): void;
  wsSendText(streamId: string, text: string): void;
  wsSendBinary(streamId: string, data: Uint8Array): void;
  wsClose(streamId: string, code: number, reason: string): void;
  addListener(eventName: string, listener: (event: never) => void): NativeSubscription;
}

interface HttpRequestEvent {
  readonly requestId: string;
  readonly tunnelKey: string;
  readonly method: string;
  readonly path: string;
  readonly headers: ReadonlyArray<ReadonlyArray<string>>;
  readonly bodyBase64?: string;
}

interface HttpRequestStartEvent {
  readonly requestId: string;
  readonly tunnelKey: string;
  readonly method: string;
  readonly path: string;
  readonly headers: ReadonlyArray<ReadonlyArray<string>>;
}

interface HttpRequestChunkEvent {
  readonly requestId: string;
  readonly dataBase64: string;
}

interface HttpRequestEndEvent {
  readonly requestId: string;
}

interface HttpCancelEvent {
  readonly requestId: string;
}

interface WsOpenEvent {
  readonly streamId: string;
  readonly tunnelKey: string;
  readonly path: string;
  readonly protocols: ReadonlyArray<string>;
}

interface WsMessageEvent {
  readonly streamId: string;
  readonly isBinary: boolean;
  readonly data: string;
}

interface WsCloseEvent {
  readonly streamId: string;
  readonly code: number;
  readonly reason: string;
}

interface PendingBufferedRequest {
  readonly tunnelKey: string;
  readonly method: string;
  readonly path: string;
  readonly headers: ReadonlyArray<ReadonlyArray<string>>;
  readonly chunks: Array<Uint8Array>;
}

function getNativeProxy(): T3E2eeLoopbackProxyNative | null {
  return (
    (
      globalThis as {
        readonly expo?: {
          readonly modules?: Record<string, T3E2eeLoopbackProxyNative | undefined>;
        };
      }
    ).expo?.modules?.["T3E2eeLoopbackProxy"] ?? null
  );
}

const tunnelsByKey = new Map<string, E2eeClientTunnel>();
const portsByKey = new Map<string, number>();
const pendingPortsByKey = new Map<string, Promise<number | null>>();
const activeHttpStreams = new Map<string, { readonly cancel: () => void }>();
const pendingRequestBodies = new Map<string, PendingBufferedRequest>();
const activeWebSockets = new Map<string, WebSocket>();
const listeners = new Set<() => void>();

let bridgeInitialized = false;
let proxyVersion = 0;

function notifyProxyListeners() {
  proxyVersion += 1;
  for (const listener of listeners) {
    listener();
  }
}

const HOP_BY_HOP_REQUEST_HEADERS = new Set([
  "host",
  "connection",
  "keep-alive",
  "proxy-connection",
  "transfer-encoding",
  "upgrade",
  "accept-encoding",
]);

function normalizeRequestHeaders(rawHeaders: ReadonlyArray<ReadonlyArray<string>>): Headers {
  const headers = new Headers();
  for (const pair of rawHeaders) {
    if (pair.length < 2) continue;
    const name = pair[0];
    const value = pair[1];
    if (name === undefined || value === undefined) continue;
    if (HOP_BY_HOP_REQUEST_HEADERS.has(name.toLowerCase())) continue;
    headers.append(name, value);
  }
  headers.set("accept-encoding", "identity");
  return headers;
}

function startHttpTunnelStream(input: {
  readonly native: T3E2eeLoopbackProxyNative;
  readonly requestId: string;
  readonly tunnelKey: string;
  readonly method: string;
  readonly path: string;
  readonly headers: ReadonlyArray<ReadonlyArray<string>>;
  readonly body?: Uint8Array;
}) {
  const tunnel = tunnelsByKey.get(input.tunnelKey);
  if (!tunnel) {
    input.native.finishHttp(input.requestId, "E2EE tunnel is unavailable.");
    return;
  }

  let settled = false;
  const stream = tunnel.fetchStream(
    input.path,
    {
      method: input.method,
      headers: normalizeRequestHeaders(input.headers),
      ...(input.body !== undefined && input.body.byteLength > 0
        ? { body: input.body.slice().buffer as ArrayBuffer }
        : {}),
    },
    {
      onStart: (status, resHeaders) => {
        if (settled) return;
        const isBodyless = input.method === "HEAD" || status === 204 || status === 304;
        input.native.sendHttpHead(
          input.requestId,
          status,
          resHeaders.map(([k, v]) => [k, v]),
          isBodyless,
        );
      },
      onChunk: (chunk) => {
        if (settled || chunk.byteLength === 0) return;
        input.native.sendHttpChunk(input.requestId, chunk);
      },
      onEnd: () => {
        if (settled) return;
        settled = true;
        activeHttpStreams.delete(input.requestId);
        input.native.finishHttp(input.requestId, null);
      },
      onError: (error) => {
        if (settled) return;
        settled = true;
        activeHttpStreams.delete(input.requestId);
        input.native.finishHttp(input.requestId, error.message);
      },
    },
  );
  if (!settled) {
    activeHttpStreams.set(input.requestId, stream);
  }
}

function ensureBridgeInitialized(native: T3E2eeLoopbackProxyNative) {
  if (bridgeInitialized) return;
  bridgeInitialized = true;

  native.addListener("e2eeProxyHttpRequest", (event: HttpRequestEvent) => {
    const body = event.bodyBase64 ? decodeBase64(event.bodyBase64) : undefined;
    startHttpTunnelStream({
      native,
      requestId: event.requestId,
      tunnelKey: event.tunnelKey,
      method: event.method,
      path: event.path,
      headers: event.headers,
      ...(body !== undefined ? { body } : {}),
    });
  });

  native.addListener("e2eeProxyHttpRequestStart", (event: HttpRequestStartEvent) => {
    pendingRequestBodies.set(event.requestId, {
      tunnelKey: event.tunnelKey,
      method: event.method,
      path: event.path,
      headers: event.headers,
      chunks: [],
    });
  });

  native.addListener("e2eeProxyHttpRequestChunk", (event: HttpRequestChunkEvent) => {
    const pending = pendingRequestBodies.get(event.requestId);
    if (!pending) return;
    pending.chunks.push(decodeBase64(event.dataBase64));
  });

  native.addListener("e2eeProxyHttpRequestEnd", (event: HttpRequestEndEvent) => {
    const pending = pendingRequestBodies.get(event.requestId);
    if (!pending) return;
    pendingRequestBodies.delete(event.requestId);
    const body = pending.chunks.length > 0 ? concatBytes(...pending.chunks) : undefined;
    startHttpTunnelStream({
      native,
      requestId: event.requestId,
      tunnelKey: pending.tunnelKey,
      method: pending.method,
      path: pending.path,
      headers: pending.headers,
      ...(body !== undefined ? { body } : {}),
    });
  });

  native.addListener("e2eeProxyHttpCancel", (event: HttpCancelEvent) => {
    pendingRequestBodies.delete(event.requestId);
    const stream = activeHttpStreams.get(event.requestId);
    if (stream) {
      activeHttpStreams.delete(event.requestId);
      stream.cancel();
    }
  });

  native.addListener("e2eeProxyWsOpen", (event: WsOpenEvent) => {
    const tunnel = tunnelsByKey.get(event.tunnelKey);
    if (!tunnel) {
      native.wsClose(event.streamId, 1011, "E2EE tunnel is unavailable.");
      return;
    }
    const ws = tunnel.openWebSocket(
      `ws://127.0.0.1${event.path}`,
      event.path,
      event.protocols.length > 0 ? event.protocols : undefined,
    );
    ws.binaryType = "arraybuffer";
    activeWebSockets.set(event.streamId, ws);

    ws.addEventListener("open", () => {
      native.wsOpened(event.streamId, ws.protocol || null);
    });
    ws.addEventListener("message", (messageEvent) => {
      const payload = messageEvent.data;
      if (typeof payload === "string") {
        native.wsSendText(event.streamId, payload);
        return;
      }
      if (payload instanceof ArrayBuffer) {
        native.wsSendBinary(event.streamId, new Uint8Array(payload));
      } else if (ArrayBuffer.isView(payload)) {
        native.wsSendBinary(
          event.streamId,
          new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength),
        );
      }
    });
    ws.addEventListener("close", (closeEvent) => {
      if (activeWebSockets.get(event.streamId) !== ws) return;
      activeWebSockets.delete(event.streamId);
      native.wsClose(event.streamId, closeEvent.code || 1000, closeEvent.reason || "");
    });
    ws.addEventListener("error", () => {
      if (activeWebSockets.get(event.streamId) !== ws) return;
      activeWebSockets.delete(event.streamId);
      native.wsClose(event.streamId, 1011, "E2EE WebSocket error");
    });
  });

  native.addListener("e2eeProxyWsMessage", (event: WsMessageEvent) => {
    const ws = activeWebSockets.get(event.streamId);
    if (!ws || ws.readyState !== 1) return;
    try {
      ws.send(event.isBinary ? decodeBase64(event.data) : event.data);
    } catch {
      // Socket closed while sending.
    }
  });

  native.addListener("e2eeProxyWsClose", (event: WsCloseEvent) => {
    const ws = activeWebSockets.get(event.streamId);
    if (!ws) return;
    activeWebSockets.delete(event.streamId);
    try {
      ws.close(event.code || 1000, event.reason || "");
    } catch {
      // Already closed.
    }
  });

  // Avoid `import("react-native")` (Metro's `metroImportAll` triggers unlinked `PushNotificationIOS`).
  const isReactNativeRuntime =
    typeof (globalThis as { readonly HermesInternal?: unknown }).HermesInternal !== "undefined" ||
    typeof (globalThis as { readonly RN$Bridgeless?: unknown }).RN$Bridgeless !== "undefined" ||
    (typeof navigator !== "undefined" && navigator.product === "ReactNative");
  if (isReactNativeRuntime) {
    try {
      const reactNative = require("react-native") as {
        readonly AppState?: {
          readonly addEventListener?: (type: string, listener: (state: string) => void) => unknown;
        };
      };
      reactNative.AppState?.addEventListener?.("change", (state) => {
        if (state !== "active") return;
        for (const tunnelKey of tunnelsByKey.keys()) {
          void refreshProxyPort(native, tunnelKey);
        }
      });
    } catch {
      // Ignore if AppState is unavailable.
    }
  }
}

function refreshProxyPort(
  native: T3E2eeLoopbackProxyNative,
  tunnelKey: string,
): Promise<number | null> {
  const existing = pendingPortsByKey.get(tunnelKey);
  if (existing) return existing;
  const promise = native
    .ensureProxy(tunnelKey)
    .then((port) => {
      const previous = portsByKey.get(tunnelKey);
      portsByKey.set(tunnelKey, port);
      if (previous !== port) {
        notifyProxyListeners();
      }
      return port;
    })
    .catch(() => null)
    .finally(() => {
      if (pendingPortsByKey.get(tunnelKey) === promise) {
        pendingPortsByKey.delete(tunnelKey);
      }
    });
  pendingPortsByKey.set(tunnelKey, promise);
  return promise;
}

function registerEndpointTunnel(endpoint: E2eeEndpoint): string {
  const tunnelKey = getE2eeTunnelKey(endpoint);
  if (!tunnelsByKey.has(tunnelKey)) {
    tunnelsByKey.set(tunnelKey, getOrCreateE2eeTunnel(endpoint));
  }
  return tunnelKey;
}

function buildLoopbackUrl(port: number, endpoint: E2eeEndpoint, originalUrl: string): string {
  const hashIndex = originalUrl.indexOf("#");
  const hash = hashIndex === -1 ? "" : originalUrl.slice(hashIndex);
  return `http://127.0.0.1:${port}${endpoint.innerPath}${hash}`;
}

export function isE2eeLoopbackProxySupported(): boolean {
  return getNativeProxy() !== null;
}

export function subscribeE2eeLoopbackProxy(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getE2eeLoopbackProxyVersion(): number {
  return proxyVersion;
}

export async function ensureE2eeLoopbackBaseUrl(httpBaseUrl: string): Promise<string> {
  const endpoint = parseE2eeEndpointUrl(httpBaseUrl);
  if (!endpoint) return httpBaseUrl;
  const nativeProxy = getNativeProxy();
  if (nativeProxy === null) return httpBaseUrl;
  ensureBridgeInitialized(nativeProxy);
  const tunnelKey = registerEndpointTunnel(endpoint);
  const cachedPort = portsByKey.get(tunnelKey);
  if (cachedPort !== undefined) {
    return `http://127.0.0.1:${cachedPort}`;
  }
  const port = await refreshProxyPort(nativeProxy, tunnelKey);
  return port === null ? httpBaseUrl : `http://127.0.0.1:${port}`;
}

export function resolveMobileHttpBaseUrlSync(httpBaseUrl: string): string | null {
  const endpoint = parseE2eeEndpointUrl(httpBaseUrl);
  if (!endpoint) return httpBaseUrl;
  const nativeProxy = getNativeProxy();
  if (nativeProxy === null) return httpBaseUrl;
  ensureBridgeInitialized(nativeProxy);
  const tunnelKey = registerEndpointTunnel(endpoint);
  const cachedPort = portsByKey.get(tunnelKey);
  if (cachedPort !== undefined) {
    return `http://127.0.0.1:${cachedPort}`;
  }
  void refreshProxyPort(nativeProxy, tunnelKey);
  return null;
}

export async function ensureE2eeLoopbackUrl(rawUrl: string): Promise<string> {
  const endpoint = parseE2eeEndpointUrl(rawUrl);
  if (!endpoint) return rawUrl;
  const nativeProxy = getNativeProxy();
  if (nativeProxy === null) return rawUrl;
  ensureBridgeInitialized(nativeProxy);
  const tunnelKey = registerEndpointTunnel(endpoint);
  const port = portsByKey.get(tunnelKey) ?? (await refreshProxyPort(nativeProxy, tunnelKey));
  return port === null ? rawUrl : buildLoopbackUrl(port, endpoint, rawUrl);
}

export function rewriteE2eeUrlForMobileSync(rawUrl: string): string | null {
  const endpoint = parseE2eeEndpointUrl(rawUrl);
  if (!endpoint) return rawUrl;
  const nativeProxy = getNativeProxy();
  if (nativeProxy === null) return rawUrl;
  ensureBridgeInitialized(nativeProxy);
  const tunnelKey = registerEndpointTunnel(endpoint);
  const port = portsByKey.get(tunnelKey);
  if (port !== undefined) {
    return buildLoopbackUrl(port, endpoint, rawUrl);
  }
  void refreshProxyPort(nativeProxy, tunnelKey);
  return null;
}

export function useMobileLoopbackHttpBaseUrl(httpBaseUrl: string | null): string | null {
  useSyncExternalStore(
    subscribeE2eeLoopbackProxy,
    getE2eeLoopbackProxyVersion,
    getE2eeLoopbackProxyVersion,
  );
  if (httpBaseUrl === null) return null;
  return resolveMobileHttpBaseUrlSync(httpBaseUrl);
}

export function useMobileLoopbackUrl(rawUrl: string | null): string | null {
  useSyncExternalStore(
    subscribeE2eeLoopbackProxy,
    getE2eeLoopbackProxyVersion,
    getE2eeLoopbackProxyVersion,
  );
  if (rawUrl === null) return null;
  return rewriteE2eeUrlForMobileSync(rawUrl);
}

export function isUnproxiedE2eeUrl(rawUrl: string): boolean {
  return isE2eeEndpointUrl(rawUrl);
}
