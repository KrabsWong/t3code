// @effect-diagnostics nodeBuiltinImport:off - Standalone Node.js WebSocket relay with zero Effect runtime dependency.
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import { WebSocket, WebSocketServer } from "ws";

export interface E2eeRelayOptions {
  readonly host?: string;
  readonly port?: number;
  /** Optional shared bearer token required for host tunnels to register on this relay. */
  readonly hostAuthToken?: string;
  readonly maxSessionsPerTunnel?: number;
}

export interface E2eeRelayHandle {
  readonly url: string;
  readonly wsUrl: string;
  readonly port: number;
  readonly close: () => Promise<void>;
}

interface TunnelSlot {
  readonly tunnelId: string;
  readonly hostSocket: WebSocket;
  readonly clients: Map<string, WebSocket>;
}

const MAX_PAYLOAD_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_SESSIONS_PER_TUNNEL = 64;

function isValidTunnelId(value: string | null): value is string {
  return value !== null && /^[A-Za-z0-9_-]{8,128}$/u.test(value);
}

function safeSend(ws: WebSocket, payload: string): void {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(payload);
  }
}

export async function createE2eeRelayServer(
  options: E2eeRelayOptions = {},
): Promise<E2eeRelayHandle> {
  const host = options.host ?? "0.0.0.0";
  const port = options.port ?? 8787;
  const hostAuthToken = options.hostAuthToken?.trim() || undefined;
  const maxSessions = options.maxSessionsPerTunnel ?? DEFAULT_MAX_SESSIONS_PER_TUNNEL;

  const tunnels = new Map<string, TunnelSlot>();

  const httpServer = NodeHttp.createServer((req, res) => {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    if (url.pathname === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          mode: "zero-knowledge-e2ee-relay",
          activeTunnels: tunnels.size,
        }),
      );
      return;
    }
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("T3 Code Zero-Knowledge E2EE Relay");
  });

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_PAYLOAD_BYTES,
  });

  httpServer.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    const tunnelId = url.searchParams.get("tunnelId");

    if (!isValidTunnelId(tunnelId)) {
      socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
      socket.destroy();
      return;
    }

    if (url.pathname === "/host") {
      if (hostAuthToken) {
        const authHeader = req.headers.authorization;
        const queryToken = url.searchParams.get("token");
        const provided =
          typeof authHeader === "string" && authHeader.startsWith("Bearer ")
            ? authHeader.slice("Bearer ".length)
            : queryToken;
        if (
          typeof provided !== "string" ||
          provided.length !== hostAuthToken.length ||
          !NodeCrypto.timingSafeEqual(Buffer.from(provided), Buffer.from(hostAuthToken))
        ) {
          socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
          socket.destroy();
          return;
        }
      }

      wss.handleUpgrade(req, socket, head, (ws) => {
        const existing = tunnels.get(tunnelId);
        if (existing) {
          existing.hostSocket.close(4001, "Replaced by newer host connection");
          for (const clientWs of existing.clients.values()) {
            clientWs.close(1012, "Host reconnected");
          }
        }

        const slot: TunnelSlot = {
          tunnelId,
          hostSocket: ws,
          clients: new Map(),
        };
        tunnels.set(tunnelId, slot);

        ws.on("message", (raw) => {
          let parsed: {
            readonly type?: string;
            readonly sessionId?: string;
            readonly payload?: unknown;
          };
          try {
            parsed = JSON.parse(String(raw));
          } catch {
            return;
          }
          if (parsed.type === "ping") {
            safeSend(ws, '{"type":"pong"}');
            return;
          }
          if (typeof parsed.sessionId !== "string") return;
          const clientWs = slot.clients.get(parsed.sessionId);
          if (!clientWs) return;

          if (parsed.type === "frame" && parsed.payload !== undefined) {
            safeSend(clientWs, JSON.stringify(parsed.payload));
          } else if (parsed.type === "session_close") {
            slot.clients.delete(parsed.sessionId);
            clientWs.close(1000, "Host closed session");
          }
        });

        ws.on("close", () => {
          if (tunnels.get(tunnelId) === slot) {
            tunnels.delete(tunnelId);
          }
          for (const clientWs of slot.clients.values()) {
            clientWs.close(1012, "Host disconnected");
          }
          slot.clients.clear();
        });
      });
      return;
    }

    if (url.pathname === "/client") {
      const slot = tunnels.get(tunnelId);
      if (!slot || slot.hostSocket.readyState !== WebSocket.OPEN) {
        socket.write("HTTP/1.1 503 Service Unavailable\r\n\r\n");
        socket.destroy();
        return;
      }
      if (slot.clients.size >= maxSessions) {
        socket.write("HTTP/1.1 429 Too Many Requests\r\n\r\n");
        socket.destroy();
        return;
      }

      wss.handleUpgrade(req, socket, head, (ws) => {
        const sessionId = NodeCrypto.randomBytes(12).toString("base64url");
        slot.clients.set(sessionId, ws);
        safeSend(slot.hostSocket, JSON.stringify({ type: "session_open", sessionId }));

        ws.on("message", (raw) => {
          let payload: unknown;
          try {
            payload = JSON.parse(String(raw));
          } catch {
            ws.close(1003, "Invalid E2EE frame");
            return;
          }
          if (
            typeof payload === "object" &&
            payload !== null &&
            (payload as { readonly type?: unknown }).type === "ping"
          ) {
            safeSend(ws, '{"type":"pong"}');
            return;
          }
          safeSend(
            slot.hostSocket,
            JSON.stringify({ type: "frame", sessionId, payload }),
          );
        });

        ws.on("close", () => {
          if (slot.clients.delete(sessionId)) {
            safeSend(slot.hostSocket, JSON.stringify({ type: "session_close", sessionId }));
          }
        });
      });
      return;
    }

    socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
    socket.destroy();
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(port, host, () => {
      httpServer.off("error", reject);
      resolve();
    });
  });

  const address = httpServer.address();
  const actualPort = typeof address === "object" && address !== null ? address.port : port;
  const connectHost = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;

  return {
    url: `http://${connectHost}:${actualPort}`,
    wsUrl: `ws://${connectHost}:${actualPort}`,
    port: actualPort,
    close: async () => {
      for (const slot of tunnels.values()) {
        slot.hostSocket.close(1001, "Relay shutting down");
        for (const clientWs of slot.clients.values()) {
          clientWs.close(1001, "Relay shutting down");
        }
      }
      tunnels.clear();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    },
  };
}
