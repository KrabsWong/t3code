// @effect-diagnostics nodeBuiltinImport:off - Standalone E2EE tunnel client using Node FS/WebSocket.
// @effect-diagnostics globalTimers:off - Reconnect backoff timer runs outside Effect fibers.
// @effect-diagnostics globalFetch:off - Loopback HTTP bridge runs outside Effect fibers.
// @effect-diagnostics globalDate:off - Heartbeat timestamps run outside Effect fibers.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import {
  acceptClientHello,
  decodeBase64,
  decodeBase64Url,
  encodeBase64,
  encodeBase64Url,
  formatE2eeEndpointUrl,
  generateE2eeIdentity,
  identityFromPrivateKey,
  type E2eeCipherState,
  type E2eeIdentity,
  type E2eeTunnelFrame,
  type E2eeWireMessage,
} from "@t3tools/shared/e2ee";

export interface E2eeTunnelClientOptions {
  readonly relayUrl: string;
  readonly localHttpOrigin: string;
  readonly stateDir: string;
  readonly relayAuthToken?: string;
  readonly onStatus?: (message: string) => void;
}

export interface E2eeTunnelClientHandle {
  readonly identity: E2eeIdentity;
  readonly endpointUrl: string;
  readonly close: () => Promise<void>;
}

interface ActiveSession {
  readonly sessionId: string;
  cipher: E2eeCipherState | null;
  readonly localSockets: Map<number, WebSocket>;
}

const IDENTITY_FILENAME = "e2ee-identity.json";
const RELAY_CONFIG_FILENAME = "e2ee-relay.json";
const PAIRING_OUTPUT_FILENAME = "e2ee-pairing.txt";

let activeE2eeEndpointUrl: string | null = null;

export function getActiveE2eeEndpointUrl(): string | null {
  return activeE2eeEndpointUrl;
}

export interface E2eeRelayFileConfig {
  readonly relayUrl: string;
  readonly relayAuthToken?: string;
}

export function loadE2eeRelayFileConfig(stateDir: string): E2eeRelayFileConfig | null {
  const filePath = NodePath.join(stateDir, RELAY_CONFIG_FILENAME);
  if (!NodeFS.existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(NodeFS.readFileSync(filePath, "utf8")) as {
      readonly relayUrl?: unknown;
      readonly relayAuthToken?: unknown;
    };
    const relayUrl = typeof parsed.relayUrl === "string" ? parsed.relayUrl.trim() : "";
    if (!relayUrl) return null;
    const relayAuthToken =
      typeof parsed.relayAuthToken === "string" && parsed.relayAuthToken.trim()
        ? parsed.relayAuthToken.trim()
        : undefined;
    return { relayUrl, ...(relayAuthToken ? { relayAuthToken } : {}) };
  } catch {
    return null;
  }
}

export function writeE2eePairingFile(
  stateDir: string,
  input: { readonly endpointUrl: string; readonly pairingUrl: string },
): void {
  try {
    NodeFS.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const filePath = NodePath.join(stateDir, PAIRING_OUTPUT_FILENAME);
    NodeFS.writeFileSync(
      filePath,
      `e2eeEndpoint=${input.endpointUrl}\ne2eePairingUrl=${input.pairingUrl}\n`,
      { mode: 0o600 },
    );
  } catch {}
}

export function loadOrCreateE2eeIdentity(stateDir: string): E2eeIdentity {
  const filePath = NodePath.join(stateDir, IDENTITY_FILENAME);
  if (NodeFS.existsSync(filePath)) {
    try {
      const parsed = JSON.parse(NodeFS.readFileSync(filePath, "utf8")) as {
        readonly privateKey?: string;
      };
      if (typeof parsed.privateKey === "string") {
        return identityFromPrivateKey(decodeBase64Url(parsed.privateKey));
      }
    } catch {}
  }

  NodeFS.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const identity = generateE2eeIdentity();
  NodeFS.writeFileSync(
    filePath,
    JSON.stringify(
      {
        version: 1,
        tunnelId: identity.tunnelId,
        publicKey: encodeBase64Url(identity.publicKey),
        privateKey: encodeBase64Url(identity.privateKey),
      },
      null,
      2,
    ),
    { mode: 0o600 },
  );
  return identity;
}

