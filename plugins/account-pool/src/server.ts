import {
  retryAvailabilityContract,
  retryAvailabilityMethod,
  type RetryAvailability,
} from "./retry-contract.js";
import { modelFamily } from "./quota.js";
import { registerUsageSource } from "./usage-source.js";
import {
  createUpstreamTransport,
  transportErrorCode,
} from "./upstream-transport.js";
import { createHash } from "node:crypto";
import path from "node:path";
import { z } from "zod";
import type {
  BbPluginApi,
  ExperimentalPluginProviderEnvContext,
} from "@get-bb/plugin-sdk";
import { registerPoolCli } from "./cli.js";
import {
  accountAddInputSchema,
  accountPoolConfigSchema,
  accountPoolConfigSetInputSchema,
  draftSelectionSchema,
  modelFamilySchema,
  providerSchema,
  type AccountPoolConfigController,
  type PoolProvider,
  type PoolStatus,
} from "./contracts.js";
import {
  THREAD_STATE_LOOKUP_TIMEOUT_MS,
  ThreadTokenStore,
  type ThreadLookup,
} from "./thread-tokens.js";
import { ActorRouteIssuer } from "./actor-routes.js";
import {
  AVAILABILITY_PATH,
  AVAILABILITY_PROVIDERS_HEADER,
  HUB_TOKEN_HEADER,
  PARENT_TOKEN_ENV,
  PARENT_URL_ENV,
  ParentAvailability,
  isParentPoolSelf,
  readParentPool,
  type ParentPool,
} from "./parent-pool.js";
import type {
  ImportedClaudeCredentials,
  ImportedCodexCredentials,
} from "./credentials.js";
import type { GeminiOAuthClient } from "./gemini-adapter.js";
import type { ImportedGeminiCredentials } from "./gemini-credentials.js";
import { createHub, waitForDelay } from "./hub.js";
import {
  createPluginRouteHandler,
  pluginRouteContract,
  pluginRouteMethod,
} from "./plugin-route.js";
import {
  GEMINI_MODEL_ID,
  STATIC_GEMINI_MODEL_IDS,
  antigravityRuntimeUserAgent,
} from "./gemini-gateway.js";
import { accountPoolHostContract } from "./host-contract.js";
import { OAUTH_PROXY_ROUTE } from "./oauth-proxy-policy.js";
import {
  createProxyCertificateAuthority,
  type ProxyCertificateAuthority,
} from "./proxy-ca.js";
import { PoolOperations } from "./operations.js";
import {
  accountPoolBindingReadRpcContract,
  accountPoolBypassReadRpcContract,
  accountPoolRpcContract,
  createBindingReadRpcHandlers,
  createRpcHandlers,
} from "./rpc.js";
import { ClaudeOAuthLogin } from "./oauth-login.js";
import { CodexDeviceLogin } from "./codex-device-login.js";
import {
  GeminiLogin,
  antigravityLaunchFromCustomAgents,
  readAntigravityRuntimeVersion,
  type CommandSpec,
} from "./gemini-login.js";
import {
  ACCOUNT_POOL_ACCOUNTS_CHANGED,
  ACCOUNT_POOL_CONFIG_CHANGED,
} from "./realtime.js";
import {
  AccountStore,
  HubTokenStore,
  moveAccountSecretFiles,
  PoolAffinityStore,
  QUOTA_MIGRATIONS,
  QuotaStore,
  RoutingStore,
} from "./store.js";

export interface AccountPoolPluginOptions {
  fetch?: typeof fetch;
  now?: () => number;
  env?: NodeJS.ProcessEnv;
  availabilityTtlMs?: number;
  refreshUrl?: string;
  codexRefreshUrl?: string;
  codexUsageUrl?: string;
  geminiRefreshUrl?: string;
  geminiUserinfoUrl?: string;
  geminiOAuthClient?: GeminiOAuthClient;
  geminiUpstreamBaseUrls?: { prod: string; daily: string };
  geminiRuntimeUserAgent?: () => Promise<string>;
  usageUrl?: string;
  drainTimeoutMs?: number;
  mutationDrainTimeoutMs?: number;
  threadSweepTimeoutMs?: number;
  threadSweepLookupTimeoutMs?: number;
  threadSweepIntervalMs?: number;
  threadSweepRetryMs?: number;
  onStartupSweep?: (sweep: Promise<boolean>) => void | PromiseLike<void>;
  maxAffinityBindings?: number;
  disposeTimeoutMs?: number;
  importCredentials?: () => Promise<ImportedClaudeCredentials>;
  importCodexCredentials?: () => Promise<ImportedCodexCredentials>;
  importGeminiCredentials?: (
    home?: string,
  ) => Promise<ImportedGeminiCredentials>;
  resolveGeminiRuntime?: () => Promise<CommandSpec | null>;
  geminiLoginBrowser?: CommandSpec;
  geminiLoginTimeoutMs?: number;
  geminiLoginStartupTimeoutMs?: number;
  oauthAuthorizeUrl?: string;
  oauthTokenUrl?: string;
  oauthProfileUrl?: string;
  codexAuthBaseUrl?: string;
}

type Thread = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["get"]>>;

const ARCHIVE_UNDO_GRACE_MS = 30_000;
const DISPOSE_INSPECTION_TIMEOUT_MS = 2_000;
const DISPOSE_INSPECTION_TIMEOUT = Symbol("dispose-inspection-timeout");
const THREAD_SWEEP_INTERVAL_MS = 15 * 60_000;
const THREAD_SWEEP_TIMEOUT_MS = 15_000;
const THREAD_SWEEP_LOOKUP_TIMEOUT_MS = 5_000;
const THREAD_SWEEP_RETRY_MS = 60_000;
const HUB_BASE_PATH = "/api/v1/plugins/account-pool/http";
const CLAUDE_MODELS_ROUTE = "/claude/v1/models";
const PLUGIN_ROUTE_PATH: Record<PoolProvider, string> = {
  claude: "",
  codex: "/v1",
  gemini: "/gemini",
};
const HOST_PROXY_CALL_TIMEOUT_MS = 8_000;
const HOST_PROXY_SYNC_DEBOUNCE_MS = 100;
const HOST_PROXY_RETRY_MS = 2_000;
const HOST_PROXY_RECONCILE_INTERVAL_MS = 60_000;
const HOST_PROXY_HOSTS_KEY = "artifact-proxy-hosts";
const HOST_PROXY_WARN_INTERVAL_MS = 10 * 60_000;
const GEMINI_HOME_HOSTS_KEY = "gemini-home-hosts";
const GEMINI_SERVED_MODELS_KEY = "gemini-served-models:v1";
const geminiServedModelsSchema = z
  .record(z.string(), z.union([z.array(z.string()), z.object({ served: z.array(z.string()), aliases: z.array(z.string()) })]))
  .catch({});
const GEMINI_HOME_UNAVAILABLE_MS = 60_000;
const GEMINI_HOME_UNAVAILABLE_MESSAGE =
  "Gemini through the Account Pooler is not available on this machine: its bb host worker could not prepare the thread's Gemini home. Update bb on this machine, or choose Automatic to start on the local login.";
const ARTIFACT_PROXY_ENV = [
  "CLAUDE_CODE_OAUTH_TOKEN",
  "HTTPS_PROXY",
  "NO_PROXY",
  "NODE_EXTRA_CA_CERTS",
] as const;

