import {
  usePluginSlotKind,
  type PluginHomepageSectionSlot,
} from "@/lib/plugin-slots";
import { getPluginHomepageSectionAnchor } from "@/lib/plugin-homepage-section";
import { useRememberHomeContributors } from "@/lib/plugin-surface-providers";
import { PLUGIN_SLOT_REVEAL, useOrderedReveal } from "@/lib/lazy-parts";
import { PluginSlotMount } from "./PluginSlotMount";

export function PluginHomepageSections({
  projectId,
}: {
  projectId: string | null;
}) {
  const homepageSections = usePluginSlotKind("homepageSections");
  useRememberHomeContributors(
    homepageSections.map((section) => section.pluginId),
  );
  if (homepageSections.length === 0) return null;
  return (
    <PluginHomepageSectionList
      projectId={projectId}
      sections={homepageSections}
    />
  );
}

function PluginHomepageSectionList({
  projectId,
  sections,
}: {
  projectId: string | null;
  sections: readonly PluginHomepageSectionSlot[];
}) {
  const revealed = useOrderedReveal(sections, PLUGIN_SLOT_REVEAL);
  return (
    <div className="mt-6 space-y-6" data-testid="plugin-homepage-sections">
      {revealed.map((section) => (
        <section
          key={`${section.pluginId}/${section.id}/${section.generation}`}
          id={getPluginHomepageSectionAnchor(section.pluginId, section.id)}
          className="space-y-3 has-[>[data-bb-plugin-root]:empty]:hidden"
        >
          <h2 className="text-sm font-semibold text-foreground">
            {section.title}
          </h2>
          <PluginSlotMount
            pluginId={section.pluginId}
            slotKind="homepageSection"
            slotId={section.id}
          >
            <section.component projectId={projectId} />
          </PluginSlotMount>
        </section>
      ))}
    </div>
  );
}
