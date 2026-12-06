import { x25519 } from "@noble/curves/ed25519";
import { hkdf } from "@noble/hashes/hkdf";
import { hmac } from "@noble/hashes/hmac";
import { sha256 } from "@noble/hashes/sha2";

const E2EE_PATH_PREFIX = "/__t3_e2ee/";
const HANDSHAKE_DOMAIN = new TextEncoder().encode("t3code-e2ee-v1");
const HKDF_INFO = new TextEncoder().encode("t3code-e2ee-keys-v1");
const SERVER_CONFIRM_LABEL = new TextEncoder().encode("server-confirm");
const TUNNEL_ID_DOMAIN = new TextEncoder().encode("t3code-e2ee-tunnel:");

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder();

export const E2EE_PROTOCOL_VERSION = 1;
export const E2EE_HTTP_CHUNK_BYTES = 192 * 1024;

export interface E2eeIdentity {
  readonly privateKey: Uint8Array;
  readonly publicKey: Uint8Array;
  readonly tunnelId: string;
}

export interface E2eeEndpoint {
  readonly relayOrigin: string;
  readonly relayWsUrl: string;
  readonly tunnelId: string;
  readonly hostPublicKey: Uint8Array;
  readonly hostPublicKeyBase64Url: string;
  readonly innerPath: string;
}

export interface E2eeClientHello {
  readonly type: "client_hello";
  readonly v: 1;
  readonly clientEphemeralPub: string;
  readonly clientNonce: string;
}

export interface E2eeServerHello {
  readonly type: "server_hello";
  readonly v: 1;
  readonly serverEphemeralPub: string;
  readonly serverNonce: string;
  readonly confirmTag: string;
}

export interface E2eeCipherFrame {
  readonly type: "cipher";
  readonly seq: number;
  readonly data: string;
}

export type E2eeWireMessage = E2eeClientHello | E2eeServerHello | E2eeCipherFrame;

export type E2eeTunnelFrame =
  | {
      readonly kind: "http_req";
      readonly streamId: number;
      readonly method: string;
      readonly path: string;
      readonly headers: ReadonlyArray<readonly [string, string]>;
      readonly bodyBase64?: string;
    }
  | {
      readonly kind: "http_req_start";
      readonly streamId: number;
      readonly method: string;
      readonly path: string;
      readonly headers: ReadonlyArray<readonly [string, string]>;
    }
  | {
      readonly kind: "http_req_chunk";
      readonly streamId: number;
      readonly dataBase64: string;
    }
  | {
      readonly kind: "http_req_end";
      readonly streamId: number;
      readonly error?: string;
    }
  | {
      readonly kind: "http_res";
      readonly streamId: number;
      readonly status: number;
      readonly headers: ReadonlyArray<readonly [string, string]>;
      readonly bodyBase64?: string;
    }
  | {
      readonly kind: "http_res_start";
      readonly streamId: number;
      readonly status: number;
      readonly headers: ReadonlyArray<readonly [string, string]>;
    }
  | {
      readonly kind: "http_res_chunk";
      readonly streamId: number;
      readonly dataBase64: string;
    }
  | {
      readonly kind: "http_res_end";
      readonly streamId: number;
      readonly error?: string;
    }
  | {
      readonly kind: "http_cancel";
      readonly streamId: number;
    }
  | {
      readonly kind: "ws_open";
      readonly streamId: number;
      readonly path: string;
      readonly protocols?: ReadonlyArray<string>;
    }
  | {
      readonly kind: "ws_opened";
      readonly streamId: number;
      readonly protocol?: string;
    }
  | {
      readonly kind: "ws_msg";
      readonly streamId: number;
      readonly data: string;
      readonly isBinary: boolean;
    }
  | {
      readonly kind: "ws_close";
      readonly streamId: number;
      readonly code?: number;
      readonly reason?: string;
    }
  | { readonly kind: "ping"; readonly ts: number }
  | { readonly kind: "pong"; readonly ts: number };

export function concatBytes(...chunks: ReadonlyArray<Uint8Array>): Uint8Array {
  let total = 0;
  for (const chunk of chunks) total += chunk.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a[i]! ^ b[i]!;
  }
  return diff === 0;
}