const CLAUDE_SETTINGS_ENV_PIN = "BB_CLAUDE_SETTINGS_ENV_PIN";
const CLAUDE_SETTINGS_ENV_PIN_PROVIDER = "BB_CLAUDE_SETTINGS_ENV_PIN_PROVIDER";
const CLAUDE_PROVIDER_ID = "claude-code";
const OUTRANKING_CLAUDE_CREDENTIALS = [
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_API_KEY",
] as const;

const GEMINI_PROVIDER_ID = "acp-antigravity-acp";
const PROVIDER_ACP_PLUGIN_ID = "provider-acp";

const PROVIDER_ROUTING_ENV: Record<PoolProvider, readonly string[]> = {
  claude: [
    "ANTHROPIC_BASE_URL",
    "ANTHROPIC_AUTH_TOKEN",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "ANTHROPIC_CUSTOM_HEADERS",
    "CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST",
    "BB_CLAUDE_MODELS_URL",
    "HTTPS_PROXY",
    "NO_PROXY",
    "NODE_EXTRA_CA_CERTS",
  ],
  codex: ["CODEX_OPENAI_BASE_URL", "CODEX_POOL_AUTH_TOKEN"],
  gemini: [
    "GEMINI_HOME",
    "AGY_ACP_FORCE_FILE_STORAGE",
    "AGY_ACP_ENABLE_GATEWAY_AUTH",
    "AGY_GATEWAY_URL",
    "AGY_GATEWAY_API_KEY",
  ],
};

interface PoolEnvEntry {
  name: string;
  value: string | { serverPath: string };
  reason: string;
  recordValue?: boolean;
}

export function helloResponse(): Response {
  return new Response(null, { status: 200 });
}

function isInactiveThreadMintError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.message === "Cannot mint a credential for an archived thread." ||
      error.message === "Cannot mint a credential for a deleted thread.")
  );
}

