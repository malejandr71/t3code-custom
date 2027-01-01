import * as Effect from "effect/Effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as Layer from "effect/Layer";

import { ServerConfig } from "../config.ts";
import {
  addDecepticonFinding,
  appendOperatorMessage,
  buildDecepticonReports,
  createBlueIncident,
  createDecepticonEngagement,
  executeDecepticonTerminalCommand,
  getDecepticonOverview,
  getDecepticonRuntimeStatus,
  ingestBlueEvent,
  listDecepticonSpecialists,
  readDecepticonSpecialistPrompt,
  recordSpecialistRun,
  searchBlueEvents,
  selectActiveEngagement,
  updateBlueIncidentStatus,
  updatePlanDocument,
  upsertObjective,
  type DecepticonBlueIncident,
  type DecepticonMode,
  type FindingSeverity,
  type ObjectiveStatus,
  type SpecialistRunStatus,
} from "./DecepticonRuntime.ts";
import {
  getMoltskinStatus,
  installMoltskinKernel,
  proxyMoltskinRequest,
  startMoltskinDaemon,
  stopMoltskinDaemon,
} from "./MoltskinRuntime.ts";

function parseRequestUrl(request: HttpServerRequest.HttpServerRequest): URL {
  return new URL(request.url, "http://localhost");
}

function readJsonBody(request: HttpServerRequest.HttpServerRequest) {
  return request.json.pipe(
    Effect.map((value) =>
      value && typeof value === "object" && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : {},
    ),
    Effect.orElseSucceed(() => ({}) as Record<string, unknown>),
  );
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function asStringArray(value: unknown): ReadonlyArray<string> {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
}

function asMode(value: unknown, fallback: DecepticonMode = "red"): DecepticonMode {
  return value === "plan" || value === "red" || value === "blue" ? value : fallback;
}

function asSeverity(value: unknown, fallback: FindingSeverity = "medium"): FindingSeverity {
  return value === "critical" ||
    value === "high" ||
    value === "medium" ||
    value === "low" ||
    value === "info"
    ? value
    : fallback;
}

function asObjectiveStatus(value: unknown, fallback: ObjectiveStatus = "pending"): ObjectiveStatus {
  return value === "pending" || value === "in_progress" || value === "done" || value === "blocked"
    ? value
    : fallback;
}

function asRunStatus(
  value: unknown,
  fallback: SpecialistRunStatus = "running",
): SpecialistRunStatus {
  return value === "queued" || value === "running" || value === "done" || value === "failed"
    ? value
    : fallback;
}

function asIncidentStatus(
  value: unknown,
  fallback: DecepticonBlueIncident["status"] = "investigating",
): DecepticonBlueIncident["status"] {
  return value === "open" ||
    value === "investigating" ||
    value === "contained" ||
    value === "resolved"
    ? value
    : fallback;
}

const moltskinStatusRoute = HttpRouter.add(
  "GET",
  "/api/okaab/moltskin/status",
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    const status = yield* Effect.promise(() => getMoltskinStatus(config.baseDir));
    return HttpServerResponse.jsonUnsafe(status, {
      status: 200,
      headers: { "cache-control": "no-store" },
    });
  }),
);

const moltskinStartRoute = HttpRouter.add(
  "POST",
  "/api/okaab/moltskin/start",
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    const status = yield* Effect.promise(() => startMoltskinDaemon(config.baseDir));
    return HttpServerResponse.jsonUnsafe(status, {
      status: 200,
      headers: { "cache-control": "no-store" },
    });
  }),
);

const moltskinStopRoute = HttpRouter.add(
  "POST",
  "/api/okaab/moltskin/stop",
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    const status = yield* Effect.promise(() => stopMoltskinDaemon(config.baseDir));
    return HttpServerResponse.jsonUnsafe(status, {
      status: 200,
      headers: { "cache-control": "no-store" },
    });
  }),
);

const moltskinInstallKernelRoute = HttpRouter.add(
  "POST",
  "/api/okaab/moltskin/install-kernel",
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    const result = yield* Effect.promise(() => installMoltskinKernel(config.baseDir));
    return HttpServerResponse.jsonUnsafe(result, {
      status: result.ok ? 200 : 500,
      headers: { "cache-control": "no-store" },
    });
  }),
);

