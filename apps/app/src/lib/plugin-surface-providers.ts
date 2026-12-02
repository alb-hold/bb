import { useEffect } from "react";
import { z } from "zod";
import { createLastKnownCache } from "@/lib/last-known-cache";
import { usePluginFrontendBootComplete } from "@/lib/plugin-frontend-boot-state";
import { getPluginPanelRoutePluginId } from "@/lib/route-paths";

const PLUGIN_SURFACES = [
  "composer",
  "thread-list",
  "sidebar-navigation",
  "thread-panel-tab",
] as const;

export type PluginSurface = (typeof PLUGIN_SURFACES)[number];

const DEFAULT_SURFACE_PROVIDERS: Record<PluginSurface, string | null> = {
  composer: "bb--composer",
  "thread-list": "thread-list",
  "sidebar-navigation": "navigation",
  "thread-panel-tab": null,
};

const surfaceProviderCache = createLastKnownCache({
  prefix: "bb.plugin-surface-provider",
  version: "2",
  schema: z.object({ pluginId: z.string().min(1).nullable() }),
});

const HOME_ROUTE_KEY = "home";
const MAX_REMEMBERED_ROUTE_CONTRIBUTORS = 4;

const routeContributorCache = createLastKnownCache({
  prefix: "bb.plugin-route-contributors",
  version: "1",
  schema: z.object({
    pluginIds: z
      .array(z.string().min(1))
      .max(MAX_REMEMBERED_ROUTE_CONTRIBUTORS),
  }),
});

function routeContributorKey(pathname: string): string | null {
  return pathname === "/" ? routeContributorCache.key(HOME_ROUTE_KEY) : null;
}

function rememberedRouteContributorIds(pathname: string): string[] {
  const key = routeContributorKey(pathname);
  if (key === null) return [];
  return routeContributorCache.read(key)?.pluginIds ?? [];
}

export function expectedSurfaceProviderId(
  surface: PluginSurface,
): string | null {
  const remembered = surfaceProviderCache.read(
    surfaceProviderCache.key(surface),
  );
  return remembered?.pluginId ?? DEFAULT_SURFACE_PROVIDERS[surface];
}

export function expectedSurfaceProviderIds(): string[] {
  const ids = PLUGIN_SURFACES.flatMap((surface) => {
    const pluginId = expectedSurfaceProviderId(surface);
    return pluginId === null ? [] : [pluginId];
  });
  return [...new Set(ids)];
}

export function frontendPriorityPluginIds(pathname: string): string[] {
  const routePluginId = getPluginPanelRoutePluginId(pathname);
  return [
    ...new Set([
      ...(routePluginId === null ? [] : [routePluginId]),
      ...expectedSurfaceProviderIds(),
      ...rememberedRouteContributorIds(pathname),
    ]),
  ];
}

export function useRememberHomeContributors(
  pluginIds: readonly string[],
): void {
  const bootComplete = usePluginFrontendBootComplete();
  const joined = pluginIds.join("\n");
  useEffect(() => {
    if (joined === "" && !bootComplete) return;
    const key = routeContributorKey("/");
    if (key === null) return;
    const next = [...new Set(joined === "" ? [] : joined.split("\n"))].slice(
      0,
      MAX_REMEMBERED_ROUTE_CONTRIBUTORS,
    );
    const current = routeContributorCache.read(key)?.pluginIds ?? [];
    if (current.join("\n") !== next.join("\n")) {
      routeContributorCache.write(key, { pluginIds: next });
    }
  }, [bootComplete, joined]);
}

export function useRememberSurfaceProvider(
  surface: PluginSurface,
  pluginId: string | null,
): void {
  const bootComplete = usePluginFrontendBootComplete();
  useEffect(() => {
    if (pluginId === null && !bootComplete) return;
    const remembered = pluginId ?? DEFAULT_SURFACE_PROVIDERS[surface];
    const key = surfaceProviderCache.key(surface);
    if (surfaceProviderCache.read(key)?.pluginId !== remembered) {
      surfaceProviderCache.write(key, { pluginId: remembered });
    }
  }, [bootComplete, pluginId, surface]);
}