export function randomBytes(length: number): Uint8Array {
  const out = new Uint8Array(length);
  if (typeof globalThis.crypto?.getRandomValues === "function") {
    globalThis.crypto.getRandomValues(out);
    return out;
  }
  throw new Error("Secure randomBytes unavailable: globalThis.crypto.getRandomValues is missing.");
}

export function encodeBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== "undefined") {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
  }
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

export function decodeBase64(value: string): Uint8Array {
  if (typeof Buffer !== "undefined") {
    const buf = Buffer.from(value, "base64");
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength).slice();
  }
  const binary = atob(value);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export function encodeBase64Url(bytes: Uint8Array): string {
  return encodeBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/u, "");
}

export function decodeBase64Url(value: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]+$/u.test(value)) {
    throw new Error("Invalid base64url input.");
  }
  const base64 = value.replace(/-/g, "+").replace(/_/g, "/");
  const padLen = (4 - (base64.length % 4)) % 4;
  return decodeBase64(`${base64}${"=".repeat(padLen)}`);
}

function rotl32(v: number, n: number): number {
  return ((v << n) | (v >>> (32 - n))) >>> 0;
}

function readU32LE(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset]! |
      (bytes[offset + 1]! << 8) |
      (bytes[offset + 2]! << 16) |
      (bytes[offset + 3]! << 24)) >>>
    0
  );
}

function writeU32LE(bytes: Uint8Array, offset: number, value: number): void {
  bytes[offset] = value & 0xff;
  bytes[offset + 1] = (value >>> 8) & 0xff;
  bytes[offset + 2] = (value >>> 16) & 0xff;
  bytes[offset + 3] = (value >>> 24) & 0xff;
}

function writeU64LE(bytes: Uint8Array, offset: number, value: number): void {
  const low = value >>> 0;
  const high = Math.floor(value / 0x1_0000_0000) >>> 0;
  writeU32LE(bytes, offset, low);
  writeU32LE(bytes, offset + 4, high);
}

function quarterRound(s: Uint32Array, a: number, b: number, c: number, d: number): void {
  s[a] = (s[a]! + s[b]!) >>> 0;
  s[d] = rotl32(s[d]! ^ s[a]!, 16);
  s[c] = (s[c]! + s[d]!) >>> 0;
  s[b] = rotl32(s[b]! ^ s[c]!, 12);
  s[a] = (s[a]! + s[b]!) >>> 0;
  s[d] = rotl32(s[d]! ^ s[a]!, 8);
  s[c] = (s[c]! + s[d]!) >>> 0;
  s[b] = rotl32(s[b]! ^ s[c]!, 7);
}

function chacha20Block(key: Uint8Array, counter: number, nonce: Uint8Array): Uint8Array {
  const state = new Uint32Array(16);
  state[0] = 0x61707865;
  state[1] = 0x3320646e;
  state[2] = 0x79622d32;
  state[3] = 0x6b206574;
  for (let i = 0; i < 8; i += 1) {
    state[4 + i] = readU32LE(key, i * 4);
  }
  state[12] = counter >>> 0;
  state[13] = readU32LE(nonce, 0);
  state[14] = readU32LE(nonce, 4);
  state[15] = readU32LE(nonce, 8);

  const working = new Uint32Array(state);
  for (let i = 0; i < 10; i += 1) {
    quarterRound(working, 0, 4, 8, 12);
    quarterRound(working, 1, 5, 9, 13);
    quarterRound(working, 2, 6, 10, 14);
    quarterRound(working, 3, 7, 11, 15);
    quarterRound(working, 0, 5, 10, 15);
    quarterRound(working, 1, 6, 11, 12);
    quarterRound(working, 2, 7, 8, 13);
    quarterRound(working, 3, 4, 9, 14);
  }

  const out = new Uint8Array(64);
  for (let i = 0; i < 16; i += 1) {
    writeU32LE(out, i * 4, (working[i]! + state[i]!) >>> 0);
  }
  return out;
}