const handleMoltskinProxy = Effect.gen(function* () {
  const config = yield* ServerConfig;
  const request = yield* HttpServerRequest.HttpServerRequest;
  const parsed = parseRequestUrl(request);
  const prefix = "/api/okaab/moltskin-ui";
  let subPath = parsed.pathname.slice(prefix.length);
  if (!subPath) subPath = "/";

  const rawBody =
    request.method !== "GET" && request.method !== "HEAD"
      ? yield* request.arrayBuffer.pipe(
          Effect.map((buf) => new Uint8Array(buf)),
          Effect.orElseSucceed(() => null),
        )
      : null;

  const proxied = yield* Effect.promise(() =>
    proxyMoltskinRequest({
      baseDir: config.baseDir,
      method: request.method,
      subPath,
      search: parsed.search,
      headers: request.headers as Record<string, string | undefined>,
      body: rawBody,
    }),
  );

  return HttpServerResponse.uint8Array(proxied.body, {
    status: proxied.status,
    headers: proxied.headers,
  });
});

const moltskinUiRootGet = HttpRouter.add("GET", "/api/okaab/moltskin-ui", handleMoltskinProxy);
const moltskinUiWildcardGet = HttpRouter.add(
  "GET",
  "/api/okaab/moltskin-ui/*",
  handleMoltskinProxy,
);
const moltskinUiWildcardPost = HttpRouter.add(
  "POST",
  "/api/okaab/moltskin-ui/*",
  handleMoltskinProxy,
);
const moltskinUiWildcardPut = HttpRouter.add(
  "PUT",
  "/api/okaab/moltskin-ui/*",
  handleMoltskinProxy,
);
const moltskinUiWildcardPatch = HttpRouter.add(
  "PATCH",
  "/api/okaab/moltskin-ui/*",
  handleMoltskinProxy,
);
const moltskinUiWildcardDelete = HttpRouter.add(
  "DELETE",
  "/api/okaab/moltskin-ui/*",
  handleMoltskinProxy,
);

const decepticonStatusRoute = HttpRouter.add(
  "GET",
  "/api/okaab/decepticon/status",
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    const status = yield* Effect.promise(() => getDecepticonRuntimeStatus(config.baseDir));
    return HttpServerResponse.jsonUnsafe(status, {
      status: 200,
      headers: { "cache-control": "no-store" },
    });
  }),
);

const decepticonOverviewRoute = HttpRouter.add(
  "GET",
  "/api/okaab/decepticon/overview",
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    const overview = yield* Effect.promise(() => getDecepticonOverview(config.baseDir));
    return HttpServerResponse.jsonUnsafe(overview, {
      status: 200,
      headers: { "cache-control": "no-store" },
    });
  }),
);

const decepticonSpecialistsRoute = HttpRouter.add(
  "GET",
  "/api/okaab/decepticon/specialists",
  Effect.sync(() =>
    HttpServerResponse.jsonUnsafe(
      { specialists: listDecepticonSpecialists() },
      { status: 200, headers: { "cache-control": "no-store" } },
    ),
  ),
);

const decepticonSpecialistPromptRoute = HttpRouter.add(
  "GET",
  "/api/okaab/decepticon/specialists/*",
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const pathname = parseRequestUrl(request).pathname.replace(/\/+$/, "");
    const specialistId = decodeURIComponent(
      pathname.slice("/api/okaab/decepticon/specialists/".length).split("/")[0] ?? "",
    );
    const data = yield* Effect.promise(() => readDecepticonSpecialistPrompt(specialistId));
    if (!data) {
      return HttpServerResponse.jsonUnsafe({ error: "Specialist not found." }, { status: 404 });
    }
    return HttpServerResponse.jsonUnsafe(data, { status: 200 });
  }),
);

