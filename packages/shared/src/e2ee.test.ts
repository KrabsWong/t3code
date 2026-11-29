// @effect-diagnostics nodeBuiltinImport:off - Cross-check RFC 8439 ChaCha20-Poly1305 against Node's native OpenSSL implementation.
import * as NodeCrypto from "node:crypto";
import { describe, expect, it } from "@effect/vitest";
import {
  acceptClientHello,
  completeServerHello,
  createClientHello,
  decryptChaCha20Poly1305,
  encryptChaCha20Poly1305,
  formatE2eeEndpointUrl,
  generateE2eeIdentity,
  parseE2eeEndpointUrl,
} from "./e2ee.ts";

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.replace(/\s+/g, "");
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

describe("e2ee ChaCha20-Poly1305 & X25519 protocol", () => {
  it("matches RFC 8439 Section 2.8.2 test vector", () => {
    const key = hexToBytes(
      "808182838485868788898a8b8c8d8e8f909192939495969798999a9b9c9d9e9f",
    );
    const nonce = hexToBytes("070000004041424344454647");
    const aad = hexToBytes("50515253c0c1c2c3c4c5c6c7");
    const plaintext = new TextEncoder().encode(
      "Ladies and Gentlemen of the class of '99: If I could offer you only one tip for the future, sunscreen would be it.",
    );
    const expectedCiphertext = hexToBytes(
      "d31a8d34648e60db7b86afbc53ef7ec2a4aded51296e08fea9e2b5a736ee62d6" +
        "3dbea45e8ca9671282fafb69da92728b1a71de0a9e060b2905d6a5b67ecd3b36" +
        "92ddbd7f2d778b8c9803aee328091b58fab324e4fad675945585808b4831d7bc" +
        "3ff4def08e4b7a9de576d26586cec64b6116",
    );
    const expectedTag = hexToBytes("1ae10b594f09e26a7e902ecbd0600691");

    const sealed = encryptChaCha20Poly1305(key, nonce, plaintext, aad);
    expect(sealed.subarray(0, expectedCiphertext.length)).toEqual(expectedCiphertext);
    expect(sealed.subarray(expectedCiphertext.length)).toEqual(expectedTag);

    const opened = decryptChaCha20Poly1305(key, nonce, sealed, aad);
    expect(opened).toEqual(plaintext);
  });

  it("interoperates with Node native chacha20-poly1305", () => {
    const key = NodeCrypto.randomBytes(32);
    const nonce = NodeCrypto.randomBytes(12);
    const aad = Buffer.from("t3code-aad");
    const plaintext = Buffer.from("hello end-to-end encrypted world");

    const sealed = encryptChaCha20Poly1305(key, nonce, plaintext, aad);
    const decipher = NodeCrypto.createDecipheriv("chacha20-poly1305", key, nonce, {
      authTagLength: 16,
    });
    decipher.setAAD(aad, { plaintextLength: plaintext.length });
    decipher.setAuthTag(sealed.subarray(sealed.length - 16));
    const decrypted = Buffer.concat([
      decipher.update(sealed.subarray(0, sealed.length - 16)),
      decipher.final(),
    ]);
    expect(decrypted.toString("utf8")).toBe("hello end-to-end encrypted world");
  });

  it("rejects tampered ciphertext or AAD", () => {
    const key = NodeCrypto.randomBytes(32);
    const nonce = NodeCrypto.randomBytes(12);
    const aad = new TextEncoder().encode("aad");
    const sealed = encryptChaCha20Poly1305(key, nonce, new TextEncoder().encode("secret"), aad);

    const flipped = new Uint8Array(sealed);
    flipped[0] = flipped[0]! ^ 1;
    expect(() => decryptChaCha20Poly1305(key, nonce, flipped, aad)).toThrow();
    expect(() =>
      decryptChaCha20Poly1305(key, nonce, sealed, new TextEncoder().encode("wrong-aad")),
    ).toThrow();
  });

  it("completes 1-RTT X25519 handshake, rejects MITM and replay", () => {
    const host = generateE2eeIdentity();
    const attacker = generateE2eeIdentity();

    const pending = createClientHello({
      tunnelId: host.tunnelId,
      hostPublicKey: host.publicKey,
    });
    const accepted = acceptClientHello({ identity: host, hello: pending.message });
    const clientCipher = completeServerHello({ pending, hello: accepted.message });

    // Bidirectional encrypted frames
    const frame1 = clientCipher.encryptFrame({
      kind: "http_req",
      streamId: 1,
      method: "GET",
      path: "/api/environment",
      headers: [],
    });
    expect(accepted.cipher.decryptFrame(frame1)).toMatchObject({
      kind: "http_req",
      streamId: 1,
      path: "/api/environment",
    });

    // Replay must fail
    expect(() => accepted.cipher.decryptFrame(frame1)).toThrow(/sequence mismatch/i);

    // Server -> Client frame
    const res1 = accepted.cipher.encryptFrame({
      kind: "http_res",
      streamId: 1,
      status: 200,
      headers: [["content-type", "application/json"]],
      bodyBase64: Buffer.from('{"ok":true}').toString("base64"),
    });
    expect(clientCipher.decryptFrame(res1)).toMatchObject({
      kind: "http_res",
      streamId: 1,
      status: 200,
    });

    // MITM with attacker identity must fail confirmTag verification
    const mitmPending = createClientHello({
      tunnelId: host.tunnelId,
      hostPublicKey: host.publicKey,
    });
    const mitmAccepted = acceptClientHello({ identity: attacker, hello: mitmPending.message });
    expect(() =>
      completeServerHello({ pending: mitmPending, hello: mitmAccepted.message }),
    ).toThrow(/authentication failed/i);
  });

  it("formats and parses E2EE endpoint URLs and rejects tampered tunnelId", () => {
    const host = generateE2eeIdentity();
    const base = formatE2eeEndpointUrl({
      relayUrl: "https://relay.selfhosted.example",
      hostPublicKey: host.publicKey,
    });

    const parsed = parseE2eeEndpointUrl(`${base}/api/environment?foo=bar`);
    expect(parsed).not.toBeNull();
    expect(parsed?.relayWsUrl).toBe(
      `wss://relay.selfhosted.example/client?tunnelId=${encodeURIComponent(host.tunnelId)}`,
    );
    expect(parsed?.tunnelId).toBe(host.tunnelId);
    expect(parsed?.hostPublicKey).toEqual(host.publicKey);
    expect(parsed?.innerPath).toBe("/api/environment?foo=bar");

    // Tampered tunnelId must be rejected
    const tampered = base.replace(host.tunnelId, "wrongTunnelId000");
    expect(parseE2eeEndpointUrl(tampered)).toBeNull();
  });
});
