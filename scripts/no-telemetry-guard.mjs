#!/usr/bin/env node
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const root = NodePath.resolve(import.meta.dirname, "..");
const configPath = NodePath.join(root, "fork/no-telemetry-guard.json");
const config = JSON.parse(NodeFS.readFileSync(configPath, "utf8"));
const args = new Set(process.argv.slice(2));
const strict = args.has("--strict") || config.strict === true;
const scanDist = args.has("--dist");

const read = (file) => {
  const full = NodePath.join(root, file);
  if (!NodeFS.existsSync(full)) return null;
  return NodeFS.readFileSync(full, "utf8");
};

const lineOf = (content, pattern) => {
  const regex = new RegExp(
    pattern.source,
    pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`,
  );
  const lines = content.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    regex.lastIndex = 0;
    if (regex.test(lines[i])) return i + 1;
  }
  return null;
};

const fileCheck =
  (id, phase, file, required = [], forbidden = []) =>
  () => {
    const content = read(file);
    if (content === null) return [`${file}: missing`];
    const issues = [];
    for (const pattern of required) {
      if (!pattern.test(content)) issues.push(`${file}: missing ${pattern}`);
    }
    for (const pattern of forbidden) {
      const line = lineOf(content, pattern);
      if (line !== null) issues.push(`${file}:${line}: still contains ${pattern}`);
    }
    return issues;
  };

const walk = (dir, output = []) => {
  const full = NodePath.join(root, dir);
  if (!NodeFS.existsSync(full)) return output;
  for (const entry of NodeFS.readdirSync(full, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist" || entry.name.startsWith("dist-"))
      continue;
    if (entry.name === ".repos" || entry.name === "fixtures" || entry.name === "translations")
      continue;
    const relative = NodePath.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(relative, output);
      continue;
    }
    if (!/\.(?:ts|tsx|js|mjs|cjs|json)$/u.test(entry.name)) continue;
    if (/\.(?:test|spec)\./u.test(entry.name)) continue;
    output.push(relative);
  }
  return output;
};

const literalScan = (dirs, patterns) => () => {
  const regexes = patterns.map((pattern) => new RegExp(pattern, "g"));
  const issues = [];
  for (const file of dirs.flatMap((dir) => walk(dir))) {
    const content = read(file);
    for (const regex of regexes) {
      const line = lineOf(content, regex);
      if (line !== null) issues.push(`${file}:${line}: forbidden ${regex}`);
    }
  }
  return issues;
};

const SCANNABLE_BUILT_EXTENSIONS = new Set([
  ".js",
  ".mjs",
  ".cjs",
  ".json",
  ".map",
  ".html",
  ".css",
  ".txt",
  ".plist",
  ".xml",
  ".gradle",
]);

const builtScan = () => {
  const patterns = config.forbiddenBuiltPatterns.map((pattern) => new RegExp(pattern, "g"));
  const dirs = [
    "apps/web/dist",
    "apps/server/dist",
    "apps/server/dist-exe",
    "apps/desktop/dist",
    "apps/desktop/dist-electron",
    "apps/mobile/dist",
    "apps/mobile/ios",
    "apps/mobile/android",
    "apps/marketing/dist",
  ];
  const present = dirs.filter((dir) => NodeFS.existsSync(NodePath.join(root, dir)));
  if (present.length === 0) return ["no build artifact directory found; run --dist after a build"];
  const issues = [];
  let scanned = 0;
  for (const dir of present) {
    const full = NodePath.join(root, dir);
    if (!NodeFS.existsSync(full)) continue;
    const entries = [];
    const visit = (entry) => {
      for (const item of NodeFS.readdirSync(entry, { withFileTypes: true })) {
        if (item.name === "node_modules" || item.name === "Pods" || item.name === "build") continue;
        const itemPath = NodePath.join(entry, item.name);
        if (item.isDirectory()) visit(itemPath);
        else if (SCANNABLE_BUILT_EXTENSIONS.has(NodePath.extname(item.name).toLowerCase())) {
          entries.push(itemPath);
        }
      }
    };
    visit(full);
    scanned += entries.length;
    for (const entry of entries) {
      const content = NodeFS.readFileSync(entry, "utf8");
      for (const regex of patterns) {
        const line = lineOf(content, regex);
        if (line !== null)
          issues.push(`${NodePath.relative(root, entry)}:${line}: forbidden ${regex}`);
      }
    }
  }
  if (scanned === 0) return ["build artifact directories are empty; run --dist after a build"];
  return issues;
};

const checks = [
  {
    id: "feedback-capability-disabled",
    phase: "current",
    run: fileCheck(
      "feedback-capability-disabled",
      "current",
      "apps/server/src/environment/ServerEnvironment.ts",
      [/\bagentFeedback:\s*false\b/],
      [/\bagentFeedback:\s*true\b/],
    ),
  },
  {
    id: "feedback-mcp-tool-hidden",
    phase: "current",
    run: fileCheck(
      "feedback-mcp-tool-hidden",
      "current",
      "apps/server/src/mcp/McpInvocationContext.ts",
      [/export const hiddenWhileFeedbackOff = \(\): boolean => false;/],
      [/scope\?\.agentFeedback/u],
    ),
  },
  {
    id: "feedback-cli-removed",
    phase: "current",
    run: fileCheck(
      "feedback-cli-removed",
      "current",
      "apps/server/src/binCli.ts",
      [],
      [/feedbackCommand/u],
    ),
  },
  {
    id: "feedback-cli-command-list-synced",
    phase: "current",
    run: fileCheck(
      "feedback-cli-command-list-synced",
      "current",
      "apps/server/src/feedback/FeedbackReport.ts",
      [],
      [/["']t3 feedback(?: list)?["']/u],
    ),
  },
  {
    id: "feedback-provider-instructions-disabled",
    phase: "current",
    run: fileCheck(
      "feedback-provider-instructions-disabled",
      "current",
      "apps/server/src/orchestration-v2/ProviderSessionManager.ts",
      [/const agentFeedbackMode = Effect\.succeed\("off" as const\);/],
      [/settings\.agentFeedback\.mode/u],
    ),
  },
  {
    id: "analytics-service-no-op",
    phase: "current",
    run: fileCheck(
      "analytics-service-no-op",
      "current",
      "apps/server/src/telemetry/AnalyticsService.ts",
      [/\blayer\s*=\s*Layer\.succeed\(\s*AnalyticsService/u],
      [
        /\bgetTelemetryIdentity\b/u,
        /HttpClientRequest\.post/u,
        /T3CODE_TELEMETRY_KEY/u,
        /ingest\.t3\.codes/u,
      ],
    ),
  },
  {
    id: "server-owner-read-removed",
    phase: "current",
    run: fileCheck(
      "server-owner-read-removed",
      "current",
      "apps/server/src/serverRuntimeStartup.ts",
      [],
      [/getServerOwners/u, /recordOwners/u],
    ),
  },
  {
    id: "client-owner-params-removed",
    phase: "current",
    run: fileCheck(
      "client-owner-params-removed",
      "current",
      "packages/client-runtime/src/authorization/remote.ts",
      [],
      [/readClientOwnerParams/u, /\bclientOwner\b/u, /\bclientDevice\b/u],
    ),
  },
  {
    id: "client-owner-params-removed-direct",
    phase: "current",
    run: fileCheck(
      "client-owner-params-removed-direct",
      "current",
      "packages/client-runtime/src/connection/resolver.ts",
      [],
      [/ClientOwnerParams/u, /readClientOwnerParams/u, /\bowners\b/u],
    ),
  },
  {
    id: "relay-tracing-disabled",
    phase: "current",
    run: fileCheck(
      "relay-tracing-disabled",
      "current",
      "packages/shared/src/relayTracing.ts",
      [/Layer\.succeed\(RelayClientTracer,\s*Option\.none\(\)\)/u],
      [/OtlpTracer\.layer/u, /X-Axiom-Dataset/u],
    ),
  },
  {
    id: "browser-otlp-exporter-removed",
    phase: "current",
    run: fileCheck(
      "browser-otlp-exporter-removed",
      "current",
      "apps/web/src/observability/clientTracing.ts",
      [],
      [/OtlpTracer\.make/u, /v1\/traces/u],
    ),
  },
  {
    id: "server-otlp-exporters-removed",
    phase: "current",
    run: fileCheck(
      "server-otlp-exporters-removed",
      "current",
      "apps/server/src/observability/Observability.ts",
      [/makeLocalFileTracer/u],
      [/OtlpTracer/u, /OtlpMetrics/u, /OtlpLogger/u, /\/v1\/(?:traces|metrics|logs)/u],
    ),
  },
  {
    id: "server-log-otlp-exporter-removed",
    phase: "current",
    run: fileCheck(
      "server-log-otlp-exporter-removed",
      "current",
      "apps/server/src/serverLogger.ts",
      [],
      [/OtlpLogger/u, /\/v1\/logs/u],
    ),
  },
  {
    id: "server-http-otlp-proxy-removed",
    phase: "current",
    run: fileCheck(
      "server-http-otlp-proxy-removed",
      "current",
      "apps/server/src/http.ts",
      [],
      [
        /OtlpTracer/u,
        /OtlpSerialization/u,
        /decodeOtlpTraceRecords/u,
        /OTLP_TRACES_PROXY_PATH/u,
        /api\/observability\/v1\/traces/u,
      ],
    ),
  },
  {
    id: "desktop-otlp-bootstrap-removed",
    phase: "current",
    run: fileCheck(
      "desktop-otlp-bootstrap-removed",
      "current",
      "apps/desktop/src/app/DesktopObservability.ts",
      [/bootstrapUrl:\s*undefined/u],
      [/bootstrapUrl:\s*["']https?:/u, /ingest\.t3\.codes/u, /api\.axiom\.co/u],
    ),
  },
  {
    id: "mobile-tracing-disabled",
    phase: "current",
    run: fileCheck(
      "mobile-tracing-disabled",
      "current",
      "apps/mobile/src/features/observability/tracing.ts",
      [
        /resolveTracingConfig\(\): TracingConfig \| null \{\s*return null;/su,
        /Layer\.succeed\(RelayTracing\.RelayClientTracer,\s*Option\.none\(\)\)/u,
      ],
      [/OtlpTracer/u, /api\.axiom\.co/u, /tracesUrl:\s*["']/u],
    ),
  },
  {
    id: "mobile-observe-removed",
    phase: "current",
    run: fileCheck(
      "mobile-observe-removed",
      "current",
      "apps/mobile/package.json",
      [],
      [/expo-observe/u],
    ),
  },
  {
    id: "no-forbidden-source-literals",
    phase: "current",
    run: literalScan(["apps", "packages"], config.forbiddenSourcePatterns),
  },
];

if (scanDist) {
  checks.push({ id: "no-forbidden-built-literals", phase: "current", run: builtScan });
}

const failed = [];
const pending = [];
for (const check of checks) {
  const enforced = strict || check.phase === "current";
  const issues = check.run();
  if (issues.length === 0) {
    console.log(`PASS  ${check.id}`);
    continue;
  }
  if (!enforced) {
    pending.push(check.id);
    console.log(`TODO  ${check.id} (planned; not blocking until strict mode)`);
    continue;
  }
  failed.push(check.id);
  console.error(`FAIL  ${check.id}`);
  for (const issue of issues) console.error(`      ${issue}`);
}

if (pending.length > 0) {
  console.log(
    `\n${pending.length} planned check(s) are not enforced yet. Set fork/no-telemetry-guard.json strict=true after all phases land.`,
  );
}

if (failed.length > 0) {
  console.error(`\n${failed.length} fork invariant check(s) failed.`);
  process.exitCode = 1;
} else {
  console.log(`\nNo-telemetry guard passed (${strict ? "strict" : "current"} profile).`);
}
