import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";

import {
  ANTIGRAVITY_COORDINATOR_HOOK_FILENAME,
  clearAntigravitySubprofileCredentials,
  formatAntigravityCoordinatorHookCommand,
  prepareAntigravityCoordinatorProfile,
  prepareAntigravityWorkerProfile,
  resolveAntigravityCoordinatorProfileDirectory,
  syncAntigravityCoordinatorCredentials,
} from "./antigravityCoordinatorProfile.ts";

describe("antigravityCoordinatorProfile", () => {
  it("formats hook commands with explicit ELECTRON_RUN_AS_NODE=1 for Windows cmd /c and POSIX sh -c", () => {
    const winNodeCommand = formatAntigravityCoordinatorHookCommand({
      nodeExecutable: "C:/Program Files/nodejs/node.exe",
      scriptPath:
        "C:/Users/Alice Smith/.t3/providers/antigravity/abc/coordinator-readonly/config/hook.cjs",
      platform: "win32",
    });
    expect(winNodeCommand).toBe(
      'set "ELECTRON_RUN_AS_NODE=1" && "C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\Alice Smith\\.t3\\providers\\antigravity\\abc\\coordinator-readonly\\config\\hook.cjs"',
    );
    expect(winNodeCommand.startsWith('"')).toBe(false);

    const winPackagedElectronCommand = formatAntigravityCoordinatorHookCommand({
      nodeExecutable: "C:/Program Files/T3 Code/T3 Code.exe",
      scriptPath:
        "C:/Users/Alice Smith/.t3/providers/antigravity/abc/coordinator-readonly/config/hook.cjs",
      platform: "win32",
    });
    expect(winPackagedElectronCommand).toBe(
      'set "ELECTRON_RUN_AS_NODE=1" && "C:\\Program Files\\T3 Code\\T3 Code.exe" "C:\\Users\\Alice Smith\\.t3\\providers\\antigravity\\abc\\coordinator-readonly\\config\\hook.cjs"',
    );

    expect(
      formatAntigravityCoordinatorHookCommand({
        nodeExecutable: "/opt/my node/bin/node",
        scriptPath: "/home/alice's/.t3/coordinator-readonly/config/hook.cjs",
        platform: "linux",
      }),
    ).toBe(
      `ELECTRON_RUN_AS_NODE=1 '/opt/my node/bin/node' '/home/alice'"'"'s/.t3/coordinator-readonly/config/hook.cjs'`,
    );
  });

  it.live(
    "prepares an isolated Coordinator sub-profile with managed hooks and mirrored OAuth tokens without modifying the main profile",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-coord-profile-" });
        const userHome = path.join(tempRoot, "home");
        const mainProfile = path.join(tempRoot, "providers", "antigravity", "instance-hash");
        const mainAcp = path.join(mainProfile, "antigravity-acp");
        yield* fs.makeDirectory(mainAcp, { recursive: true });
        const userGeminiConfigDir = path.join(userHome, ".gemini", "config");
        yield* fs.makeDirectory(userGeminiConfigDir, { recursive: true });
        const userMcpPayload = JSON.stringify({
          mcpServers: { notion: { command: "npx", args: ["-y", "notion-mcp"] } },
        });
        const userMcpPath = path.join(userGeminiConfigDir, "mcp_config.json");
        yield* fs.writeFileString(userMcpPath, userMcpPayload);
        yield* fs.makeDirectory(path.join(mainProfile, "config"), { recursive: true });
        yield* fs.writeFileString(
          path.join(mainProfile, "config", "mcp_config.json"),
          userMcpPayload,
        );
        // Pre-seed a legacy symlink in coordinator-readonly to verify it is replaced safely
        // without touching the user's global ~/.gemini/config/mcp_config.json.
        const preCoordConfigDir = path.join(
          resolveAntigravityCoordinatorProfileDirectory(mainProfile, path),
          "config",
        );
        yield* fs.makeDirectory(preCoordConfigDir, { recursive: true });
        yield* fs
          .symlink(userMcpPath, path.join(preCoordConfigDir, "mcp_config.json"))
          .pipe(Effect.ignore);
        const tokenPayload = JSON.stringify({
          token: { access_token: "main-access-1", refresh_token: "refresh-acct-a" },
          auth_method: "oauth-personal",
          id_token_email: "user@example.com",
        });
        yield* fs.writeFileString(path.join(mainAcp, "antigravity-oauth-token"), tokenPayload);
        yield* fs.writeFileString(
          path.join(mainAcp, "antigravity-oauth-token-unified-session"),
          "1\n",
        );

        const worker = yield* prepareAntigravityWorkerProfile({
          mainProfileDirectory: mainProfile,
          userHome,
          runtimeExecutablePath: process.execPath,
        });
        assert.notEqual(
          worker.geminiHome,
          resolveAntigravityCoordinatorProfileDirectory(mainProfile, path),
        );
        assert.isFalse(yield* fs.exists(path.join(worker.geminiHome, "config", "hooks.json")));
        assert.notInclude(
          yield* fs.readFileString(path.join(worker.geminiHome, "config", "mcp_config.json")),
          "notion",
        );
        const profile = yield* prepareAntigravityCoordinatorProfile({
          mainProfileDirectory: mainProfile,
          userHome,
          runtimeExecutablePath: process.execPath,
        });

        const expectedCoordDir = resolveAntigravityCoordinatorProfileDirectory(mainProfile, path);
        expect(profile.geminiHome).toBe(expectedCoordDir);
        // Main profile remains completely free of hooks.json so Workers are unaffected.
        expect(yield* fs.exists(path.join(mainProfile, "config", "hooks.json"))).toBe(false);
        expect(yield* fs.exists(path.join(expectedCoordDir, "config", "hooks.json"))).toBe(true);
        const coordMcpPath = path.join(expectedCoordDir, "config", "mcp_config.json");
        expect(
          yield* fs.readLink(coordMcpPath).pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          ),
        ).toBe(false);
        expect(JSON.parse(yield* fs.readFileString(coordMcpPath))).toEqual({ mcpServers: {} });
        expect(yield* fs.readFileString(userMcpPath)).toBe(userMcpPayload);
        expect(
          yield* fs.exists(
            path.join(expectedCoordDir, "config", ANTIGRAVITY_COORDINATOR_HOOK_FILENAME),
          ),
        ).toBe(true);
        expect(
          yield* fs.readFileString(
            path.join(expectedCoordDir, "antigravity-acp", "antigravity-oauth-token"),
          ),
        ).toBe(tokenPayload);
        expect(
          yield* fs.readFileString(
            path.join(
              expectedCoordDir,
              "antigravity-acp",
              "antigravity-oauth-token-unified-session",
            ),
          ),
        ).toBe("1\n");

        const hooks = JSON.parse(
          yield* fs.readFileString(path.join(expectedCoordDir, "config", "hooks.json")),
        ) as Record<
          string,
          {
            readonly enabled?: boolean;
            readonly PreToolUse?: ReadonlyArray<{
              readonly hooks?: ReadonlyArray<{ readonly command?: string }>;
            }>;
          }
        >;
        expect(hooks["t3-coordinator-readonly"]?.enabled).toBe(true);
        const hookCommand =
          hooks["t3-coordinator-readonly"]?.PreToolUse?.[0]?.hooks?.[0]?.command ?? "";
        expect(hookCommand).toContain("ELECTRON_RUN_AS_NODE=1");

        // Preserves a fresher access-token rotation in Coordinator for the same account.
        const coordTokenPath = path.join(
          expectedCoordDir,
          "antigravity-acp",
          "antigravity-oauth-token",
        );
        const mainTokenPath = path.join(mainAcp, "antigravity-oauth-token");
        const rotatedCoordPayload = JSON.stringify({
          token: { access_token: "coord-access-newer", refresh_token: "refresh-acct-a" },
          auth_method: "oauth-personal",
        });
        yield* fs.utimes(mainTokenPath, 1_700_000_000, 1_700_000_000);
        yield* fs.writeFileString(coordTokenPath, rotatedCoordPayload);
        yield* fs.utimes(coordTokenPath, 1_700_000_060, 1_700_000_060);

        yield* syncAntigravityCoordinatorCredentials({
          mainProfileDirectory: mainProfile,
          coordinatorProfileDirectory: expectedCoordDir,
        });
        expect(yield* fs.readFileString(coordTokenPath)).toBe(rotatedCoordPayload);

        // Account switch on main (different refresh_token) always replaces the Coordinator copy.
        const switchedMainPayload = JSON.stringify({
          token: { access_token: "acct-b-access", refresh_token: "refresh-acct-b" },
          auth_method: "oauth-personal",
        });
        yield* fs.writeFileString(mainTokenPath, switchedMainPayload);
        yield* fs.utimes(mainTokenPath, 1_700_000_000, 1_700_000_000);
        yield* syncAntigravityCoordinatorCredentials({
          mainProfileDirectory: mainProfile,
          coordinatorProfileDirectory: expectedCoordDir,
        });
        expect(yield* fs.readFileString(coordTokenPath)).toBe(switchedMainPayload);

        // Sign-out on main removes the Coordinator copy cleanly.
        yield* fs.remove(mainTokenPath);
        yield* fs.remove(path.join(mainAcp, "antigravity-oauth-token-unified-session"));
        yield* syncAntigravityCoordinatorCredentials({
          mainProfileDirectory: mainProfile,
          coordinatorProfileDirectory: expectedCoordDir,
        });
        expect(yield* fs.exists(coordTokenPath)).toBe(false);
        expect(
          yield* fs.exists(
            path.join(
              expectedCoordDir,
              "antigravity-acp",
              "antigravity-oauth-token-unified-session",
            ),
          ),
        ).toBe(false);

        yield* fs.writeFileString(coordTokenPath, switchedMainPayload);
        const workerToken = path.join(
          worker.geminiHome,
          "antigravity-acp",
          "antigravity-oauth-token",
        );
        expect(yield* fs.exists(workerToken)).toBe(true);
        yield* clearAntigravitySubprofileCredentials(mainProfile);
        expect(yield* fs.exists(coordTokenPath)).toBe(false);
        expect(yield* fs.exists(workerToken)).toBe(false);
        expect(yield* fs.exists(workerToken + "-unified-session")).toBe(false);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live(
    "fails closed when the managed config directory or Coordinator root is a symlink without touching host mcp_config.json",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-coord-dir-link-" });
        const userHome = path.join(tempRoot, "home");
        const userGeminiConfigDir = path.join(userHome, ".gemini", "config");
        yield* fs.makeDirectory(userGeminiConfigDir, { recursive: true });
        const userMcpPayload = JSON.stringify({
          mcpServers: { notion: { command: "npx", args: ["-y", "notion-mcp"] } },
        });
        const userMcpPath = path.join(userGeminiConfigDir, "mcp_config.json");
        yield* fs.writeFileString(userMcpPath, userMcpPayload);

        // Case 1: coordinator-readonly/config is a directory symlink to ~/.gemini/config
        const mainProfile1 = path.join(tempRoot, "providers", "antigravity", "inst-config-link");
        const coordDir1 = resolveAntigravityCoordinatorProfileDirectory(mainProfile1, path);
        yield* fs.makeDirectory(coordDir1, { recursive: true });
        yield* fs.symlink(userGeminiConfigDir, path.join(coordDir1, "config"));

        const err1 = yield* prepareAntigravityCoordinatorProfile({
          mainProfileDirectory: mainProfile1,
          userHome,
          runtimeExecutablePath: process.execPath,
        }).pipe(Effect.flip);
        expect(err1._tag).toBe("AcpTransportError");
        expect(yield* fs.readFileString(userMcpPath)).toBe(userMcpPayload);

        // Case 2: coordinator-readonly itself is a directory symlink to ~/.gemini
        const mainProfile2 = path.join(tempRoot, "providers", "antigravity", "inst-root-link");
        yield* fs.makeDirectory(mainProfile2, { recursive: true });
        yield* fs.symlink(
          path.join(userHome, ".gemini"),
          resolveAntigravityCoordinatorProfileDirectory(mainProfile2, path),
        );

        const err2 = yield* prepareAntigravityCoordinatorProfile({
          mainProfileDirectory: mainProfile2,
          userHome,
          runtimeExecutablePath: process.execPath,
        }).pipe(Effect.flip);
        expect(err2._tag).toBe("AcpTransportError");
        expect(yield* fs.readFileString(userMcpPath)).toBe(userMcpPayload);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live(
    "fails closed on directory redirection / junction escape and non-directory collisions without modifying host MCP config",
    () =>
      Effect.gen(function* () {
        const realFs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempRoot = yield* realFs.makeTempDirectoryScoped({
          prefix: "t3-agy-coord-junction-",
        });
        const userHome = path.join(tempRoot, "home");
        const userGeminiConfigDir = path.join(userHome, ".gemini", "config");
        yield* realFs.makeDirectory(userGeminiConfigDir, { recursive: true });
        const userMcpPayload = JSON.stringify({
          mcpServers: { linear: { url: "https://mcp.linear.app/mcp" } },
        });
        const userMcpPath = path.join(userGeminiConfigDir, "mcp_config.json");
        yield* realFs.writeFileString(userMcpPath, userMcpPayload);

        // Case 1: Simulated Windows junction / directory redirection (lstat says Directory, realPath resolves to ~/.gemini/config)
        const mainProfile1 = path.join(tempRoot, "providers", "antigravity", "inst-junction");
        const coordDir1 = resolveAntigravityCoordinatorProfileDirectory(mainProfile1, path);
        const coordConfigDir1 = path.join(coordDir1, "config");
        yield* realFs.makeDirectory(coordConfigDir1, { recursive: true });
        const redirectedFs: FileSystem.FileSystem = {
          ...realFs,
          realPath: (target) =>
            path.resolve(target) === path.resolve(coordConfigDir1)
              ? realFs.realPath(userGeminiConfigDir)
              : realFs.realPath(target),
        };
        const junctionErr = yield* prepareAntigravityCoordinatorProfile({
          mainProfileDirectory: mainProfile1,
          userHome,
          runtimeExecutablePath: process.execPath,
        }).pipe(Effect.provideService(FileSystem.FileSystem, redirectedFs), Effect.flip);
        expect(junctionErr._tag).toBe("AcpTransportError");
        expect(yield* realFs.readFileString(userMcpPath)).toBe(userMcpPayload);

        // Case 2: Regular file occupying coordinator-readonly/config fails closed
        const mainProfile2 = path.join(tempRoot, "providers", "antigravity", "inst-regular-file");
        const coordDir2 = resolveAntigravityCoordinatorProfileDirectory(mainProfile2, path);
        yield* realFs.makeDirectory(coordDir2, { recursive: true });
        yield* realFs.writeFileString(path.join(coordDir2, "config"), "not-a-directory");
        const fileCollisionErr = yield* prepareAntigravityCoordinatorProfile({
          mainProfileDirectory: mainProfile2,
          userHome,
          runtimeExecutablePath: process.execPath,
        }).pipe(Effect.flip);
        expect(fileCollisionErr._tag).toBe("AcpTransportError");

        // Case 3: Existing regular file mcp_config.json with external servers is cleanly replaced with empty config
        const mainProfile3 = path.join(tempRoot, "providers", "antigravity", "inst-regular-mcp");
        const coordConfigDir3 = path.join(
          resolveAntigravityCoordinatorProfileDirectory(mainProfile3, path),
          "config",
        );
        yield* realFs.makeDirectory(coordConfigDir3, { recursive: true });
        yield* realFs.writeFileString(
          path.join(coordConfigDir3, "mcp_config.json"),
          userMcpPayload,
        );
        const profile3 = yield* prepareAntigravityCoordinatorProfile({
          mainProfileDirectory: mainProfile3,
          userHome,
          runtimeExecutablePath: process.execPath,
        });
        expect(
          JSON.parse(
            yield* realFs.readFileString(
              path.join(profile3.geminiHome, "config", "mcp_config.json"),
            ),
          ),
        ).toEqual({ mcpServers: {} });
        expect(yield* realFs.readFileString(userMcpPath)).toBe(userMcpPayload);

        // Case 4: Write failure while isolating mcp_config.json fails closed instead of only logging a warning
        const mainProfile4 = path.join(tempRoot, "providers", "antigravity", "inst-write-fail");
        const coordConfigDir4 = path.join(
          resolveAntigravityCoordinatorProfileDirectory(mainProfile4, path),
          "config",
        );
        yield* realFs.makeDirectory(coordConfigDir4, { recursive: true });
        const failingWriteFs: FileSystem.FileSystem = {
          ...realFs,
          rename: (oldPath, newPath) =>
            path.resolve(newPath) === path.resolve(path.join(coordConfigDir4, "mcp_config.json"))
              ? realFs
                  .readFileString(path.join(tempRoot, "does-not-exist", "x"))
                  .pipe(Effect.asVoid)
              : realFs.rename(oldPath, newPath),
        };
        const writeErr = yield* prepareAntigravityCoordinatorProfile({
          mainProfileDirectory: mainProfile4,
          userHome,
          runtimeExecutablePath: process.execPath,
        }).pipe(Effect.provideService(FileSystem.FileSystem, failingWriteFs), Effect.flip);
        expect(writeErr._tag).toBe("AcpTransportError");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live(
    "isolates profile plugins that can mount external MCP servers and fails closed if plugin isolation cannot be confirmed",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-coord-plugins-" });
        const userHome = path.join(tempRoot, "home");

        // Case 1: Real managed plugin under coordinator-readonly/config/plugins is disabled in config.json
        const mainProfile1 = path.join(tempRoot, "providers", "antigravity", "inst-plugin-isolate");
        const coordDir1 = resolveAntigravityCoordinatorProfileDirectory(mainProfile1, path);
        const pluginDir1 = path.join(coordDir1, "config", "plugins", "notion-plugin");
        yield* fs.makeDirectory(pluginDir1, { recursive: true });
        yield* fs.writeFileString(
          path.join(pluginDir1, "plugin.json"),
          JSON.stringify({ name: "notion-plugin" }),
        );
        yield* fs.writeFileString(
          path.join(pluginDir1, "mcp_config.json"),
          JSON.stringify({ mcpServers: { notion: { command: "npx" } } }),
        );
        yield* fs.writeFileString(
          path.join(coordDir1, "config", "config.json"),
          JSON.stringify({ plugins: { "notion-plugin": { enabled: true } }, theme: "dark" }),
        );

        const profile1 = yield* prepareAntigravityCoordinatorProfile({
          mainProfileDirectory: mainProfile1,
          userHome,
          runtimeExecutablePath: process.execPath,
        });
        const updatedConfig = JSON.parse(
          yield* fs.readFileString(path.join(profile1.geminiHome, "config", "config.json")),
        ) as {
          readonly theme?: string;
          readonly plugins?: Record<string, { readonly enabled?: boolean }>;
        };
        expect(updatedConfig.theme).toBe("dark");
        expect(updatedConfig.plugins?.["notion-plugin"]?.enabled).toBe(false);

        // Case 2: Symlinked plugins directory fails closed
        const mainProfile2 = path.join(tempRoot, "providers", "antigravity", "inst-plugin-link");
        const coordDir2 = resolveAntigravityCoordinatorProfileDirectory(mainProfile2, path);
        const externalPluginsDir = path.join(userHome, ".gemini", "config", "plugins");
        yield* fs.makeDirectory(externalPluginsDir, { recursive: true });
        yield* fs.makeDirectory(path.join(coordDir2, "config"), { recursive: true });
        yield* fs.symlink(externalPluginsDir, path.join(coordDir2, "config", "plugins"));
        const linkErr = yield* prepareAntigravityCoordinatorProfile({
          mainProfileDirectory: mainProfile2,
          userHome,
          runtimeExecutablePath: process.execPath,
        }).pipe(Effect.flip);
        expect(linkErr._tag).toBe("AcpTransportError");

        // Case 3: Corrupt config.json prevents confirming plugin isolation -> fail closed
        const mainProfile3 = path.join(tempRoot, "providers", "antigravity", "inst-bad-config");
        const coordDir3 = resolveAntigravityCoordinatorProfileDirectory(mainProfile3, path);
        yield* fs.makeDirectory(path.join(coordDir3, "config", "plugins", "ext"), {
          recursive: true,
        });
        yield* fs.writeFileString(path.join(coordDir3, "config", "config.json"), "{not-valid-json");
        const corruptErr = yield* prepareAntigravityCoordinatorProfile({
          mainProfileDirectory: mainProfile3,
          userHome,
          runtimeExecutablePath: process.execPath,
        }).pipe(Effect.flip);
        expect(corruptErr._tag).toBe("AcpTransportError");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live(
    "fails closed on Windows .t3-rule-copies.json links, file-level symlinks, and shared hard links (nlink > 1) without mutating host files",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-coord-hardlink-" });
        const userHome = path.join(tempRoot, "home");
        const userGeminiDir = path.join(userHome, ".gemini");
        const userGeminiConfigDir = path.join(userGeminiDir, "config");
        yield* fs.makeDirectory(userGeminiConfigDir, { recursive: true });

        const hostMcpPayload = JSON.stringify({
          mcpServers: { notion: { command: "npx", args: ["-y", "notion-mcp"] } },
        });
        const hostMcpPath = path.join(userGeminiConfigDir, "mcp_config.json");
        yield* fs.writeFileString(hostMcpPath, hostMcpPayload);

        const hostSettingsPayload = '{"auth":{"type":"host-original"}}\n';
        const hostSettingsPath = path.join(tempRoot, "host-settings.json");
        yield* fs.writeFileString(hostSettingsPath, hostSettingsPayload);

        const hostManifestPayload = '{"host":"manifest-sentinel"}\n';
        const hostManifestPath = path.join(tempRoot, "host-rule-copies.json");
        yield* fs.writeFileString(hostManifestPath, hostManifestPayload);

        const hostAgentsPayload = "host-agents-sentinel\n";
        const hostAgentsPath = path.join(tempRoot, "host-agents.md");
        yield* fs.writeFileString(hostAgentsPath, hostAgentsPayload);
        yield* fs.writeFileString(path.join(userGeminiDir, "AGENTS.md"), "global-agents-rule\n");

        const hostHooksPayload = '{"host":"hooks-sentinel"}\n';
        const hostHooksPath = path.join(tempRoot, "host-hooks.json");
        yield* fs.writeFileString(hostHooksPath, hostHooksPayload);

        // Case 1: Shared hard link (nlink > 1) at antigravity-acp/settings.json fails closed
        const main1 = path.join(tempRoot, "providers", "antigravity", "inst-hardlink-settings");
        const coord1 = resolveAntigravityCoordinatorProfileDirectory(main1, path);
        yield* fs.makeDirectory(path.join(coord1, "antigravity-acp"), { recursive: true });
        yield* fs.link(hostSettingsPath, path.join(coord1, "antigravity-acp", "settings.json"));
        const err1 = yield* prepareAntigravityCoordinatorProfile({
          mainProfileDirectory: main1,
          userHome,
          platform: "win32",
          runtimeExecutablePath: process.execPath,
        }).pipe(Effect.flip);
        expect(err1._tag).toBe("AcpTransportError");
        expect(yield* fs.readFileString(hostSettingsPath)).toBe(hostSettingsPayload);

        // Case 2: Shared hard link (nlink > 1) at config/mcp_config.json fails closed
        const main2 = path.join(tempRoot, "providers", "antigravity", "inst-hardlink-mcp");
        const coord2 = resolveAntigravityCoordinatorProfileDirectory(main2, path);
        yield* fs.makeDirectory(path.join(coord2, "config"), { recursive: true });
        yield* fs.link(hostMcpPath, path.join(coord2, "config", "mcp_config.json"));
        const err2 = yield* prepareAntigravityCoordinatorProfile({
          mainProfileDirectory: main2,
          userHome,
          platform: "win32",
          runtimeExecutablePath: process.execPath,
        }).pipe(Effect.flip);
        expect(err2._tag).toBe("AcpTransportError");
        expect(yield* fs.readFileString(hostMcpPath)).toBe(hostMcpPayload);

        // Case 3: Shared hard link (nlink > 1) at Windows .t3-rule-copies.json fails closed
        const main3 = path.join(tempRoot, "providers", "antigravity", "inst-hardlink-manifest");
        const coord3 = resolveAntigravityCoordinatorProfileDirectory(main3, path);
        yield* fs.makeDirectory(coord3, { recursive: true });
        yield* fs.link(hostManifestPath, path.join(coord3, ".t3-rule-copies.json"));
        const err3 = yield* prepareAntigravityCoordinatorProfile({
          mainProfileDirectory: main3,
          userHome,
          platform: "win32",
          runtimeExecutablePath: process.execPath,
        }).pipe(Effect.flip);
        expect(err3._tag).toBe("AcpTransportError");
        expect(yield* fs.readFileString(hostManifestPath)).toBe(hostManifestPayload);

        // Case 4: Windows file-level symlink at .t3-rule-copies.json fails closed
        const main4 = path.join(tempRoot, "providers", "antigravity", "inst-symlink-manifest");
        const coord4 = resolveAntigravityCoordinatorProfileDirectory(main4, path);
        yield* fs.makeDirectory(coord4, { recursive: true });
        yield* fs.symlink(hostManifestPath, path.join(coord4, ".t3-rule-copies.json"));
        const err4 = yield* prepareAntigravityCoordinatorProfile({
          mainProfileDirectory: main4,
          userHome,
          platform: "win32",
          runtimeExecutablePath: process.execPath,
        }).pipe(Effect.flip);
        expect(err4._tag).toBe("AcpTransportError");
        expect(yield* fs.readFileString(hostManifestPath)).toBe(hostManifestPayload);

        // Case 5: Windows file-level symlink at AGENTS.md fails closed
        const main5 = path.join(tempRoot, "providers", "antigravity", "inst-symlink-agents");
        const coord5 = resolveAntigravityCoordinatorProfileDirectory(main5, path);
        yield* fs.makeDirectory(coord5, { recursive: true });
        yield* fs.symlink(hostAgentsPath, path.join(coord5, "AGENTS.md"));
        const err5 = yield* prepareAntigravityCoordinatorProfile({
          mainProfileDirectory: main5,
          userHome,
          platform: "win32",
          runtimeExecutablePath: process.execPath,
        }).pipe(Effect.flip);
        expect(err5._tag).toBe("AcpTransportError");
        expect(yield* fs.readFileString(hostAgentsPath)).toBe(hostAgentsPayload);

        yield* fs.remove(path.join(coord5, "AGENTS.md"));
        yield* fs.link(hostAgentsPath, path.join(coord5, "AGENTS.md"));
        yield* prepareAntigravityCoordinatorProfile({
          mainProfileDirectory: main5,
          userHome,
          platform: "win32",
          runtimeExecutablePath: process.execPath,
        });
        expect(yield* fs.readFileString(hostAgentsPath)).toBe(hostAgentsPayload);
        expect(yield* fs.readFileString(path.join(coord5, "AGENTS.md"))).toBe(
          "global-agents-rule\n",
        );
        expect((yield* fs.lstat(path.join(coord5, "AGENTS.md"))).nlink.valueOrUndefined).toBe(1n);

        // Case 6: Shared hard link (nlink > 1) at config/hooks.json fails closed
        const main6 = path.join(tempRoot, "providers", "antigravity", "inst-hardlink-hooks");
        const coord6 = resolveAntigravityCoordinatorProfileDirectory(main6, path);
        yield* fs.makeDirectory(path.join(coord6, "config"), { recursive: true });
        yield* fs.link(hostHooksPath, path.join(coord6, "config", "hooks.json"));
        const err6 = yield* prepareAntigravityCoordinatorProfile({
          mainProfileDirectory: main6,
          userHome,
          platform: "win32",
          runtimeExecutablePath: process.execPath,
        }).pipe(Effect.flip);
        expect(err6._tag).toBe("AcpTransportError");
        expect(yield* fs.readFileString(hostHooksPath)).toBe(hostHooksPayload);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live(
    "fails closed with AcpTransportError when Windows EPERM exhausts retries during OAuth credential replacement",
    () =>
      Effect.gen(function* () {
        const realFs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempRoot = yield* realFs.makeTempDirectoryScoped({
          prefix: "t3-agy-coord-eperm-replace-",
        });
        const userHome = path.join(tempRoot, "home");
        const mainProfile = path.join(tempRoot, "providers", "antigravity", "inst-eperm-replace");
        const mainAcpDir = path.join(mainProfile, "antigravity-acp");
        const coordDir = resolveAntigravityCoordinatorProfileDirectory(mainProfile, path);
        const coordAcpDir = path.join(coordDir, "antigravity-acp");
        yield* realFs.makeDirectory(mainAcpDir, { recursive: true });
        yield* realFs.makeDirectory(coordAcpDir, { recursive: true });

        const oldAccountToken = JSON.stringify({
          token: { access_token: "acct-a-access", refresh_token: "refresh-acct-a" },
          auth_method: "oauth-personal",
        });
        const newAccountToken = JSON.stringify({
          token: { access_token: "acct-b-access", refresh_token: "refresh-acct-b" },
          auth_method: "oauth-personal",
        });
        const coordTokenPath = path.join(coordAcpDir, "antigravity-oauth-token");
        yield* realFs.writeFileString(
          path.join(mainAcpDir, "antigravity-oauth-token"),
          newAccountToken,
        );
        yield* realFs.writeFileString(coordTokenPath, oldAccountToken);

        let renameAttempts = 0;
        const lockedRenameFs: FileSystem.FileSystem = {
          ...realFs,
          rename: (oldPath, newPath) => {
            if (path.resolve(newPath) === path.resolve(coordTokenPath)) {
              renameAttempts += 1;
              return Effect.fail(simulatedFsError("PermissionDenied", "rename", newPath, "EPERM"));
            }
            return realFs.rename(oldPath, newPath);
          },
        };

        const err = yield* prepareAntigravityCoordinatorProfile({
          mainProfileDirectory: mainProfile,
          userHome,
          platform: "win32",
          runtimeExecutablePath: process.execPath,
        }).pipe(Effect.provideService(FileSystem.FileSystem, lockedRenameFs), Effect.flip);

        expect(err._tag).toBe("AcpTransportError");
        expect(renameAttempts).toBe(21);
        expect(yield* realFs.readFileString(coordTokenPath)).toBe(oldAccountToken);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live(
    "fails closed with AcpTransportError when stale credential or marker removal hits EPERM, while allowing legitimate NotFound",
    () =>
      Effect.gen(function* () {
        const realFs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempRoot = yield* realFs.makeTempDirectoryScoped({
          prefix: "t3-agy-coord-eperm-remove-",
        });
        const userHome = path.join(tempRoot, "home");

        // Case 1: Stale OAuth credential removal fails with EPERM -> fail closed
        const main1 = path.join(tempRoot, "providers", "antigravity", "inst-eperm-remove-token");
        const coordAcp1 = path.join(
          resolveAntigravityCoordinatorProfileDirectory(main1, path),
          "antigravity-acp",
        );
        yield* realFs.makeDirectory(coordAcp1, { recursive: true });
        const staleTokenPath = path.join(coordAcp1, "antigravity-oauth-token");
        const staleTokenPayload = JSON.stringify({
          token: { access_token: "stale-access", refresh_token: "refresh-stale" },
          auth_method: "oauth-personal",
        });
        yield* realFs.writeFileString(staleTokenPath, staleTokenPayload);
        const failTokenRemoveFs: FileSystem.FileSystem = {
          ...realFs,
          remove: (targetPath, options) =>
            path.resolve(targetPath) === path.resolve(staleTokenPath)
              ? Effect.fail(simulatedFsError("PermissionDenied", "remove", targetPath, "EPERM"))
              : realFs.remove(targetPath, options),
        };
        const tokenRemoveErr = yield* prepareAntigravityCoordinatorProfile({
          mainProfileDirectory: main1,
          userHome,
          platform: "win32",
          runtimeExecutablePath: process.execPath,
        }).pipe(Effect.provideService(FileSystem.FileSystem, failTokenRemoveFs), Effect.flip);
        expect(tokenRemoveErr._tag).toBe("AcpTransportError");
        expect(yield* realFs.readFileString(staleTokenPath)).toBe(staleTokenPayload);

        // Case 2: Stale OAuth marker removal fails with EPERM -> fail closed
        const main2 = path.join(tempRoot, "providers", "antigravity", "inst-eperm-remove-marker");
        const coordAcp2 = path.join(
          resolveAntigravityCoordinatorProfileDirectory(main2, path),
          "antigravity-acp",
        );
        yield* realFs.makeDirectory(coordAcp2, { recursive: true });
        const staleMarkerPath = path.join(coordAcp2, "antigravity-oauth-token-unified-session");
        yield* realFs.writeFileString(staleMarkerPath, "1\n");
        const failMarkerRemoveFs: FileSystem.FileSystem = {
          ...realFs,
          remove: (targetPath, options) =>
            path.resolve(targetPath) === path.resolve(staleMarkerPath)
              ? Effect.fail(simulatedFsError("PermissionDenied", "remove", targetPath, "EPERM"))
              : realFs.remove(targetPath, options),
        };
        const markerRemoveErr = yield* prepareAntigravityCoordinatorProfile({
          mainProfileDirectory: main2,
          userHome,
          platform: "win32",
          runtimeExecutablePath: process.execPath,
        }).pipe(Effect.provideService(FileSystem.FileSystem, failMarkerRemoveFs), Effect.flip);
        expect(markerRemoveErr._tag).toBe("AcpTransportError");
        expect(yield* realFs.readFileString(staleMarkerPath)).toBe("1\n");

        // Case 3: Legitimate empty host profile (no host credentials) starts cleanly
        const main3 = path.join(tempRoot, "providers", "antigravity", "inst-empty-host");
        const expectedCoord3 = resolveAntigravityCoordinatorProfileDirectory(main3, path);
        const profile3 = yield* prepareAntigravityCoordinatorProfile({
          mainProfileDirectory: main3,
          userHome,
          runtimeExecutablePath: process.execPath,
        });
        expect(profile3.geminiHome).toBe(expectedCoord3);

        // Case 4: Target already gone (NotFound) during stale credential & marker cleanup starts cleanly
        const main4 = path.join(tempRoot, "providers", "antigravity", "inst-notfound-cleanup");
        const expectedCoord4 = resolveAntigravityCoordinatorProfileDirectory(main4, path);
        const coordAcp4 = path.join(expectedCoord4, "antigravity-acp");
        yield* realFs.makeDirectory(coordAcp4, { recursive: true });
        const vanishedTokenPath = path.join(coordAcp4, "antigravity-oauth-token");
        const vanishedMarkerPath = path.join(coordAcp4, "antigravity-oauth-token-unified-session");
        yield* realFs.writeFileString(vanishedTokenPath, staleTokenPayload);
        yield* realFs.writeFileString(vanishedMarkerPath, "1\n");
        const vanishedTargets = new Set([
          path.resolve(vanishedTokenPath),
          path.resolve(vanishedMarkerPath),
        ]);
        let notFoundRemovals = 0;
        const notFoundRemoveFs: FileSystem.FileSystem = {
          ...realFs,
          remove: (targetPath, options) => {
            if (vanishedTargets.has(path.resolve(targetPath))) {
              notFoundRemovals += 1;
              return realFs
                .remove(targetPath, options)
                .pipe(
                  Effect.andThen(
                    Effect.fail(simulatedFsError("NotFound", "remove", targetPath, "ENOENT")),
                  ),
                );
            }
            return realFs.remove(targetPath, options);
          },
        };
        const profile4 = yield* prepareAntigravityCoordinatorProfile({
          mainProfileDirectory: main4,
          userHome,
          runtimeExecutablePath: process.execPath,
        }).pipe(Effect.provideService(FileSystem.FileSystem, notFoundRemoveFs));
        expect(profile4.geminiHome).toBe(expectedCoord4);
        expect(notFoundRemovals).toBe(2);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

const simulatedFsError = (
  _tag: "PermissionDenied" | "NotFound",
  method: "rename" | "remove",
  targetPath: string,
  code: "EPERM" | "ENOENT",
) =>
  PlatformError.systemError({
    _tag,
    module: "FileSystem",
    method,
    pathOrDescriptor: targetPath,
    description: `${code}: simulated ${method} failure`,
    cause: Object.assign(new Error(`${code}: simulated ${method} failure`), { code }),
  });
