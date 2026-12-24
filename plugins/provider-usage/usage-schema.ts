import { z } from "zod";

const nonemptyStringSchema = z.string().min(1);
const costSchema = z
  .object({
    usedUsdCents: z.number().nonnegative(),
    limitUsdCents: z.number().positive(),
  })
  .strict();

export const usageWindowSchema = z
  .object({
    label: nonemptyStringSchema,
    usedPercent: z.number(),
    resetsAt: nonemptyStringSchema.nullable(),
    cost: costSchema.nullable(),
  })
  .strict();

export const providerUsageSchema = z.discriminatedUnion("status", [
  z
    .object({
      status: z.literal("ok"),
      accountEmail: nonemptyStringSchema.nullable(),
      planLabel: nonemptyStringSchema.nullable(),
      windows: z.array(usageWindowSchema),
    })
    .strict(),
  z.object({ status: z.literal("not_installed") }).strict(),
  z.object({ status: z.literal("unauthenticated") }).strict(),
  z.object({ status: z.literal("expired") }).strict(),
  z
    .object({
      status: z.literal("error"),
      message: nonemptyStringSchema,
    })
    .strict(),
]);

const iconTintSchema = z
  .object({
    light: nonemptyStringSchema,
    dark: nonemptyStringSchema,
  })
  .strict();

export const usageProviderSchema = z
  .object({
    id: nonemptyStringSchema,
    providerId: nonemptyStringSchema,
    accountKey: nonemptyStringSchema.nullable().optional(),
    accountLabel: nonemptyStringSchema.nullable(),
    displayName: nonemptyStringSchema,
    logoUrl: nonemptyStringSchema.nullable(),
    icon: z.object({ glyph: nonemptyStringSchema }).strict().nullable(),
    strings: z.object({ iconTint: iconTintSchema.nullable() }).strict(),
    signInHint: nonemptyStringSchema,
    expiredHint: nonemptyStringSchema,
    refreshError: nonemptyStringSchema.optional(),
    usage: providerUsageSchema.nullable(),
    accountPool: z
      .object({
        active: z.boolean(),
        enabled: z.boolean(),
        status: z.enum(["disabled", "ready", "held", "exhausted", "error"]),
        heldUntil: z.number().nullable(),
        error: nonemptyStringSchema.nullable(),
        extraUsage: z.enum(["allowed", "rejected"]).nullable(),
      })
      .strict()
      .nullable()
      .optional(),
  })
  .strict();

export const usageMachineSchema = z
  .object({
    id: nonemptyStringSchema,
    displayName: nonemptyStringSchema,
    status: z.enum(["connected", "restarting", "disconnected"]),
    providers: z.array(usageProviderSchema),
    error: nonemptyStringSchema.nullable(),
  })
  .strict();

export const usageSnapshotSchema = z
  .object({
    machines: z.array(usageMachineSchema),
  })
  .strict();

export const usageRpcSuccessSchema = z
  .object({
    ok: z.literal(true),
    result: usageSnapshotSchema,
  })
  .strict();

export type ProviderUsage = z.infer<typeof providerUsageSchema>;
export type UsageWindow = z.infer<typeof usageWindowSchema>;
export type UsageProvider = z.infer<typeof usageProviderSchema>;
export type UsageMachine = z.infer<typeof usageMachineSchema>;
export type UsageSnapshot = z.infer<typeof usageSnapshotSchema>;

export function providerUsageTone(
  provider: UsageProvider,
): "warning" | "critical" | null {
  if (provider.usage?.status !== "ok") return null;
  const usedPercent = Math.max(
    0,
    ...provider.usage.windows.map((window) => window.usedPercent),
  );
  if (usedPercent >= 95) return "critical";
  return usedPercent >= 80 ? "warning" : null;
}

export function selectUsageMachine(
  machines: UsageMachine[],
  requestedId: string | null,
  threadMachineId: string | null,
): UsageMachine | null {
  return (
    machines.find((machine) => machine.id === requestedId) ??
    machines.find(
      (machine) =>
        machine.id.startsWith("source:") &&
        (machine.error === null || machine.providers.length > 0),
    ) ??
    machines.find((machine) => machine.id === threadMachineId) ??
    machines.find((machine) => machine.status === "connected") ??
    machines[0] ??
    null
  );
}
