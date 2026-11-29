import type { ManagedPolicySummary } from "@t3tools/contracts/managedPolicy";
import type { TelemetryTier } from "@t3tools/contracts/settings";
import { nodeProcessRuntimeAttributes } from "@t3tools/shared/observability";
import * as RelayTracing from "@t3tools/shared/relayTracing";
import type * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

export const allowedFor = (
  _env: Readonly<Record<string, string | undefined>>,
  _policy: ManagedPolicySummary | undefined,
  _configuredTier?: TelemetryTier,
) => false;

export const relayLayer = <E = never, R = never>(
  _resource: Omit<RelayTracing.RelayClientTracingResource, "serviceInstanceId">,
  _savedTier?: (set: (tier: TelemetryTier) => void) => Effect.Effect<void, E, R>,
  _tracingConfig?: RelayTracing.RelayClientTracingConfig | null,
) => Layer.succeed(RelayTracing.RelayClientTracer, Option.none());

export const layerHeadlessRelayClient = relayLayer({
  serviceName: "t3code-server",
  runtime: "node",
  attributes: nodeProcessRuntimeAttributes(),
  client: "headless-cli",
});

export const layerServerRelayBroker = relayLayer({
  serviceName: "t3code-server",
  runtime: "node",
  attributes: nodeProcessRuntimeAttributes(),
  client: "environment-server",
  component: "relay-broker",
});
