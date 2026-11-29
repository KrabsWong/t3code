import { parseE2eeEndpointUrl } from "@t3tools/shared/e2ee";
import { buildHostedPairingUrl } from "../../hostedPairing";
import { setPairingTokenOnUrl } from "@t3tools/shared/remote";

export function resolveDesktopPairingUrl(endpointUrl: string, credential: string): string {
  const url = new URL(endpointUrl);
  const e2ee = parseE2eeEndpointUrl(endpointUrl);
  url.pathname = e2ee ? `/__t3_e2ee/${e2ee.tunnelId}__${e2ee.hostPublicKeyBase64Url}` : "/pair";
  return setPairingTokenOnUrl(url, credential).toString();
}

export function resolveHostedPairingUrl(endpointUrl: string, credential: string): string | null {
  if (parseE2eeEndpointUrl(endpointUrl) !== null) {
    return null;
  }
  const url = new URL(endpointUrl);
  if (url.protocol !== "https:") {
    return null;
  }

  return buildHostedPairingUrl({
    host: endpointUrl,
    token: credential,
  });
}