const decepticonCreateEngagementRoute = HttpRouter.add(
  "POST",
  "/api/okaab/decepticon/engagements",
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    const request = yield* HttpServerRequest.HttpServerRequest;
    const body = yield* readJsonBody(request);
    const target = asString(body.target).trim();
    if (!target) {
      return HttpServerResponse.jsonUnsafe({ error: "target is required." }, { status: 400 });
    }
    const engagement = yield* Effect.promise(() =>
      createDecepticonEngagement(config.baseDir, {
        name: asString(body.name, target),
        target,
        scope: asStringArray(body.scope),
        outOfScope: asStringArray(body.outOfScope),
        roe: asString(body.roe),
        mode: asMode(body.mode, "plan"),
      }),
    );
    return HttpServerResponse.jsonUnsafe({ engagement }, { status: 201 });
  }),
);

const decepticonEngagementSubPostRoute = HttpRouter.add(
  "POST",
  "/api/okaab/decepticon/engagements/*",
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    const request = yield* HttpServerRequest.HttpServerRequest;
    const pathname = parseRequestUrl(request).pathname.replace(/\/+$/, "");
    const suffix = pathname.slice("/api/okaab/decepticon/engagements/".length);
    const parts = suffix
      .split("/")
      .filter(Boolean)
      .map((p) => decodeURIComponent(p));
    const engagementId = parts[0];
    const action = parts[1];
    if (!engagementId || !action) {
      return HttpServerResponse.jsonUnsafe({ error: "Invalid engagement route." }, { status: 404 });
    }
    const body = yield* readJsonBody(request);

    if (action === "select") {
      const engagement = yield* Effect.promise(() =>
        selectActiveEngagement(config.baseDir, engagementId),
      );
      return engagement
        ? HttpServerResponse.jsonUnsafe({ engagement }, { status: 200 })
        : HttpServerResponse.jsonUnsafe({ error: "Engagement not found." }, { status: 404 });
    }

    if (action === "plan-doc") {
      const docId = asString(body.docId).trim();
      if (!docId) {
        return HttpServerResponse.jsonUnsafe({ error: "docId is required." }, { status: 400 });
      }
      const engagement = yield* Effect.promise(() =>
        updatePlanDocument(config.baseDir, engagementId, docId, asString(body.content)),
      );
      return engagement
        ? HttpServerResponse.jsonUnsafe({ engagement }, { status: 200 })
        : HttpServerResponse.jsonUnsafe({ error: "Engagement not found." }, { status: 404 });
    }

    if (action === "objectives") {
      const code = asString(body.code).trim();
      const title = asString(body.title).trim();
      if (!code || !title) {
        return HttpServerResponse.jsonUnsafe(
          { error: "code and title are required." },
          { status: 400 },
        );
      }
      const engagement = yield* Effect.promise(() =>
        upsertObjective(config.baseDir, engagementId, {
          ...(typeof body.id === "string" ? { id: body.id } : {}),
          code,
          title,
          phase: asString(body.phase, "Operations"),
          status: asObjectiveStatus(body.status, "pending"),
          ...(typeof body.specialist === "string" ? { specialist: body.specialist } : {}),
          dependsOn: asStringArray(body.dependsOn),
          notes: asString(body.notes),
        }),
      );
      return engagement
        ? HttpServerResponse.jsonUnsafe({ engagement }, { status: 200 })
        : HttpServerResponse.jsonUnsafe({ error: "Engagement not found." }, { status: 404 });
    }

    if (action === "specialists") {
      const specialistId = asString(body.specialistId).trim();
      const title = asString(body.title).trim();
      if (!specialistId || !title) {
        return HttpServerResponse.jsonUnsafe(
          { error: "specialistId and title are required." },
          { status: 400 },
        );
      }
      const engagement = yield* Effect.promise(() =>
        recordSpecialistRun(config.baseDir, engagementId, {
          ...(typeof body.id === "string" ? { id: body.id } : {}),
          specialistId,
          title,
          summary: asString(body.summary),
          detail: asString(body.detail),
          status: asRunStatus(body.status, "running"),
          ...(typeof body.durationSec === "number" ? { durationSec: body.durationSec } : {}),
          ...(typeof body.linkedThreadId === "string"
            ? { linkedThreadId: body.linkedThreadId }
            : {}),
        }),
      );
      return engagement
        ? HttpServerResponse.jsonUnsafe({ engagement }, { status: 200 })
        : HttpServerResponse.jsonUnsafe({ error: "Engagement not found." }, { status: 404 });
    }

    if (action === "message") {
      const message = asString(body.message).trim();
      if (!message) {
        return HttpServerResponse.jsonUnsafe({ error: "message is required." }, { status: 400 });
      }
      const engagement = yield* Effect.promise(() =>
        appendOperatorMessage(config.baseDir, engagementId, {
          mode: asMode(body.mode, "red"),
          message,
          kind: body.kind === "narrative" ? "narrative" : "operator",
        }),
      );
      return engagement
        ? HttpServerResponse.jsonUnsafe({ engagement }, { status: 200 })
        : HttpServerResponse.jsonUnsafe({ error: "Engagement not found." }, { status: 404 });
    }

    if (action === "terminal") {
      const command = asString(body.command).trim();
      if (!command) {
        return HttpServerResponse.jsonUnsafe({ error: "command is required." }, { status: 400 });
      }
      const timeoutMs = typeof body.timeoutMs === "number" ? body.timeoutMs : 30_000;
      const result = yield* Effect.promise(() =>
        executeDecepticonTerminalCommand(config.baseDir, engagementId, command, timeoutMs),
      );
      return result
        ? HttpServerResponse.jsonUnsafe(result, { status: 200 })
        : HttpServerResponse.jsonUnsafe({ error: "Engagement not found." }, { status: 404 });
    }

    if (action === "findings") {
      const title = asString(body.title).trim();
      const target = asString(body.target).trim();
      if (!title || !target) {
        return HttpServerResponse.jsonUnsafe(
          { error: "title and target are required." },
          { status: 400 },
        );
      }
      const result = yield* Effect.promise(() =>
        addDecepticonFinding(config.baseDir, engagementId, {
          title,
          severity: asSeverity(body.severity, "medium"),
          ...(typeof body.cvss === "number" ? { cvss: body.cvss } : {}),
          target,
          ...(typeof body.cwe === "string" ? { cwe: body.cwe } : {}),
          ...(typeof body.mitre === "string" ? { mitre: body.mitre } : {}),
          summary: asString(body.summary),
          proof: asString(body.proof),
          ...(typeof body.negativeControl === "string"
            ? { negativeControl: body.negativeControl }
            : {}),
          remediation: asString(body.remediation),
          verified: typeof body.verified === "boolean" ? body.verified : true,
        }),
      );
      return result
        ? HttpServerResponse.jsonUnsafe(result, { status: 201 })
        : HttpServerResponse.jsonUnsafe({ error: "Engagement not found." }, { status: 404 });
    }

    return HttpServerResponse.jsonUnsafe({ error: "Unknown engagement action." }, { status: 404 });
  }),
);

