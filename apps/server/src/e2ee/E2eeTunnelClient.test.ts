// @effect-diagnostics nodeBuiltinImport:off - Live loopback HTTP/WS integration test for self-hosted E2EE relay.
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "@effect/vitest";

import { formatE2eeEndpointUrl, generateE2eeIdentity } from "@t3tools/shared/e2ee";
import {
  clearE2eeTunnelPool,
  wrapE2eeFetch,
} from "../../../../packages/client-runtime/src/e2ee/transport.ts";
import { createE2eeRelayServer } from "../../../e2ee-relay/src/server.ts";
import { startE2eeTunnelClient } from "./E2eeTunnelClient.ts";

describe("E2EE zero-knowledge relay end-to-end integration", () => {
  it("tunnels HTTP end-to-end encrypted through the relay and rejects MITM keys", async () => {
    const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-e2ee-test-"));
    const relay = await createE2eeRelayServer({
      host: "127.0.0.1",
      port: 0,
      hostAuthToken: "relay-secret-token",
    });

    const localServer = NodeHttp.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        res.writeHead(200, { "content-type": "application/json", "x-echo": "ok" });
        res.end(
          JSON.stringify({
            method: req.method,
            url: req.url,
            auth: req.headers.authorization ?? null,
            body,
          }),
        );
      });
    });

    await new Promise<void>((resolve) => localServer.listen(0, "127.0.0.1", () => resolve()));
    const localAddr = localServer.address();
    const localPort = typeof localAddr === "object" && localAddr !== null ? localAddr.port : 0;

    let tunnelConnected!: () => void;
    const connectedPromise = new Promise<void>((resolve) => {
      tunnelConnected = resolve;
    });

    const tunnel = startE2eeTunnelClient({
      relayUrl: relay.url,
      localHttpOrigin: `http://127.0.0.1:${localPort}`,
      stateDir: tempDir,
      relayAuthToken: "relay-secret-token",
      onStatus: () => tunnelConnected(),
    });

    try {
      await connectedPromise;

      const e2eeFetch = wrapE2eeFetch(globalThis.fetch);
      const response = await e2eeFetch(`${tunnel.endpointUrl}/api/test?mode=e2ee`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer secret-session-token",
        },
        body: JSON.stringify({ prompt: "hello private world" }),
      });

      expect(response.status).toBe(200);
      expect(response.headers.get("x-echo")).toBe("ok");
      const json = (await response.json()) as {
        method: string;
        url: string;
        auth: string;
        body: string;
      };
      expect(json.method).toBe("POST");
      expect(json.url).toBe("/api/test?mode=e2ee");
      expect(json.auth).toBe("Bearer secret-session-token");
      expect(json.body).toContain("hello private world");

      // Wrong/MITM public key must fail handshake
      const wrongIdentity = generateE2eeIdentity();
      const wrongUrl = formatE2eeEndpointUrl({
        relayUrl: relay.url,
        hostPublicKey: wrongIdentity.publicKey,
      });
      await expect(e2eeFetch(`${wrongUrl}/api/test`)).rejects.toThrow();
    } finally {
      clearE2eeTunnelPool();
      await tunnel.close();
      await new Promise<void>((resolve) => localServer.close(() => resolve()));
      await relay.close();
      NodeFS.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
