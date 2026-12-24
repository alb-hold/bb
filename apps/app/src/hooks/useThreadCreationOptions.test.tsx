// @vitest-environment jsdom

import {
  act,
  cleanup,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import type {
  SystemExecutionOptionsResponse,
  SystemProviderStatesResponse,
} from "@bb/server-contract";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ExecutionControls } from "@/components/promptbox/ExecutionControls";
import { PermissionModePicker } from "@/components/pickers/PermissionModePicker";
import { sdk } from "@/lib/sdk";
import { createQueryClientTestHarness } from "@/test/queryClientTestHarness";
import type {
  ProjectExecutionDefaults,
  ProviderModelCatalogScope,
} from "@bb/domain";
import type { QueryClient } from "@tanstack/react-query";
import {
  hostsQueryKey,
  systemConfigQueryKey,
  systemProviderStatesQueryKey,
  systemExecutionOptionsQueryKey,
  systemProvidersQueryKey,
} from "./queries/query-keys";
import { getProjectScopedStorageKey } from "@/lib/project-scoped-storage";
import { buildAutoFollowUpRequest } from "@bb/client-core";
import { CompactViewportOverrideProvider } from "@bb/shared-ui/hooks/use-compact-viewport";
import { useThreadCreationOptions } from "./useThreadCreationOptions";
import { createRealtimeCacheEffects } from "./realtime-cache-effects";
import { invalidateSystemExecutionOptions } from "./cache-owners/system-cache-effects";
import {
  providerListCacheKey,
  writeCachedProviderList,
} from "@/lib/provider-list-cache";
import { createDeferredPromise } from "@bb/test-helpers";
import { defaultAppSettings } from "@bb/domain";
import { makeHost, makeProviderInfo } from "@bb/test-helpers/domain-fixtures";
import { makeSystemConfig } from "@/test/fixtures/system-config";
import type { SystemConfigResponse } from "@bb/server-contract";
import {
  modelCatalogCacheKey,
  readCachedModelCatalog,
  writeCachedModelCatalog,
} from "@/lib/model-catalog-cache";

const PROJECT_ID = "proj_prompt_defaults";
const GLOBAL_PROVIDER_ID = "global-provider";
const PROJECT_PROVIDER_ID = "project-provider";

vi.mock("@/lib/sdk", () => ({
  BbHttpError: class BbHttpError extends Error {},
  sdk: {
    projects: {
      defaultExecutionOptions: vi.fn(),
    },
    system: {
      config: vi.fn(),
      executionOptions: vi.fn(),
      providerStates: vi.fn(),
    },
  },
}));

function multipleReadyProviderStates(
  providerIds: readonly string[],
): SystemProviderStatesResponse {
  return {
    providers: providerIds.map((providerId) => ({
      providerId,
      displayName: providerId,
      status: "ready" as const,
      statusMessage: null,
      planLabel: null,
      accountEmail: null,
      installedVersion: null,
      minimumSupportedVersion: null,
      canInstall: false,
      canUpdate: false,
      loginCommand: null,
      localLoginCommand: null,
      internal_DO_NOT_USE_guidedSignIn: false,
      internal_DO_NOT_USE_setupGuidePlanLabel: null,
    })),
  };
}

function readyProviderStates(providerId: string): SystemProviderStatesResponse {
  return {
    providers: [
      {
        providerId,
        displayName: providerId,
        status: "ready",
        statusMessage: null,
        planLabel: null,
        accountEmail: null,
        installedVersion: null,
        minimumSupportedVersion: null,
        canInstall: false,
        canUpdate: false,
        loginCommand: null,
        localLoginCommand: null,
        internal_DO_NOT_USE_guidedSignIn: false,
        internal_DO_NOT_USE_setupGuidePlanLabel: null,
      },
    ],
  };
}

function piUnauthenticatedProviderStates(): SystemProviderStatesResponse {
  return {
    providers: [
      {
        providerId: "pi",
        displayName: "Pi",
        status: "unauthenticated",
        statusMessage: null,
        planLabel: null,
        accountEmail: null,
        installedVersion: null,
        minimumSupportedVersion: null,
        canInstall: false,
        canUpdate: false,
        loginCommand: null,
        localLoginCommand: null,
        internal_DO_NOT_USE_guidedSignIn: false,
        internal_DO_NOT_USE_setupGuidePlanLabel: null,
      },
    ],
  };
}

function homeProvidersExecutionOptions(): SystemExecutionOptionsResponse {
  return {
    ...executionOptionsResponse(),
    providers: rememberedProviders(),
    models: [
      {
        id: "codex-default",
        model: "codex-default",
        displayName: "Codex Default",
        description: "",
        reasoningDiscovery: "known" as const,
        supportedReasoningEfforts: [
          { reasoningEffort: "medium", description: "" },
        ],
        defaultReasoningEffort: "medium",
        isDefault: true,
      },
    ],
  };
}


function homeTwoReadyProvidersExecutionOptions(): SystemExecutionOptionsResponse {
  const base = homeProvidersExecutionOptions();
  const template = base.providers[0];
  if (template === undefined) {
    throw new Error("fixture has no provider to clone");
  }
  return {
    ...base,
    providers: [
      {
        ...template,
        id: "claude-code",
        displayName: "Claude Code",
        available: true,
      },
      ...base.providers,
    ],
  };
}

function seedHomeReadyProviderDiscoveryHarness(queryClient: QueryClient): void {
  queryClient.setQueryData(systemConfigQueryKey(), {
    generalSettings: { defaultProviderId: "codex" },
  });
  queryClient.setQueryData(hostsQueryKey(), [
    makeHost({ id: "home-host", maxPermissionMode: "auto" }),
  ]);
}

function seedDeclaredCatalogScope(
  queryClient: QueryClient,
  providerId: string,
  modelCatalogScope: ProviderModelCatalogScope,
): void {
  const template = executionOptionsResponse().providers[0];
  if (template === undefined) {
    throw new Error("fixture has no provider to clone");
  }
  queryClient.setQueryData(
    systemProvidersQueryKey({
      capability: null,
      environmentId: null,
      hostId: null,
    }),
    [
      {
        ...template,
        id: providerId,
        capabilities: { ...template.capabilities, modelCatalogScope },
      },
    ],
  );
}

function rememberedProviders() {
  const base = executionOptionsResponse().providers;
  const template = base[0];
  if (template === undefined) {
    throw new Error("execution-options fixture has no provider");
  }
  return [
    {
      ...template,
      id: "codex",
      displayName: "Codex",
      logoUrl: "/api/v1/system/providers/codex/logo",
    },
    ...base,
  ];
}

function executionOptionsResponse(): SystemExecutionOptionsResponse {
  return {
    providers: [
      makeProviderInfo({
        id: GLOBAL_PROVIDER_ID,
        displayName: "Global Provider",
        logoUrl: null,
        maintenance: { health: true, usage: true, installation: false },
        composerActions: [
          { kind: "skills", trigger: "/" },
          {
            kind: "plan",
            command: { trigger: "/", name: "plan", trailingText: " " },
          },
        ],
        capabilities: {
          supportsThreadArchive: true,
          supportsThreadRename: true,
          supportsServiceTier: true,
          supportsNativeUserQuestion: true,
          supportsFork: true,
          supportsSessionRewind: true,
          modelCatalogScope: "workspace",
          permissionModes: ["accept-edits", "auto", "full"],
        },
      }),
      makeProviderInfo({
        id: PROJECT_PROVIDER_ID,
        displayName: "Project Provider",
        logoUrl: null,
        maintenance: { health: true, usage: true, installation: false },
        composerActions: [{ kind: "skills", trigger: "/" }],
        capabilities: {
          supportsThreadArchive: true,
          supportsThreadRename: true,
          supportsServiceTier: true,
          supportsNativeUserQuestion: true,
          supportsFork: true,
          supportsSessionRewind: true,
          modelCatalogScope: "workspace",
          permissionModes: ["accept-edits", "auto", "full"],
        },
      }),
    ],
    models: [
      {
        id: "global-model",
        model: "global-model",
        displayName: "Global Model",
        description: "",
        reasoningDiscovery: "known" as const,
        supportedReasoningEfforts: [
          { reasoningEffort: "medium", description: "" },
          { reasoningEffort: "high", description: "" },
        ],
        defaultReasoningEffort: "medium",
        isDefault: true,
      },
      {
        id: "project-model",
        model: "project-model",
        displayName: "Project Model",
        description: "",
        reasoningDiscovery: "known" as const,
        supportedReasoningEfforts: [
          { reasoningEffort: "medium", description: "" },
          { reasoningEffort: "high", description: "" },
        ],
        defaultReasoningEffort: "medium",
        isDefault: false,
      },
    ],
    selectedOnlyModels: [],
    permissionCeiling: "full",
    modelLoadError: null,
  };
}

function providerExecutionOptionsResponse(
  providerId: string | undefined,
): SystemExecutionOptionsResponse {
  const base = executionOptionsResponse();
  const isProjectProvider = providerId === PROJECT_PROVIDER_ID;
  const modelPrefix = isProjectProvider ? "project" : "global";
  return {
    ...base,
    models: [
      {
        id: `${modelPrefix}-default`,
        model: `${modelPrefix}-default`,
        displayName: `${modelPrefix} default`,
        description: "",
        reasoningDiscovery: "known" as const,
        supportedReasoningEfforts: [
          { reasoningEffort: "low", description: "" },
          { reasoningEffort: "medium", description: "" },
          { reasoningEffort: "high", description: "" },
        ],
        defaultReasoningEffort: isProjectProvider ? "high" : "low",
        isDefault: true,
      },
      {
        id: `${modelPrefix}-remembered`,
        model: `${modelPrefix}-remembered`,
        displayName: `${modelPrefix} remembered`,
        description: "",
        reasoningDiscovery: "known" as const,
        supportedReasoningEfforts: [
          { reasoningEffort: "medium", description: "" },
          { reasoningEffort: "high", description: "" },
        ],
        defaultReasoningEffort: "medium",
        isDefault: false,
      },
    ],
  };
}

function daybreakExecutionOptionsResponse(
  providerId: string | undefined,
): SystemExecutionOptionsResponse {
  const response = providerExecutionOptionsResponse(providerId);
  if (providerId === PROJECT_PROVIDER_ID) {
    return response;
  }
  return {
    ...response,
    models: response.models.map((model) => ({
      ...model,
      sessionOptions: [
        {
          type: "boolean",
          id: "daybreak",
          label: "Daybreak",
          value: false,
          fixed: model.isDefault,
        },
      ],
    })),
  };
}

function claudeExecutionOptionsResponse(): SystemExecutionOptionsResponse {
  return {
    providers: [
      makeProviderInfo({
        id: "claude-code",
        displayName: "Claude Code",
        logoUrl: null,
        maintenance: { health: true, usage: true, installation: false },
        composerActions: [],
        capabilities: {
          supportsThreadArchive: true,
          supportsThreadRename: true,
          supportsServiceTier: true,
          supportsNativeUserQuestion: true,
          supportsFork: true,
          supportsSessionRewind: true,
          modelCatalogScope: "workspace",
          permissionModes: ["accept-edits", "auto", "full"],
        },
      }),
    ],
    models: [
      {
        id: "claude-opus-4-8[1m]",
        model: "claude-opus-4-8[1m]",
        displayName: "Opus 4.8 (1M)",
        description: "",
        reasoningDiscovery: "known" as const,
        supportedReasoningEfforts: [
          { reasoningEffort: "medium", description: "" },
          { reasoningEffort: "high", description: "" },
        ],
        defaultReasoningEffort: "high",
        isDefault: true,
      },
      {
        id: "claude-sonnet-5",
        model: "claude-sonnet-5",
        displayName: "Sonnet 5",
        description: "",
        reasoningDiscovery: "known" as const,
        supportedReasoningEfforts: [
          { reasoningEffort: "medium", description: "" },
          { reasoningEffort: "high", description: "" },
        ],
        defaultReasoningEffort: "medium",
        isDefault: false,
      },
    ],
    selectedOnlyModels: [],
    permissionCeiling: "full",
    modelLoadError: null,
  };
}

function claudeThreadCreationArgs(resetKey: string, initialModel: string) {
  return {
    scope: "component-local" as const,
    resetKey,
    initialProviderId: "claude-code",
    initialModel,
    initialReasoningLevel: "high" as const,
    initialPermissionMode: "full" as const,
  };
}