function chacha20Xor(
  key: Uint8Array,
  initialCounter: number,
  nonce: Uint8Array,
  input: Uint8Array,
): Uint8Array {
  const output = new Uint8Array(input.length);
  let counter = initialCounter >>> 0;
  for (let offset = 0; offset < input.length; offset += 64) {
    const block = chacha20Block(key, counter, nonce);
    counter = (counter + 1) >>> 0;
    const len = Math.min(64, input.length - offset);
    for (let i = 0; i < len; i += 1) {
      output[offset + i] = input[offset + i]! ^ block[i]!;
    }
  }
  return output;
}

const POLY1305_P = (1n << 130n) - 5n;

function bytesToBigIntLE(bytes: Uint8Array): bigint {
  let result = 0n;
  for (let i = bytes.length - 1; i >= 0; i -= 1) {
    result = (result << 8n) | BigInt(bytes[i]!);
  }
  return result;
}

function poly1305Mac(oneTimeKey: Uint8Array, message: Uint8Array): Uint8Array {
  const rBytes = new Uint8Array(oneTimeKey.subarray(0, 16));
  rBytes[3] = rBytes[3]! & 15;
  rBytes[7] = rBytes[7]! & 15;
  rBytes[11] = rBytes[11]! & 15;
  rBytes[15] = rBytes[15]! & 15;
  rBytes[4] = rBytes[4]! & 252;
  rBytes[8] = rBytes[8]! & 252;
  rBytes[12] = rBytes[12]! & 252;

  const r = bytesToBigIntLE(rBytes);
  const s = bytesToBigIntLE(oneTimeKey.subarray(16, 32));

  let acc = 0n;
  for (let offset = 0; offset < message.length; offset += 16) {
    const chunk = message.subarray(offset, Math.min(offset + 16, message.length));
    const n = bytesToBigIntLE(chunk) | (1n << BigInt(chunk.length * 8));
    acc = ((acc + n) * r) % POLY1305_P;
  }

  acc = (acc + s) & ((1n << 128n) - 1n);
  const tag = new Uint8Array(16);
  for (let i = 0; i < 16; i += 1) {
    tag[i] = Number((acc >> BigInt(i * 8)) & 0xffn);
  }
  return tag;
}

function buildPoly1305Input(aad: Uint8Array, ciphertext: Uint8Array): Uint8Array {
  const aadPad = (16 - (aad.length % 16)) % 16;
  const ctPad = (16 - (ciphertext.length % 16)) % 16;
  const out = new Uint8Array(aad.length + aadPad + ciphertext.length + ctPad + 16);
  let pos = 0;
  out.set(aad, pos);
  pos += aad.length + aadPad;
  out.set(ciphertext, pos);
  pos += ciphertext.length + ctPad;
  writeU64LE(out, pos, aad.length);
  writeU64LE(out, pos + 8, ciphertext.length);
  return out;
}

export function encryptChaCha20Poly1305(
  key: Uint8Array,
  nonce: Uint8Array,
  plaintext: Uint8Array,
  aad: Uint8Array = new Uint8Array(0),
): Uint8Array {
  if (key.length !== 32) throw new Error("ChaCha20-Poly1305 key must be 32 bytes.");
  if (nonce.length !== 12) throw new Error("ChaCha20-Poly1305 nonce must be 12 bytes.");

  const polyKey = chacha20Block(key, 0, nonce).subarray(0, 32);
  const ciphertext = chacha20Xor(key, 1, nonce, plaintext);
  const macInput = buildPoly1305Input(aad, ciphertext);
  const tag = poly1305Mac(polyKey, macInput);

  return concatBytes(ciphertext, tag);
}

export function decryptChaCha20Poly1305(
  key: Uint8Array,
  nonce: Uint8Array,
  ciphertextWithTag: Uint8Array,
  aad: Uint8Array = new Uint8Array(0),
): Uint8Array {
  if (key.length !== 32) throw new Error("ChaCha20-Poly1305 key must be 32 bytes.");
  if (nonce.length !== 12) throw new Error("ChaCha20-Poly1305 nonce must be 12 bytes.");
  if (ciphertextWithTag.length < 16) {
    throw new Error("ChaCha20-Poly1305 ciphertext too short.");
  }

  const ciphertext = ciphertextWithTag.subarray(0, ciphertextWithTag.length - 16);
  const receivedTag = ciphertextWithTag.subarray(ciphertextWithTag.length - 16);
  const polyKey = chacha20Block(key, 0, nonce).subarray(0, 32);
  const expectedTag = poly1305Mac(polyKey, buildPoly1305Input(aad, ciphertext));

  if (!constantTimeEqual(receivedTag, expectedTag)) {
    throw new Error("E2EE authentication tag verification failed.");
  }

  return chacha20Xor(key, 1, nonce, ciphertext);
}

