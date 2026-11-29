// @effect-diagnostics globalTimers:off - Promise-based fetch/WebSocket transport adapter runs outside Effect fibers.
// @effect-diagnostics globalDate:off - Relay heartbeat timestamps run outside Effect fibers.
import {
  completeServerHello,
  createClientHello,
  decodeBase64,
  encodeBase64,
  parseE2eeEndpointUrl,
  type E2eeCipherState,
  type E2eeEndpoint,
  type E2eeTunnelFrame,
  type E2eeWireMessage,
} from "@t3tools/shared/e2ee";

type SocketFactory = (url: string, protocols?: string | ReadonlyArray<string>) => WebSocket;

interface PendingHttpRequest {
  readonly resolve: (response: Response) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

const HTTP_TIMEOUT_MS = 30_000;
const HANDSHAKE_TIMEOUT_MS = 15_000;

class E2eeVirtualWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  readonly CONNECTING = 0;
  readonly OPEN = 1;
  readonly CLOSING = 2;
  readonly CLOSED = 3;

  readyState = 0;
  binaryType: "blob" | "arraybuffer" = "arraybuffer";
  bufferedAmount = 0;
  extensions = "";
  protocol = "";
  readonly url: string;

  onopen: ((ev: Event) => unknown) | null = null;
  onmessage: ((ev: MessageEvent) => unknown) | null = null;
  onerror: ((ev: Event) => unknown) | null = null;
  onclose: ((ev: CloseEvent) => unknown) | null = null;

  private readonly listeners = new Map<string, Set<(ev: unknown) => void>>();
  private readonly sendFrame: (frame: E2eeTunnelFrame) => void;
  private readonly streamId: number;
  private readonly onDispose: () => void;

  constructor(
    url: string,
    sendFrame: (frame: E2eeTunnelFrame) => void,
    streamId: number,
    onDispose: () => void,
  ) {
    this.url = url;
    this.sendFrame = sendFrame;
    this.streamId = streamId;
    this.onDispose = onDispose;
  }

  addEventListener(
    type: string,
    listener: ((ev: Event) => void) | { handleEvent(ev: Event): void },
  ): void {
    const fn: (ev: unknown) => void =
      typeof listener === "function"
        ? (ev: unknown) => listener(ev as Event)
        : (ev: unknown) => listener.handleEvent(ev as Event);
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(fn);
  }

  removeEventListener(
    type: string,
    _listener: ((ev: Event) => void) | { handleEvent(ev: Event): void },
  ): void {
    const set = this.listeners.get(type);
    if (!set) return;
  }

  dispatchEvent(_event: Event): boolean {
    return true;
  }

  private emit(type: string, event: unknown): void {
    if (type === "open" && this.onopen) this.onopen(event as Event);
    if (type === "message" && this.onmessage) this.onmessage(event as MessageEvent);
    if (type === "error" && this.onerror) this.onerror(event as Event);
    if (type === "close" && this.onclose) this.onclose(event as CloseEvent);
    const set = this.listeners.get(type);
    if (set) {
      for (const fn of set) fn(event);
    }
  }

  _handleOpened(protocol?: string): void {
    if (this.readyState !== 0) return;
    this.protocol = protocol ?? "";
    this.readyState = 1;
    this.emit("open", { type: "open" });
  }

  _handleMessage(data: string, isBinary: boolean): void {
    if (this.readyState !== 1) return;
    const payload = isBinary ? decodeBase64(data).buffer : data;
    this.emit("message", { type: "message", data: payload });
  }