const decepticonEngagementReportsRoute = HttpRouter.add(
  "GET",
  "/api/okaab/decepticon/engagements/*",
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    const request = yield* HttpServerRequest.HttpServerRequest;
    const pathname = parseRequestUrl(request).pathname.replace(/\/+$/, "");
    const suffix = pathname.slice("/api/okaab/decepticon/engagements/".length);
    const parts = suffix
      .split("/")
      .filter(Boolean)
      .map((p) => decodeURIComponent(p));
    const engagementId = parts[0];
    const sub = parts[1];
    const overview = yield* Effect.promise(() => getDecepticonOverview(config.baseDir));
    const engagement = overview.engagements.find((e) => e.id === engagementId);
    if (!engagement) {
      return HttpServerResponse.jsonUnsafe({ error: "Engagement not found." }, { status: 404 });
    }
    if (sub === "reports") {
      return HttpServerResponse.jsonUnsafe(buildDecepticonReports(engagement), {
        status: 200,
        headers: { "cache-control": "no-store" },
      });
    }
    return HttpServerResponse.jsonUnsafe({ engagement }, { status: 200 });
  }),
);

const decepticonBlueSearchRoute = HttpRouter.add(
  "GET",
  "/api/okaab/decepticon/blue/search",
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    const request = yield* HttpServerRequest.HttpServerRequest;
    const url = parseRequestUrl(request);
    const result = yield* Effect.promise(() =>
      searchBlueEvents(config.baseDir, {
        ...(url.searchParams.get("field") ? { field: url.searchParams.get("field")! } : {}),
        ...(url.searchParams.get("value") ? { value: url.searchParams.get("value")! } : {}),
        limit: Number(url.searchParams.get("limit") ?? "50") || 50,
      }),
    );
    return HttpServerResponse.jsonUnsafe(result, { status: 200 });
  }),
);

