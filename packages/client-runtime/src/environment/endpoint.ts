import { parseE2eeEndpointUrl } from "@t3tools/shared/e2ee";

export * from "@t3tools/shared/advertisedEndpoint";

export const environmentEndpointUrl = (httpBaseUrl: string, pathname: string): string => {
  const e2ee = parseE2eeEndpointUrl(httpBaseUrl);
  const url = new URL(httpBaseUrl);
  if (e2ee) {
    const normalizedPath = pathname.startsWith("/") ? pathname : `/${pathname}`;
    url.pathname = `/__t3_e2ee/${e2ee.tunnelId}__${e2ee.hostPublicKeyBase64Url}${normalizedPath}`;
  } else {
    url.pathname = pathname;
  }
  url.search = "";
  url.hash = "";
  return url.toString();
};
