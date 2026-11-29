import type { OtlpEndpointCheckInput, OtlpEndpointCheckResult } from "@t3tools/contracts/server";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

export class OtlpEndpointCheck extends Context.Service<
  OtlpEndpointCheck,
  {
    readonly check: (input: OtlpEndpointCheckInput) => Effect.Effect<OtlpEndpointCheckResult>;
  }
>()("t3/observability/OtlpEndpointCheck") {}

export const layer = Layer.succeed(
  OtlpEndpointCheck,
  OtlpEndpointCheck.of({
    check: Effect.fn("OtlpEndpointCheck.check")(function* () {
      return { _tag: "Unreachable", timedOut: false } as const;
    }),
  }),
);