  _handleClose(code = 1000, reason = ""): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onDispose();
    this.emit("close", { type: "close", code, reason, wasClean: code === 1000 });
  }

  _handleError(error: Error): void {
    this.emit("error", { type: "error", error, message: error.message });
    this._handleClose(1006, error.message);
  }

  send(data: string | ArrayBufferLike | Blob | ArrayBufferView): void {
    if (this.readyState !== 1) {
      throw new Error("E2EE WebSocket is not open.");
    }
    if (typeof data === "string") {
      this.sendFrame({ kind: "ws_msg", streamId: this.streamId, data, isBinary: false });
      return;
    }
    if (ArrayBuffer.isView(data)) {
      const bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
      this.sendFrame({
        kind: "ws_msg",
        streamId: this.streamId,
        data: encodeBase64(bytes),
        isBinary: true,
      });
      return;
    }
    if (data instanceof ArrayBuffer) {
      this.sendFrame({
        kind: "ws_msg",
        streamId: this.streamId,
        data: encodeBase64(new Uint8Array(data)),
        isBinary: true,
      });
      return;
    }
    throw new Error("Unsupported E2EE WebSocket payload type.");
  }

  close(code = 1000, reason = ""): void {
    if (this.readyState === 2 || this.readyState === 3) return;
    this.readyState = 2;
    try {
      this.sendFrame({ kind: "ws_close", streamId: this.streamId, code, reason });
    } catch {}
    this._handleClose(code, reason);
  }
}

const CLIENT_HEARTBEAT_INTERVAL_MS = 25_000;
const CLIENT_HEARTBEAT_STALE_MS = 45_000;

export class E2eeClientTunnel {
  private ws: WebSocket | null = null;
  private cipher: E2eeCipherState | null = null;
  private readyPromise: Promise<void> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private lastActivityAt = 0;
  private nextStreamId = 1;
  private readonly pendingHttp = new Map<number, PendingHttpRequest>();
  private readonly virtualSockets = new Map<number, E2eeVirtualWebSocket>();
  private readonly endpoint: E2eeEndpoint;
  private readonly createSocket: SocketFactory;

  constructor(
    endpoint: E2eeEndpoint,
    createSocket: SocketFactory = (url, protocols) =>
      protocols ? new WebSocket(url, protocols as string | string[]) : new WebSocket(url),
  ) {
    this.endpoint = endpoint;
    this.createSocket = createSocket;
  }