const decepticonBlueEventPostRoute = HttpRouter.add(
  "POST",
  "/api/okaab/decepticon/blue/events",
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    const request = yield* HttpServerRequest.HttpServerRequest;
    const body = yield* readJsonBody(request);
    const summary = asString(body.summary).trim();
    if (!summary) {
      return HttpServerResponse.jsonUnsafe({ error: "summary is required." }, { status: 400 });
    }
    const event = yield* Effect.promise(() =>
      ingestBlueEvent(config.baseDir, {
        source: asString(body.source, "src-local-http"),
        ...(typeof body.method === "string" ? { method: body.method } : {}),
        ...(typeof body.path === "string" ? { path: body.path } : {}),
        ...(typeof body.statusCode === "number" ? { statusCode: body.statusCode } : {}),
        ...(typeof body.requestId === "string" ? { requestId: body.requestId } : {}),
        ...(typeof body.traceId === "string" ? { traceId: body.traceId } : {}),
        severity: asSeverity(body.severity, "info"),
        summary,
        ...(typeof body.raw === "string" ? { raw: body.raw } : {}),
      }),
    );
    return HttpServerResponse.jsonUnsafe({ event }, { status: 201 });
  }),
);

const decepticonBlueIncidentPostRoute = HttpRouter.add(
  "POST",
  "/api/okaab/decepticon/blue/incidents",
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    const request = yield* HttpServerRequest.HttpServerRequest;
    const body = yield* readJsonBody(request);
    const title = asString(body.title).trim();
    if (!title) {
      return HttpServerResponse.jsonUnsafe({ error: "title is required." }, { status: 400 });
    }
    const incident = yield* Effect.promise(() =>
      createBlueIncident(config.baseDir, {
        title,
        severity: asSeverity(body.severity, "high"),
        source: asString(body.source, "blue-monitor"),
        summary: asString(body.summary),
        recommendation: asString(body.recommendation),
      }),
    );
    return HttpServerResponse.jsonUnsafe({ incident }, { status: 201 });
  }),
);

const decepticonBlueIncidentPatchRoute = HttpRouter.add(
  "POST",
  "/api/okaab/decepticon/blue/incidents/*",
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    const request = yield* HttpServerRequest.HttpServerRequest;
    const pathname = parseRequestUrl(request).pathname.replace(/\/+$/, "");
    const incidentId = decodeURIComponent(
      pathname.slice("/api/okaab/decepticon/blue/incidents/".length).split("/")[0] ?? "",
    );
    const body = yield* readJsonBody(request);
    const incident = yield* Effect.promise(() =>
      updateBlueIncidentStatus(
        config.baseDir,
        incidentId,
        asIncidentStatus(body.status, "resolved"),
      ),
    );
    return incident
      ? HttpServerResponse.jsonUnsafe({ incident }, { status: 200 })
      : HttpServerResponse.jsonUnsafe({ error: "Incident not found." }, { status: 404 });
  }),
);

export const layer = Layer.mergeAll(
  moltskinStatusRoute,
  moltskinStartRoute,
  moltskinStopRoute,
  moltskinInstallKernelRoute,
  moltskinUiRootGet,
  moltskinUiWildcardGet,
  moltskinUiWildcardPost,
  moltskinUiWildcardPut,
  moltskinUiWildcardPatch,
  moltskinUiWildcardDelete,
  decepticonStatusRoute,
  decepticonOverviewRoute,
  decepticonSpecialistsRoute,
  decepticonSpecialistPromptRoute,
  decepticonCreateEngagementRoute,
  decepticonEngagementReportsRoute,
  decepticonEngagementSubPostRoute,
  decepticonBlueSearchRoute,
  decepticonBlueEventPostRoute,
  decepticonBlueIncidentPostRoute,
  decepticonBlueIncidentPatchRoute,
);
