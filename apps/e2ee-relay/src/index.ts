import { createE2eeRelayServer } from "./server.ts";

const host = process.env.HOST?.trim() || "0.0.0.0";
const port = Number.parseInt(process.env.PORT?.trim() || "8787", 10);
const hostAuthToken = process.env.E2EE_RELAY_TOKEN?.trim() || undefined;

const relay = await createE2eeRelayServer({
  host,
  port,
  ...(hostAuthToken ? { hostAuthToken } : {}),
});

console.log(`[e2ee-relay] listening on ${relay.url} (zero-knowledge mode)`);
if (hostAuthToken) {
  console.log("[e2ee-relay] host registration requires E2EE_RELAY_TOKEN");
}

const shutdown = () => {
  void relay.close().finally(() => process.exit(0));
};
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
