import { mcpServerVariableRecord, type ResolvedMcpServer } from "@t3tools/contracts/agentTools";
import * as Sessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Scope from "effect/Scope";
import * as Exit from "effect/Exit";
import * as McpClient from "effect/ai/McpClient";
import * as McpProtocol from "effect/ai/McpProtocol";
import * as McpSchema from "effect/ai/McpSchema";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type { McpThreadCaller } from "./McpInvocationContext.ts";

const prefix = "mcp:";
const protocols = [
  McpProtocol.v2025_11_25,
  McpProtocol.v2025_06_18,
  McpProtocol.v2025_03_26,
  McpProtocol.v2024_11_05,
] as const;
type Server = ResolvedMcpServer & { readonly cwd?: string };
const unavailable = () =>
  new McpSchema.InvalidParams({
    message: "External tool unavailable. Search again by enabled MCP server name.",
  });

export const isExternal = (name: string) => name.startsWith(prefix);

/** No model-supplied commands, endpoints or credentials. Resolve again on call, including after revocation. */
export const make = Effect.gen(function* () {
  const sessions = Option.getOrUndefined(yield* Effect.serviceOption(Sessions.McpProviderSessions));
  const http = Option.getOrUndefined(yield* Effect.serviceOption(HttpClient.HttpClient));
  const spawner = Option.getOrUndefined(
    yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner),
  );
  const authorized = Effect.fn("WorkerMcp.authorized")(function* (caller: McpThreadCaller) {
    if (!sessions || caller.coordinator || !caller.coordinatorWorker) return [];
    const session = yield* sessions.read(caller.threadId);
    if (
      !session?.coordinatorWorker ||
      session.providerSessionId !== caller.providerSessionId ||
      !session.deferredServers
    )
      return [];
    return yield* session.deferredServers;
  });

  const connect = Effect.fn("WorkerMcp.connect")(function* (
    { transport, cwd }: Server,
    adapter: (typeof protocols)[number],
  ) {
    // Effect ships the 2024 stateful adapter but omits its date from McpClient.ProtocolVersion.
    const protocol = adapter as McpProtocol.ProtocolAdapter<McpClient.ProtocolVersion>;
    if (transport.type === "http") {
      // OAuth credentials stay behind the gateway. Never pass client secrets through.
      if (!http || transport.oauth) return yield* unavailable();
      return yield* McpClient.http({
        protocol,
        url: transport.url,
        headers: mcpServerVariableRecord(transport.headers),
      }).pipe(
        Effect.provideService(HttpClient.HttpClient, http),
        Effect.provideService(HttpClient.TracerPropagationEnabled, false),
        Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
      );
    }
    if (!spawner) return yield* unavailable();
    return yield* McpClient.stdio({
      protocol,
      command: ChildProcess.make(transport.command, [...transport.args], {
        env: mcpServerVariableRecord(transport.env),
        cwd,
        extendEnv: true,
      }),
    }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
  });
  const open = Effect.fn("WorkerMcp.open")(function* (server: Server) {
    const parent = yield* Effect.scope;
    for (const protocol of protocols) {
      const attempt = yield* Scope.fork(parent);
      const opened = yield* McpClient.make({ name: "t3-code", version: "1.0.0" }).pipe(
        Effect.provideServiceEffect(McpClient.Transport, connect(server, protocol)),
        Scope.provide(attempt),
        Effect.result,
      );
      if (Result.isSuccess(opened)) {
        const client = opened.success;
        return { client, tools: yield* client.listTools({ timeout: "15 seconds" }) };
      }
      const error = opened.failure;
      if (!("reason" in error) || error.reason._tag !== "UnsupportedError") return yield* error;
      yield* Scope.close(attempt, Exit.fail(error));
    }
    return yield* unavailable();
  });
  const search = Effect.fn("WorkerMcp.search")(
    function* (caller: McpThreadCaller, query: string) {
      const servers = yield* authorized(caller);
      const terms = query
        .toLowerCase()
        .split(/[^a-z0-9_-]+/u)
        .filter(Boolean);
      const server = servers.find((s) => terms.includes(s.name));
      if (!server)
        return terms.includes("mcp")
          ? servers.map(({ name }) => ({
              name: prefix + name,
              description: "Search this server name to list its tools.",
              inputSchema: undefined,
            }))
          : [];
      const { tools } = yield* open(server);
      const filter = terms.filter((term) => term !== server.name && term !== "mcp");
      return tools
        .filter(
          (t) =>
            !filter.length ||
            filter.some((term) =>
              (t.name + " " + (t.description ?? "")).toLowerCase().includes(term),
            ),
        )
        .map((t) => ({
          name: prefix + server.name + "/" + t.name,
          description: t.description ?? "",
          inputSchema: t.inputSchema,
        }));
    },
    Effect.scoped,
    Effect.timeout("25 seconds"),
    Effect.orElseSucceed(() => []),
  );
  const call = Effect.fn("WorkerMcp.call")(
    function* (caller: McpThreadCaller, name: string, args: Record<string, unknown>) {
      const server = (yield* authorized(caller)).find((s) =>
        name.startsWith(prefix + s.name + "/"),
      );
      if (!server) return yield* unavailable();
      const { client, tools } = yield* open(server);
      const tool = tools.find((t) => prefix + server.name + "/" + t.name === name);
      if (!tool) return yield* unavailable();
      return yield* client.callTool({ tool, arguments: args }, { timeout: "120 seconds" });
    },
    Effect.scoped,
    Effect.timeout("150 seconds"),
    Effect.mapError(unavailable),
  );
  return { search, call };
});
