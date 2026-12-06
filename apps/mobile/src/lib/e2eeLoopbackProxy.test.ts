import { describe, expect, it, vi } from "vite-plus/test";
import { encodeBase64, formatE2eeEndpointUrl, generateE2eeIdentity } from "@t3tools/shared/e2ee";

const hoisted = vi.hoisted(() => {
  const eventListeners = new Map<string, Set<(event: unknown) => void>>();
  const fetchStreamMock = vi.fn();
  const openWebSocketMock = vi.fn();
  const nativeModule = {
    ensureProxy: vi.fn(async (_tunnelKey: string) => 48123),
    sendHttpHead: vi.fn(),
    sendHttpChunk: vi.fn(),
    finishHttp: vi.fn(),
    wsOpened: vi.fn(),
    wsSendText: vi.fn(),
    wsSendBinary: vi.fn(),
    wsClose: vi.fn(),
    addListener: vi.fn((eventName: string, listener: (event: unknown) => void) => {
      let set = eventListeners.get(eventName);
      if (!set) {
        set = new Set();
        eventListeners.set(eventName, set);
      }
      set.add(listener);
      return {
        remove: () => set?.delete(listener),
      };
    }),
  };
  (globalThis as { expo?: { modules?: Record<string, unknown> } }).expo = {
    modules: { T3E2eeLoopbackProxy: nativeModule },
  };
  return { eventListeners, fetchStreamMock, openWebSocketMock, nativeModule };
});

vi.mock("react-native", () => ({
  AppState: { currentState: "active", addEventListener: vi.fn(() => ({ remove: vi.fn() })) },
}));

vi.mock("@t3tools/client-runtime/e2ee", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@t3tools/client-runtime/e2ee")>();
  return {
    ...actual,
    getOrCreateE2eeTunnel: vi.fn(() => ({
      fetchStream: hoisted.fetchStreamMock,
      openWebSocket: hoisted.openWebSocketMock,
    })),
  };
});

import {
  ensureE2eeLoopbackBaseUrl,
  ensureE2eeLoopbackUrl,
  resolveMobileHttpBaseUrlSync,
  rewriteE2eeUrlForMobileSync,
} from "./e2eeLoopbackProxy";

function emitNativeEvent(name: string, payload: unknown) {
  for (const listener of hoisted.eventListeners.get(name) ?? []) {
    listener(payload);
  }
}

describe("e2eeLoopbackProxy", () => {
  it("passes through non-E2EE URLs unchanged", async () => {
    expect(await ensureE2eeLoopbackBaseUrl("https://host.tailnet.ts.net")).toBe(
      "https://host.tailnet.ts.net",
    );
    expect(resolveMobileHttpBaseUrlSync("http://127.0.0.1:3773")).toBe("http://127.0.0.1:3773");
    expect(
      await ensureE2eeLoopbackUrl("https://host.tailnet.ts.net/api/assets/a/b.html#frag"),
    ).toBe("https://host.tailnet.ts.net/api/assets/a/b.html#frag");
  });

  it("rewrites E2EE URLs to the native loopback proxy and bridges chunked HTTP streams", async () => {
    const e2eeBase = formatE2eeEndpointUrl({
      relayUrl: "https://relay.example.com",
      hostPublicKey: generateE2eeIdentity().publicKey,
    });

    expect(resolveMobileHttpBaseUrlSync(e2eeBase)).toBeNull();
    const base = await ensureE2eeLoopbackBaseUrl(e2eeBase);
    expect(base).toBe("http://127.0.0.1:48123");
    expect(resolveMobileHttpBaseUrlSync(e2eeBase)).toBe("http://127.0.0.1:48123");

    const rewritten = rewriteE2eeUrlForMobileSync(
      `${e2eeBase}/api/assets/tok/chart.html?v=1#t3-theme=dark`,
    );
    expect(rewritten).toBe("http://127.0.0.1:48123/api/assets/tok/chart.html?v=1#t3-theme=dark");

    const tunnelKey = hoisted.nativeModule.ensureProxy.mock.calls[0]?.[0] ?? "";
    expect(tunnelKey).toContain("wss://relay.example.com/client?tunnelId=");

    const cancelFn = vi.fn();
    hoisted.fetchStreamMock.mockImplementation((_path, _init, handlers) => {
      handlers.onStart(200, [["content-type", "text/html"]]);
      handlers.onChunk(new Uint8Array([60, 104, 116, 109, 108, 62]));
      handlers.onEnd();
      return { cancel: cancelFn };
    });

    emitNativeEvent("e2eeProxyHttpRequestStart", {
      requestId: "req-1",
      tunnelKey,
      method: "POST",
      path: "/api/attachment-uploads/tok",
      headers: [["content-type", "application/octet-stream"]],
    });
    emitNativeEvent("e2eeProxyHttpRequestChunk", {
      requestId: "req-1",
      dataBase64: encodeBase64(new Uint8Array([1, 2, 3])),
    });
    emitNativeEvent("e2eeProxyHttpRequestEnd", {
      requestId: "req-1",
    });

    expect(hoisted.fetchStreamMock).toHaveBeenCalledWith(
      "/api/attachment-uploads/tok",
      expect.objectContaining({
        method: "POST",
        body: new Uint8Array([1, 2, 3]).buffer,
      }),
      expect.any(Object),
    );
    expect(hoisted.nativeModule.sendHttpHead).toHaveBeenCalledWith(
      "req-1",
      200,
      [["content-type", "text/html"]],
      false,
    );
    expect(hoisted.nativeModule.sendHttpChunk).toHaveBeenCalledWith(
      "req-1",
      new Uint8Array([60, 104, 116, 109, 108, 62]),
    );
    expect(hoisted.nativeModule.finishHttp).toHaveBeenCalledWith("req-1", null);
  });
});