export function deriveTunnelId(hostPublicKey: Uint8Array): string {
  const digest = sha256(concatBytes(TUNNEL_ID_DOMAIN, hostPublicKey));
  return encodeBase64Url(digest.subarray(0, 16));
}

export function generateE2eeIdentity(): E2eeIdentity {
  const privateKey = randomBytes(32);
  const publicKey = x25519.getPublicKey(privateKey);
  return {
    privateKey,
    publicKey,
    tunnelId: deriveTunnelId(publicKey),
  };
}

export function identityFromPrivateKey(privateKey: Uint8Array): E2eeIdentity {
  if (privateKey.length !== 32) {
    throw new Error("X25519 private key must be 32 bytes.");
  }
  const publicKey = x25519.getPublicKey(privateKey);
  return {
    privateKey: new Uint8Array(privateKey),
    publicKey,
    tunnelId: deriveTunnelId(publicKey),
  };
}

export function formatE2eeEndpointUrl(input: {
  readonly relayUrl: string;
  readonly hostPublicKey: Uint8Array;
}): string {
  const parsed = new URL(input.relayUrl);
  const httpProtocol =
    parsed.protocol === "ws:" ? "http:" : parsed.protocol === "wss:" ? "https:" : parsed.protocol;
  const tunnelId = deriveTunnelId(input.hostPublicKey);
  const pubB64 = encodeBase64Url(input.hostPublicKey);
  return `${httpProtocol}//${parsed.host}${E2EE_PATH_PREFIX}${tunnelId}__${pubB64}`;
}

export function parseE2eeEndpointUrl(rawUrl: string): E2eeEndpoint | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (!parsed.pathname.startsWith(E2EE_PATH_PREFIX)) {
    return null;
  }
  const rest = parsed.pathname.slice(E2EE_PATH_PREFIX.length);
  const slashIdx = rest.indexOf("/");
  const token = slashIdx === -1 ? rest : rest.slice(0, slashIdx);
  const sepIdx = token.indexOf("__");
  if (sepIdx <= 0 || sepIdx >= token.length - 2) {
    return null;
  }
  const tunnelId = token.slice(0, sepIdx);
  const hostPublicKeyBase64Url = token.slice(sepIdx + 2);
  let hostPublicKey: Uint8Array;
  try {
    hostPublicKey = decodeBase64Url(hostPublicKeyBase64Url);
  } catch {
    return null;
  }
  if (hostPublicKey.length !== 32) {
    return null;
  }
  if (deriveTunnelId(hostPublicKey) !== tunnelId) {
    return null;
  }

  const wsProtocol = parsed.protocol === "http:" || parsed.protocol === "ws:" ? "ws:" : "wss:";
  const httpProtocol = wsProtocol === "ws:" ? "http:" : "https:";
  const innerPathname = slashIdx === -1 ? "/" : rest.slice(slashIdx) || "/";
  const innerPath = `${innerPathname}${parsed.search}`;

  return {
    relayOrigin: `${httpProtocol}//${parsed.host}`,
    relayWsUrl: `${wsProtocol}//${parsed.host}/client?tunnelId=${encodeURIComponent(tunnelId)}`,
    tunnelId,
    hostPublicKey,
    hostPublicKeyBase64Url,
    innerPath,
  };
}

export function isE2eeEndpointUrl(rawUrl: string): boolean {
  return parseE2eeEndpointUrl(rawUrl) !== null;
}

export function resolveE2eeRelativeUrl(httpBaseUrl: string, relativeUrl: string): string | null {
  try {
    if (/^[a-z][a-z\d+.-]*:/i.test(relativeUrl)) {
      return new URL(relativeUrl).toString();
    }
    const e2ee = parseE2eeEndpointUrl(httpBaseUrl);
    if (!e2ee) {
      return new URL(relativeUrl, httpBaseUrl).toString();
    }
    const base = new URL(httpBaseUrl);
    const resolved = new URL(relativeUrl, "http://e2ee.invalid");
    base.pathname = `${E2EE_PATH_PREFIX}${e2ee.tunnelId}__${e2ee.hostPublicKeyBase64Url}${resolved.pathname}`;
    base.search = resolved.search;
    base.hash = resolved.hash;
    return base.toString();
  } catch {
    return null;
  }
}