  private reset(error: Error): void {
    this.cipher = null;
    this.readyPromise = null;
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.close();
      } catch {}
      this.ws = null;
    }
    for (const [streamId, pending] of this.pendingHttp) {
      clearTimeout(pending.timer);
      pending.reject(error);
      this.pendingHttp.delete(streamId);
    }
    for (const [streamId, vs] of this.virtualSockets) {
      vs._handleError(error);
      this.virtualSockets.delete(streamId);
    }
  }

  ensureConnected(): Promise<void> {
    if (this.cipher && this.ws && this.ws.readyState === WebSocket.OPEN) {
      return Promise.resolve();
    }
    if (this.readyPromise) {
      return this.readyPromise;
    }

    this.readyPromise = new Promise<void>((resolve, reject) => {
      const ws = this.createSocket(this.endpoint.relayWsUrl);
      this.ws = ws;
      const pendingHandshake = createClientHello({
        tunnelId: this.endpoint.tunnelId,
        hostPublicKey: this.endpoint.hostPublicKey,
      });

      let settled = false;
      const fail = (error: Error) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(error);
        }
        this.reset(error);
      };

      const timer = setTimeout(() => {
        fail(new Error("E2EE relay handshake timed out."));
      }, HANDSHAKE_TIMEOUT_MS);

      ws.addEventListener("open", () => {
        ws.send(JSON.stringify(pendingHandshake.message));
      });

      ws.addEventListener("message", (event) => {
        this.lastActivityAt = Date.now();
        let msg: E2eeWireMessage | { readonly type?: string };
        try {
          msg = JSON.parse(String(event.data)) as E2eeWireMessage | { readonly type?: string };
        } catch {
          fail(new Error("Invalid E2EE wire message from relay."));
          return;
        }
        if (msg.type === "pong") {
          return;
        }

        if (!this.cipher) {
          if (msg.type !== "server_hello") {
            fail(new Error("Expected E2EE server_hello from host."));
            return;
          }
          try {
            this.cipher = completeServerHello({
              pending: pendingHandshake,
              hello: msg as Extract<E2eeWireMessage, { readonly type: "server_hello" }>,
            });
            settled = true;
            clearTimeout(timer);
            this.lastActivityAt = Date.now();
            this.heartbeatTimer = setInterval(() => {
              if (!this.ws || this.ws !== ws || ws.readyState !== WebSocket.OPEN) {
                return;
              }
              if (Date.now() - this.lastActivityAt > CLIENT_HEARTBEAT_STALE_MS) {
                fail(new Error("E2EE relay heartbeat timed out."));
                return;
              }
              try {
                ws.send('{"type":"ping"}');
              } catch {
                fail(new Error("Failed to send E2EE relay heartbeat."));
              }
            }, CLIENT_HEARTBEAT_INTERVAL_MS);
            resolve();
          } catch (error) {
            fail(error instanceof Error ? error : new Error(String(error)));
          }
          return;
        }

        if (msg.type !== "cipher") {
          fail(new Error("Unexpected unencrypted frame after E2EE handshake."));
          return;
        }

        let frame: E2eeTunnelFrame;
        try {
          frame = this.cipher.decryptFrame(
            msg as Extract<E2eeWireMessage, { readonly type: "cipher" }>,
          );
        } catch (error) {
          fail(error instanceof Error ? error : new Error(String(error)));
          return;
        }

        this.dispatchFrame(frame);
      });

      ws.addEventListener("error", () => {
        fail(new Error("E2EE relay WebSocket error."));
      });

      ws.addEventListener("close", () => {
        fail(new Error("E2EE relay WebSocket closed."));
      });
    });

    return this.readyPromise;
  }

  private sendEncrypted(frame: E2eeTunnelFrame): void {
    if (!this.cipher || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error("E2EE tunnel is not connected.");
    }
    const wire = this.cipher.encryptFrame(frame);
    this.ws.send(JSON.stringify(wire));
  }

  private dispatchFrame(frame: E2eeTunnelFrame): void {
    switch (frame.kind) {
      case "http_res": {
        const pending = this.pendingHttp.get(frame.streamId);
        if (!pending) return;
        this.pendingHttp.delete(frame.streamId);
        clearTimeout(pending.timer);
        const headers = new Headers();
        for (const [k, v] of frame.headers) {
          headers.append(k, v);
        }
        const body = frame.bodyBase64 ? decodeBase64(frame.bodyBase64) : null;
        pending.resolve(
          new Response(body === null ? null : (body.slice().buffer as ArrayBuffer), {
            status: frame.status,
            headers,
          }),
        );
        return;
      }
      case "ws_opened": {
        this.virtualSockets.get(frame.streamId)?._handleOpened(frame.protocol);
        return;
      }
      case "ws_msg": {
        this.virtualSockets.get(frame.streamId)?._handleMessage(frame.data, frame.isBinary);
        return;
      }
      case "ws_close": {
        this.virtualSockets.get(frame.streamId)?._handleClose(frame.code, frame.reason);
        return;
      }
      case "ping": {
        this.sendEncrypted({ kind: "pong", ts: frame.ts });
        return;
      }
      default:
        return;
    }
  }

  async fetch(innerPath: string, init?: RequestInit): Promise<Response> {
    await this.ensureConnected();
    const streamId = this.nextStreamId++;
    const method = (init?.method ?? "GET").toUpperCase();
    const headers: Array<readonly [string, string]> = [];
    if (init?.headers) {
      const normalized = new Headers(init.headers);
      normalized.forEach((value, key) => {
        headers.push([key, value]);
      });
    }

    let bodyBase64: string | undefined;
    if (init?.body !== undefined && init.body !== null) {
      if (typeof init.body === "string") {
        bodyBase64 = encodeBase64(new TextEncoder().encode(init.body));
      } else if (init.body instanceof ArrayBuffer) {
        bodyBase64 = encodeBase64(new Uint8Array(init.body));
      } else if (ArrayBuffer.isView(init.body)) {
        bodyBase64 = encodeBase64(
          new Uint8Array(init.body.buffer, init.body.byteOffset, init.body.byteLength),
        );
      } else if (typeof Blob !== "undefined" && init.body instanceof Blob) {
        bodyBase64 = encodeBase64(new Uint8Array(await init.body.arrayBuffer()));
      }
    }

    return await new Promise<Response>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingHttp.delete(streamId);
        reject(new Error(`E2EE HTTP request timed out: ${method} ${innerPath}`));
      }, HTTP_TIMEOUT_MS);

      this.pendingHttp.set(streamId, { resolve, reject, timer });
      try {
        this.sendEncrypted({
          kind: "http_req",
          streamId,
          method,
          path: innerPath,
          headers,
          ...(bodyBase64 !== undefined ? { bodyBase64 } : {}),
        });
      } catch (error) {
        clearTimeout(timer);
        this.pendingHttp.delete(streamId);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  openWebSocket(
    fullUrl: string,
    innerPath: string,
    protocols?: string | ReadonlyArray<string>,
  ): WebSocket {
    const streamId = this.nextStreamId++;
    const vs = new E2eeVirtualWebSocket(
      fullUrl,
      (frame) => this.sendEncrypted(frame),
      streamId,
      () => {
        this.virtualSockets.delete(streamId);
      },
    );
    this.virtualSockets.set(streamId, vs);

    const protocolList =
      typeof protocols === "string"
        ? [protocols]
        : Array.isArray(protocols)
          ? [...protocols]
          : undefined;

    void this.ensureConnected().then(
      () => {
        if (!this.virtualSockets.has(streamId)) return;
        this.sendEncrypted({
          kind: "ws_open",
          streamId,
          path: innerPath,
          ...(protocolList && protocolList.length > 0 ? { protocols: protocolList } : {}),
        });
      },
      (error) => {
        vs._handleError(error instanceof Error ? error : new Error(String(error)));
      },
    );

    return vs as unknown as WebSocket;
  }

  close(): void {
    this.reset(new Error("E2EE tunnel closed by client."));
  }
}

