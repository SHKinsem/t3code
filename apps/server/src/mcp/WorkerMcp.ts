import type { ResolvedMcpServer } from "@t3tools/contracts";
import * as Sessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { McpClient, McpProtocol, McpSchema } from "effect/ai";
import { HttpClient } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import type { McpThreadCaller } from "./McpInvocationContext.ts";

const prefix = "mcp:";
const protocol = McpProtocol.v2025_11_25;
const unavailable = () =>
  new McpSchema.InvalidParams({
    message: "External tool unavailable. Search again by enabled MCP server name.",
  });
const variables = (input: ReadonlyArray<{ name: string; value: string }>) =>
  Object.fromEntries(input.map(({ name, value }) => [name, value]));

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

  const connect = Effect.fn("WorkerMcp.connect")(function* ({ transport }: ResolvedMcpServer) {
    if (transport.type === "http") {
      // OAuth credentials stay behind the gateway. Never pass client secrets through.
      if (!http || transport.oauth) return yield* unavailable();
      return yield* McpClient.http({
        protocol,
        url: transport.url,
        headers: variables(transport.headers),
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
        env: variables(transport.env),
        extendEnv: true,
      }),
    }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
  });
  const open = Effect.fn("WorkerMcp.open")(function* (server: ResolvedMcpServer) {
    const client = yield* McpClient.make({ name: "t3-code", version: "1.0.0" }).pipe(
      Effect.provideServiceEffect(McpClient.Transport, connect(server)),
    );
    return { client, tools: yield* client.listTools({ timeout: "15 seconds" }) };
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