function deriveSessionKeys(input: {
  readonly tunnelId: string;
  readonly hostPublicKey: Uint8Array;
  readonly clientEphemeralPub: Uint8Array;
  readonly serverEphemeralPub: Uint8Array;
  readonly clientNonce: Uint8Array;
  readonly serverNonce: Uint8Array;
  readonly staticDh: Uint8Array;
  readonly ephemeralDh: Uint8Array;
}): {
  readonly clientToServerKey: Uint8Array;
  readonly serverToClientKey: Uint8Array;
  readonly confirmTag: Uint8Array;
} {
  const transcriptHash = sha256(
    concatBytes(
      HANDSHAKE_DOMAIN,
      utf8Encoder.encode(input.tunnelId),
      input.hostPublicKey,
      input.clientEphemeralPub,
      input.serverEphemeralPub,
      input.clientNonce,
      input.serverNonce,
    ),
  );
  const ikm = concatBytes(input.staticDh, input.ephemeralDh);
  const okm = hkdf(sha256, ikm, transcriptHash, HKDF_INFO, 64);
  const clientToServerKey = okm.subarray(0, 32);
  const serverToClientKey = okm.subarray(32, 64);
  const confirmTag = hmac(
    sha256,
    serverToClientKey,
    concatBytes(SERVER_CONFIRM_LABEL, transcriptHash),
  );
  return { clientToServerKey, serverToClientKey, confirmTag };
}

export interface PendingClientHandshake {
  readonly tunnelId: string;
  readonly hostPublicKey: Uint8Array;
  readonly clientEphemeralPriv: Uint8Array;
  readonly clientEphemeralPub: Uint8Array;
  readonly clientNonce: Uint8Array;
  readonly message: E2eeClientHello;
}

export function createClientHello(input: {
  readonly tunnelId: string;
  readonly hostPublicKey: Uint8Array;
}): PendingClientHandshake {
  const clientEphemeralPriv = randomBytes(32);
  const clientEphemeralPub = x25519.getPublicKey(clientEphemeralPriv);
  const clientNonce = randomBytes(24);
  return {
    tunnelId: input.tunnelId,
    hostPublicKey: new Uint8Array(input.hostPublicKey),
    clientEphemeralPriv,
    clientEphemeralPub,
    clientNonce,
    message: {
      type: "client_hello",
      v: E2EE_PROTOCOL_VERSION,
      clientEphemeralPub: encodeBase64Url(clientEphemeralPub),
      clientNonce: encodeBase64Url(clientNonce),
    },
  };
}

export function acceptClientHello(input: {
  readonly identity: E2eeIdentity;
  readonly hello: E2eeClientHello;
}): {
  readonly message: E2eeServerHello;
  readonly cipher: E2eeCipherState;
} {
  if (input.hello.v !== E2EE_PROTOCOL_VERSION) {
    throw new Error(`Unsupported E2EE protocol version: ${String(input.hello.v)}`);
  }
  const clientEphemeralPub = decodeBase64Url(input.hello.clientEphemeralPub);
  const clientNonce = decodeBase64Url(input.hello.clientNonce);
  if (clientEphemeralPub.length !== 32 || clientNonce.length !== 24) {
    throw new Error("Invalid E2EE client_hello key or nonce length.");
  }

  const serverEphemeralPriv = randomBytes(32);
  const serverEphemeralPub = x25519.getPublicKey(serverEphemeralPriv);
  const serverNonce = randomBytes(24);

  const staticDh = x25519.getSharedSecret(input.identity.privateKey, clientEphemeralPub);
  const ephemeralDh = x25519.getSharedSecret(serverEphemeralPriv, clientEphemeralPub);

  const { clientToServerKey, serverToClientKey, confirmTag } = deriveSessionKeys({
    tunnelId: input.identity.tunnelId,
    hostPublicKey: input.identity.publicKey,
    clientEphemeralPub,
    serverEphemeralPub,
    clientNonce,
    serverNonce,
    staticDh,
    ephemeralDh,
  });

  return {
    message: {
      type: "server_hello",
      v: E2EE_PROTOCOL_VERSION,
      serverEphemeralPub: encodeBase64Url(serverEphemeralPub),
      serverNonce: encodeBase64Url(serverNonce),
      confirmTag: encodeBase64Url(confirmTag),
    },
    cipher: new E2eeCipherState(serverToClientKey, clientToServerKey, input.identity.tunnelId),
  };
}