function toRelayHostWsUrl(relayUrl: string, tunnelId: string, relayAuthToken?: string): string {
  const parsed = new URL(relayUrl);
  const wsProtocol = parsed.protocol === "http:" || parsed.protocol === "ws:" ? "ws:" : "wss:";
  const url = new URL(`${wsProtocol}//${parsed.host}/host`);
  url.searchParams.set("tunnelId", tunnelId);
  if (relayAuthToken) {
    url.searchParams.set("token", relayAuthToken);
  }
  return url.toString();
}

function toLocalWsOrigin(localHttpOrigin: string): string {
  const parsed = new URL(localHttpOrigin);
  const wsProtocol = parsed.protocol === "https:" ? "wss:" : "ws:";
  return `${wsProtocol}//${parsed.host}`;
}

const HEARTBEAT_INTERVAL_MS = 25_000;
const HEARTBEAT_STALE_MS = 45_000;
const CONNECT_TIMEOUT_MS = 15_000;

export function startE2eeTunnelClient(options: E2eeTunnelClientOptions): E2eeTunnelClientHandle {
  const identity = loadOrCreateE2eeIdentity(options.stateDir);
  const endpointUrl = formatE2eeEndpointUrl({
    relayUrl: options.relayUrl,
    hostPublicKey: identity.publicKey,
  });
  activeE2eeEndpointUrl = endpointUrl;
  const relayHostWsUrl = toRelayHostWsUrl(
    options.relayUrl,
    identity.tunnelId,
    options.relayAuthToken,
  );
  const localHttpOrigin = options.localHttpOrigin.replace(/\/+$/u, "");
  const localWsOrigin = toLocalWsOrigin(localHttpOrigin);

  let closed = false;
  let currentWs: WebSocket | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let reconnectAttempt = 0;
  const sessions = new Map<string, ActiveSession>();

  const sendToRelay = (payload: unknown): void => {
    if (currentWs && currentWs.readyState === WebSocket.OPEN) {
      currentWs.send(JSON.stringify(payload));
    }
  };

  const sendEncrypted = (session: ActiveSession, frame: E2eeTunnelFrame): void => {
    if (!session.cipher) return;
    const wire = session.cipher.encryptFrame(frame);
    sendToRelay({ type: "frame", sessionId: session.sessionId, payload: wire });
  };

  const cleanupSession = (sessionId: string): void => {
    const session = sessions.get(sessionId);
    if (!session) return;
    sessions.delete(sessionId);
    for (const localWs of session.localSockets.values()) {
      try {
        localWs.close();
      } catch {}
    }
    session.localSockets.clear();
  };

  const handleHttpRequest = async (
    session: ActiveSession,
    frame: Extract<E2eeTunnelFrame, { readonly kind: "http_req" }>,
  ): Promise<void> => {
    const safePath = frame.path.startsWith("/") ? frame.path : `/${frame.path}`;
    const targetUrl = `${localHttpOrigin}${safePath}`;
    const headers = new Headers();
    for (const [k, v] of frame.headers) {
      const lower = k.toLowerCase();
      if (lower === "host" || lower === "connection" || lower === "content-length") continue;
      headers.append(k, v);
    }

    try {
      const body = frame.bodyBase64 !== undefined ? decodeBase64(frame.bodyBase64) : undefined;
      const response = await fetch(targetUrl, {
        method: frame.method,
        headers,
        redirect: "manual",
        ...(body !== undefined && frame.method !== "GET" && frame.method !== "HEAD"
          ? { body: Buffer.from(body) }
          : {}),
      });
      const resBytes = new Uint8Array(await response.arrayBuffer());
      const resHeaders: Array<readonly [string, string]> = [];
      response.headers.forEach((value, key) => {
        const lower = key.toLowerCase();
        if (lower === "transfer-encoding" || lower === "connection") return;
        resHeaders.push([key, value]);
      });

      sendEncrypted(session, {
        kind: "http_res",
        streamId: frame.streamId,
        status: response.status,
        headers: resHeaders,
        ...(resBytes.length > 0 ? { bodyBase64: encodeBase64(resBytes) } : {}),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      sendEncrypted(session, {
        kind: "http_res",
        streamId: frame.streamId,
        status: 502,
        headers: [["content-type", "text/plain; charset=utf-8"]],
        bodyBase64: encodeBase64(new TextEncoder().encode(`E2EE loopback error: ${message}`)),
      });
    }
  };

  const handleWsOpen = (
    session: ActiveSession,
    frame: Extract<E2eeTunnelFrame, { readonly kind: "ws_open" }>,
  ): void => {
    const safePath = frame.path.startsWith("/") ? frame.path : `/${frame.path}`;
    const localWs = frame.protocols?.length
      ? new WebSocket(`${localWsOrigin}${safePath}`, [...frame.protocols])
      : new WebSocket(`${localWsOrigin}${safePath}`);
    localWs.binaryType = "arraybuffer";

    session.localSockets.set(frame.streamId, localWs);

    localWs.addEventListener("open", () => {
      sendEncrypted(session, {
        kind: "ws_opened",
        streamId: frame.streamId,
        ...(localWs.protocol ? { protocol: localWs.protocol } : {}),
      });
    });

    localWs.addEventListener("message", (event) => {
      if (typeof event.data === "string") {
        sendEncrypted(session, {
          kind: "ws_msg",
          streamId: frame.streamId,
          data: event.data,
          isBinary: false,
        });
      } else if (event.data instanceof ArrayBuffer) {
        sendEncrypted(session, {
          kind: "ws_msg",
          streamId: frame.streamId,
          data: encodeBase64(new Uint8Array(event.data)),
          isBinary: true,
        });
      }
    });

    localWs.addEventListener("close", (event) => {
      session.localSockets.delete(frame.streamId);
      sendEncrypted(session, {
        kind: "ws_close",
        streamId: frame.streamId,
        code: event.code,
        reason: event.reason,
      });
    });

    localWs.addEventListener("error", () => {
      session.localSockets.delete(frame.streamId);
      sendEncrypted(session, {
        kind: "ws_close",
        streamId: frame.streamId,
        code: 1011,
        reason: "Local WebSocket error",
      });
    });
  };

  const handleDecryptedFrame = (session: ActiveSession, frame: E2eeTunnelFrame): void => {
    switch (frame.kind) {
      case "http_req":
        void handleHttpRequest(session, frame);
        return;
      case "ws_open":
        handleWsOpen(session, frame);
        return;
      case "ws_msg": {
        const localWs = session.localSockets.get(frame.streamId);
        if (!localWs || localWs.readyState !== WebSocket.OPEN) return;
        if (frame.isBinary) {
          localWs.send(decodeBase64(frame.data));
        } else {
          localWs.send(frame.data);
        }
        return;
      }
      case "ws_close": {
        const localWs = session.localSockets.get(frame.streamId);
        if (!localWs) return;
        session.localSockets.delete(frame.streamId);
        localWs.close(frame.code ?? 1000, frame.reason ?? "");
        return;
      }
      case "ping":
        sendEncrypted(session, { kind: "pong", ts: frame.ts });
        return;
      default:
        return;
    }
  };

  const connect = (): void => {
    if (closed) return;
    const ws = new WebSocket(relayHostWsUrl);
    currentWs = ws;

    let lastActivityAt = Date.now();
    let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
    let connectTimer: ReturnType<typeof setTimeout> | null = null;
    let settledClose = false;

    const clearTimers = () => {
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      if (connectTimer) {
        clearTimeout(connectTimer);
        connectTimer = null;
      }
    };

    const scheduleReconnect = () => {
      if (settledClose) return;
      settledClose = true;
      clearTimers();
      if (currentWs === ws) {
        currentWs = null;
      }
      // eslint-disable-next-line unicorn/no-useless-spread -- cleanupSession deletes from the map.
      for (const sessionId of [...sessions.keys()]) {
        cleanupSession(sessionId);
      }
      if (closed) return;
      const delayMs = Math.min(1000 * 2 ** reconnectAttempt, 30_000);
      reconnectAttempt += 1;
      reconnectTimer = setTimeout(connect, delayMs);
    };

    const forceDisconnect = () => {
      try {
        ws.close();
      } catch {}
      scheduleReconnect();
    };

    connectTimer = setTimeout(() => {
      if (ws.readyState !== WebSocket.OPEN) {
        forceDisconnect();
      }
    }, CONNECT_TIMEOUT_MS);

    ws.addEventListener("open", () => {
      if (connectTimer) {
        clearTimeout(connectTimer);
        connectTimer = null;
      }
      reconnectAttempt = 0;
      lastActivityAt = Date.now();
      options.onStatus?.(`E2EE tunnel connected: ${endpointUrl}`);
      heartbeatTimer = setInterval(() => {
        if (closed || currentWs !== ws || ws.readyState !== WebSocket.OPEN) {
          clearTimers();
          return;
        }
        if (Date.now() - lastActivityAt > HEARTBEAT_STALE_MS) {
          forceDisconnect();
          return;
        }
        try {
          ws.send('{"type":"ping"}');
        } catch {
          forceDisconnect();
        }
      }, HEARTBEAT_INTERVAL_MS);
    });

    ws.addEventListener("message", (event) => {
      lastActivityAt = Date.now();
      let envelope: {
        readonly type?: string;
        readonly sessionId?: string;
        readonly payload?: E2eeWireMessage;
      };
      try {
        envelope = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (envelope.type === "pong") return;
      if (typeof envelope.sessionId !== "string") return;

      if (envelope.type === "session_open") {
        sessions.set(envelope.sessionId, {
          sessionId: envelope.sessionId,
          cipher: null,
          localSockets: new Map(),
        });
        return;
      }

      if (envelope.type === "session_close") {
        cleanupSession(envelope.sessionId);
        return;
      }

      if (envelope.type !== "frame" || !envelope.payload) return;
      const session = sessions.get(envelope.sessionId);
      if (!session) return;

      if (!session.cipher) {
        if (envelope.payload.type !== "client_hello") {
          cleanupSession(session.sessionId);
          sendToRelay({ type: "session_close", sessionId: session.sessionId });
          return;
        }
        try {
          const accepted = acceptClientHello({ identity, hello: envelope.payload });
          session.cipher = accepted.cipher;
          sendToRelay({
            type: "frame",
            sessionId: session.sessionId,
            payload: accepted.message,
          });
        } catch {
          cleanupSession(session.sessionId);
          sendToRelay({ type: "session_close", sessionId: session.sessionId });
        }
        return;
      }

      if (envelope.payload.type !== "cipher") {
        cleanupSession(session.sessionId);
        sendToRelay({ type: "session_close", sessionId: session.sessionId });
        return;
      }

      try {
        const frame = session.cipher.decryptFrame(envelope.payload);
        handleDecryptedFrame(session, frame);
      } catch {
        cleanupSession(session.sessionId);
        sendToRelay({ type: "session_close", sessionId: session.sessionId });
      }
    });

    ws.addEventListener("close", scheduleReconnect);
    ws.addEventListener("error", () => {
      forceDisconnect();
    });
  };

  connect();

  return {
    identity,
    endpointUrl,
    close: async () => {
      closed = true;
      if (activeE2eeEndpointUrl === endpointUrl) {
        activeE2eeEndpointUrl = null;
      }
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      // eslint-disable-next-line unicorn/no-useless-spread -- cleanupSession deletes from the map.
      for (const sessionId of [...sessions.keys()]) {
        cleanupSession(sessionId);
      }
      if (currentWs) {
        const ws = currentWs;
        currentWs = null;
        await new Promise<void>((resolve) => {
          if (ws.readyState === WebSocket.CLOSED) {
            resolve();
            return;
          }
          ws.addEventListener("close", () => resolve(), { once: true });
          ws.close(1000, "Server shutting down");
        });
      }
    },
  };
}