export function createAccountPoolPlugin(
  options: AccountPoolPluginOptions = {},
) {
  return async function accountPoolPlugin(bb: BbPluginApi): Promise<void> {
    const storedConfig = z
      .record(z.string(), z.unknown())
      .parse((await bb.storage.kv.get("config")) ?? {});
    const hasRemovedSettings =
      "cacheMissDebug" in storedConfig || "cacheMissMinTokens" in storedConfig;
    delete storedConfig.cacheMissDebug;
    delete storedConfig.cacheMissMinTokens;
    let currentSettings = accountPoolConfigSchema.parse(storedConfig);
    if (hasRemovedSettings) {
      await bb.storage.kv.set("config", currentSettings);
    }
    const config: AccountPoolConfigController = {
      get: () => currentSettings,
      set: async (input) => {
        const update = accountPoolConfigSetInputSchema.parse(input);
        const next = accountPoolConfigSchema.parse({
          ...currentSettings,
          ...update,
        });
        await bb.storage.kv.set("config", next);
        currentSettings = next;
        bb.realtime.publish(ACCOUNT_POOL_CONFIG_CHANGED, {});
        return next;
      },
    };
    const secretDir = path.join(
      bb.storage.experimental_directory(),
      "accounts",
    );
    await moveAccountSecretFiles(
      path.join(
        bb.server.experimental_dataDir,
        "plugins",
        bb.pluginId,
        "secrets",
        "accounts",
      ),
      secretDir,
    );
    const accounts = new AccountStore(bb.storage.kv, secretDir, (id) => {
      bb.log.warn(
        `Account Pooler could not save profile metadata for account ${id}.`,
      );
    });
    await accounts.initialize();
    const now = options.now ?? Date.now;
    const archiveUndoGraceKeepsCredential = (
      thread: Pick<Thread, "archivedAt" | "deletedAt" | "status">,
    ): boolean =>
      thread.deletedAt === null &&
      thread.status === "active" &&
      thread.archivedAt !== null &&
      thread.archivedAt + ARCHIVE_UNDO_GRACE_MS > now();
    const hubTokens = new HubTokenStore(secretDir, now);
    await hubTokens.initialize();
    const enrolledHosts = await bb.sdk.hosts.list();
    await hubTokens.prune(enrolledHosts.map((host) => host.id));
    const installedPlugins = await bb.sdk.plugins.list();
    await hubTokens.prunePlugins(
      installedPlugins.plugins.map((plugin) => plugin.id),
    );
    const lookupThread: ThreadLookup = async (threadId, signal) => {
      try {
        const thread = await bb.sdk.threads.get({ threadId, signal });
        if (thread.deletedAt !== null) return "gone";
        return thread.archivedAt === null ||
          archiveUndoGraceKeepsCredential(thread)
          ? "live"
          : "archived";
      } catch (error) {
        if (isThreadNotFound(error)) return "gone";
        throw error;
      }
    };
    const threadTokens = new ThreadTokenStore(
      secretDir,
      hubTokens,
      now,
      lookupThread,
      options.threadSweepLookupTimeoutMs ?? THREAD_STATE_LOOKUP_TIMEOUT_MS,
      (message) => bb.log.warn(message),
      bb.storage.kv,
    );
    await threadTokens.initialize(enrolledHosts.map((host) => host.id));
    const routing = new RoutingStore(bb.storage.kv, now);
    const env = options.env ?? process.env;
    const configuredParentPool = readParentPool(env);
    const hasConfiguredParentPool = configuredParentPool !== null;
    const parentPool = (): ParentPool | null => {
      if (configuredParentPool === null) return null;
      const ownHubUrl = `${bb.server.loopbackBaseUrl.replace(/\/+$/u, "")}${HUB_BASE_PATH}`;
      return isParentPoolSelf(configuredParentPool, ownHubUrl)
        ? null
        : configuredParentPool;
    };
    const proxyingParent = (): ParentPool | null =>
      currentSettings.parentMode === "proxy" ? parentPool() : null;
    const hostProxy = bb.hosts.experimental_client({
      contract: accountPoolHostContract,
    });
    const proxyDir = path.join(
      bb.server.experimental_dataDir,
      "plugins",
      bb.pluginId,
      "secrets",
      "proxy-ca",
    );
    let proxyAuthority: Promise<ProxyCertificateAuthority> | null = null;
    const artifactProxyAuthority = (): Promise<ProxyCertificateAuthority> => {
      proxyAuthority ??= createProxyCertificateAuthority({
        dir: proxyDir,
        now,
      }).catch((error: unknown) => {
        proxyAuthority = null;
        throw error;
      });
      return proxyAuthority;
    };
    let lastProxyWarningAt = 0;
    const warnArtifactProxy = (hostId: string, error: unknown): void => {
      const at = now();
      if (at - lastProxyWarningAt < HOST_PROXY_WARN_INTERVAL_MS) return;
      lastProxyWarningAt = at;
      bb.log.warn(
        `Account Pooler Artifact proxy is unavailable on host ${hostId}; threads there keep the plain pool credentials: ${error instanceof Error ? error.message : String(error)}`,
      );
    };
    const sha256Hex = (value: string): string =>
      createHash("sha256").update(value).digest("hex");
    const proxyQueues = new Map<string, Promise<unknown>>();
    const proxyRetryTimers = new Set<ReturnType<typeof setTimeout>>();
    const syncArtifactProxy = (
      hostId: string,
      retry = true,
    ): Promise<{ port: number; caPath: string; noProxy: string } | null> => {
      const run = (proxyQueues.get(hostId) ?? Promise.resolve()).then(
        async () => {
          try {
            const authority = await artifactProxyAuthority();
            const leaf = await authority.leafFor(hostId);
            const tokenDigests = await threadTokens.activeTokenDigests(hostId);
            const result = await hostProxy.call(
              "ensureProxy",
              {
                caPem: await authority.caPem(),
                leafCertPem: leaf.certPem,
                leafKeyPem: leaf.keyPem,
                proxyCredentialSha256s: tokenDigests.map((digest) =>
                  sha256Hex(authority.proxyCredential(digest)),
                ),
              },
              { hostId, timeoutMs: HOST_PROXY_CALL_TIMEOUT_MS },
            );
            const known = new Set(
              z
                .array(z.string())
                .catch([])
                .parse(await bb.storage.kv.get(HOST_PROXY_HOSTS_KEY)),
            );
            if (!known.has(hostId)) {
              known.add(hostId);
              await bb.storage.kv.set(HOST_PROXY_HOSTS_KEY, [...known]);
            }
            return result;
          } catch (error) {
            warnArtifactProxy(hostId, error);
            if (retry) {
              const timer = setTimeout(() => {
                proxyRetryTimers.delete(timer);
                void syncArtifactProxy(hostId, false);
              }, HOST_PROXY_RETRY_MS);
              timer.unref();
              proxyRetryTimers.add(timer);
            }
            return null;
          }
        },
      );
      proxyQueues.set(
        hostId,
        run.catch(() => undefined),
      );
      return run;
    };
    const ensureArtifactProxy = async (
      hostId: string,
      token: string,
    ): Promise<{
      port: number;
      caPath: string;
      noProxy: string;
      credential: string;
    } | null> => {
      const result = await syncArtifactProxy(hostId);
      if (result === null) return null;
      const authority = await artifactProxyAuthority();
      return {
        ...result,
        credential: authority.proxyCredential(sha256Hex(token)),
      };
    };
    const reconcileArtifactProxies = async (): Promise<void> => {
      const hosts = z
        .array(z.string())
        .catch([])
        .parse(await bb.storage.kv.get(HOST_PROXY_HOSTS_KEY));
      await Promise.all(hosts.map((hostId) => syncArtifactProxy(hostId)));
    };
    const geminiQueues = new Map<string, Promise<unknown>>();
    const geminiUnavailableUntil = new Map<string, number>();
    let lastGeminiWarningAt = 0;
    const onGeminiQueue = <T>(
      hostId: string,
      task: () => Promise<T>,
    ): Promise<T> => {
      const run = (geminiQueues.get(hostId) ?? Promise.resolve()).then(task);
      geminiQueues.set(
        hostId,
        run.catch(() => undefined),
      );
      return run;
    };
    const geminiHomeUnavailable = (hostId: string): boolean => {
      const until = geminiUnavailableUntil.get(hostId);
      if (until === undefined) return false;
      if (now() < until) return true;
      geminiUnavailableUntil.delete(hostId);
      return false;
    };
    const markGeminiHomeUnavailable = (hostId: string, error: unknown) => {
      geminiUnavailableUntil.set(hostId, now() + GEMINI_HOME_UNAVAILABLE_MS);
      const at = now();
      if (at - lastGeminiWarningAt < HOST_PROXY_WARN_INTERVAL_MS) return;
      lastGeminiWarningAt = at;
      bb.log.warn(
        `Account Pooler cannot write Gemini homes on host ${hostId}, so Gemini threads there are not routed: ${error instanceof Error ? error.message : String(error)}`,
      );
    };
    const writeGeminiHomeOn = (
      hostId: string,
      key: string,
    ): Promise<string | null> =>
      geminiHomeUnavailable(hostId)
        ? Promise.resolve(null)
        : onGeminiQueue(hostId, async () => {
            try {
              const { home } = await hostProxy.call(
                "writeGeminiHome",
                { key },
                { hostId, timeoutMs: HOST_PROXY_CALL_TIMEOUT_MS },
              );
              const known = new Set(
                z
                  .array(z.string())
                  .catch([])
                  .parse(await bb.storage.kv.get(GEMINI_HOME_HOSTS_KEY)),
              );
              if (!known.has(hostId)) {
                known.add(hostId);
                await bb.storage.kv.set(GEMINI_HOME_HOSTS_KEY, [...known]);
              }
              return home;
            } catch (error) {
              markGeminiHomeUnavailable(hostId, error);
              return null;
            }
          });
    const reconcileGeminiHomes = async (): Promise<void> => {
      const hosts = z
        .array(z.string())
        .catch([])
        .parse(await bb.storage.kv.get(GEMINI_HOME_HOSTS_KEY));
      await Promise.all(
        hosts
          .filter((hostId) => !geminiHomeUnavailable(hostId))
          .map((hostId) =>
            onGeminiQueue(hostId, async () => {
              await hostProxy.call(
                "pruneGeminiHomes",
                {
                  keep: await threadTokens.activeThreadIds(hostId, "gemini"),
                },
                { hostId, timeoutMs: HOST_PROXY_CALL_TIMEOUT_MS },
              );
            }).catch((error: unknown) => {
              bb.log.debug(
                `Account Pooler Gemini home cleanup on host ${hostId} skipped: ${error instanceof Error ? error.message : String(error)}`,
              );
            }),
          ),
      );
    };
    hostProxy.experimental_onWorkerExit(({ hostId }) => {
      geminiUnavailableUntil.delete(hostId);
      void syncArtifactProxy(hostId);
    });
    let proxySyncTimer: ReturnType<typeof setTimeout> | null = null;
    threadTokens.onCredentialsChanged(() => {
      if (proxySyncTimer !== null) return;
      proxySyncTimer = setTimeout(() => {
        proxySyncTimer = null;
        void reconcileArtifactProxies().catch(() => undefined);
        void reconcileGeminiHomes().catch(() => undefined);
      }, HOST_PROXY_SYNC_DEBOUNCE_MS);
      proxySyncTimer.unref();
    });
    const reconcileTimer = setInterval(() => {
      void reconcileArtifactProxies().catch(() => undefined);
      void reconcileGeminiHomes().catch(() => undefined);
    }, HOST_PROXY_RECONCILE_INTERVAL_MS);
    reconcileTimer.unref();
    bb.onDispose(() => {
      clearInterval(reconcileTimer);
      if (proxySyncTimer !== null) clearTimeout(proxySyncTimer);
      for (const timer of proxyRetryTimers) clearTimeout(timer);
    });
    void reconcileArtifactProxies().catch(() => undefined);
    const geminiRefusals = new Map<string, string>();
    const geminiModelRoutes = new Set<string>();
    const routeGeminiModel = (id: string): void => {
      if (!GEMINI_MODEL_ID.test(id) || geminiModelRoutes.has(id)) return;
      geminiModelRoutes.add(id);
      for (const api of ["v1beta", "v1"])
        for (const method of ["streamGenerateContent", "generateContent"]) {
          const route = `/gemini/${api}/models/${id}:${method}`;
          bb.http.route(
            "POST",
            route,
            (context) => hub.handle(context.req.raw, "gemini", route),
            { auth: "none" },
          );
        }
    };
    let geminiServedModels = geminiServedModelsSchema.parse(
      await bb.storage.kv.get(GEMINI_SERVED_MODELS_KEY),
    );
    let geminiServedModelsWrite: Promise<void> = Promise.resolve();
    bb.onDispose(() => geminiServedModelsWrite);
    const db = bb.storage.database();
    bb.storage.migrate(db, QUOTA_MIGRATIONS);
    const quotas = new QuotaStore(db);
    const transport =
      options.fetch === undefined ? createUpstreamTransport() : null;
    const upstreamFetch = options.fetch ?? transport?.fetch;
    const resolveGeminiRuntime =
      options.resolveGeminiRuntime ??
      (async () => {
        const settings = await bb.sdk.plugins.getSettings({
          pluginId: PROVIDER_ACP_PLUGIN_ID,
        });
        return antigravityLaunchFromCustomAgents(settings.values.customAgents);
      });
    const hub = createHub({
      accounts,
      quotas,
      affinity: new PoolAffinityStore(db),
      hubTokens,
      threadTokens,
      routing,
      getSettings: () => currentSettings,
      fetch: upstreamFetch,
      now,
      refreshUrl: options.refreshUrl,
      codexRefreshUrl: options.codexRefreshUrl,
      codexUsageUrl: options.codexUsageUrl,
      geminiRefreshUrl: options.geminiRefreshUrl,
      geminiUserinfoUrl: options.geminiUserinfoUrl,
      geminiOAuthClient: options.geminiOAuthClient,
      geminiUpstreamBaseUrls: options.geminiUpstreamBaseUrls,
      geminiRuntimeUserAgent:
        options.geminiRuntimeUserAgent ??
        (async () =>
          antigravityRuntimeUserAgent(
            await readAntigravityRuntimeVersion(resolveGeminiRuntime),
          )),
      usageUrl: options.usageUrl,
      profileUrl: options.oauthProfileUrl,
      importClaudeCredentials: options.importCredentials,
      importCodexCredentials: options.importCodexCredentials,
      importGeminiCredentials: options.importGeminiCredentials,
      drainTimeoutMs: options.drainTimeoutMs,
      mutationDrainTimeoutMs: options.mutationDrainTimeoutMs,
      onPlanBackfillError: () =>
        bb.log.warn("Account Pooler plan backfill failed."),
      onMutationDrainTimeout: (ids) =>
        bb.log.warn(
          `Account Pooler mutation drain timed out for account ${ids.join(", ")}.`,
        ),
      maxAffinityBindings: options.maxAffinityBindings,
      getParentRoute: proxyingParent,
      onActorRequest: ({ provider, hostId, threadId, actorId }) => {
        routing
          .recordActorRouted({ provider, hostId, threadId, actorId })
          .catch(() =>
            bb.log.warn("Account Pooler could not record an actor route."),
          );
      },
      onUpstreamError: (provider, error) =>
        bb.log.warn(
          `Account Pooler ${provider} transport failed: ${transportErrorCode(error)}.`,
        ),
      onStreamCut: (cut) =>
        bb.log.warn(
          `Account Pooler ${cut.provider} stream ${cut.kind} at=${new Date(cut.at).toISOString()} account=${JSON.stringify(cut.accountLabel)} model=${cut.model ?? "unknown"} request_id=${cut.requestId ?? "none"} bytes=${cut.bytes} events=${cut.events} elapsed_ms=${cut.elapsedMs} error=${cut.errorName ?? "none"} cause_code=${cut.causeCode ?? "none"} cause_message=${JSON.stringify(cut.causeMessage)} client_aborted=${cut.clientAborted} upstream_streaming=${cut.upstreamStreaming}`,
        ),
      onAccountsChanged: () =>
        bb.realtime.publish(ACCOUNT_POOL_ACCOUNTS_CHANGED, {}),
      onOAuthRelay: ({ method, route, upstream, durationMs }) =>
        bb.log.info(
          `Account Pooler relayed ${method} ${route} -> ${
            upstream.kind === "status"
              ? `upstream ${upstream.status}`
              : `upstream=error ${upstream.errorClass}`
          } in ${durationMs}ms`,
        ),
      onOAuthRefresh: (provider, accountId, outcome, detail) => {
        const message = `Account Pooler ${provider} account ${accountId} OAuth refresh ${outcome}: ${detail}`;
        if (outcome === "succeeded") bb.log.info(message);
        else bb.log.warn(message);
      },
      onClientRefused: (provider, hostId, reason) => {
        if (provider !== "gemini") return;
        if (reason === null) {
          geminiRefusals.delete(hostId);
          return;
        }
        if (geminiRefusals.get(hostId) !== reason)
          bb.log.warn(`Account Pooler refused Gemini on host ${hostId}: ${reason}`);
        geminiRefusals.set(hostId, reason);
      },
      geminiSavedModels: () => geminiServedModels,
      onGeminiModels: (accountId, ids, servedIds) => {
        for (const id of ids) routeGeminiModel(id);
        const saved = geminiServedModels[accountId];
        if (!Array.isArray(saved) && JSON.stringify(saved) === JSON.stringify({ served: servedIds, aliases: ids.filter((id) => !servedIds.includes(id)) }))
          return;
        geminiServedModels = { ...geminiServedModels, [accountId]: { served: [...servedIds], aliases: ids.filter((id) => !servedIds.includes(id)) } };
        const snapshot = geminiServedModels;
        geminiServedModelsWrite = geminiServedModelsWrite
          .then(() => bb.storage.kv.set(GEMINI_SERVED_MODELS_KEY, snapshot))
          .catch((error: unknown) => {
            bb.log.warn(
              `Account Pooler could not save the Gemini model ids: ${error instanceof Error ? error.message : String(error)}`,
            );
          });
      },
    });
    if (transport !== null) {
      bb.onDispose(async () => {
        await hub.stop();
        await transport.destroy();
      });
    }
    const availability =
      configuredParentPool === null
        ? null
        : new ParentAvailability({
            parent: configuredParentPool,
            fetch: upstreamFetch ?? fetch,
            now,
            ...(options.availabilityTtlMs === undefined
              ? {}
              : { ttlMs: options.availabilityTtlMs }),
            onError: (error) =>
              bb.log.warn(
                `Account Pooler could not read parent availability: ${error instanceof Error ? error.message : String(error)}.`,
              ),
          });
    const parentStatus = async (): Promise<PoolStatus["parent"]> => {
      const parent = parentPool();
      return parent === null || availability === null
        ? null
        : {
            baseUrl: parent.baseUrl,
            mode: currentSettings.parentMode,
            availability: await availability.get(),
          };
    };
    const operations = new PoolOperations(
      accounts,
      quotas,
      hub,
      hubTokens,
      routing,
      () => bb.sdk.hosts.list(),
      async (hostId) =>
        (await bb.sdk.system.providerStates(hostId === null ? {} : { hostId }))
          .providers,
      now,
      () => bb.realtime.publish(ACCOUNT_POOL_ACCOUNTS_CHANGED, {}),
      async (accountId) => {
        await hub.refreshUsage(accountId, true);
      },
      parentStatus,
      async (threadId) => {
        const [thread, queue] = await Promise.all([
          bb.sdk.threads.get({ threadId }),
          bb.sdk.threads.queuedMessages.list({ threadId }),
        ]);
        return {
          providerId: thread.providerId,
          status: thread.status,
          queued: queue.length > 0,
        };
      },
      async (providerId) => {
        const limits = await bb.sdk.system
          .usageLimits({ providerId })
          .catch(() => null);
        const entry = limits?.[providerId];
        if (entry?.status !== "ok" || entry.localUsage === undefined) {
          return null;
        }
        return {
          estimated: entry.localUsage.estimated,
          windows: entry.localUsage.windows,
          lastActivityAt: entry.localUsage.lastActivityAt,
        };
      },
    );
    bb.experimental_hooks.on(
      "experimental_thread.configure",
      async ({ thread, data }) => {
        const selection = draftSelectionSchema.parse(data);
        if (
          thread.providerId !==
          (selection.provider === "claude"
            ? "claude-code"
            : selection.provider === "gemini"
              ? GEMINI_PROVIDER_ID
              : "codex")
        ) {
          throw new Error(
            "The selected subscription belongs to another provider.",
          );
        }
        await operations.initializeSelection(
          thread.id,
          selection.provider,
          selection.accountId,
        );
        return null;
      },
    );
    bb.events.on("thread.archived", async ({ thread }) => {
      if (!archiveUndoGraceKeepsCredential(thread))
        await threadTokens.suspendThread(thread.id);
    });
    bb.events.on("thread.unarchived", async ({ thread }) => {
      await threadTokens.unarchiveThread(thread.id);
    });
    bb.events.on("thread.deleted", async ({ thread }) => {
      await Promise.all([
        threadTokens.removeThread(thread.id),
        routing.removeThread(thread.id),
      ]);
    });
    const login = new ClaudeOAuthLogin({
      fetch: upstreamFetch,
      now,
      authorizeUrl: options.oauthAuthorizeUrl,
      tokenUrl: options.oauthTokenUrl,
      profileUrl: options.oauthProfileUrl,
      addAccount: (authenticated, target) =>
        operations.addOAuth(authenticated, target),
      reauthorizeAccount: (accountId, authenticated, label) =>
        operations.reauthorizeClaude(accountId, authenticated, label),
    });
    const codexLogin = new CodexDeviceLogin({
      fetch: upstreamFetch,
      now,
      authBaseUrl: options.codexAuthBaseUrl,
      addAccount: (authenticated, target) =>
        operations.addCodexOAuth(authenticated, target),
      reauthorizeAccount: (accountId, authenticated) =>
        operations.reauthorizeCodex(accountId, authenticated),
    });
    const geminiLogin = new GeminiLogin({
      dataDir: path.join(
        bb.server.experimental_dataDir,
        "plugins",
        bb.pluginId,
      ),
      resolveRuntime: resolveGeminiRuntime,
      ...(options.geminiLoginBrowser === undefined
        ? {}
        : { browser: options.geminiLoginBrowser }),
      ...(options.geminiLoginTimeoutMs === undefined
        ? {}
        : { timeoutMs: options.geminiLoginTimeoutMs }),
      ...(options.geminiLoginStartupTimeoutMs === undefined
        ? {}
        : { startupTimeoutMs: options.geminiLoginStartupTimeoutMs }),
      importAccount: (home, target, beforeWrite) =>
        target.accountId === undefined
          ? operations.add(
              accountAddInputSchema.parse({
                provider: "gemini",
                source: { kind: "import", home },
                label: target.label,
                priority: target.priority,
              }),
              beforeWrite,
            )
          : operations.reauthorizeGemini(target.accountId, home, beforeWrite),
    });
    if ((await accounts.list()).every((account) => !account.enabled)) {
      bb.status.needsConfiguration(
        "Add and enable a Claude, Codex or Antigravity (Gemini) account with `bb pool account add`.",
      );
    }
    const routedProviderSchema = providerSchema;
    const failedRequestSchema = z.object({
      requestId: z.string(),
      execution: z.object({ model: z.string() }),
    });
    const retryAvailability = async (input: {
      threadId: string;
      requestId: string;
    }): Promise<RetryAvailability> => {
      const provider = routedProviderSchema.safeParse(
        await bb.storage.kv.get(`retry-route:${input.threadId}`),
      );
      if (!provider.success) return { kind: "not-routed" };
      const events = await bb.sdk.threads.events.list({
        threadId: input.threadId,
        types: ["client/turn/requested"],
        order: "desc",
        limit: "1",
      });
      const request = failedRequestSchema.safeParse(events[0]?.data);
      if (!request.success || request.data.requestId !== input.requestId)
        return { kind: "unavailable", reason: "source-unavailable" };
      return hub.retryAvailability(
        provider.data,
        modelFamily(request.data.execution.model),
      );
    };
    bb.rpc.register(
      retryAvailabilityContract,
      { [retryAvailabilityMethod]: retryAvailability },
      {
        experimental_discoverable: true,
        experimental_description:
          "Account Pooler retry availability for routed failed turns.",
      },
    );
    registerUsageSource(
      bb,
      hub,
      (provider) => operations.isRoutingEnabled(provider),
      now,
    );
    bb.rpc.register(
      accountPoolRpcContract,
      createRpcHandlers(operations, login, codexLogin, geminiLogin, config),
    );
    bb.rpc.register(
      accountPoolBypassReadRpcContract,
      { "bypass.get": ({ threadId }) => operations.getBypass(threadId) },
      { experimental_discoverable: true },
    );
    bb.rpc.register(
      accountPoolBindingReadRpcContract,
      createBindingReadRpcHandlers(operations),
      { experimental_discoverable: true },
    );
    const canServe = async (provider: PoolProvider): Promise<boolean> => {
      if (!(await operations.isRoutingEnabled(provider))) return false;
      if (proxyingParent() !== null && availability !== null) {
        return (await availability.get())[provider];
      }
      return operations.hasUsableEnabledAccount(provider);
    };
    bb.rpc.register(
      pluginRouteContract,
      {
        [pluginRouteMethod]: createPluginRouteHandler({
          canServe,
          baseUrl: (provider) =>
            `${bb.server.loopbackBaseUrl}${HUB_BASE_PATH}${PLUGIN_ROUTE_PATH[provider]}`,
          tokenFor: (principal) => hubTokens.forHost(principal),
        }),
      },
      {
        experimental_discoverable: true,
        experimental_description:
          "Account Pooler routes for plugins that call a provider's model API from inside the bb server.",
      },
    );
    const subscriptionCacheEntries = async (): Promise<PoolEnvEntry[]> =>
      proxyingParent() === null &&
      (await operations.routesOnlyApiKeys("claude"))
        ? []
        : [
            {
              name: "ENABLE_PROMPT_CACHING_1H",
              value: "1",
              reason:
                "Claude Code uses a 5-minute prompt cache behind a custom base URL; subscription accounts get the 1-hour cache Claude Code uses for a direct subscription login",
              recordValue: true,
            },
          ];
    const claudePolicyEntries = async (): Promise<PoolEnvEntry[]> => [
      {
        name: "ENABLE_TOOL_SEARCH",
        value: "true",
        reason:
          "Claude Code turns tool search off behind a custom base URL; the hub forwards tool_reference blocks",
        recordValue: true,
      },
      {
        name: "_CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL",
        value: "1",
        reason:
          "Claude Code limits Opus to a 200k context window behind a custom base URL; the hub forwards to Anthropic's API",
        recordValue: true,
      },
    ];
    const actorRoutes = new ActorRouteIssuer({
      threadTokens,
      hubTokens,
      getThread: async (threadId) => {
        try {
          const thread = await bb.sdk.threads.get({
            threadId,
            include: "environment",
          });
          const hostId =
            "environment" in thread ? thread.environment?.hostId : undefined;
          return {
            archived: thread.archivedAt !== null || thread.deletedAt !== null,
            hostId: typeof hostId === "string" && hostId !== "" ? hostId : null,
          };
        } catch (error) {
          if (isThreadNotFound(error)) return null;
          throw error;
        }
      },
      enrolledHostIds: async () =>
        (await bb.sdk.hosts.list()).map((host) => host.id),
      isBypassed: (threadId) => routing.isBypassed(threadId),
      resolveAccountId: async (threadId, provider) =>
        proxyingParent() === null
          ? await routing.selectedAccount(threadId, provider)
          : null,
      canServe,
      launchEnv: async (provider) =>
        provider === "claude"
          ? [
              ...(await claudePolicyEntries()),
              ...(await subscriptionCacheEntries()),
            ].flatMap((entry) =>
              typeof entry.value === "string"
                ? [{ name: entry.name, value: entry.value }]
                : [],
            )
          : [],
      hubUrl: () =>
        `${bb.server.loopbackBaseUrl.replace(/\/+$/u, "")}${HUB_BASE_PATH}`,
      lastRoutedAt: (route) =>
        routing.actorLastRoutedAt({
          threadId: route.threadId,
          actorId: route.actorId,
          provider: route.provider,
        }),
      forgetRouted: (actorId, threadId) =>
        routing.removeActorRouted({
          actorId,
          ...(threadId === null ? {} : { threadId }),
        }),
      recordRouted: async (threadId, hostId, provider) => {
        if (provider === "claude") await routing.recordRouted(threadId, hostId);
      },
      onIssued: (route, rotated) =>
        bb.log.info(
          `Account Pooler ${rotated ? "rotated" : "issued"} ${route.provider} route for thread ${route.threadId} actor ${route.actorId}.`,
        ),
      onRevoked: (actorId, threadId, count) =>
        bb.log.info(
          `Account Pooler revoked ${count} route${count === 1 ? "" : "s"} for actor ${actorId}${threadId === null ? "" : ` on thread ${threadId}`}.`,
        ),
    });
    registerPoolCli(
      bb,
      operations,
      login,
      codexLogin,
      config,
      actorRoutes,
      geminiLogin,
    );
    const markerEntries = (token: string): PoolEnvEntry[] => [
      {
        name: PARENT_URL_ENV,
        value: { serverPath: HUB_BASE_PATH },
        reason: "Account Pooler hub for nested bb servers on this machine",
        recordValue: true,
      },
      {
        name: PARENT_TOKEN_ENV,
        value: token,
        reason:
          "Account Pooler token scoped to this thread for nested bb servers it launches",
      },
    ];
    const neutralized = (provider: PoolProvider): PoolEnvEntry[] =>
      PROVIDER_ROUTING_ENV[provider].map((name) => ({
        name,
        value: "",
        reason:
          "Account Pooler is isolated from the parent bb server's pool on this instance",
        recordValue: true,
      }));
    const revokeIfArchived = async (threadId: string): Promise<boolean> =>
      !(await threadTokens.settleThread(threadId));
    const sweepThreadCredentialsOnce = async (
      serviceSignal: AbortSignal,
    ): Promise<boolean> => {
      try {
        const { checked, revoked, failed, deferred } =
          await threadTokens.sweepThreads(lookupThread, {
            signal: AbortSignal.any([
              serviceSignal,
              AbortSignal.timeout(
                options.threadSweepTimeoutMs ?? THREAD_SWEEP_TIMEOUT_MS,
              ),
            ]),
            lookupTimeoutMs:
              options.threadSweepLookupTimeoutMs ??
              THREAD_SWEEP_LOOKUP_TIMEOUT_MS,
          });
        if (failed > 0) {
          bb.log.warn(
            `Account Pooler thread credential sweep checked ${checked} threads, revoked ${revoked}, and could not look up ${failed}.`,
          );
        }
        bb.log.info(
          `Account Pooler thread credential sweep checked ${checked} threads, revoked ${revoked}, failed ${failed}, and deferred ${deferred}.`,
        );
        return failed === 0 && deferred === 0;
      } catch {
        bb.log.warn("Account Pooler thread credential sweep failed.");
        return false;
      }
    };
    const sweepThreadCredentialsPeriodically = async (
      signal: AbortSignal,
      startupComplete: boolean,
    ): Promise<void> => {
      let complete = startupComplete;
      while (!signal.aborted) {
        await waitForDelay(
          complete
            ? (options.threadSweepIntervalMs ?? THREAD_SWEEP_INTERVAL_MS)
            : (options.threadSweepRetryMs ?? THREAD_SWEEP_RETRY_MS),
          signal,
        );
        if (!signal.aborted)
          complete = await sweepThreadCredentialsOnce(signal);
      }
    };
    const checkArchived = async (
      threadId: string,
    ): Promise<
      | { status: "archived" }
      | { status: "active" }
      | { status: "unknown"; error: unknown }
    > => {
      try {
        return (await revokeIfArchived(threadId))
          ? { status: "archived" }
          : { status: "active" };
      } catch (error) {
        return { status: "unknown", error };
      }
    };
    const contributeFor =
      (
        provider: PoolProvider,
        serving: (
          token: string,
          scope?: "thread" | "machine",
          context?: ExperimentalPluginProviderEnvContext,
        ) => Promise<PoolEnvEntry[] | null>,
      ) =>
      async (context: ExperimentalPluginProviderEnvContext) => {
        const lifetime =
          context.experimental_runtimeKind === "native" ? "process" : "durable";
        const unrouted = () =>
          hasConfiguredParentPool ? neutralized(provider) : [];
        if (context.threadId === null) {
          if (!(await canServe(provider))) return unrouted();
          const hostToken = await hubTokens.forHost(context.hostId);
          const token = await threadTokens.forCatalog(
            context.hostId,
            provider,
            hostToken,
          );
          const catalogIdentity = JSON.stringify([
            provider,
            (await accounts.list())
              .filter(
                (account) => account.provider === provider && account.enabled,
              )
              .map((account) => [account.id, account.priority]),
          ]);
          const served = await serving(token, "machine", context);
          if (served === null) return unrouted();
          return served.map((entry) =>
            typeof entry.value === "string" && entry.value === token
              ? {
                  ...entry,
                  internal_DO_NOT_USE_catalogIdentity: catalogIdentity,
                }
              : entry,
          );
        }
        const archive = await checkArchived(context.threadId);
        if (archive.status === "archived") return unrouted();
        const bypassed = await routing.isBypassed(context.threadId);
        const selectedAccountId = await routing.selectedAccount(
          context.threadId,
          provider,
        );
        const accountId = proxyingParent() === null ? selectedAccountId : null;
        const canRoute =
          !bypassed &&
          (accountId === null
            ? await canServe(provider)
            : await operations.isRoutingEnabled(provider));
        if (canRoute) {
          if (archive.status === "unknown") throw archive.error;
          await bb.storage.kv.set(`retry-route:${context.threadId}`, provider);
          const hostToken = await hubTokens.forHost(context.hostId);
          let token: string | undefined;
          let nestedToken: string;
          try {
            token = await threadTokens.forThread(
              {
                threadId: context.threadId,
                hostId: context.hostId,
                provider,
                accountId,
              },
              hostToken,
              lifetime,
            );
            nestedToken = await threadTokens.forNested(
              { threadId: context.threadId, hostId: context.hostId },
              hostToken,
              lifetime,
            );
          } catch (error) {
            if (!isInactiveThreadMintError(error)) throw error;
            await bb.storage.kv.delete(`retry-route:${context.threadId}`);
            if (token !== undefined) {
              await revokeIfArchived(context.threadId);
            }
            return unrouted();
          }
          if (await revokeIfArchived(context.threadId)) {
            await bb.storage.kv.delete(`retry-route:${context.threadId}`);
            return unrouted();
          }
          const served = await serving(token, "thread", context);
          if (served === null) {
            if (accountId !== null)
              throw new Error(GEMINI_HOME_UNAVAILABLE_MESSAGE);
            await bb.storage.kv.delete(`retry-route:${context.threadId}`);
            return unrouted();
          }
          if (provider === "claude") {
            await routing.recordRouted(context.threadId, context.hostId);
          }
          return [...served, ...markerEntries(nestedToken)];
        }
        if (
          !bypassed &&
          accountId === null &&
          proxyingParent() === null &&
          (await operations.isRoutingEnabled(provider)) &&
          (await operations.hasEnabledAccount(provider))
        ) {
          throw new Error(
            `Account Pooler has enabled ${provider} accounts but none has a readable credential, so this thread was not started on the local login.`,
          );
        }
        await bb.storage.kv.delete(`retry-route:${context.threadId}`);
        return unrouted();
      };
    const isServingHealthily = async (
      provider: PoolProvider,
    ): Promise<boolean> => {
      if (proxyingParent() !== null && availability !== null) {
        return canServe(provider);
      }
      return operations.hasReadyAccount(provider);
    };
    const proxiedHealth = async (provider: PoolProvider) =>
      (await isServingHealthily(provider))
        ? {
            label: "Proxied",
            statusMessage:
              proxyingParent() === null
                ? "Credentials are provided by the Account Pooler hub."
                : "Credentials are proxied to the parent bb server's Account Pooler.",
          }
        : null;
    bb.providers.experimental_contributeEnv(
      CLAUDE_PROVIDER_ID,
      contributeFor("claude", async (token, scope, context) => {
        const proxy =
          context === undefined ||
          context.threadId === null ||
          proxyingParent() !== null ||
          (await operations.routesOnlyApiKeys("claude"))
            ? null
            : await ensureArtifactProxy(context.hostId, token);
        const entries: PoolEnvEntry[] = [
          {
            name: "ANTHROPIC_BASE_URL",
            value: { serverPath: HUB_BASE_PATH },
            reason: "Routed through the Account Pooler hub",
            recordValue: true,
          },
          proxy === null
            ? {
                name: "ANTHROPIC_AUTH_TOKEN",
                value: token,
                reason: `Account Pooler token scoped to this ${scope ?? "thread"}`,
              }
            : {
                name: "CLAUDE_CODE_OAUTH_TOKEN",
                value: token,
                reason: `Account Pooler token scoped to this ${scope ?? "thread"}; it puts Claude Code in claude.ai account mode so Artifacts work, and the hub swaps it for the selected account's credential`,
              },
          {
            name: "ANTHROPIC_CUSTOM_HEADERS",
            value: `${HUB_TOKEN_HEADER}: ${token}`,
            reason:
              "A remote machine's bb proxy replaces Authorization with its host key, so the hub reads this thread's token from its own header",
          },
          {
            name: "CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST",
            value: "1",
            reason:
              "Claude Code otherwise refreshes this machine's own Claude login while routed, which can spend its single-use refresh token and sign it out",
            recordValue: true,
          },
          ...(await claudePolicyEntries()),
          {
            name: "BB_CLAUDE_MODELS_URL",
            value: { serverPath: `${HUB_BASE_PATH}${CLAUDE_MODELS_ROUTE}` },
            reason:
              "Claude Code lists only its cached models behind a custom base URL; bb lists the pooled accounts' models from the hub",
            recordValue: true,
          },
          ...(await subscriptionCacheEntries()),
          ...(proxy === null
            ? hasConfiguredParentPool
              ? ARTIFACT_PROXY_ENV.map((name) => ({
                  name,
                  value: "",
                  reason:
                    "This bb server does not provide the Account Pooler Artifact proxy, so the parent thread's proxy settings are cleared",
                  recordValue: true,
                }))
              : []
            : [
                {
                  name: "HTTPS_PROXY",
                  value: `http://pool:${proxy.credential}@127.0.0.1:${proxy.port}`,
                  reason:
                    "Host-local Account Pooler proxy: it relays Claude Code's Artifact traffic to the hub and tunnels everything else directly",
                },
                {
                  name: "NO_PROXY",
                  value: proxy.noProxy,
                  reason:
                    "Keeps the hub and loopback traffic, plus any NO_PROXY already set on the host, off the Account Pooler proxy",
                  recordValue: true,
                },
                {
                  name: "NODE_EXTRA_CA_CERTS",
                  value: proxy.caPath,
                  reason:
                    "Trusts the Account Pooler proxy's certificate authority, which is limited to api.anthropic.com",
                  recordValue: true,
                },
                {
                  name: "CLAUDE_CODE_ARTIFACT",
                  value: "1",
                  reason:
                    "Claude Code leaves Artifacts off in SDK sessions unless this is set",
                  recordValue: true,
                },
                ...OUTRANKING_CLAUDE_CREDENTIALS.map((name) => ({
                  name,
                  value: "",
                  reason:
                    "Claude Code prefers this credential over the Account Pooler token, so a host value is cleared",
                  recordValue: true,
                })),
              ]),
        ];
        return [
          ...entries,
          {
            name: CLAUDE_SETTINGS_ENV_PIN,
            value: entries.map((entry) => entry.name).join(","),
            reason:
              "Names the variables Claude Code must also take from its highest-precedence settings layer, because a host settings.json env block would otherwise replace the Account Pooler routing",
            recordValue: true,
          },
          {
            name: CLAUDE_SETTINGS_ENV_PIN_PROVIDER,
            value: CLAUDE_PROVIDER_ID,
            reason:
              "Names the provider whose launches must apply that pin, so a native launch of another provider that inherits the marker ignores it",
            recordValue: true,
          },
        ];
      }),
    );
    bb.providers.experimental_contributeEnvHealth("claude-code", () =>
      proxiedHealth("claude"),
    );
    bb.providers.experimental_contributeEnv(
      "codex",
      contributeFor("codex", async (token, scope) => [
        {
          name: "CODEX_OPENAI_BASE_URL",
          value: { serverPath: `${HUB_BASE_PATH}/v1` },
          reason: "Routed through the Account Pooler hub",
          recordValue: true,
        },
        {
          name: "CODEX_POOL_AUTH_TOKEN",
          value: token,
          reason: `Account Pooler token scoped to this ${scope ?? "thread"}`,
        },
      ]),
    );
    bb.providers.experimental_contributeEnvHealth("codex", () =>
      proxiedHealth("codex"),
    );
    bb.providers.experimental_contributeEnv(
      GEMINI_PROVIDER_ID,
      contributeFor("gemini", async (token, scope, context) => {
        if (context === undefined) return null;
        const home = await writeGeminiHomeOn(
          context.hostId,
          context.threadId ?? "catalog",
        );
        if (home === null) return null;
        return [
          {
            name: "GEMINI_HOME",
            value: home,
            reason: `Account Pooler home for this ${scope ?? "thread"}: its settings select the gateway sign-in, and it holds no credential`,
          },
          {
            name: "AGY_ACP_FORCE_FILE_STORAGE",
            value: "1",
            reason:
              "Makes antigravity-acp read its settings from GEMINI_HOME instead of this machine's keychain",
          },
          {
            name: "AGY_ACP_ENABLE_GATEWAY_AUTH",
            value: "1",
            reason: "Enables antigravity-acp's gateway sign-in",
          },
          {
            name: "AGY_GATEWAY_URL",
            value: { serverPath: `${HUB_BASE_PATH}/gemini` },
            reason: "Routed through the Account Pooler hub",
          },
          {
            name: "AGY_GATEWAY_API_KEY",
            value: token,
            reason: `Account Pooler token scoped to this ${scope ?? "thread"}`,
          },
        ];
      }),
    );
    bb.providers.experimental_contributeEnvHealth(
      GEMINI_PROVIDER_ID,
      async ({ hostId }) => {
        const refused = geminiRefusals.get(hostId);
        if (refused !== undefined)
          return { label: "Not available", statusMessage: refused };
        return geminiHomeUnavailable(hostId)
          ? { label: "Not available", statusMessage: GEMINI_HOME_UNAVAILABLE_MESSAGE }
          : proxiedHealth("gemini");
      },
    );
    bb.onDispose(async () => {
      codexLogin.dispose();
      await geminiLogin.dispose();
      let timer: ReturnType<typeof setTimeout> | null = null;
      try {
        const inspection = inspectDisableState(bb, operations);
        const timeout = new Promise<typeof DISPOSE_INSPECTION_TIMEOUT>(
          (resolve) => {
            timer = setTimeout(
              () => resolve(DISPOSE_INSPECTION_TIMEOUT),
              options.disposeTimeoutMs ?? DISPOSE_INSPECTION_TIMEOUT_MS,
            );
            timer.unref();
          },
        );
        const result = await Promise.race([inspection, timeout]);
        if (result === DISPOSE_INSPECTION_TIMEOUT) {
          bb.log.debug("Account Pooler disable inspection timed out.");
          return;
        }
        if (result !== null) bb.log.warn(result);
      } catch (error) {
        bb.log.debug(
          `Account Pooler disable inspection skipped: ${error instanceof Error ? error.message : String(error)}`,
        );
      } finally {
        if (timer !== null) clearTimeout(timer);
      }
    });
    for (const route of ["/v1/messages", "/v1/messages/count_tokens"]) {
      bb.http.route(
        "POST",
        route,
        (context) => hub.handle(context.req.raw, "claude", route),
        { auth: "none" },
      );
    }
    bb.http.route(
      "POST",
      OAUTH_PROXY_ROUTE,
      (context) => hub.handleOAuthProxy(context.req.raw),
      { auth: "none" },
    );
    for (const route of [
      "/v1/responses",
      "/v1/images/generations",
      "/v1/images/edits",
      "/v1/alpha/search",
    ]) {
      bb.http.route(
        "POST",
        route,
        (context) => hub.handle(context.req.raw, "codex", route),
        { auth: "none" },
      );
    }
    for (const route of ["/gemini/v1beta/models", "/gemini/v1/models"]) {
      bb.http.route(
        "GET",
        route,
        (context) => hub.handle(context.req.raw, "gemini", route),
        { auth: "none" },
      );
    }
    for (const id of STATIC_GEMINI_MODEL_IDS) routeGeminiModel(id);
    for (const entry of Object.values(geminiServedModels)) {
      const ids = "served" in entry ? [...entry.served, ...entry.aliases] : entry;
      for (const id of ids) {
        routeGeminiModel(id);
        if (Array.isArray(entry)) {
          const family = id.replace(/-(?:low|medium|high|xhigh)$/u, "");
          if (family !== id) routeGeminiModel(family);
        }
      }
    }
    bb.http.route(
      "GET",
      CLAUDE_MODELS_ROUTE,
      (context) => hub.handle(context.req.raw, "claude", CLAUDE_MODELS_ROUTE),
      { auth: "none" },
    );
    bb.http.route(
      "GET",
      "/v1/models",
      (context) => hub.handle(context.req.raw, "codex", "/v1/models"),
      { auth: "none" },
    );
    bb.http.route(
      "GET",
      AVAILABILITY_PATH,
      async (context) => {
        if ((await hub.authenticateNested(context.req.raw)) === null) {
          return new Response(null, { status: 401 });
        }
        const claude = await canServe("claude");
        const codex = await canServe("codex");
        const understandsGemini = (
          context.req.raw.headers.get(AVAILABILITY_PROVIDERS_HEADER) ?? ""
        )
          .split(",")
          .some((value) => value.trim() === "gemini");
        return Response.json(
          understandsGemini
            ? { claude, codex, gemini: await canServe("gemini") }
            : { claude, codex },
        );
      },
      { auth: "none" },
    );
    bb.http.route(
      "GET",
      "/retry-availability",
      async (context) => {
        const query = z
          .object({ provider: routedProviderSchema, family: modelFamilySchema })
          .safeParse(
            Object.fromEntries(new URL(context.req.raw.url).searchParams),
          );
        const hostId = query.success
          ? await hub.authenticateProvider(context.req.raw, query.data.provider)
          : await hub.authenticateNested(context.req.raw);
        if (hostId === null) return new Response(null, { status: 401 });
        if (!query.success) return new Response(null, { status: 400 });
        return Response.json(
          await hub.retryAvailability(query.data.provider, query.data.family),
        );
      },
      { auth: "none" },
    );
    bb.http.route("HEAD", "/api/hello", () => helloResponse(), {
      auth: "none",
    });
    bb.background.service("hub", {
      start: async (signal) => {
        const startupSweep = sweepThreadCredentialsOnce(signal);
        try {
          const result = options.onStartupSweep?.(startupSweep);
          if (result !== undefined && typeof result.then === "function") {
            void Promise.resolve(result).catch(() => {});
          }
        } catch {}
        const startupComplete = await startupSweep;
        await Promise.all([
          hub.start(signal),
          sweepThreadCredentialsPeriodically(signal, startupComplete),
        ]);
      },
    });
  };
}

function isThreadNotFound(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "status" in error &&
    error.status === 404 &&
    "code" in error &&
    error.code === "thread_not_found"
  );
}

async function inspectDisableState(
  bb: BbPluginApi,
  operations: PoolOperations,
): Promise<string | null> {
  const installed = await bb.sdk.plugins.list();
  const disabled =
    installed.plugins.find((plugin) => plugin.id === bb.pluginId)?.enabled ===
    false;
  if (!disabled) return null;
  const warnings = await operations.routedThreadsWithoutLocalLogin();
  if (warnings.length === 0) return null;
  return `Account Pooler disabled with ${warnings.length} recently routed thread${warnings.length === 1 ? "" : "s"} on machines without a local Claude login. Run bb pool status before disabling to inspect them.`;
}

export default createAccountPoolPlugin();