function setProjectScopedValue(baseKey: string, value: string): void {
  window.localStorage.setItem(
    getProjectScopedStorageKey(baseKey, PROJECT_ID),
    value,
  );
}

beforeEach(() => {
  window.sessionStorage.clear();
  vi.mocked(sdk.system.config).mockResolvedValue(makeSystemConfig({
    generalSettings: { ...defaultAppSettings, defaultProviderId: "codex" },
  }));
  vi.mocked(sdk.system.executionOptions).mockResolvedValue(
    executionOptionsResponse(),
  );
  vi.mocked(sdk.system.providerStates).mockResolvedValue({ providers: [] });
  vi.mocked(sdk.projects.defaultExecutionOptions).mockResolvedValue(null);
});

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.clearAllMocks();
});

describe("useThreadCreationOptions", () => {
  it.each([
    "remembered",
    "project",
    "thread",
    "cached",
    "stale-cache",
    "first-run",
  ] as const)(
    "paints the %s selection before the catalog resolves and changes only for a missing model",
    async (source) => {
      const pending = createDeferredPromise<SystemExecutionOptionsResponse>();
      vi.mocked(sdk.system.executionOptions).mockReturnValue(pending.promise);
      const providerId = GLOBAL_PROVIDER_ID;
      const modelId = "gpt-6.1-sol";
      if (source === "remembered") {
        window.localStorage.setItem("bb.promptbox.provider", providerId);
        window.localStorage.setItem(
          `bb.promptbox.model-${providerId}-1`,
          modelId,
        );
        window.localStorage.setItem(
          `bb.promptbox.reasoning-${providerId}-1`,
          "medium",
        );
      }
      const catalog = executionOptionsResponse();
      const template = catalog.models[0]!;
      catalog.models = [
        {
          ...template,
          id: modelId,
          model: modelId,
          displayName: "GPT-6.1-Sol",
        },
      ];
      const expectedName =
        source === "cached" ? "Remembered display name" : "GPT-6.1-Sol";
      if (source === "cached" || source === "stale-cache") {
        catalog.models[0]!.displayName = expectedName;
        writeCachedModelCatalog(
          modelCatalogCacheKey({
            environmentId: null,
            hostId: null,
            providerId,
          }),
          {
            models: source === "stale-cache" ? [template] : catalog.models,
            selectedOnlyModels: [],
          },
        );
      }
      function ComposerControls() {
        const options = useThreadCreationOptions({
          scope: source === "thread" ? "component-local" : "new-thread",
          initialProviderId:
            source === "remembered" || source === "first-run"
              ? undefined
              : providerId,
          initialModel:
            source === "remembered" || source === "first-run"
              ? undefined
              : modelId,
          initialReasoningLevel: "medium",
        });
        return (
          <>
            <PermissionModePicker
              pending={!options.permissionModeIsVerified}
              value={options.permissionMode}
              options={options.permissionModeOptions}
              onChange={options.setPermissionMode}
              supported={options.supportsPermissionModeSelection}
            />
            <ExecutionControls
              pending={options.isLoadingModels}
              provider={{
                selectedId: options.selectedProviderId,
                options: options.providerOptions,
              }}
              model={{
                active: options.activeModel,
                loadFailed: options.modelLoadFailed,
                selected: options.selectedModel,
                options: options.modelOptions,
                moreOptions: options.moreModelOptions,
                isLoading: options.isLoadingModels,
                onChange: options.setSelectedModel,
              }}
              reasoning={{
                value: options.reasoningLevel,
                options: options.reasoningOptions,
                onChange: options.setReasoningLevel,
                isLoading: false,
              }}
            />
          </>
        );
      }
      const { wrapper, queryClient } = createQueryClientTestHarness();
      const view = render(<ComposerControls />, { wrapper });
      const trigger = view.container.querySelector(
        "[data-model-reasoning-trigger]",
      )!;
      expect(trigger.textContent).toContain(
        source === "first-run" ? "Model" : expectedName,
      );
      if (source !== "first-run") {
        expect(trigger.textContent).toContain("Medium");
        expect(trigger.getAttribute("aria-description")).toContain(
          expectedName,
        );
      }
      const labels = [trigger.textContent];
      const observer = new MutationObserver(() => {
        if (labels.at(-1) !== trigger.textContent)
          labels.push(trigger.textContent);
      });
      observer.observe(trigger, {
        subtree: true,
        childList: true,
        characterData: true,
      });
      await act(async () => {
        pending.resolve(catalog);
      });
      await waitFor(() => expect(trigger.textContent).toContain(expectedName));
      expect(labels).toHaveLength(source === "first-run" ? 2 : 1);
      const permissionTrigger = screen.getByRole("button", {
        name: "Permissions",
      });
      const permissionLabel = permissionTrigger.textContent;
      const refresh = createDeferredPromise<SystemExecutionOptionsResponse>();
      vi.mocked(sdk.system.executionOptions).mockReturnValue(refresh.promise);
      let refreshDone: Promise<void>;
      await act(async () => {
        refreshDone = invalidateSystemExecutionOptions({
          queryClient,
          hostId: "host-primary",
        });
      });
      expect(permissionTrigger.hasAttribute("disabled")).toBe(false);
      expect(permissionTrigger.textContent).toBe(permissionLabel);
      expect(trigger.hasAttribute("disabled")).toBe(false);
      expect(trigger.textContent).toContain(expectedName);
      await act(async () => {
        refresh.resolve(catalog);
        await refreshDone;
      });
      if (source === "project") {
        vi.mocked(sdk.system.executionOptions).mockRejectedValue(
          new Error("background refresh unavailable"),
        );
        await act(async () => {
          await invalidateSystemExecutionOptions({
            queryClient,
            hostId: "host-primary",
          });
        });
        expect(permissionTrigger.hasAttribute("disabled")).toBe(false);
        expect(permissionTrigger.textContent).toBe(permissionLabel);
        expect(trigger.textContent).toContain(expectedName);
      }
      vi.mocked(sdk.system.executionOptions).mockResolvedValue({
        ...catalog,
        models: [template],
      });
      await act(async () => {
        await invalidateSystemExecutionOptions({
          queryClient,
          hostId: "host-primary",
        });
      });
      await waitFor(() =>
        expect(trigger.textContent).toContain("Global Model"),
      );
      expect(labels).toHaveLength(source === "first-run" ? 3 : 2);
      observer.disconnect();
    },
  );

  it.each([
    { catalog: "choices", defaults: "model", label: "Global Model" },
    { catalog: "choices", defaults: "none", label: "Select model" },
    { catalog: "choices", defaults: "failed", label: "Select model" },
    { catalog: "empty", defaults: "none", label: "No models available" },
  ])(
    "keeps the model placeholder until $defaults defaults settle for a $catalog catalog",
    async ({ catalog, defaults, label }) => {
      const pendingDefaults =
        createDeferredPromise<ProjectExecutionDefaults | null>();
      const response = executionOptionsResponse();
      vi.mocked(sdk.system.executionOptions).mockResolvedValue({
        ...response,
        providers:
          catalog === "empty"
            ? response.providers.slice(0, 1)
            : response.providers,
        models: [],
        selectedOnlyModels: catalog === "empty" ? [] : response.models,
      });
      vi.mocked(sdk.projects.defaultExecutionOptions).mockReturnValue(
        pendingDefaults.promise,
      );
      const { wrapper } = createQueryClientTestHarness();
      function Controls() {
        const options = useThreadCreationOptions({
          preferenceProjectId: PROJECT_ID,
        });
        return (
          <ExecutionControls
            provider={{
              selectedId: options.selectedProviderId,
              options: options.providerOptions,
              hasMultiple: options.hasMultipleProviders,
              onChange: options.setSelectedProviderId,
            }}
            model={{
              selected: options.selectedModel,
              options: options.modelOptions,
              moreOptions: options.moreModelOptions,
              isLoading: options.isLoadingModels,
              loadFailed: options.modelLoadFailed,
              onChange: options.setSelectedModel,
            }}
            reasoning={{
              value: options.reasoningLevel,
              options: options.reasoningOptions,
              onChange: options.setReasoningLevel,
              isLoading: false,
            }}
          />
        );
      }
      render(<Controls />, { wrapper });
      await waitFor(() =>
        expect(sdk.projects.defaultExecutionOptions).toHaveBeenCalledWith(
          expect.objectContaining({
            projectId: PROJECT_ID,
            providerId: GLOBAL_PROVIDER_ID,
          }),
        ),
      );
      const trigger = screen.getByRole("button", {
        name: "Provider, model and reasoning",
      });
      expect(trigger.textContent).toBe("Model");
      expect(screen.queryByText("Select model")).toBeNull();
      expect(screen.queryByText("No models available")).toBeNull();
      await act(async () => {
        if (defaults === "failed") {
          pendingDefaults.reject(new Error("defaults unavailable"));
        } else {
          pendingDefaults.resolve(
            defaults === "model"
              ? {
                  providerId: GLOBAL_PROVIDER_ID,
                  model: "global-model",
                  reasoningLevel: "medium",
                  permissionMode: "full",
                  serviceTier: "default",
                }
              : null,
          );
        }
      });
      await waitFor(() => expect(trigger.textContent).toContain(label));
    },
  );

  it("does not wait for disabled project defaults on projectless home", async () => {
    const response = executionOptionsResponse();
    vi.mocked(sdk.system.executionOptions).mockResolvedValue({
      ...response,
      models: [],
      selectedOnlyModels: response.models,
    });
    const { wrapper } = createQueryClientTestHarness();
    const { result } = renderHook(() => useThreadCreationOptions(), {
      wrapper,
    });
    await waitFor(() =>
      expect(result.current.modelCatalogIsVerified).toBe(true),
    );
    expect(result.current.isLoadingModels).toBe(false);
    expect(sdk.projects.defaultExecutionOptions).not.toHaveBeenCalled();
  });

  it("shows a provider setup failure without waiting for project defaults", async () => {
    const pendingDefaults =
      createDeferredPromise<ProjectExecutionDefaults | null>();
    vi.mocked(sdk.projects.defaultExecutionOptions).mockReturnValue(
      pendingDefaults.promise,
    );
    vi.mocked(sdk.system.executionOptions).mockResolvedValue({
      ...executionOptionsResponse(),
      models: [],
      selectedOnlyModels: [],
      modelLoadError: {
        providerId: GLOBAL_PROVIDER_ID,
        code: "provider_unavailable",
        detail: null,
      },
    });
    const { wrapper } = createQueryClientTestHarness();
    const { result } = renderHook(
      () => useThreadCreationOptions({ preferenceProjectId: PROJECT_ID }),
      { wrapper },
    );
    await waitFor(() => expect(result.current.modelLoadFailed).toBe(true));
    expect(result.current.isLoadingModels).toBe(false);
    expect(result.current.modelLoadError?.code).toBe("provider_unavailable");
  });

  it("settles a disabled catalog instead of staying loading forever", async () => {
    const catalog = createDeferredPromise<SystemExecutionOptionsResponse>();
    vi.mocked(sdk.system.executionOptions).mockReturnValue(catalog.promise);
    const { wrapper } = createQueryClientTestHarness();
    function Controls({ enabled }: { enabled: boolean }) {
      const options = useThreadCreationOptions({
        enabled,
        initialProviderId: GLOBAL_PROVIDER_ID,
      });
      return (
        <ExecutionControls
          provider={{
            selectedId: options.selectedProviderId,
            options: options.providerOptions,
          }}
          model={{
            selected: options.selectedModel,
            options: options.modelOptions,
            moreOptions: options.moreModelOptions,
            isLoading: options.isLoadingModels,
            loadFailed: options.modelLoadFailed,
            onChange: options.setSelectedModel,
          }}
          reasoning={{
            value: options.reasoningLevel,
            options: options.reasoningOptions,
            onChange: options.setReasoningLevel,
            isLoading: false,
          }}
        />
      );
    }
    const view = render(<Controls enabled={false} />, { wrapper });
    expect(screen.getByText("No models available")).toBeTruthy();
    expect(sdk.system.executionOptions).not.toHaveBeenCalled();

    view.rerender(<Controls enabled />);
    await waitFor(() => expect(sdk.system.executionOptions).toHaveBeenCalled());
    expect(screen.queryByText("No models available")).toBeNull();
    expect(
      screen.getByRole("button", { name: "Provider, model and reasoning" })
        .textContent,
    ).toBe("Model");

    view.rerender(<Controls enabled={false} />);
    expect(screen.getByText("No models available")).toBeTruthy();
    view.rerender(<Controls enabled />);

    await act(async () =>
      catalog.resolve({
        ...executionOptionsResponse(),
        providers: executionOptionsResponse().providers.slice(0, 1),
        models: [],
        selectedOnlyModels: [],
      }),
    );
    expect(await screen.findByText("No models available")).toBeTruthy();
  });

  it("sends the catalog substitute when a verified catalog omits the stored model", async () => {
    const catalog = createDeferredPromise<SystemExecutionOptionsResponse>();
    vi.mocked(sdk.system.executionOptions).mockReturnValue(catalog.promise);
    const { wrapper } = createQueryClientTestHarness();
    const { result } = renderHook(
      () =>
        useThreadCreationOptions({
          scope: "component-local",
          initialProviderId: GLOBAL_PROVIDER_ID,
          initialModel: "gpt-5.2-codex",
          initialReasoningLevel: "medium",
          initialPermissionMode: "full",
        }),
      { wrapper },
    );
    expect(result.current.selectedModel).toBe("gpt-5.2-codex");
    await act(async () => catalog.resolve(executionOptionsResponse()));
    await waitFor(() =>
      expect(result.current.modelCatalogIsVerified).toBe(true),
    );
    expect(result.current.selectedModel).toBe("global-model");
    expect(result.current.activeModel?.model).toBe("global-model");
    const request = buildAutoFollowUpRequest({
      compactFirst: false,
      input: [{ type: "text", text: "Continue", mentions: [] }],
      threadId: "thr_stored",
      execution: {
        model: result.current.selectedModel,
        supportsServiceTier: result.current.supportsServiceTier,
        serviceTier: result.current.serviceTier,
        reasoningLevel: result.current.reasoningLevel,
        permissionMode: result.current.permissionMode,
        executionInputSources: result.current.executionInputSources,
      },
    });
    expect(request?.model).toBe("global-model");
    expect(request?.executionInputSources?.model).toBe("explicit");
  });

  it("keeps an unprobed selection without reasoning choices until its actual ladder arrives", async () => {
    const discovery = createDeferredPromise<SystemExecutionOptionsResponse>();
    const catalog = executionOptionsResponse();
    const unknown = {
      ...catalog,
      models: catalog.models.map((model) => ({
        ...model,
        reasoningDiscovery: "unknown" as const,
        supportedReasoningEfforts: [],
      })),
    };
    vi.mocked(sdk.system.executionOptions).mockImplementation((args) =>
      args?.selectedModel === "global-model"
        ? discovery.promise
        : Promise.resolve(unknown),
    );
    const { wrapper } = createQueryClientTestHarness();
    const { result } = renderHook(
      () =>
        useThreadCreationOptions({
          scope: "component-local",
          resetKey: "selected-model-discovery",
          initialProviderId: GLOBAL_PROVIDER_ID,
          initialModel: "global-model",
          initialReasoningLevel: "medium",
          initialPermissionMode: "full",
        }),
      { wrapper },
    );
    await waitFor(() =>
      expect(sdk.system.executionOptions).toHaveBeenCalledWith(
        expect.objectContaining({ selectedModel: "global-model" }),
      ),
    );
    expect(result.current.selectedModel).toBe("global-model");
    expect(result.current.reasoningOptions).toEqual([]);
    expect(result.current.isLoadingReasoning).toBe(true);
    await act(async () => discovery.resolve(catalog));
    await waitFor(() =>
      expect(result.current.reasoningOptions.length).toBeGreaterThan(0),
    );
    expect(result.current.isLoadingReasoning).toBe(false);
    expect(result.current.selectedModel).toBe("global-model");
  });

  it("uses refreshed catalog reasoning after selected-model discovery returned no choices", async () => {
    const catalog = executionOptionsResponse();
    const unknown = {
      ...catalog,
      models: catalog.models.map((model) => ({
        ...model,
        reasoningDiscovery: "unknown" as const,
        supportedReasoningEfforts: [],
      })),
    };
    vi.mocked(sdk.system.executionOptions).mockResolvedValue(unknown);
    const { wrapper, queryClient } = createQueryClientTestHarness();
    const routing = {
      environmentId: null,
      hostId: null,
      providerId: GLOBAL_PROVIDER_ID,
    };
    const { result } = renderHook(
      () =>
        useThreadCreationOptions({
          scope: "component-local",
          resetKey: "refreshed-model-discovery",
          initialProviderId: GLOBAL_PROVIDER_ID,
          initialModel: "global-model",
          initialReasoningLevel: "medium",
          initialPermissionMode: "full",
        }),
      { wrapper },
    );
    await waitFor(() =>
      expect(
        queryClient.getQueryState(
          systemExecutionOptionsQueryKey({
            ...routing,
            selectedModel: "global-model",
          }),
        )?.status,
      ).toBe("success"),
    );
    expect(result.current.reasoningOptions).toEqual([]);
    expect(result.current.isLoadingReasoning).toBe(false);
    await act(async () => {
      queryClient.setQueryData(
        systemExecutionOptionsQueryKey(routing),
        catalog,
      );
    });
    await waitFor(() =>
      expect(result.current.reasoningOptions.length).toBeGreaterThan(0),
    );
    expect(result.current.selectedModel).toBe("global-model");
  });

  it("keeps the selected remembered provider branded while models load", () => {
    window.localStorage.setItem("bb.promptbox.provider", "codex");
    writeCachedProviderList(
      providerListCacheKey({ environmentId: null, hostId: null }),
      rememberedProviders(),
    );
    vi.mocked(sdk.system.executionOptions).mockImplementation(
      () => new Promise(() => undefined),
    );

    const { result } = renderHook(
      () => useThreadCreationOptions({ scope: "new-thread" }),
      { wrapper: createQueryClientTestHarness().wrapper },
    );

    expect(result.current.isLoadingModels).toBe(true);
    expect(result.current.selectedProviderId).toBe("codex");
    expect(
      result.current.providerOptions.find((option) => option.value === "codex")
        ?.icon,
    ).toBeDefined();
  });

  it("does not switch away from a provider when its failed plugin response arrives", async () => {
    window.localStorage.setItem("bb.promptbox.provider", "codex");
    writeCachedProviderList(
      providerListCacheKey({ environmentId: null, hostId: null }),
      rememberedProviders(),
    );
    let resolveOptions: (
      value: SystemExecutionOptionsResponse,
    ) => void = () => {};
    const optionsPromise = new Promise<SystemExecutionOptionsResponse>(
      (resolve) => {
        resolveOptions = resolve;
      },
    );
    vi.mocked(sdk.system.executionOptions).mockReturnValue(optionsPromise);
    const { result } = renderHook(
      () => useThreadCreationOptions({ scope: "new-thread" }),
      { wrapper: createQueryClientTestHarness().wrapper },
    );
    act(() => {
      result.current.setSelectedProviderId("codex");
    });
    expect(result.current.selectedProviderId).toBe("codex");

    const base = executionOptionsResponse();
    const templateProvider = base.providers[0];
    if (templateProvider === undefined) {
      throw new Error("execution-options fixture has no provider");
    }
    act(() => {
      resolveOptions({
        ...base,
        providers: [
          {
            ...templateProvider,
            id: "codex",
            pluginId: "provider-codex",
            displayName: "Codex",
            available: false,
          },
          ...base.providers,
        ],
        models: [],
        modelLoadError: {
          providerId: "codex",
          code: "provider_unavailable",
          detail: null,
        },
      });
    });

    await waitFor(() => {
      expect(result.current.selectedProviderId).toBe("codex");
      expect(result.current.modelLoadError).toEqual({
        providerId: "codex",
        code: "provider_unavailable",
        detail: null,
      });
      expect(
        result.current.providerOptions.map((option) => option.value),
      ).toContain("codex");
    });
  });

  it("uses the medium product default for providers without reasoning history", async () => {
    vi.mocked(sdk.system.executionOptions).mockImplementation(async (args) =>
      providerExecutionOptionsResponse(args?.providerId),
    );
    const { result } = renderHook(
      () => useThreadCreationOptions({ scope: "new-thread" }),
      { wrapper: createQueryClientTestHarness().wrapper },
    );

    await waitFor(() => {
      expect(result.current.selectedModel).toBe("global-default");
      expect(result.current.reasoningLevel).toBe("medium");
    });

    act(() => {
      result.current.setSelectedProviderId(PROJECT_PROVIDER_ID);
    });
    await waitFor(() => {
      expect(result.current.selectedModel).toBe("project-default");
      expect(result.current.reasoningLevel).toBe("medium");
    });
  });

  it("persists the reconciled reasoning level when switching to a shorter model ladder", async () => {
    const response = executionOptionsResponse();
    vi.mocked(sdk.system.executionOptions).mockResolvedValue({
      ...response,
      models: [
        {
          id: "wide-model",
          model: "wide-model",
          displayName: "Wide Model",
          description: "",
          reasoningDiscovery: "known" as const,
          supportedReasoningEfforts: [
            { reasoningEffort: "low", description: "" },
            { reasoningEffort: "medium", description: "" },
            { reasoningEffort: "high", description: "" },
            { reasoningEffort: "xhigh", description: "" },
            { reasoningEffort: "max", description: "" },
          ],
          defaultReasoningEffort: "medium",
          isDefault: true,
        },
        {
          id: "short-model",
          model: "short-model",
          displayName: "Short Model",
          description: "",
          reasoningDiscovery: "known" as const,
          supportedReasoningEfforts: [
            { reasoningEffort: "low", description: "" },
            { reasoningEffort: "medium", description: "" },
            { reasoningEffort: "high", description: "" },
          ],
          defaultReasoningEffort: "medium",
          isDefault: false,
        },
      ],
    });
    const { result } = renderHook(
      () =>
        useThreadCreationOptions({
          scope: "new-thread",
          initialProviderId: GLOBAL_PROVIDER_ID,
          initialModel: "wide-model",
          initialReasoningLevel: "max",
        }),
      { wrapper: createQueryClientTestHarness().wrapper },
    );

    await waitFor(() => {
      expect(result.current.selectedModel).toBe("wide-model");
      expect(result.current.reasoningLevel).toBe("max");
    });

    act(() => {
      result.current.setSelectedModel("short-model");
    });

    await waitFor(() => {
      expect(result.current.selectedModel).toBe("short-model");
      expect(result.current.reasoningLevel).toBe("high");
      expect(result.current.executionInputSources.reasoningLevel).toBe(
        "client-preference",
      );
    });

    act(() => {
      result.current.setSelectedModel("wide-model");
    });

    await waitFor(() => {
      expect(result.current.reasoningLevel).toBe("high");
    });
  });

  it("applies a fork provider, model, and reasoning seed atomically", async () => {
    window.localStorage.setItem("bb.promptbox.provider", GLOBAL_PROVIDER_ID);
    vi.mocked(sdk.system.executionOptions).mockImplementation(async (args) =>
      providerExecutionOptionsResponse(args?.providerId),
    );
    const { result } = renderHook(
      () => useThreadCreationOptions({ scope: "new-thread" }),
      { wrapper: createQueryClientTestHarness().wrapper },
    );

    await waitFor(() => {
      expect(result.current.selectedModel).toBe("global-default");
    });
    act(() => {
      result.current.setSelectedModel("global-remembered");
      result.current.setReasoningLevel("medium");
    });
    act(() => {
      result.current.setProviderModelReasoning({
        providerId: PROJECT_PROVIDER_ID,
        model: "project-remembered",
        reasoningLevel: "high",
      });
    });

    await waitFor(() => {
      expect(result.current.selectedProviderId).toBe(PROJECT_PROVIDER_ID);
      expect(result.current.selectedModel).toBe("project-remembered");
      expect(result.current.reasoningLevel).toBe("high");
    });

    act(() => {
      result.current.setSelectedProviderId(GLOBAL_PROVIDER_ID);
    });
    await waitFor(() => {
      expect(result.current.selectedModel).toBe("global-remembered");
      expect(result.current.reasoningLevel).toBe("medium");
    });

    act(() => {
      result.current.setSelectedProviderId(PROJECT_PROVIDER_ID);
    });
    await waitFor(() => {
      expect(result.current.selectedModel).toBe("project-remembered");
      expect(result.current.reasoningLevel).toBe("high");
    });
  });

  it("restores each provider's model and reasoning selection", async () => {
    window.localStorage.setItem("bb.promptbox.provider", GLOBAL_PROVIDER_ID);
    vi.mocked(sdk.system.executionOptions).mockImplementation(async (args) =>
      providerExecutionOptionsResponse(args?.providerId),
    );
    const { wrapper } = createQueryClientTestHarness();
    const { result, unmount } = renderHook(
      () => useThreadCreationOptions({ scope: "new-thread" }),
      { wrapper },
    );

    await waitFor(() => {
      expect(result.current.selectedModel).toBe("global-default");
      expect(result.current.reasoningLevel).toBe("medium");
    });

    act(() => {
      result.current.setSelectedModel("global-remembered");
      result.current.setReasoningLevel("medium");
    });
    act(() => {
      result.current.setSelectedProviderId(PROJECT_PROVIDER_ID);
    });

    await waitFor(() => {
      expect(result.current.selectedProviderId).toBe(PROJECT_PROVIDER_ID);
      expect(result.current.selectedModel).toBe("project-default");
      expect(result.current.reasoningLevel).toBe("medium");
    });

    act(() => {
      result.current.setSelectedModel("project-remembered");
      result.current.setReasoningLevel("medium");
    });
    act(() => {
      result.current.setSelectedProviderId(GLOBAL_PROVIDER_ID);
    });

    await waitFor(() => {
      expect(result.current.selectedModel).toBe("global-remembered");
      expect(result.current.reasoningLevel).toBe("medium");
    });

    act(() => {
      result.current.setSelectedProviderId(PROJECT_PROVIDER_ID);
    });
    await waitFor(() => {
      expect(result.current.selectedModel).toBe("project-remembered");
      expect(result.current.reasoningLevel).toBe("medium");
    });

    unmount();
    const reloaded = renderHook(
      () => useThreadCreationOptions({ scope: "new-thread" }),
      { wrapper: createQueryClientTestHarness().wrapper },
    );
    await waitFor(() => {
      expect(reloaded.result.current.selectedProviderId).toBe(
        PROJECT_PROVIDER_ID,
      );
      expect(reloaded.result.current.selectedModel).toBe("project-remembered");
      expect(reloaded.result.current.reasoningLevel).toBe("medium");
    });
    act(() => {
      reloaded.result.current.setSelectedProviderId(GLOBAL_PROVIDER_ID);
    });
    await waitFor(() => {
      expect(reloaded.result.current.selectedModel).toBe("global-remembered");
      expect(reloaded.result.current.reasoningLevel).toBe("medium");
    });
  });

  it("remembers agent options per provider and moves off a model they rule out", async () => {
    window.localStorage.setItem("bb.promptbox.provider", GLOBAL_PROVIDER_ID);
    vi.mocked(sdk.system.executionOptions).mockImplementation(async (args) =>
      daybreakExecutionOptionsResponse(args?.providerId),
    );
    const { wrapper } = createQueryClientTestHarness();
    const { result, unmount } = renderHook(
      () => useThreadCreationOptions({ scope: "new-thread" }),
      { wrapper },
    );

    await waitFor(() => {
      expect(result.current.selectedModel).toBe("global-default");
      expect(
        result.current.declaredSessionOptions.map((option) => option.id),
      ).toEqual(["daybreak"]);
    });
    expect(result.current.sessionOptionSelections).toEqual({});
    expect(result.current.executionInputSources.model).toBeUndefined();

    act(() => {
      result.current.setSessionOption("daybreak", true);
    });
    await waitFor(() => {
      expect(result.current.sessionOptionSelections).toEqual({
        daybreak: true,
      });
      expect(result.current.selectedModel).toBe("global-remembered");
    });
    expect(result.current.executionInputSources.model).toBe("explicit");
    expect(
      result.current.modelOptions.map((option) => option.disabled === true),
    ).toEqual([true, false]);

    act(() => {
      result.current.setSelectedProviderId(PROJECT_PROVIDER_ID);
    });
    await waitFor(() => {
      expect(result.current.selectedModel).toBe("project-default");
      expect(result.current.declaredSessionOptions).toEqual([]);
      expect(result.current.sessionOptionSelections).toEqual({});
    });

    unmount();
    const reloaded = renderHook(
      () => useThreadCreationOptions({ scope: "new-thread" }),
      { wrapper: createQueryClientTestHarness().wrapper },
    );
    act(() => {
      reloaded.result.current.setSelectedProviderId(GLOBAL_PROVIDER_ID);
    });
    await waitFor(() => {
      expect(reloaded.result.current.sessionOptionSelections).toEqual({
        daybreak: true,
      });
      expect(reloaded.result.current.selectedModel).toBe("global-remembered");
    });
  });

  it("uses the thread's own option values in a component-local composer instead of remembered ones", async () => {
    window.localStorage.setItem(
      `bb.promptbox.session-options-${GLOBAL_PROVIDER_ID}-1`,
      JSON.stringify({ daybreak: true }),
    );
    vi.mocked(sdk.system.executionOptions).mockImplementation(async (args) =>
      daybreakExecutionOptionsResponse(args?.providerId),
    );
    const threadSelections = { daybreak: false };
    const { wrapper } = createQueryClientTestHarness();
    const { result } = renderHook(
      () =>
        useThreadCreationOptions({
          scope: "component-local",
          initialProviderId: GLOBAL_PROVIDER_ID,
          sessionOptionSelections: threadSelections,
        }),
      { wrapper },
    );

    await waitFor(() => {
      expect(result.current.selectedModel).toBe("global-default");
      expect(result.current.sessionOptionSelections).toEqual({
        daybreak: false,
      });
    });
    expect(
      result.current.modelOptions.map((option) => option.disabled === true),
    ).toEqual([false, false]);
  });

  it("refreshes untouched Fast defaults but preserves an unsent choice until thread reset", async () => {
    const { wrapper } = createQueryClientTestHarness();
    const { result, rerender } = renderHook(
      ({ tier, threadId }: { tier: "fast" | "default"; threadId: string }) =>
        useThreadCreationOptions({
          scope: "component-local",
          resetKey: threadId,
          initialProviderId: GLOBAL_PROVIDER_ID,
          initialModel: "global-model",
          initialServiceTier: tier,
        }),
      { wrapper, initialProps: { tier: "fast", threadId: "thr_one" } },
    );
    await waitFor(() => expect(result.current.serviceTier).toBe("fast"));
    rerender({ tier: "default", threadId: "thr_one" });
    expect(result.current.serviceTier).toBe("default");
    act(() => result.current.setServiceTier("fast"));
    rerender({ tier: "fast", threadId: "thr_one" });
    rerender({ tier: "default", threadId: "thr_one" });
    expect(result.current.serviceTier).toBe("fast");
    rerender({ tier: "default", threadId: "thr_two" });
    expect(result.current.serviceTier).toBe("default");
  });

  it("remembers the new-thread service tier per provider", async () => {
    window.localStorage.setItem("bb.promptbox.provider", GLOBAL_PROVIDER_ID);
    vi.mocked(sdk.system.executionOptions).mockImplementation(async (args) =>
      providerExecutionOptionsResponse(args?.providerId),
    );
    const { wrapper } = createQueryClientTestHarness();
    const { result, unmount } = renderHook(
      () => useThreadCreationOptions({ scope: "new-thread" }),
      { wrapper },
    );
    await waitFor(() => {
      expect(result.current.selectedModel).toBe("global-default");
      expect(result.current.supportsServiceTier).toBe(true);
    });

    act(() => result.current.setServiceTier("fast"));
    expect(result.current.serviceTier).toBe("fast");
    act(() => {
      result.current.setProviderModelReasoning({
        providerId: PROJECT_PROVIDER_ID,
        model: "project-default",
        reasoningLevel: "high",
      });
    });
    await waitFor(() => {
      expect(result.current.selectedProviderId).toBe(PROJECT_PROVIDER_ID);
      expect(result.current.selectedModel).toBe("project-default");
    });
    expect(result.current.serviceTier).toBeUndefined();
    expect(result.current.executionInputSources.serviceTier).toBeUndefined();

    act(() => result.current.setSelectedProviderId(GLOBAL_PROVIDER_ID));
    await waitFor(() =>
      expect(result.current.selectedProviderId).toBe(GLOBAL_PROVIDER_ID),
    );
    expect(result.current.serviceTier).toBe("fast");

    unmount();
    const reloaded = renderHook(
      () => useThreadCreationOptions({ scope: "new-thread" }),
      { wrapper: createQueryClientTestHarness().wrapper },
    );
    await waitFor(() =>
      expect(reloaded.result.current.serviceTier).toBe("fast"),
    );
    act(() =>
      reloaded.result.current.setSelectedProviderId(PROJECT_PROVIDER_ID),
    );
    await waitFor(() =>
      expect(reloaded.result.current.selectedProviderId).toBe(
        PROJECT_PROVIDER_ID,
      ),
    );
    expect(reloaded.result.current.serviceTier).toBeUndefined();
  });

  it("applies the initial service tier only to the initial provider", async () => {
    vi.mocked(sdk.system.executionOptions).mockImplementation(async (args) =>
      providerExecutionOptionsResponse(args?.providerId),
    );
    const { wrapper } = createQueryClientTestHarness();
    const { result } = renderHook(
      () =>
        useThreadCreationOptions({
          scope: "new-thread",
          initialProviderId: GLOBAL_PROVIDER_ID,
          initialServiceTier: "fast",
        }),
      { wrapper },
    );
    await waitFor(() => expect(result.current.serviceTier).toBe("fast"));

    act(() => result.current.setSelectedProviderId(PROJECT_PROVIDER_ID));
    await waitFor(() =>
      expect(result.current.selectedProviderId).toBe(PROJECT_PROVIDER_ID),
    );
    expect(result.current.serviceTier).toBeUndefined();
    expect(result.current.executionInputSources.serviceTier).toBeUndefined();
  });

  it("remembers the component-local service tier per provider", async () => {
    vi.mocked(sdk.system.executionOptions).mockImplementation(async (args) =>
      providerExecutionOptionsResponse(args?.providerId),
    );
    const { wrapper } = createQueryClientTestHarness();
    const { result } = renderHook(
      () =>
        useThreadCreationOptions({
          scope: "component-local",
          initialProviderId: GLOBAL_PROVIDER_ID,
        }),
      { wrapper },
    );
    await waitFor(() =>
      expect(result.current.selectedModel).toBe("global-default"),
    );

    act(() => result.current.setServiceTier("fast"));
    act(() => result.current.setSelectedProviderId(PROJECT_PROVIDER_ID));
    await waitFor(() =>
      expect(result.current.selectedModel).toBe("project-default"),
    );
    expect(result.current.serviceTier).toBeUndefined();
    expect(result.current.executionInputSources.serviceTier).toBeUndefined();

    act(() => {
      result.current.setProviderModelReasoning({
        providerId: GLOBAL_PROVIDER_ID,
        model: "global-default",
        reasoningLevel: "low",
      });
    });
    await waitFor(() =>
      expect(result.current.selectedProviderId).toBe(GLOBAL_PROVIDER_ID),
    );
    expect(result.current.serviceTier).toBe("fast");
  });

  it("falls back to the project's remembered settings for a provider this browser never chose (get-bb/bb#3463)", async () => {
    vi.mocked(sdk.system.executionOptions).mockImplementation(async (args) =>
      providerExecutionOptionsResponse(args?.providerId),
    );
    vi.mocked(sdk.projects.defaultExecutionOptions).mockImplementation(
      async (args) =>
        args.providerId === PROJECT_PROVIDER_ID
          ? {
              providerId: PROJECT_PROVIDER_ID,
              model: "project-remembered",
              reasoningLevel: "high",
              permissionMode: "full",
              serviceTier: "default",
            }
          : null,
    );
    const { wrapper } = createQueryClientTestHarness();
    const { result } = renderHook(
      () =>
        useThreadCreationOptions({
          scope: "new-thread",
          preferenceProjectId: PROJECT_ID,
          initialProviderId: GLOBAL_PROVIDER_ID,
          initialModel: "global-default",
        }),
      { wrapper },
    );
    await waitFor(() =>
      expect(result.current.selectedModel).toBe("global-default"),
    );
    act(() => result.current.setSelectedProviderId(PROJECT_PROVIDER_ID));
    await waitFor(() => {
      expect(result.current.selectedProviderId).toBe(PROJECT_PROVIDER_ID);
      expect(result.current.selectedModel).toBe("project-remembered");
      expect(result.current.reasoningLevel).toBe("high");
    });
    expect(sdk.projects.defaultExecutionOptions).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: PROJECT_ID,
        providerId: PROJECT_PROVIDER_ID,
      }),
    );
  });

  it("offers each model's own tiers and keeps the chosen tier for the models that have it", async () => {
    const base = executionOptionsResponse();
    const [tiered, untiered] = base.models;
    if (tiered === undefined || untiered === undefined) {
      throw new Error("execution-options fixture needs two models");
    }
    vi.mocked(sdk.system.executionOptions).mockResolvedValue({
      ...base,
      providers: base.providers.map((provider) => ({
        ...provider,
        serviceTiers: [
          { id: "default", label: "Default" },
          { id: "fast", label: "Fast" },
          { id: "ultrafast", label: "Ultrafast" },
        ],
      })),
      models: [
        {
          ...tiered,
          supportedServiceTiers: [
            { id: "fast", description: "1.5x speed" },
            { id: "ultrafast" },
          ],
        },
        { ...untiered, supportedServiceTiers: [] },
      ],
    });
    const { wrapper } = createQueryClientTestHarness();
    const { result } = renderHook(
      () =>
        useThreadCreationOptions({
          scope: "component-local",
          initialProviderId: GLOBAL_PROVIDER_ID,
          initialModel: tiered.model,
          initialServiceTier: "ultrafast",
        }),
      { wrapper },
    );

    await waitFor(() =>
      expect(result.current.serviceTierOptions).toEqual([
        { id: "fast", label: "Fast", description: "1.5x speed" },
        { id: "ultrafast", label: "Ultrafast" },
      ]),
    );
    expect(result.current.serviceTier).toBe("ultrafast");

    act(() => result.current.setSelectedModel(untiered.model));
    await waitFor(() => expect(result.current.serviceTierOptions).toEqual([]));
    expect(result.current.supportsServiceTier).toBe(true);
    expect(result.current.serviceTier).toBe("default");

    act(() => result.current.setSelectedModel(tiered.model));
    await waitFor(() => expect(result.current.serviceTier).toBe("ultrafast"));
  });

  it("hides fast mode and resolves a saved fast choice to default while disallowed", async () => {
    const { wrapper, queryClient } = createQueryClientTestHarness();
    queryClient.setQueryData(systemConfigQueryKey(), {
      generalSettings: { allowFastServiceTier: false },
    });
    const { result } = renderHook(
      () =>
        useThreadCreationOptions({
          scope: "component-local",
          initialProviderId: GLOBAL_PROVIDER_ID,
          initialModel: "global-model",
          initialServiceTier: "fast",
        }),
      { wrapper },
    );
    await waitFor(() =>
      expect(result.current.modelCatalogIsVerified).toBe(true),
    );
    expect(result.current.supportsServiceTier).toBe(false);
    expect(result.current.serviceTier).toBe("default");
    expect(
      result.current.serviceTierSupportByProvider[GLOBAL_PROVIDER_ID],
    ).toBe(false);
  });

  it("keeps provider selections local in component-local composers", async () => {
    vi.mocked(sdk.system.executionOptions).mockImplementation(async (args) =>
      providerExecutionOptionsResponse(args?.providerId),
    );
    const { wrapper } = createQueryClientTestHarness();
    const { result } = renderHook(
      () =>
        useThreadCreationOptions({
          scope: "component-local",
          initialProviderId: GLOBAL_PROVIDER_ID,
        }),
      { wrapper },
    );

    await waitFor(() => {
      expect(result.current.selectedModel).toBe("global-default");
    });
    act(() => {
      result.current.setSelectedModel("global-remembered");
      result.current.setReasoningLevel("medium");
    });
    act(() => {
      result.current.setSelectedProviderId(PROJECT_PROVIDER_ID);
    });

    await waitFor(() => {
      expect(result.current.selectedModel).toBe("project-default");
      expect(result.current.reasoningLevel).toBe("medium");
    });
    act(() => {
      result.current.setSelectedModel("project-remembered");
      result.current.setReasoningLevel("medium");
    });
    act(() => {
      result.current.setSelectedProviderId(GLOBAL_PROVIDER_ID);
    });

    await waitFor(() => {
      expect(result.current.selectedModel).toBe("global-remembered");
      expect(result.current.reasoningLevel).toBe("medium");
    });
  });

  it("routes root-composer provider discovery through the selected project host", async () => {
    window.localStorage.setItem("bb.promptbox.provider", GLOBAL_PROVIDER_ID);
    window.localStorage.setItem(
      `bb.promptbox.model-${GLOBAL_PROVIDER_ID}-1`,
      "global-model",
    );
    window.localStorage.setItem(
      `bb.promptbox.service-tier-${GLOBAL_PROVIDER_ID}-1`,
      "default",
    );
    window.localStorage.setItem(
      `bb.promptbox.reasoning-${GLOBAL_PROVIDER_ID}-1`,
      "high",
    );
    window.localStorage.setItem(
      "bb.promptbox.permission-mode",
      "workspace-write",
    );
    window.localStorage.setItem(
      "bb.promptbox.environment",
      "host:global-host:worktree",
    );

    setProjectScopedValue("bb.promptbox.provider", PROJECT_PROVIDER_ID);
    setProjectScopedValue("bb.promptbox.model", "project-model");
    setProjectScopedValue("bb.promptbox.service-tier", "fast");
    setProjectScopedValue("bb.promptbox.reasoning", "low");
    setProjectScopedValue("bb.promptbox.permission-mode", "readonly");
    setProjectScopedValue(
      "bb.promptbox.environment",
      "host:project-host:local",
    );

    const { wrapper } = createQueryClientTestHarness();

    const { result } = renderHook(
      () =>
        useThreadCreationOptions({
          scope: "new-thread",
          preferenceProjectId: PROJECT_ID,
          resolveProviderRouting: (value) => ({
            query:
              value === "provider:project-checkout"
                ? { hostId: "project-host" }
                : {},
            newMachine: false,
          }),
          initialProviderId: "initial-provider",
          initialModel: "initial-model",
          initialServiceTier: "fast",
          initialReasoningLevel: "medium",
          initialPermissionMode: "full",
          initialEnvironmentSelectionValue: "provider:git-worktree",
        }),
      { wrapper },
    );

    await waitFor(() => {
      expect(sdk.system.executionOptions).toHaveBeenCalledWith(
        expect.objectContaining({
          environmentId: undefined,
          hostId: "project-host",
          providerId: GLOBAL_PROVIDER_ID,
        }),
      );
      expect(sdk.system.executionOptions).not.toHaveBeenCalledWith(
        expect.objectContaining({
          environmentId: undefined,
          hostId: "project-host",
          providerId: PROJECT_PROVIDER_ID,
        }),
      );
      expect(result.current.selectedProviderId).toBe(GLOBAL_PROVIDER_ID);
      expect(result.current.selectedProviderComposerActions).toEqual([
        { kind: "skills", trigger: "/" },
        {
          kind: "plan",
          command: { trigger: "/", name: "plan", trailingText: " " },
        },
      ]);
      expect(result.current.selectedModel).toBe("global-model");
      expect(result.current.serviceTier).toBe("default");
      expect(result.current.reasoningLevel).toBe("high");
      expect(result.current.permissionMode).toBe("accept-edits");
      expect(result.current.environmentSelectionValue).toBe(
        "provider:project-checkout",
      );
      expect(result.current.executionOptionsRouting).toEqual({
        hostId: "project-host",
      });
    });
  });

  it("disables permission modes above the machine's permission limit", async () => {
    vi.mocked(sdk.system.executionOptions).mockResolvedValue({
      ...executionOptionsResponse(),
      permissionCeiling: "auto",
    });
    const { wrapper } = createQueryClientTestHarness();

    const { result } = renderHook(
      () =>
        useThreadCreationOptions({
          scope: "new-thread",
          preferenceProjectId: PROJECT_ID,
          initialProviderId: GLOBAL_PROVIDER_ID,
          initialModel: "global-model",
          initialPermissionMode: "full",
          initialEnvironmentSelectionValue: "host:capped-host:local",
        }),
      { wrapper },
    );

    await waitFor(() => {
      expect(
        result.current.permissionModeOptions.map((option) => [
          option.value,
          option.disabled ?? false,
        ]),
      ).toEqual([
        ["accept-edits", false],
        ["auto", false],
        ["full", true],
      ]);
      expect(result.current.permissionMode).toBe("auto");
    });
    expect(
      result.current.permissionModeOptions.find(
        (option) => option.value === "full",
      )?.disabledReason,
    ).toContain("permission limit");
  });

  it("uses the cached machine limit before the routed answer lands", async () => {
    let resolveExecutionOptions: (
      value: SystemExecutionOptionsResponse,
    ) => void;
    vi.mocked(sdk.system.executionOptions).mockReturnValue(
      new Promise<SystemExecutionOptionsResponse>((resolve) => {
        resolveExecutionOptions = resolve;
      }),
    );
    const { wrapper, queryClient } = createQueryClientTestHarness();
    queryClient.setQueryData(hostsQueryKey(), [
      {
        id: "capped-host",
        name: "capped",
        type: "persistent",
        status: "connected",
        maxPermissionMode: "accept-edits",
        lastSeenAt: null,
        lastRejectedProtocolVersion: null,
        createdAt: 0,
        updatedAt: 0,
      },
    ]);

    const { result } = renderHook(
      () =>
        useThreadCreationOptions({
          scope: "new-thread",
          preferenceProjectId: PROJECT_ID,
          initialProviderId: GLOBAL_PROVIDER_ID,
          initialPermissionMode: "full",
          initialEnvironmentSelectionValue: "host:capped-host:local",
        }),
      { wrapper },
    );

    await waitFor(() => {
      expect(
        result.current.permissionModeOptions.find(
          (option) => option.value === "full",
        )?.disabled,
      ).toBe(true);
    });
    resolveExecutionOptions!(executionOptionsResponse());
  });

  it("ignores the primary host permission ceiling when routing targets a new machine", async () => {
    vi.mocked(sdk.system.executionOptions).mockResolvedValue({
      ...executionOptionsResponse(),
      permissionCeiling: "accept-edits",
    });
    setProjectScopedValue("bb.promptbox.environment", "provider:cloud-sandbox");
    const { wrapper, queryClient } = createQueryClientTestHarness();
    queryClient.setQueryData(hostsQueryKey(), [
      {
        id: "primary-host",
        name: "primary",
        type: "persistent",
        status: "connected",
        maxPermissionMode: "accept-edits",
        lastSeenAt: null,
        lastRejectedProtocolVersion: null,
        createdAt: 0,
        updatedAt: 0,
      },
    ]);

    const { result } = renderHook(
      () =>
        useThreadCreationOptions({
          scope: "new-thread",
          preferenceProjectId: PROJECT_ID,
          initialProviderId: GLOBAL_PROVIDER_ID,
          initialModel: "global-model",
          initialPermissionMode: "full",
          resolveProviderRouting: (value) => ({
            query: {},
            newMachine: value === "provider:cloud-sandbox",
          }),
        }),
      { wrapper },
    );

    await waitFor(() => {
      expect(result.current.permissionModeIsVerified).toBe(true);
    });
    expect(
      result.current.permissionModeOptions.map((option) => [
        option.value,
        option.disabled ?? false,
      ]),
    ).toEqual([
      ["accept-edits", false],
      ["auto", false],
      ["full", false],
    ]);
    expect(result.current.permissionMode).toBe("full");
  });

  it("persists new-thread environment selection under the project key", () => {
    const { wrapper } = createQueryClientTestHarness();

    const { result } = renderHook(
      () =>
        useThreadCreationOptions({
          scope: "new-thread",
          preferenceProjectId: PROJECT_ID,
        }),
      { wrapper },
    );

    act(() => {
      result.current.setEnvironmentSelectionValue("host:project-host:worktree");
    });

    expect(window.localStorage.getItem("bb.promptbox.environment")).toBeNull();
    expect(
      window.localStorage.getItem(
        getProjectScopedStorageKey("bb.promptbox.environment", PROJECT_ID),
      ),
    ).toBe("host:project-host:worktree");
  });

  it("migrates a stored legacy worktree selection to the worktree provider", () => {
    const { wrapper } = createQueryClientTestHarness();
    window.localStorage.setItem(
      getProjectScopedStorageKey("bb.promptbox.environment", PROJECT_ID),
      "host:project-host:worktree",
    );

    const { result } = renderHook(
      () =>
        useThreadCreationOptions({
          scope: "new-thread",
          preferenceProjectId: PROJECT_ID,
        }),
      { wrapper },
    );

    expect(result.current.environmentSelectionValue).toBe(
      "provider:git-worktree",
    );
  });

  it("routes a host-scoped component-local catalog by the environment's host", async () => {
    const { queryClient, wrapper } = createQueryClientTestHarness();
    seedDeclaredCatalogScope(queryClient, "claude-code", "host");

    const { result } = renderHook(
      () =>
        useThreadCreationOptions({
          scope: "component-local",
          environmentId: "env_follow_up",
          environmentHostId: "host_follow_up",
          resetKey: "thr_host_scoped",
          initialProviderId: "claude-code",
          initialModel: "claude-opus-5",
          initialReasoningLevel: "medium",
          initialPermissionMode: "full",
        }),
      { wrapper },
    );

    await waitFor(() => {
      expect(sdk.system.executionOptions).toHaveBeenCalledWith(
        expect.objectContaining({
          environmentId: undefined,
          hostId: "host_follow_up",
          providerId: "claude-code",
        }),
      );
      expect(result.current.executionOptionsRouting).toEqual({
        hostId: "host_follow_up",
      });
    });
  });

  it("keeps a loaded catalog visible when its first roster reveals host scope", async () => {
    const hostScoped = executionOptionsResponse();
    const [provider] = hostScoped.providers;
    if (provider === undefined) throw new Error("fixture has no provider");
    provider.capabilities = {
      ...provider.capabilities,
      modelCatalogScope: "host",
    };
    vi.mocked(sdk.system.executionOptions).mockImplementation((args) =>
      args?.hostId ? new Promise(() => {}) : Promise.resolve(hostScoped),
    );

    const { wrapper } = createQueryClientTestHarness();
    const { result, rerender } = renderHook(
      ({ environmentId }) =>
        useThreadCreationOptions({
          scope: "component-local",
          environmentId,
          environmentHostId: "host_follow_up",
          resetKey: "thr_cold_cache",
          initialProviderId: GLOBAL_PROVIDER_ID,
          initialModel: "model-a",
          initialReasoningLevel: "medium",
          initialPermissionMode: "full",
        }),
      { wrapper, initialProps: { environmentId: "env_follow_up" } },
    );

    await waitFor(() => {
      expect(result.current.modelOptions).toHaveLength(2);
    });
    expect(result.current.isLoadingModels).toBe(false);
    expect(
      result.current.reasoningOptions.map((option) => option.value),
    ).toEqual(["medium", "high"]);
    expect(result.current.executionOptionsRouting).toEqual({
      environmentId: "env_follow_up",
    });
    expect(sdk.system.executionOptions).toHaveBeenCalledTimes(1);

    rerender({ environmentId: "env_changed" });
    await waitFor(() => {
      expect(sdk.system.executionOptions).toHaveBeenCalledWith(
        expect.objectContaining({
          environmentId: undefined,
          hostId: "host_follow_up",
          providerId: GLOBAL_PROVIDER_ID,
        }),
      );
    });
  });

  it("names a new thread's project only for a provider that reads its catalog from the workspace", async () => {
    const requestedProjectIds = async (
      modelCatalogScope: ProviderModelCatalogScope,
      routing: { environmentId: string } | { hostId: string },
    ): Promise<unknown[]> => {
      vi.mocked(sdk.system.executionOptions).mockClear();
      const { queryClient, wrapper } = createQueryClientTestHarness();
      seedDeclaredCatalogScope(queryClient, "pi", modelCatalogScope);
      const { unmount } = renderHook(
        () =>
          useThreadCreationOptions({
            scope: "new-thread",
            preferenceProjectId: PROJECT_ID,
            catalogProjectId: PROJECT_ID,
            resolveProviderRouting: () => ({
              query: routing,
              newMachine: false,
            }),
            initialProviderId: "pi",
            initialModel: "anthropic/opus",
            initialReasoningLevel: "medium",
            initialPermissionMode: "full",
          }),
        { wrapper },
      );
      await waitFor(() => {
        expect(sdk.system.executionOptions).toHaveBeenCalledWith(
          expect.objectContaining({ ...routing, providerId: "pi" }),
        );
      });
      unmount();
      return [
        ...new Set(
          vi
            .mocked(sdk.system.executionOptions)
            .mock.calls.map(([args]) => args?.projectId),
        ),
      ];
    };

    expect(
      await requestedProjectIds("workspace", { hostId: "project-host" }),
    ).toEqual([PROJECT_ID]);
    expect(
      await requestedProjectIds("host", { hostId: "project-host" }),
    ).toEqual([undefined]);
    expect(
      await requestedProjectIds("workspace", { environmentId: "env_reuse" }),
    ).toEqual([undefined]);
  });

  it("keeps a workspace-scoped component-local catalog routed by environment", async () => {
    const { queryClient, wrapper } = createQueryClientTestHarness();
    seedDeclaredCatalogScope(queryClient, "pi", "workspace");

    const { result } = renderHook(
      () =>
        useThreadCreationOptions({
          scope: "component-local",
          environmentId: "env_follow_up",
          environmentHostId: "host_follow_up",
          resetKey: "thr_workspace_scoped",
          initialProviderId: "pi",
          initialModel: "anthropic/opus",
          initialReasoningLevel: "medium",
          initialPermissionMode: "full",
        }),
      { wrapper },
    );

    await waitFor(() => {
      expect(sdk.system.executionOptions).toHaveBeenCalledWith(
        expect.objectContaining({
          environmentId: "env_follow_up",
          hostId: undefined,
          providerId: "pi",
        }),
      );
      expect(result.current.executionOptionsRouting).toEqual({
        environmentId: "env_follow_up",
      });
    });
  });

  it("loads provider composer actions for environmentless component-local threads", async () => {
    const { wrapper } = createQueryClientTestHarness();

    const { result } = renderHook(
      () =>
        useThreadCreationOptions({
          scope: "component-local",
          environmentId: undefined,
          resetKey: "thr_environmentless",
          initialProviderId: GLOBAL_PROVIDER_ID,
          initialModel: "global-model",
          initialServiceTier: "default",
          initialReasoningLevel: "medium",
          initialPermissionMode: "accept-edits",
        }),
      { wrapper },
    );

    await waitFor(() => {
      expect(sdk.system.executionOptions).toHaveBeenCalledWith(
        expect.objectContaining({
          environmentId: undefined,
          providerId: GLOBAL_PROVIDER_ID,
        }),
      );
      expect(result.current.selectedProviderId).toBe(GLOBAL_PROVIDER_ID);
      expect(result.current.selectedProviderComposerActions).toEqual([
        { kind: "skills", trigger: "/" },
        {
          kind: "plan",
          command: { trigger: "/", name: "plan", trailingText: " " },
        },
      ]);
    });
  });

  it("marks a definitive missing component-local model fallback as explicit", async () => {
    const { wrapper } = createQueryClientTestHarness();
    const { result } = renderHook(
      () =>
        useThreadCreationOptions({
          scope: "component-local",
          resetKey: "thr_stale_model",
          initialProviderId: GLOBAL_PROVIDER_ID,
          initialModel: "claude-mythos-5",
          initialReasoningLevel: "high",
          initialPermissionMode: "full",
        }),
      { wrapper },
    );

    await waitFor(() => {
      expect(result.current.selectedModel).toBe("global-model");
      expect(result.current.executionInputSources.model).toBe("explicit");
    });
  });

  it("overrides a stale project model default when creating a new thread", async () => {
    const { wrapper } = createQueryClientTestHarness();
    const { result } = renderHook(
      () =>
        useThreadCreationOptions({
          scope: "new-thread",
          preferenceProjectId: PROJECT_ID,
          initialProviderId: GLOBAL_PROVIDER_ID,
          initialModel: "removed-project-default",
          initialReasoningLevel: "high",
          initialPermissionMode: "full",
        }),
      { wrapper },
    );

    await waitFor(() => {
      expect(result.current.selectedModel).toBe("global-model");
      expect(result.current.executionInputSources.model).toBe("explicit");
    });
  });

  it("keeps an existing model when provider discovery fails temporarily", async () => {
    vi.mocked(sdk.system.executionOptions).mockResolvedValueOnce({
      ...executionOptionsResponse(),
      modelLoadError: {
        providerId: GLOBAL_PROVIDER_ID,
        code: "failed",
        detail: null,
      },
    });
    const { wrapper } = createQueryClientTestHarness();
    const { result } = renderHook(
      () =>
        useThreadCreationOptions({
          scope: "component-local",
          resetKey: "thr_model_discovery_failure",
          initialProviderId: GLOBAL_PROVIDER_ID,
          initialModel: "still-valid-model",
          initialReasoningLevel: "high",
          initialPermissionMode: "full",
        }),
      { wrapper },
    );

    await waitFor(() => {
      expect(result.current.modelLoadFailed).toBe(true);
      expect(result.current.selectedModel).toBe("still-valid-model");
      expect(result.current.executionInputSources.model).toBeUndefined();
    });
  });

  it("keeps a stored model through a cold-cache probe and recovers only once it lands", async () => {
    let resolveOptions: (
      value: SystemExecutionOptionsResponse,
    ) => void = () => {};
    vi.mocked(sdk.system.executionOptions).mockReturnValueOnce(
      new Promise<SystemExecutionOptionsResponse>((resolve) => {
        resolveOptions = resolve;
      }),
    );
    const { wrapper } = createQueryClientTestHarness();
    const { result } = renderHook(
      () =>
        useThreadCreationOptions({
          scope: "component-local",
          resetKey: "thr_claude_preload",
          initialProviderId: "claude-code",
          initialModel: "claude-mythos-5",
          initialReasoningLevel: "high",
          initialPermissionMode: "full",
        }),
      { wrapper },
    );

    expect(result.current.modelOptions).toEqual([]);
    expect(result.current.selectedModel).toBe("claude-mythos-5");
    expect(result.current.executionInputSources.model).toBeUndefined();

    act(() => {
      resolveOptions(claudeExecutionOptionsResponse());
    });

    await waitFor(() => {
      expect(result.current.selectedModel).toBe("claude-opus-4-8[1m]");
      expect(result.current.executionInputSources.model).toBe("explicit");
    });
  });

  it("preloads the account's real model ids so a preload-window pick survives", async () => {
    vi.mocked(sdk.system.executionOptions).mockResolvedValue(
      claudeExecutionOptionsResponse(),
    );

    const first = renderHook(
      () =>
        useThreadCreationOptions(
          claudeThreadCreationArgs("thr_cached_first", "claude-opus-4-8[1m]"),
        ),
      { wrapper: createQueryClientTestHarness().wrapper },
    );
    await waitFor(() => {
      expect(
        first.result.current.modelOptions.map((option) => option.value),
      ).toEqual(["claude-opus-4-8[1m]", "claude-sonnet-5"]);
    });
    first.unmount();

    let resolveOptions: (
      value: SystemExecutionOptionsResponse,
    ) => void = () => {};
    vi.mocked(sdk.system.executionOptions).mockReturnValueOnce(
      new Promise<SystemExecutionOptionsResponse>((resolve) => {
        resolveOptions = resolve;
      }),
    );
    const second = renderHook(
      () =>
        useThreadCreationOptions(
          claudeThreadCreationArgs("thr_cached_second", "claude-sonnet-5"),
        ),
      { wrapper: createQueryClientTestHarness().wrapper },
    );

    await waitFor(() => {
      expect(
        second.result.current.modelOptions.map((option) => option.value),
      ).toEqual(["claude-opus-4-8[1m]", "claude-sonnet-5"]);
    });
    expect(second.result.current.selectedModel).toBe("claude-sonnet-5");

    act(() => {
      resolveOptions(claudeExecutionOptionsResponse());
    });

    await waitFor(() => {
      expect(second.result.current.selectedModel).toBe("claude-sonnet-5");
      expect(second.result.current.executionInputSources.model).toBeUndefined();
    });
  });

  it("lets the server resolve the catalog default when no selection exists", async () => {
    const { wrapper } = createQueryClientTestHarness();

    renderHook(() => useThreadCreationOptions(), { wrapper });

    await waitFor(() => {
      expect(sdk.system.executionOptions).toHaveBeenCalledWith(
        expect.objectContaining({
          environmentId: undefined,
          hostId: undefined,
          providerId: undefined,
        }),
      );
    });
  });

  it.each([GLOBAL_PROVIDER_ID, PROJECT_PROVIDER_ID])(
    "shows the server default before ready-provider discovery selects %s",
    async (readyProviderId) => {
      const discovery = createDeferredPromise<SystemProviderStatesResponse>();
      const catalog = createDeferredPromise<SystemExecutionOptionsResponse>();
      vi.mocked(sdk.system.providerStates).mockReturnValue(discovery.promise);
      vi.mocked(sdk.system.executionOptions).mockReturnValue(catalog.promise);
      const { wrapper, queryClient } = createQueryClientTestHarness();
      const { result, rerender } = renderHook(
        () =>
          useThreadCreationOptions({
            preferReadyProviderWhenUnset: true,
            resolveProviderRouting: () => ({ query: { hostId: "home-host" }, newMachine: false }),
          }),
        { wrapper },
      );

      await waitFor(() =>
        expect(sdk.system.providerStates).toHaveBeenCalledTimes(1),
      );
      await waitFor(() =>
        expect(sdk.system.executionOptions).toHaveBeenCalledTimes(1),
      );
      expect(result.current.isLoadingModels).toBe(true);
      await act(async () => catalog.resolve(executionOptionsResponse()));
      await waitFor(() =>
        expect(result.current.activeModel?.displayName).toBe("Global Model"),
      );
      render(
        <ExecutionControls
          provider={{
            selectedId: result.current.selectedProviderId,
            options: result.current.providerOptions,
          }}
          model={{
            selected: result.current.selectedModel,
            options: result.current.modelOptions,
            moreOptions: result.current.moreModelOptions,
            isLoading: result.current.isLoadingModels,
            loadFailed: result.current.modelLoadFailed,
            onChange: result.current.setSelectedModel,
          }}
          reasoning={{
            value: result.current.reasoningLevel,
            options: result.current.reasoningOptions,
            onChange: result.current.setReasoningLevel,
            isLoading: false,
          }}
        />,
        { wrapper },
      );
      expect(
        screen.getByRole("button", { name: "Provider, model and reasoning" })
          .textContent,
      ).toContain("Global Model");
      const readyCatalog =
        createDeferredPromise<SystemExecutionOptionsResponse>();
      vi.mocked(sdk.system.executionOptions).mockReturnValue(
        readyCatalog.promise,
      );
      await act(async () =>
        discovery.resolve(readyProviderStates(readyProviderId)),
      );
      await waitFor(() =>
        expect(sdk.system.executionOptions).toHaveBeenCalledTimes(2),
      );
      const request = vi.mocked(sdk.system.executionOptions).mock.calls[1]?.[0];
      expect(request).toMatchObject({
        hostId: "home-host",
        providerId: readyProviderId,
      });
      expect(result.current.selectedProviderId).toBe(readyProviderId);
      act(() => {
        for (let index = 0; index < 5; index++) {
          void invalidateSystemExecutionOptions({
            queryClient,
            hostId: "home-host",
          });
        }
      });
      rerender();
      expect(sdk.system.executionOptions).toHaveBeenCalledTimes(2);
      expect(request?.signal?.aborted).toBe(false);
      await act(async () =>
        readyCatalog.resolve({
          ...executionOptionsResponse(),
          models: executionOptionsResponse().models.map((model) => ({
            ...model,
            model: `ready-${model.model}`,
            displayName: `Ready ${model.displayName}`,
          })),
        }),
      );
      await waitFor(() =>
        expect(result.current.activeModel?.displayName).toBe(
          "Ready Global Model",
        ),
      );
      expect(result.current.modelCatalogIsVerified).toBe(true);
      rerender();
      expect(sdk.system.executionOptions).toHaveBeenCalledTimes(2);
    },
  );

  it.each(["empty", "failed"])(
    "loads server defaults when ready-provider discovery is %s",
    async (status) => {
      if (status === "failed") {
        vi.mocked(sdk.system.providerStates).mockRejectedValue(
          new Error("offline"),
        );
      }
      const { wrapper } = createQueryClientTestHarness();
      const { result } = renderHook(
        () => useThreadCreationOptions({ preferReadyProviderWhenUnset: true }),
        { wrapper },
      );
      await waitFor(() =>
        expect(result.current.modelCatalogIsVerified).toBe(true),
      );
      expect(result.current.activeModel?.displayName).toBe("Global Model");
      expect(sdk.system.executionOptions).toHaveBeenCalledTimes(1);
      expect(sdk.system.executionOptions).toHaveBeenCalledWith(
        expect.objectContaining({ providerId: undefined }),
      );
    },
  );

  it("enables cached provider permissions and enforces the host limit before a five-second catalog resolves", async () => {
    vi.useFakeTimers();
    const catalog = executionOptionsResponse();
    writeCachedProviderList(
      providerListCacheKey({ hostId: "home-host", environmentId: null }),
      catalog.providers,
    );
    vi.mocked(sdk.system.executionOptions).mockImplementation(
      () =>
        new Promise((resolve) => {
          setTimeout(() => resolve(catalog), 5000);
        }),
    );
    const { wrapper, queryClient } = createQueryClientTestHarness();
    queryClient.setQueryData(hostsQueryKey(), [
      makeHost({ id: "home-host", maxPermissionMode: "auto" }),
    ]);
    const { result } = renderHook(
      () =>
        useThreadCreationOptions({
          scope: "component-local",
          initialProviderId: GLOBAL_PROVIDER_ID,
          initialPermissionMode: "auto",
          resolveProviderRouting: () => ({ query: { hostId: "home-host" }, newMachine: false }),
        }),
      { wrapper },
    );
    try {
      expect(result.current.modelCatalogIsVerified).toBe(false);
      expect(result.current.permissionModeIsVerified).toBe(true);
      expect(result.current.permissionMode).toBe("auto");
      expect(
        result.current.permissionModeOptions.find(
          ({ value }) => value === "full",
        )?.disabled,
      ).toBe(true);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(4999);
      });
      expect(result.current.modelCatalogIsVerified).toBe(false);
      expect(result.current.permissionModeIsVerified).toBe(true);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2);
      });
      expect(result.current.modelCatalogIsVerified).toBe(true);
      expect(result.current.permissionModeIsVerified).toBe(true);
    } finally {
      cleanup();
      queryClient.clear();
      vi.useRealTimers();
    }
  });

  it("retains verified permission options when a background model request fails and recovers", async () => {
    const { wrapper, queryClient } = createQueryClientTestHarness();
    const { result } = renderHook(
      () =>
        useThreadCreationOptions({
          scope: "component-local",
          initialProviderId: GLOBAL_PROVIDER_ID,
          resolveProviderRouting: () => ({ query: { hostId: "home-host" }, newMachine: false }),
        }),
      { wrapper },
    );
    await waitFor(() =>
      expect(result.current.modelCatalogIsVerified).toBe(true),
    );
    const permissionOptions = result.current.permissionModeOptions;
    vi.mocked(sdk.system.executionOptions).mockRejectedValue(
      new Error("catalog refresh unavailable"),
    );
    await act(async () => {
      await invalidateSystemExecutionOptions({
        queryClient,
        hostId: "home-host",
      });
    });
    await waitFor(() =>
      expect(result.current.modelCatalogIsVerified).toBe(false),
    );
    expect(result.current.permissionModeIsVerified).toBe(true);
    expect(result.current.permissionModeOptions).toEqual(permissionOptions);
    vi.mocked(sdk.system.executionOptions).mockResolvedValue(
      executionOptionsResponse(),
    );
    await act(async () => {
      await invalidateSystemExecutionOptions({
        queryClient,
        hostId: "home-host",
      });
    });
    await waitFor(() =>
      expect(result.current.modelCatalogIsVerified).toBe(true),
    );
    expect(result.current.permissionModeIsVerified).toBe(true);
  });

  it.each(["home-host", undefined])(
    "settles an 800ms catalog and keeps composer controls enabled through 300ms events from %s",
    async (hostId) => {
      vi.useFakeTimers();
      const requests: AbortSignal[] = [];
      vi.mocked(sdk.system.executionOptions).mockImplementation((args) => {
        const signal = args?.signal;
        if (signal === undefined)
          throw new Error("catalog request has no signal");
        requests.push(signal);
        return new Promise((resolve) => {
          setTimeout(() => resolve(executionOptionsResponse()), 800);
        });
      });
      const { wrapper, queryClient } = createQueryClientTestHarness();
      const effects = createRealtimeCacheEffects({ queryClient });
      const states: boolean[] = [];
      function ComposerControls() {
        const options = useThreadCreationOptions({
          scope: "component-local",
          resolveProviderRouting: () => ({ query: { hostId: "home-host" }, newMachine: false }),
          initialProviderId: GLOBAL_PROVIDER_ID,
          initialModel: "global-model",
        });
        states.push(options.permissionModeIsVerified);
        return (
          <>
            <PermissionModePicker
              pending={!options.permissionModeIsVerified}
              value={options.permissionMode}
              options={options.permissionModeOptions}
              onChange={options.setPermissionMode}
              supported={options.supportsPermissionModeSelection}
            />
            <ExecutionControls
              pending={options.isLoadingModels}
              reasoning={{
                value: options.reasoningLevel,
                options: options.reasoningOptions,
                onChange: options.setReasoningLevel,
                isLoading: false,
              }}
              provider={{
                selectedId: options.selectedProviderId,
                options: options.providerOptions,
              }}
              model={{
                active: options.activeModel,
                loadFailed: options.modelLoadFailed,
                selected: options.selectedModel,
                options: options.modelOptions,
                moreOptions: options.moreModelOptions,
                isLoading: options.isLoadingModels,
                onChange: options.setSelectedModel,
              }}
            />
          </>
        );
      }
      try {
        render(<ComposerControls />, { wrapper });
        expect(
          screen
            .getByRole("button", { name: "Permissions" })
            .hasAttribute("disabled"),
        ).toBe(true);
        for (let elapsed = 300; elapsed <= 2400; elapsed += 300) {
          await act(async () => {
            if (elapsed === 900) {
              await vi.advanceTimersByTimeAsync(200);
              expect(requests).toHaveLength(1);
              await vi.advanceTimersByTimeAsync(100);
            } else {
              await vi.advanceTimersByTimeAsync(300);
            }
            effects.handleChanged({
              type: "changed",
              entity: "host",
              ...(hostId === undefined ? {} : { id: hostId }),
              changes: ["provider-model-catalog-changed"],
            });
            await vi.advanceTimersByTimeAsync(0);
          });
          if (elapsed >= 900) {
            expect(
              screen
                .getByRole("button", { name: "Permissions" })
                .hasAttribute("disabled"),
            ).toBe(false);
            const model = document.querySelector(
              "[data-model-reasoning-trigger]",
            )!;
            expect(model.hasAttribute("disabled")).toBe(false);
            expect(model.textContent).toContain("Global Model");
          }
        }
        await act(async () => {
          await vi.advanceTimersByTimeAsync(2000);
        });
        expect(requests).toHaveLength(3);
        expect(requests.every((signal) => !signal.aborted)).toBe(true);
        expect(states.slice(states.indexOf(true))).not.toContain(false);
      } finally {
        effects.dispose();
        cleanup();
        queryClient.clear();
        vi.useRealTimers();
      }
    },
  );

  it("keeps an active catalog refresh through repeated host notifications", async () => {
    const { wrapper, queryClient } = createQueryClientTestHarness();
    const { result } = renderHook(
      () => useThreadCreationOptions({ initialProviderId: GLOBAL_PROVIDER_ID }),
      { wrapper },
    );
    await waitFor(() =>
      expect(result.current.modelCatalogIsVerified).toBe(true),
    );
    const refresh = createDeferredPromise<SystemExecutionOptionsResponse>();
    vi.mocked(sdk.system.executionOptions).mockReturnValue(refresh.promise);
    act(() => {
      void invalidateSystemExecutionOptions({
        queryClient,
        hostId: "home-host",
      });
    });
    await waitFor(() =>
      expect(sdk.system.executionOptions).toHaveBeenCalledTimes(2),
    );
    const request = vi.mocked(sdk.system.executionOptions).mock.calls[1]?.[0];
    act(() => {
      for (let index = 0; index < 5; index++) {
        void invalidateSystemExecutionOptions({
          queryClient,
          hostId: "home-host",
        });
      }
    });
    expect(request?.signal?.aborted).toBe(false);
    expect(sdk.system.executionOptions).toHaveBeenCalledTimes(2);
    await act(async () => refresh.resolve(executionOptionsResponse()));
  });



  it("waits for system config before latching a ready provider", async () => {
    const configDeferred = createDeferredPromise<SystemConfigResponse>();
    vi.mocked(sdk.system.config).mockReturnValue(configDeferred.promise);
    vi.mocked(sdk.system.providerStates).mockResolvedValue(
      multipleReadyProviderStates(["claude-code", "codex"]),
    );
    vi.mocked(sdk.system.executionOptions).mockResolvedValue(
      homeTwoReadyProvidersExecutionOptions(),
    );
    const { wrapper, queryClient } = createQueryClientTestHarness();
    queryClient.setQueryData(hostsQueryKey(), [
      makeHost({ id: "home-host", maxPermissionMode: "auto" }),
    ]);
    const { result } = renderHook(
      () =>
        useThreadCreationOptions({
          preferReadyProviderWhenUnset: true,
          resolveProviderRouting: () => ({ query: { hostId: "home-host" }, newMachine: false }),
        }),
      { wrapper },
    );

    await waitFor(() =>
      expect(sdk.system.providerStates).toHaveBeenCalledTimes(1),
    );
    expect(result.current.selectedProviderId).toBe("");

    await act(async () => {
      configDeferred.resolve(makeSystemConfig({
    generalSettings: { ...defaultAppSettings, defaultProviderId: "codex" },
  }));
    });

    await waitFor(() => {
      expect(result.current.selectedProviderId).toBe("codex");
      expect(result.current.activeModel?.displayName).toBe("Codex Default");
    });
  });

  it("still latches a ready provider when system config fails", async () => {
    vi.mocked(sdk.system.config).mockRejectedValue(new Error("config failed"));
    vi.mocked(sdk.system.providerStates).mockResolvedValue(
      multipleReadyProviderStates(["claude-code", "codex"]),
    );
    vi.mocked(sdk.system.executionOptions).mockResolvedValue(
      homeTwoReadyProvidersExecutionOptions(),
    );
    const { wrapper, queryClient } = createQueryClientTestHarness();
    queryClient.setQueryData(hostsQueryKey(), [
      makeHost({ id: "home-host", maxPermissionMode: "auto" }),
    ]);
    const { result } = renderHook(
      () =>
        useThreadCreationOptions({
          preferReadyProviderWhenUnset: true,
          resolveProviderRouting: () => ({ query: { hostId: "home-host" }, newMachine: false }),
        }),
      { wrapper },
    );

    await waitFor(() =>
      expect(sdk.system.providerStates).toHaveBeenCalledTimes(1),
    );
    await waitFor(() => {
      expect(result.current.selectedProviderId).toBe("claude-code");
    });
  });

  it("picks a server-listed provider when provider states finish with none ready", async () => {
    vi.mocked(sdk.system.providerStates).mockResolvedValue(
      piUnauthenticatedProviderStates(),
    );
    vi.mocked(sdk.system.executionOptions).mockResolvedValue(
      homeProvidersExecutionOptions(),
    );
    const { wrapper, queryClient } = createQueryClientTestHarness();
    seedHomeReadyProviderDiscoveryHarness(queryClient);
    const { result } = renderHook(
      () =>
        useThreadCreationOptions({
          preferReadyProviderWhenUnset: true,
          resolveProviderRouting: () => ({ query: { hostId: "home-host" }, newMachine: false }),
        }),
      { wrapper },
    );

    await waitFor(() =>
      expect(sdk.system.providerStates).toHaveBeenCalledTimes(1),
    );
    await waitFor(() => {
      expect(result.current.selectedProviderId).toBe("codex");
      expect(result.current.activeModel?.displayName).toBe("Codex Default");
    });
  });

  it("does not latch a null ready provider before a later ready discovery resolves", async () => {
    let providerStatesCallCount = 0;
    vi.mocked(sdk.system.providerStates).mockImplementation(async () => {
      providerStatesCallCount += 1;
      return providerStatesCallCount === 1
        ? piUnauthenticatedProviderStates()
        : readyProviderStates("codex");
    });
    vi.mocked(sdk.system.executionOptions).mockResolvedValue(
      homeProvidersExecutionOptions(),
    );
    const { wrapper, queryClient } = createQueryClientTestHarness();
    seedHomeReadyProviderDiscoveryHarness(queryClient);
    const { result } = renderHook(
      () =>
        useThreadCreationOptions({
          preferReadyProviderWhenUnset: true,
          resolveProviderRouting: () => ({ query: { hostId: "home-host" }, newMachine: false }),
        }),
      { wrapper },
    );

    await waitFor(() =>
      expect(sdk.system.providerStates).toHaveBeenCalledTimes(1),
    );
    await waitFor(() =>
      expect(result.current.selectedProviderId).toBe("codex"),
    );

    await act(async () => {
      await queryClient.invalidateQueries({
        queryKey: systemProviderStatesQueryKey({
          environmentId: null,
          hostId: "home-host",
        }),
      });
    });

    await waitFor(() =>
      expect(sdk.system.providerStates).toHaveBeenCalledTimes(2),
    );
    await waitFor(() => expect(result.current.selectedProviderId).toBe("codex"));
    await waitFor(() =>
      expect(result.current.activeModel?.displayName).toBe("Codex Default"),
    );
  });

  it.each([
    { viewportWidth: 390, isCompactViewport: true },
    { viewportWidth: 1280, isCompactViewport: false },
  ])(
    "matches the home default at phone and desktop widths",
    async ({ isCompactViewport }) => {
      vi.mocked(sdk.system.providerStates).mockResolvedValue(
        readyProviderStates("codex"),
      );
      vi.mocked(sdk.system.executionOptions).mockResolvedValue(
        homeProvidersExecutionOptions(),
      );
      const { wrapper, queryClient } = createQueryClientTestHarness();
      seedHomeReadyProviderDiscoveryHarness(queryClient);
      function ComposerControls() {
        const options = useThreadCreationOptions({
          preferReadyProviderWhenUnset: true,
          resolveProviderRouting: () => ({ query: { hostId: "home-host" }, newMachine: false }),
        });
        return (
          <CompactViewportOverrideProvider isCompactViewport={isCompactViewport}>
            <ExecutionControls
              provider={{
                selectedId: options.selectedProviderId,
                options: options.providerOptions,
              }}
              model={{
                active: options.activeModel,
                selected: options.selectedModel,
                options: options.modelOptions,
                moreOptions: options.moreModelOptions,
                isLoading: options.isLoadingModels,
                loadFailed: options.modelLoadFailed,
                onChange: options.setSelectedModel,
              }}
              reasoning={{
                value: options.reasoningLevel,
                options: options.reasoningOptions,
                onChange: options.setReasoningLevel,
                isLoading: false,
              }}
            />
          </CompactViewportOverrideProvider>
        );
      }
      render(<ComposerControls />, { wrapper });
      await waitFor(() => {
        const trigger = screen.getByRole("button", {
          name: /^Provider, model and reasoning/,
        });
        expect(trigger.textContent).toContain("Codex Default");
      });
    },
  );

  it("latches the initial ready provider instead of resolving it again after a machine switch", async () => {
    window.localStorage.setItem(
      "bb.promptbox.environment",
      "provider:project-checkout",
    );
    vi.mocked(sdk.system.providerStates).mockImplementation(async (args) =>
      args?.hostId === "remote-host"
        ? readyProviderStates(PROJECT_PROVIDER_ID)
        : readyProviderStates(GLOBAL_PROVIDER_ID),
    );
    const { wrapper } = createQueryClientTestHarness();
    const { result } = renderHook(
      () =>
        useThreadCreationOptions({
          scope: "new-thread",
          preferReadyProviderWhenUnset: true,
          resolveProviderRouting: (value) => ({
            query:
              value === "provider:project-checkout"
                ? { hostId: "remote-host" }
                : value === "provider:git-worktree"
                  ? { hostId: "second-host" }
                  : {},
            newMachine: false,
          }),
        }),
      { wrapper },
    );

    await waitFor(() => {
      expect(sdk.system.providerStates).toHaveBeenCalledWith({
        environmentId: undefined,
        hostId: "remote-host",
        signal: expect.any(AbortSignal),
      });
      expect(result.current.selectedProviderId).toBe(PROJECT_PROVIDER_ID);
      expect(result.current.executionInputSources).toMatchObject({
        providerId: "client-preference",
      });
      expect(result.current.executionInputSources.model).toBeUndefined();
    });
    const initialDiscoveryCallCount = vi.mocked(sdk.system.providerStates).mock
      .calls.length;

    act(() => {
      result.current.setEnvironmentSelectionValue("provider:git-worktree");
    });

    await waitFor(() => {
      expect(sdk.system.executionOptions).toHaveBeenCalledWith(
        expect.objectContaining({
          hostId: "second-host",
          providerId: PROJECT_PROVIDER_ID,
        }),
      );
      expect(result.current.selectedProviderId).toBe(PROJECT_PROVIDER_ID);
    });
    expect(sdk.system.providerStates).toHaveBeenCalledTimes(
      initialDiscoveryCallCount,
    );
    expect(sdk.system.providerStates).not.toHaveBeenCalledWith(
      expect.objectContaining({ hostId: "second-host" }),
    );
  });

  it("loads the fallback provider's catalog when the stored provider is no longer offered", async () => {
    window.localStorage.setItem("bb.promptbox.provider", "removed-provider");
    vi.mocked(sdk.system.executionOptions).mockImplementation(async (args) =>
      args?.providerId === "removed-provider"
        ? {
            ...executionOptionsResponse(),
            models: [],
            selectedOnlyModels: [],
          }
        : providerExecutionOptionsResponse(args?.providerId),
    );
    const { wrapper } = createQueryClientTestHarness();

    const { result } = renderHook(
      () => useThreadCreationOptions({ scope: "new-thread" }),
      { wrapper },
    );

    await waitFor(() => {
      expect(sdk.system.executionOptions).toHaveBeenCalledWith(
        expect.objectContaining({ providerId: GLOBAL_PROVIDER_ID }),
      );
      expect(result.current.selectedProviderId).toBe(GLOBAL_PROVIDER_ID);
      expect(result.current.modelOptions.map((option) => option.value)).toEqual(
        ["global-default", "global-remembered"],
      );
    });
    expect(window.localStorage.getItem("bb.promptbox.provider")).toContain(
      "removed-provider",
    );
    expect(
      readCachedModelCatalog(
        modelCatalogCacheKey({
          environmentId: null,
          hostId: null,
          providerId: "removed-provider",
        }),
      ),
    ).toBeNull();
  });

  it("sends the fallback provider it shows when the stored provider is no longer offered", async () => {
    window.localStorage.setItem("bb.promptbox.provider", "removed-provider");
    window.localStorage.setItem(
      `bb.promptbox.model-${GLOBAL_PROVIDER_ID}-1`,
      "global-remembered",
    );
    vi.mocked(sdk.system.executionOptions).mockImplementation(async (args) =>
      args?.providerId === "removed-provider"
        ? {
            ...executionOptionsResponse(),
            models: [],
            selectedOnlyModels: [],
          }
        : providerExecutionOptionsResponse(args?.providerId),
    );
    const { wrapper } = createQueryClientTestHarness();

    const { result } = renderHook(
      () =>
        useThreadCreationOptions({
          scope: "new-thread",
          initialProviderId: PROJECT_PROVIDER_ID,
          initialModel: "project-remembered",
        }),
      { wrapper },
    );

    await waitFor(() => {
      expect(result.current.selectedProviderId).toBe(GLOBAL_PROVIDER_ID);
      expect(result.current.selectedModel).toBe("global-remembered");
      expect(result.current.executionInputSources).toMatchObject({
        providerId: "client-preference",
        model: "client-preference",
      });
    });
  });

  it("routes reusable root-composer worktrees through their environment", async () => {
    const { wrapper } = createQueryClientTestHarness();

    const { result } = renderHook(
      () =>
        useThreadCreationOptions({
          scope: "new-thread",
        }),
      { wrapper },
    );

    act(() => {
      result.current.setEnvironmentSelectionValue("reuse:env-remote");
    });

    await waitFor(() => {
      expect(sdk.system.executionOptions).toHaveBeenCalledWith(
        expect.objectContaining({
          environmentId: "env-remote",
          hostId: undefined,
          providerId: undefined,
        }),
      );
      expect(result.current.executionOptionsRouting).toEqual({
        environmentId: "env-remote",
      });
    });
  });
});
