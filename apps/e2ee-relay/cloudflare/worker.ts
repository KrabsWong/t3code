import { DurableObject } from "cloudflare:workers";

interface Env {
  readonly E2EE_TUNNEL: DurableObjectNamespace<E2eeTunnelRoom>;
  readonly E2EE_RELAY_TOKEN?: string;
}

const TUNNEL_ID_PATTERN = /^[A-Za-z0-9_-]{8,128}$/u;
const MAX_SESSIONS_PER_TUNNEL = 64;

function randomSessionId(): string {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/u, "");
}

function timingSafeEqualString(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function safeSend(ws: WebSocket, payload: string): void {
  try {
    ws.send(payload);
  } catch {}
}

export class E2eeTunnelRoom extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Respond to keepalive pings at the edge without waking the Durable Object.
    this.ctx.setWebSocketAutoResponse(
      new WebSocketRequestResponsePair('{"type":"ping"}', '{"type":"pong"}'),
    );
  }

  override async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Expected WebSocket upgrade", { status: 426 });
    }

    const url = new URL(request.url);

    if (url.pathname === "/host") {
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair) as [WebSocket, WebSocket];

      for (const oldHost of this.ctx.getWebSockets("host")) {
        try {
          oldHost.close(4001, "Replaced by newer host connection");
        } catch {}
      }
      for (const ws of this.ctx.getWebSockets()) {
        const tags = this.ctx.getTags(ws);
        if (tags.some((t) => t.startsWith("client:"))) {
          try {
            ws.close(1012, "Host reconnected");
          } catch {}
        }
      }

      this.ctx.acceptWebSocket(server, ["host"]);
      return new Response(null, { status: 101, webSocket: client });
    }

    if (url.pathname === "/client") {
      const hosts = this.ctx.getWebSockets("host");
      const hostWs = hosts[0];
      if (!hostWs) {
        return new Response("Host offline", { status: 503 });
      }

      const activeClients = this.ctx
        .getWebSockets()
        .filter((ws) => this.ctx.getTags(ws).some((t) => t.startsWith("client:")));
      if (activeClients.length >= MAX_SESSIONS_PER_TUNNEL) {
        return new Response("Too many active sessions", { status: 429 });
      }

      const sessionId = randomSessionId();
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair) as [WebSocket, WebSocket];

      this.ctx.acceptWebSocket(server, [`client:${sessionId}`]);
      safeSend(hostWs, JSON.stringify({ type: "session_open", sessionId }));

      return new Response(null, { status: 101, webSocket: client });
    }

    return new Response("Not Found", { status: 404 });
  }

  override webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): void {
    const raw = typeof message === "string" ? message : new TextDecoder().decode(message);
    const tags = this.ctx.getTags(ws);

    if (tags.includes("host")) {
      let parsed: {
        readonly type?: string;
        readonly sessionId?: string;
        readonly payload?: unknown;
      };
      try {
        parsed = JSON.parse(raw);
      } catch {
        return;
      }
      if (parsed.type === "ping") {
        safeSend(ws, '{"type":"pong"}');
        return;
      }
      if (typeof parsed.sessionId !== "string") return;
      const clientWs = this.ctx.getWebSockets(`client:${parsed.sessionId}`)[0];
      if (!clientWs) return;

      if (parsed.type === "frame" && parsed.payload !== undefined) {
        safeSend(clientWs, JSON.stringify(parsed.payload));
      } else if (parsed.type === "session_close") {
        try {
          clientWs.close(1000, "Host closed session");
        } catch {}
      }
      return;
    }

    const clientTag = tags.find((t) => t.startsWith("client:"));
    if (!clientTag) return;
    const sessionId = clientTag.slice("client:".length);
    const hostWs = this.ctx.getWebSockets("host")[0];
    if (!hostWs) {
      try {
        ws.close(1012, "Host disconnected");
      } catch {}
      return;
    }

    let payload: unknown;
    try {
      payload = JSON.parse(raw);
    } catch {
      try {
        ws.close(1003, "Invalid E2EE frame");
      } catch {}
      return;
    }

    safeSend(hostWs, JSON.stringify({ type: "frame", sessionId, payload }));
  }

  override webSocketClose(ws: WebSocket): void {
    const tags = this.ctx.getTags(ws);
    if (tags.includes("host")) {
      for (const other of this.ctx.getWebSockets()) {
        if (this.ctx.getTags(other).some((t) => t.startsWith("client:"))) {
          try {
            other.close(1012, "Host disconnected");
          } catch {}
        }
      }
      return;
    }
    const clientTag = tags.find((t) => t.startsWith("client:"));
    if (!clientTag) return;
    const sessionId = clientTag.slice("client:".length);
    const hostWs = this.ctx.getWebSockets("host")[0];
    if (hostWs) {
      safeSend(hostWs, JSON.stringify({ type: "session_close", sessionId }));
    }
  }

  override webSocketError(ws: WebSocket): void {
    this.webSocketClose(ws);
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/health") {
      return Response.json({
        ok: true,
        mode: "zero-knowledge-e2ee-relay-cf",
      });
    }

    if (url.pathname !== "/host" && url.pathname !== "/client") {
      return new Response("T3 Code Zero-Knowledge E2EE Relay (Cloudflare Workers)", {
        status: 404,
      });
    }

    const tunnelId = url.searchParams.get("tunnelId");
    if (!tunnelId || !TUNNEL_ID_PATTERN.test(tunnelId)) {
      return new Response("Invalid tunnelId", { status: 400 });
    }

    if (url.pathname === "/host" && env.E2EE_RELAY_TOKEN) {
      const authHeader = request.headers.get("Authorization");
      const queryToken = url.searchParams.get("token");
      const provided = authHeader?.startsWith("Bearer ")
        ? authHeader.slice("Bearer ".length)
        : queryToken;
      if (!provided || !timingSafeEqualString(provided, env.E2EE_RELAY_TOKEN)) {
        return new Response("Unauthorized", { status: 401 });
      }
    }

    const id = env.E2EE_TUNNEL.idFromName(tunnelId);
    const stub = env.E2EE_TUNNEL.get(id);
    return stub.fetch(request);
  },
} satisfies ExportedHandler<Env>;
