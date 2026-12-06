import { createPreviewTunnelUrlReader } from "@t3tools/client-runtime/state/previewTunnel";

import { ensureE2eeLoopbackUrl } from "../lib/e2eeLoopbackProxy";
import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "./atom-registry";
import { environmentSession } from "./session";

const rawReadPreviewTunnelUrl = createPreviewTunnelUrlReader({
  runtime: connectionAtomRuntime,
  registry: appAtomRegistry,
  preparedConnectionAtom: environmentSession.preparedConnectionValueAtom,
});

/** The environment's tunnel WebSocket URL with a live media ticket, or null when unreachable. */
export const readPreviewTunnelUrl = async (
  environmentId: Parameters<typeof rawReadPreviewTunnelUrl>[0],
) => {
  const url = await rawReadPreviewTunnelUrl(environmentId);
  if (url === null) return null;
  if (!url.includes("/__t3_e2ee/")) return url;
  const httpEquivalent = url.replace(/^ws(s?):/i, "http$1:");
  const proxied = await ensureE2eeLoopbackUrl(httpEquivalent);
  return proxied.replace(/^http/i, "ws");
};