const tunnelPool = new Map<string, E2eeClientTunnel>();

export function getOrCreateE2eeTunnel(
  endpoint: E2eeEndpoint,
  createSocket?: SocketFactory,
): E2eeClientTunnel {
  const key = `${endpoint.relayWsUrl}|${endpoint.hostPublicKeyBase64Url}`;
  let tunnel = tunnelPool.get(key);
  if (!tunnel) {
    tunnel = new E2eeClientTunnel(endpoint, createSocket);
    tunnelPool.set(key, tunnel);
  }
  return tunnel;
}

export function clearE2eeTunnelPool(): void {
  for (const tunnel of tunnelPool.values()) {
    tunnel.close();
  }
  tunnelPool.clear();
}

export function wrapE2eeFetch(
  fallbackFetch: typeof globalThis.fetch,
  createSocket?: SocketFactory,
): typeof globalThis.fetch {
  return (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const rawUrl =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const endpoint = parseE2eeEndpointUrl(rawUrl);
    if (!endpoint) {
      return fallbackFetch(input, init);
    }

    let mergedInit = init;
    if (typeof Request !== "undefined" && input instanceof Request) {
      const headers = new Headers(input.headers);
      if (init?.headers) {
        new Headers(init.headers).forEach((v, k) => headers.set(k, v));
      }
      const body =
        init?.body !== undefined
          ? init.body
          : input.method !== "GET" && input.method !== "HEAD"
            ? await input.clone().arrayBuffer()
            : undefined;
      mergedInit = {
        method: init?.method ?? input.method,
        headers,
        ...(body !== undefined ? { body } : {}),
      };
    }

    const tunnel = getOrCreateE2eeTunnel(endpoint, createSocket);
    return tunnel.fetch(endpoint.innerPath, mergedInit);
  }) as typeof globalThis.fetch;
}

export function createE2eeWebSocket(
  url: string,
  protocols?: string | ReadonlyArray<string>,
  createSocket?: SocketFactory,
): WebSocket | null {
  const endpoint = parseE2eeEndpointUrl(url);
  if (!endpoint) return null;
  const tunnel = getOrCreateE2eeTunnel(endpoint, createSocket);
  return tunnel.openWebSocket(url, endpoint.innerPath, protocols);
}