export function completeServerHello(input: {
  readonly pending: PendingClientHandshake;
  readonly hello: E2eeServerHello;
}): E2eeCipherState {
  if (input.hello.v !== E2EE_PROTOCOL_VERSION) {
    throw new Error(`Unsupported E2EE protocol version: ${String(input.hello.v)}`);
  }
  const serverEphemeralPub = decodeBase64Url(input.hello.serverEphemeralPub);
  const serverNonce = decodeBase64Url(input.hello.serverNonce);
  const receivedTag = decodeBase64Url(input.hello.confirmTag);
  if (serverEphemeralPub.length !== 32 || serverNonce.length !== 24 || receivedTag.length !== 32) {
    throw new Error("Invalid E2EE server_hello parameters.");
  }

  const staticDh = x25519.getSharedSecret(
    input.pending.clientEphemeralPriv,
    input.pending.hostPublicKey,
  );
  const ephemeralDh = x25519.getSharedSecret(input.pending.clientEphemeralPriv, serverEphemeralPub);

  const { clientToServerKey, serverToClientKey, confirmTag } = deriveSessionKeys({
    tunnelId: input.pending.tunnelId,
    hostPublicKey: input.pending.hostPublicKey,
    clientEphemeralPub: input.pending.clientEphemeralPub,
    serverEphemeralPub,
    clientNonce: input.pending.clientNonce,
    serverNonce,
    staticDh,
    ephemeralDh,
  });

  if (!constantTimeEqual(receivedTag, confirmTag)) {
    throw new Error("E2EE server authentication failed: host key mismatch or tampered handshake.");
  }

  return new E2eeCipherState(clientToServerKey, serverToClientKey, input.pending.tunnelId);
}

function makeSequenceNonce(seq: number): Uint8Array {
  const nonce = new Uint8Array(12);
  writeU64LE(nonce, 4, seq);
  return nonce;
}

export class E2eeCipherState {
  private sendSeq = 0;
  private recvSeq = 0;
  private readonly aadPrefix: Uint8Array;
  private readonly sendKey: Uint8Array;
  private readonly recvKey: Uint8Array;

  constructor(sendKey: Uint8Array, recvKey: Uint8Array, tunnelId: string) {
    this.sendKey = sendKey;
    this.recvKey = recvKey;
    this.aadPrefix = utf8Encoder.encode(`t3e2ee:${tunnelId}:`);
  }

  encryptFrame(frame: E2eeTunnelFrame): E2eeCipherFrame {
    const seq = this.sendSeq;
    this.sendSeq += 1;
    const nonce = makeSequenceNonce(seq);
    const aad = concatBytes(this.aadPrefix, nonce);
    const plaintext = utf8Encoder.encode(JSON.stringify(frame));
    const sealed = encryptChaCha20Poly1305(this.sendKey, nonce, plaintext, aad);
    return {
      type: "cipher",
      seq,
      data: encodeBase64(sealed),
    };
  }

  decryptFrame(wire: E2eeCipherFrame): E2eeTunnelFrame {
    if (wire.seq !== this.recvSeq) {
      throw new Error(`E2EE sequence mismatch: expected ${this.recvSeq}, received ${wire.seq}.`);
    }
    const nonce = makeSequenceNonce(wire.seq);
    const aad = concatBytes(this.aadPrefix, nonce);
    const sealed = decodeBase64(wire.data);
    const plaintext = decryptChaCha20Poly1305(this.recvKey, nonce, sealed, aad);
    this.recvSeq += 1;
    return JSON.parse(utf8Decoder.decode(plaintext)) as E2eeTunnelFrame;
  }
}
