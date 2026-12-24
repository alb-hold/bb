import {
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type Database from "better-sqlite3";
import { z } from "zod";
import type { PluginKvStorage } from "@get-bb/plugin-sdk";
import {
  accountBalanceSchema,
  accountSchema,
  storedAccountSchema,
  accountSecretSchema,
  EMPTY_FAMILY_WEEKLY,
  hubTokenSummarySchema,
  providerSchema,
  quotaSchema,
  type Account,
  type AccountQuota,
  type AccountSecret,
  type LastAutomaticChoice,
  type HubTokenSummary,
  type PoolProvider,
} from "./contracts.js";
import { isPluginPrincipal, pluginIdOf } from "./plugin-principal.js";

import { modelWeeklySchema, type ModelWeekly } from "./display.js";

const ACCOUNTS_KEY = "accounts:v1";
const GEMINI_ACCOUNTS_KEY = "accounts:gemini:v1";
const GENERATIONS_KEY = "accounts:generations:v1";
const ORGANIZATIONS_KEY = "organizations:v1";
const PLAN_NAMES_KEY = "plan-display-names:v1";
const PLAN_CHECKS_PREFIX = "plan-display-names:v2:";
const planNamesSchema = z.record(z.string().uuid(), z.string().min(1));
const planCheckSchema = z
  .object({
    name: z.string().min(1).nullable(),
    checkedAt: z.number().int().nonnegative(),
  })
  .strict();
type PlanCheck = z.infer<typeof planCheckSchema>;
const planCheckKeySchema = z.tuple([
  z.string().uuid(),
  z.coerce.number().int().nonnegative(),
]);
const planClockKey = Symbol.for("bb.account-pool.planClock");
const planClock = z
  .custom<Map<string, number>>(
    (value) =>
      value instanceof Map &&
      [...value].every(
        ([id, time]) =>
          typeof id === "string" && Number.isSafeInteger(time) && time >= 0,
      ),
  )
  .parse(Reflect.get(globalThis, planClockKey) ?? new Map<string, number>());
Reflect.set(globalThis, planClockKey, planClock);
const ACCOUNT_LAST_USED_PERSIST_MS = 60 * 1_000;
export function legacyGeneration(id: string, createdAt: number): string {
  return createHash("sha256").update(`${id}:${createdAt}`).digest("hex");
}

export const accountsSchema = z.array(
  storedAccountSchema.transform((account) => ({
    ...account,
    generation:
      account.generation ?? legacyGeneration(account.id, account.createdAt),
  })),
);
const generationsSchema = z.record(z.string(), z.string().min(1));

function withoutGeneration(account: Account): Omit<Account, "generation"> {
  const { generation: _generation, ...rest } = account;
  return rest;
}
const organizationsSchema = z.record(z.string(), z.string().uuid());
const HUB_TOKEN_PREFIX = "hub-token-";
const HUB_TOKEN_GRACE_MS = 10 * 60 * 1_000;
const HUB_TOKEN_LAST_USED_PERSIST_MS = 60 * 1_000;
const REJECTED_REFRESH_PREFIX = "rejected-refresh:";
const rejectedRefreshSchema = z
  .object({
    fingerprint: z.string().regex(/^[0-9a-f]{64}$/u),
    message: z.string(),
  })
  .strict();

interface RefreshRejection {
  message: string;
  sameToken: boolean;
}

function refreshTokenFingerprint(refreshToken: string): string {
  return createHash("sha256").update(refreshToken).digest("hex");
}

const tokenValueSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/u);
const priorHubTokenSchema = z
  .object({
    value: tokenValueSchema,
    expiresAt: z.number().int().nonnegative(),
  })
  .strict();
const storedHubTokenSchema = z
  .object({
    hostId: z.string().min(1),
    value: tokenValueSchema,
    mintedAt: z.number().int().nonnegative(),
    lastUsedAt: z.number().int().nonnegative().nullable(),
    previous: z.array(priorHubTokenSchema),
  })
  .strict();
type StoredHubToken = z.infer<typeof storedHubTokenSchema>;

const routedThreadSchema = z
  .object({
    hostId: z.string().min(1),
    routedAt: z.number().int().nonnegative(),
  })
  .strict();
export type RoutedThread = z.infer<typeof routedThreadSchema> & {
  threadId: string;
};

export async function moveAccountSecretFiles(
  from: string,
  to: string,
): Promise<void> {
  let names: string[];
  try {
    names = await fs.readdir(from);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return;
    }
    throw error;
  }
  await fs.mkdir(to, { recursive: true, mode: 0o700 });
  await fs.chmod(to, 0o700);
  for (const name of names) {
    await fs.rename(path.join(from, name), path.join(to, name));
  }
  await fs.rmdir(from);
}

export class AccountStore {
  private mutationLock: Promise<void> | null = null;
  private readonly activePlanWrites = new Set<string>();
  private readonly profileWrites = new Map<Promise<void>, string>();
  private readonly credentialWrites = new Map<Promise<void>, string>();
  private readonly removedAccounts = new Set<string>();
  private readonly fetchedPlanNames = new Map<string, PlanCheck>();

  constructor(
    private readonly kv: PluginKvStorage,
    private readonly secretsDir: string,
    private readonly onProfileWriteError: (id: string) => void = () => {},
  ) {}

  async initialize(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    await fs.mkdir(this.secretsDir, { recursive: true, mode: 0o700 });
    signal?.throwIfAborted();
    await fs.chmod(this.secretsDir, 0o700);
  }

  async list(signal?: AbortSignal): Promise<Account[]> {
    signal?.throwIfAborted();
    const value = await this.kv.get(ACCOUNTS_KEY);
    const gemini =
      this.geminiCache === null
        ? await this.loadGeminiRows()
        : this.geminiCache.rows;
    signal?.throwIfAborted();
    const generations = this.generationsCache ?? (await this.loadGenerations());
    const base = (value === undefined ? [] : accountsSchema.parse(value)).map(
      (account) => ({
        ...account,
        generation: generations[account.id] ?? account.generation,
      }),
    );
    return gemini === undefined ? base : [...base, ...gemini];
  }

  private geminiCache: { rows: Account[] | undefined } | null = null;

  private generationsCache: Record<string, string> | null = null;

  private async loadGenerations(): Promise<Record<string, string>> {
    const stored = await this.kv.get(GENERATIONS_KEY);
    this.generationsCache ??=
      stored === undefined ? {} : generationsSchema.parse(stored);
    return this.generationsCache;
  }

  private async loadGeminiRows(): Promise<Account[] | undefined> {
    const stored = await this.kv.get(GEMINI_ACCOUNTS_KEY);
    this.geminiCache ??= {
      rows: stored === undefined ? undefined : accountsSchema.parse(stored),
    };
    return this.geminiCache.rows;
  }

  private generationsChange(
    others: readonly Account[],
  ): Record<string, string> | null {
    const next = Object.fromEntries(
      others.map((account) => [account.id, account.generation]),
    );
    return JSON.stringify(this.generationsCache ?? {}) === JSON.stringify(next)
      ? null
      : next;
  }

  private async writeGenerations(next: Record<string, string>): Promise<void> {
    await this.kv.set(GENERATIONS_KEY, next);
    this.generationsCache = next;
  }

  private async writeAccounts(accounts: readonly Account[]): Promise<void> {
    const gemini = accounts.filter((account) => account.provider === "gemini");
    const others = accounts.filter((account) => account.provider !== "gemini");
    const cached =
      this.geminiCache === null
        ? await this.loadGeminiRows()
        : this.geminiCache.rows;
    const oldShape = others.map(withoutGeneration);
    if (
      (cached === undefined && gemini.length === 0) ||
      JSON.stringify(cached) === JSON.stringify(gemini)
    ) {
      const changed = this.generationsChange(others);
      if (changed !== null) await this.writeGenerations(changed);
      await this.kv.set(ACCOUNTS_KEY, oldShape);
      return;
    }
    const stored = await this.kv.get(ACCOUNTS_KEY);
    const base = stored === undefined ? [] : accountsSchema.parse(stored);
    try {
      await this.kv.set(GEMINI_ACCOUNTS_KEY, gemini);
    } catch (error) {
      this.geminiCache = null;
      throw error;
    }
    this.geminiCache = { rows: gemini };
    if (JSON.stringify(base.map(withoutGeneration)) !== JSON.stringify(oldShape)) {
      const changed = this.generationsChange(others);
      if (changed !== null) await this.writeGenerations(changed);
      await this.kv.set(ACCOUNTS_KEY, oldShape);
    }
  }

  async get(id: string, signal?: AbortSignal): Promise<Account | null> {
    return (
      (await this.list(signal)).find((account) => account.id === id) ?? null
    );
  }

  async add(
    input: Omit<
      Account,
      "id" | "createdAt" | "generation" | "lastUsedAt" | "lastUsedHostId"
    >,
    secret: AccountSecret,
  ): Promise<Account> {
    return this.serialized(async () => {
      const account = accountSchema.parse({
        ...input,
        id: randomUUID(),
        createdAt: Date.now(),
        generation: randomUUID(),
        lastUsedAt: null,
        lastUsedHostId: null,
      });
      await this.writeSecret(account.id, secret);
      try {
        const accounts = await this.list();
        accounts.push(account);
        await this.writeAccounts(accounts);
      } catch (error) {
        await fs.rm(this.accountSecretPath(account.id), { force: true });
        throw error;
      }
      return account;
    });
  }

  async remove(id: string): Promise<boolean> {
    return this.serialized(async () => {
      const accounts = await this.list();
      const next = accounts.filter((account) => account.id !== id);
      if (next.length === accounts.length) return false;
      await this.writeAccounts(next);
      this.removedAccounts.add(id);
      this.fetchedPlanNames.delete(id);
      await fs.rm(this.accountSecretPath(id), { force: true });
      await this.kv.delete(this.rejectedRefreshKey(id));
      const organizations = await this.organizations();
      if (organizations.delete(id))
        await this.kv.set(ORGANIZATIONS_KEY, Object.fromEntries(organizations));
      const names = planNamesSchema.parse(
        (await this.kv.get(PLAN_NAMES_KEY)) ?? {},
      );
      if (Object.hasOwn(names, id)) {
        delete names[id];
        await this.kv.set(PLAN_NAMES_KEY, names);
      }
      for (const key of await this.kv.list(`${PLAN_CHECKS_PREFIX}${id}:`))
        await this.kv.delete(key);
      return true;
    });
  }

  async organizations(signal?: AbortSignal): Promise<Map<string, string>> {
    signal?.throwIfAborted();
    const value = await this.kv.get(ORGANIZATIONS_KEY);
    signal?.throwIfAborted();
    return new Map(
      Object.entries(
        value === undefined ? {} : organizationsSchema.parse(value),
      ),
    );
  }

  async setOrganization(
    id: string,
    organizationUuid: string,
    signal?: AbortSignal,
  ): Promise<void> {
    return this.serialized(async () => {
      const organizations = await this.organizations();
      if (
        (await this.get(id)) === null ||
        signal?.aborted ||
        organizations.get(id) === organizationUuid
      )
        return;
      organizations.set(id, organizationUuid);
      await this.kv.set(ORGANIZATIONS_KEY, Object.fromEntries(organizations));
    });
  }

  async setEnabled(id: string, enabled: boolean): Promise<Account | null> {
    return this.update(id, (account) => ({ ...account, enabled }));
  }

  async disableWhere(
    select: (
      accounts: readonly Account[],
      organizations: ReadonlyMap<string, string>,
    ) => readonly string[] | null,
  ): Promise<Account[] | null> {
    return this.serialized(async () => {
      const current = await this.list();
      const ids = select(current, await this.organizations());
      if (ids === null) return null;
      const targets = new Set(ids);
      const disabled: Account[] = [];
      const accounts = current.map((account) => {
        if (!targets.has(account.id) || !account.enabled) return account;
        const updated = { ...account, enabled: false };
        disabled.push(updated);
        return updated;
      });
      if (disabled.length > 0) await this.writeAccounts(accounts);
      return disabled;
    });
  }

  async setPriority(id: string, priority: number): Promise<Account | null> {
    return this.update(id, (account) => ({ ...account, priority }));
  }

  async rename(id: string, label: string): Promise<Account | null> {
    return this.update(id, (account) => ({ ...account, label }));
  }

  async setSubscriptionType(
    id: string,
    subscriptionType: string,
    signal?: AbortSignal,
    expectedGeneration?: string,
  ): Promise<Account | null> {
    return this.update(
      id,
      (account) => ({ ...account, subscriptionType }),
      signal,
      expectedGeneration,
    );
  }

  async planDisplayNames(
    signal?: AbortSignal,
  ): Promise<Record<string, string>> {
    return Object.fromEntries(
      Object.entries(await this.planChecks(2, signal)).flatMap(([id, entry]) =>
        entry.name === null ? [] : [[id, entry.name]],
      ),
    );
  }

  private async planChecks(
    retries = 2,
    signal?: AbortSignal,
  ): Promise<Record<string, PlanCheck>> {
    signal?.throwIfAborted();
    const legacy = planNamesSchema.parse(
      (await this.kv.get(PLAN_NAMES_KEY)) ?? {},
    );
    signal?.throwIfAborted();
    const checks: Record<string, PlanCheck> = Object.fromEntries(
      Object.entries(legacy).map(([id, name]) => [id, { name, checkedAt: 0 }]),
    );
    const latest = new Map<string, { key: string; checkedAt: number }>();
    for (const key of await this.kv.list(PLAN_CHECKS_PREFIX)) {
      signal?.throwIfAborted();
      const [id, checkedAt] = planCheckKeySchema.parse(
        key.slice(PLAN_CHECKS_PREFIX.length).split(":"),
      );
      if (checkedAt > (latest.get(id)?.checkedAt ?? -1))
        latest.set(id, { key, checkedAt });
    }
    signal?.throwIfAborted();
    let missing = false;
    for (const [id, { key, checkedAt }] of latest) {
      signal?.throwIfAborted();
      const value = await this.kv.get(key);
      signal?.throwIfAborted();
      if (value === undefined) {
        delete checks[id];
        missing = true;
        continue;
      }
      const check = planCheckSchema.parse(value);
      if (check.checkedAt !== checkedAt)
        throw new Error("Invalid plan check timestamp.");
      checks[id] = check;
      planClock.set(id, Math.max(planClock.get(id) ?? -1, checkedAt));
    }
    if (missing && retries > 0) return this.planChecks(retries - 1, signal);
    return checks;
  }

  nextProfileCheck(id: string, now: number): number {
    const checkedAt = Math.max(now, (planClock.get(id) ?? -1) + 1);
    planClock.set(id, checkedAt);
    return checkedAt;
  }

  async displayPlanNames(
    ids: ReadonlySet<string>,
    signal?: AbortSignal,
  ): Promise<Record<string, string>> {
    signal?.throwIfAborted();
    const fetched = new Map(this.fetchedPlanNames);
    const checks = await this.planChecks(2, signal);
    const names = Object.fromEntries(
      Object.entries(checks).flatMap(([id, entry]) =>
        entry.name === null ? [] : [[id, entry.name]],
      ),
    );
    for (const [id, entry] of this.fetchedPlanNames) fetched.set(id, entry);
    for (const [id, entry] of fetched) {
      if (!ids.has(id)) this.fetchedPlanNames.delete(id);
      else if (entry.checkedAt <= (checks[id]?.checkedAt ?? -1)) continue;
      else if (entry.name === null) delete names[id];
      else names[id] = entry.name;
    }
    return names;
  }

  trackProfileWrite(
    id: string,
    name: string | null,
    write: Promise<void>,
    checkedAt: number,
  ): void {
    const entry = { name, checkedAt };
    if (checkedAt > (this.fetchedPlanNames.get(id)?.checkedAt ?? -1))
      this.fetchedPlanNames.set(id, entry);
    const pending = write
      .then(
        () => {
          if (this.fetchedPlanNames.get(id) === entry)
            this.fetchedPlanNames.delete(id);
        },
        () => this.onProfileWriteError(id),
      )
      .finally(() => this.profileWrites.delete(pending));
    this.profileWrites.set(pending, id);
  }

  profileRefreshFailed(id: string): void {
    this.onProfileWriteError(id);
  }

  async setPlanDisplayName(
    id: string,
    name: string | null,
    signal?: AbortSignal,
    checkedAt = this.nextProfileCheck(id, Date.now()),
  ): Promise<void> {
    planClock.set(id, Math.max(planClock.get(id) ?? -1, checkedAt));
    await this.serialized(async () => {
      if ((await this.get(id)) === null) return;
      signal?.throwIfAborted();
      const stored = (await this.planChecks())[id];
      signal?.throwIfAborted();
      if (stored !== undefined && stored.checkedAt >= checkedAt) return;
      this.activePlanWrites.add(id);
      const prune = async (minimum: number) => {
        const keys = (await this.kv.list(`${PLAN_CHECKS_PREFIX}${id}:`)).map(
          (key) => {
            const [, stamp] = planCheckKeySchema.parse(
              key.slice(PLAN_CHECKS_PREFIX.length).split(":"),
            );
            return { key, stamp };
          },
        );
        signal?.throwIfAborted();
        const newest = Math.max(minimum, ...keys.map(({ stamp }) => stamp));
        for (const { key, stamp } of keys) {
          signal?.throwIfAborted();
          if (stamp < newest) {
            await this.kv.delete(key);
            signal?.throwIfAborted();
          }
        }
      };
      try {
        await prune(stored?.checkedAt ?? 0);
        signal?.throwIfAborted();
        await this.kv.set(
          `${PLAN_CHECKS_PREFIX}${id}:${checkedAt}`,
          planCheckSchema.parse({ name, checkedAt }),
        );
        signal?.throwIfAborted();
        await prune(checkedAt);
      } finally {
        this.activePlanWrites.delete(id);
      }
    });
  }

  async withExistingAccount(
    id: string,
    action: () => void,
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (signal?.aborted) return false;
    if (
      (await this.get(id, signal)) === null ||
      this.removedAccounts.has(id) ||
      signal?.aborted
    )
      return false;
    action();
    return true;
  }

  async setPlan(
    id: string,
    plan: { subscriptionType: string | null; rateLimitTier: string | null },
    signal?: AbortSignal,
  ): Promise<Account | null> {
    return this.update(id, (account) => ({ ...account, ...plan }), signal);
  }

  async reorder(provider: PoolProvider, accountIds: string[]): Promise<void> {
    return this.serialized(async () => {
      const accounts = await this.list();
      const current = accounts.filter(
        (account) => account.provider === provider,
      );
      const positions = new Map(accountIds.map((id, index) => [id, index]));
      if (
        positions.size !== accountIds.length ||
        current.length !== positions.size ||
        current.some((account) => !positions.has(account.id))
      ) {
        throw new Error(
          "Include every account for this provider exactly once. Refresh the account list and try again.",
        );
      }
      await this.writeAccounts(
        accounts.map((account) => {
          const position = positions.get(account.id);
          return position === undefined
            ? account
            : { ...account, priority: position + 1 };
        }),
      );
    });
  }

  async recordUsed(
    id: string,
    lastUsedAt: number,
    lastUsedHostId: string,
  ): Promise<boolean> {
    return this.serialized(async () => {
      const accounts = await this.list();
      const index = accounts.findIndex((account) => account.id === id);
      const current = accounts[index];
      if (index < 0 || current === undefined) return false;
      if (
        current.lastUsedAt !== null &&
        current.lastUsedHostId === lastUsedHostId &&
        lastUsedAt - current.lastUsedAt < ACCOUNT_LAST_USED_PERSIST_MS
      ) {
        return false;
      }
      accounts[index] = accountSchema.parse({
        ...current,
        lastUsedAt,
        lastUsedHostId,
      });
      await this.writeAccounts(accounts);
      return true;
    });
  }

  async applyLogin(
    id: string,
    identity: Pick<
      Account,
      "email" | "accountUuid" | "subscriptionType" | "rateLimitTier"
    >,
  ): Promise<Account | null> {
    return this.update(id, (account) => ({
      ...account,
      email: identity.email ?? account.email,
      accountUuid: identity.accountUuid ?? account.accountUuid,
      subscriptionType: identity.subscriptionType ?? account.subscriptionType,
      rateLimitTier: identity.rateLimitTier ?? account.rateLimitTier,
    }));
  }

  async setAccountUuid(
    id: string,
    accountUuid: string,
    signal?: AbortSignal,
  ): Promise<Account | null> {
    return this.update(id, (account) => ({ ...account, accountUuid }), signal);
  }

  async setGeminiProject(
    id: string,
    geminiProject: string | undefined,
    signal?: AbortSignal,
    expectedGeneration?: string,
  ): Promise<Account | null> {
    return this.update(
      id,
      (account) =>
        account.geminiProject === geminiProject
          ? account
          : { ...account, geminiProject },
      signal,
      expectedGeneration,
    );
  }

  async setGeminiEndpoint(
    id: string,
    geminiEndpoint: "prod" | "daily",
    signal?: AbortSignal,
    expectedGeneration?: string,
  ): Promise<Account | null> {
    return this.update(
      id,
      (account) =>
        account.geminiEndpoint === geminiEndpoint
          ? account
          : { ...account, geminiEndpoint },
      signal,
      expectedGeneration,
    );
  }

  async replaceCredentials(
    id: string,
    identity: Partial<
      Pick<
        Account,
        | "label"
        | "email"
        | "accountUuid"
        | "codexAccountId"
        | "subscriptionType"
        | "rateLimitTier"
      >
    >,
    secret: AccountSecret,
  ): Promise<Account | null> {
    return this.serialized(async () => {
      const accounts = await this.list();
      const index = accounts.findIndex((account) => account.id === id);
      const current = accounts[index];
      if (index < 0 || current === undefined) return null;
      const updated = accountSchema.parse({ ...current, ...identity });
      await this.writeSecret(id, secret);
      accounts[index] = updated;
      await this.writeAccounts(accounts);
      return updated;
    });
  }

  private async update(
    id: string,
    change: (account: Account) => Account,
    signal?: AbortSignal,
    expectedGeneration?: string,
  ): Promise<Account | null> {
    return this.serialized(async () => {
      const accounts = await this.list();
      const index = accounts.findIndex((account) => account.id === id);
      const current = accounts[index];
      if (index < 0 || current === undefined) return null;
      if (signal?.aborted) return null;
      if (
        expectedGeneration !== undefined &&
        current.generation !== expectedGeneration
      )
        return null;
      const updated = accountSchema.parse(change(current));
      accounts[index] = updated;
      await this.writeAccounts(accounts);
      return updated;
    });
  }

  async readSecret(id: string, signal?: AbortSignal): Promise<AccountSecret> {
    signal?.throwIfAborted();
    const parsed = JSON.parse(
      await fs.readFile(this.accountSecretPath(id), "utf8"),
    );
    signal?.throwIfAborted();
    return accountSecretSchema.parse(parsed);
  }

  async writeSecret(
    id: string,
    secret: AccountSecret,
    signal?: AbortSignal,
  ): Promise<void> {
    const write = (async () => {
      signal?.throwIfAborted();
      await this.initialize(signal);
      signal?.throwIfAborted();
      const value = `${JSON.stringify(accountSecretSchema.parse(secret))}\n`;
      const destination = this.accountSecretPath(id);
      const temporary = `${destination}.${randomUUID()}.tmp`;
      try {
        await fs.writeFile(temporary, value, { encoding: "utf8", mode: 0o600 });
        signal?.throwIfAborted();
        await fs.rename(temporary, destination);
        signal?.throwIfAborted();
        await fs.chmod(destination, 0o600);
      } catch (error) {
        await fs.rm(temporary, { force: true });
        throw error;
      }
    })();
    const pending = write.then(
      () => {},
      () => {},
    );
    this.credentialWrites.set(pending, id);
    try {
      await write;
    } finally {
      this.credentialWrites.delete(pending);
    }
  }

  async rejectedRefresh(
    id: string,
    refreshToken: string,
  ): Promise<RefreshRejection | null> {
    const value = await this.kv.get(this.rejectedRefreshKey(id));
    if (value === undefined) return null;
    const rejected = rejectedRefreshSchema.parse(value);
    return {
      message: rejected.message,
      sameToken: rejected.fingerprint === refreshTokenFingerprint(refreshToken),
    };
  }

  async recordRejectedRefresh(
    id: string,
    refreshToken: string,
    message: string,
  ): Promise<void> {
    await this.serialized(async () => {
      if (!(await this.list()).some((account) => account.id === id)) return;
      await this.kv.set(this.rejectedRefreshKey(id), {
        fingerprint: refreshTokenFingerprint(refreshToken),
        message,
      });
    });
  }

  async clearRejectedRefresh(id: string): Promise<void> {
    await this.kv.delete(this.rejectedRefreshKey(id));
  }

  private rejectedRefreshKey(id: string): string {
    return `${REJECTED_REFRESH_PREFIX}${z.string().uuid().parse(id)}`;
  }

  private accountSecretPath(id: string): string {
    z.string().uuid().parse(id);
    return path.join(this.secretsDir, `account-${id}.json`);
  }

  pendingPlanWrites(): string[] {
    return [
      ...new Set([
        ...this.activePlanWrites,
        ...this.profileWrites.values(),
        ...this.credentialWrites.values(),
      ]),
    ];
  }

  async drainMutations(): Promise<void> {
    await Promise.all([
      this.mutationLock,
      ...this.profileWrites.keys(),
      ...this.credentialWrites.keys(),
    ]);
  }

  private async serialized<T>(action: () => Promise<T>): Promise<T> {
    const previous = this.mutationLock ?? Promise.resolve();
    let release = () => {};
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => current);
    this.mutationLock = tail;
    await previous;
    try {
      return await action();
    } finally {
      release();
      if (this.mutationLock === tail) this.mutationLock = null;
    }
  }
}

export class HubTokenStore {
  private readonly hostLocks = new Map<string, Promise<void>>();
  private readonly tokens = new Map<string, StoredHubToken>();
  private readonly persistedLastUsedAt = new Map<string, number | null>();
  private initialization: Promise<void> | null = null;

  constructor(
    private readonly secretsDir: string,
    private readonly now: () => number = Date.now,
  ) {}

  async initialize(): Promise<void> {
    this.initialization ??= this.load();
    await this.initialization;
  }

  private async load(): Promise<void> {
    await fs.mkdir(this.secretsDir, { recursive: true, mode: 0o700 });
    await fs.chmod(this.secretsDir, 0o700);
    const names = await fs.readdir(this.secretsDir);
    for (const name of names) {
      if (!name.startsWith(HUB_TOKEN_PREFIX) || !name.endsWith(".json"))
        continue;
      const token = storedHubTokenSchema.parse(
        JSON.parse(await fs.readFile(path.join(this.secretsDir, name), "utf8")),
      );
      this.tokens.set(token.hostId, token);
      this.persistedLastUsedAt.set(token.hostId, token.lastUsedAt);
    }
  }

  async forHost(hostId: string): Promise<string> {
    await this.initialize();
    return this.serialized(hostId, async () => {
      const existing = this.read(hostId);
      if (existing !== null) return existing.value;
      const created = this.create(hostId);
      await this.write(hostId, created);
      return created.value;
    });
  }

  async rotate(hostId: string): Promise<HubTokenSummary> {
    await this.initialize();
    return this.serialized(hostId, async () => {
      const current = this.read(hostId);
      const now = this.now();
      const next = this.create(hostId);
      if (current !== null) {
        next.previous = [
          { value: current.value, expiresAt: now + HUB_TOKEN_GRACE_MS },
          ...current.previous.filter((token) => token.expiresAt > now),
        ];
      }
      await this.write(hostId, next);
      return this.summary(next);
    });
  }

  async isGenerationLive(hostId: string, digest: string): Promise<boolean> {
    await this.initialize();
    const record = this.read(hostId);
    return record !== null && generationMatches(record, digest);
  }

  async authenticateGeneration(
    hostId: string,
    digest: string,
  ): Promise<boolean> {
    await this.initialize();
    const record = this.read(hostId);
    if (record === null || !generationMatches(record, digest)) return false;
    return (await this.authenticate(record.value)) === hostId;
  }

  async authenticate(presented: string | null): Promise<string | null> {
    if (presented === null) return null;
    await this.initialize();
    const now = this.now();
    let matchedHostId: string | null = null;
    for (const token of this.readAll()) {
      if (matchesStoredToken(token, presented, now))
        matchedHostId = token.hostId;
    }
    if (matchedHostId === null) return null;
    return this.serialized(matchedHostId, async () => {
      const matched = this.read(matchedHostId);
      if (
        matched === null ||
        !matchesStoredToken(matched, presented, this.now())
      )
        return null;
      const usedAt = this.now();
      const next = storedHubTokenSchema.parse({
        ...matched,
        lastUsedAt: usedAt,
        previous: matched.previous.filter((token) => token.expiresAt > usedAt),
      });
      const persistedAt = this.persistedLastUsedAt.get(matched.hostId) ?? null;
      if (
        persistedAt === null ||
        usedAt - persistedAt >= HUB_TOKEN_LAST_USED_PERSIST_MS
      ) {
        await this.write(matched.hostId, next);
      } else {
        this.tokens.set(matched.hostId, next);
      }
      return matched.hostId;
    });
  }

  async list(): Promise<HubTokenSummary[]> {
    await this.initialize();
    return this.readAll()
      .map((token) => this.summary(token))
      .sort((left, right) => left.hostId.localeCompare(right.hostId));
  }

  async prune(hostIds: readonly string[]): Promise<void> {
    const enrolled = new Set(hostIds);
    await this.pruneWhere(
      (principal) => !isPluginPrincipal(principal) && !enrolled.has(principal),
    );
  }

  async prunePlugins(pluginIds: readonly string[]): Promise<void> {
    const installed = new Set(pluginIds);
    await this.pruneWhere((principal) => {
      const pluginId = pluginIdOf(principal);
      return pluginId !== null && !installed.has(pluginId);
    });
  }

  private async pruneWhere(
    stale: (principal: string) => boolean,
  ): Promise<void> {
    await this.initialize();
    const pruned = [...this.tokens.keys()].filter(stale);
    await Promise.all(
      pruned.map((hostId) =>
        this.serialized(hostId, async () => {
          await fs.rm(this.tokenPath(hostId), { force: true });
          this.tokens.delete(hostId);
          this.persistedLastUsedAt.delete(hostId);
        }),
      ),
    );
  }

  private create(hostId: string): StoredHubToken {
    return storedHubTokenSchema.parse({
      hostId,
      value: randomBytes(32).toString("base64url"),
      mintedAt: this.now(),
      lastUsedAt: null,
      previous: [],
    });
  }

  private summary(token: StoredHubToken): HubTokenSummary {
    return hubTokenSummarySchema.parse({
      hostId: token.hostId,
      hostName: null,
      mintedAt: token.mintedAt,
      lastUsedAt: token.lastUsedAt,
    });
  }

  private read(hostId: string): StoredHubToken | null {
    const token = this.tokens.get(hostId);
    if (token === undefined) return null;
    const previous = token.previous.filter(
      (candidate) => candidate.expiresAt > this.now(),
    );
    if (previous.length === token.previous.length) return token;
    const pruned = storedHubTokenSchema.parse({ ...token, previous });
    this.tokens.set(hostId, pruned);
    return pruned;
  }

  private readAll(): StoredHubToken[] {
    return [...this.tokens.keys()].flatMap((hostId) => {
      const token = this.read(hostId);
      return token === null ? [] : [token];
    });
  }

  private async write(hostId: string, token: StoredHubToken): Promise<void> {
    await this.initialize();
    const destination = this.tokenPath(hostId);
    const temporary = `${destination}.${randomUUID()}.tmp`;
    await this.writeFile(temporary, token);
    await fs.rename(temporary, destination);
    await fs.chmod(destination, 0o600);
    this.tokens.set(hostId, token);
    this.persistedLastUsedAt.set(hostId, token.lastUsedAt);
  }

  private async writeFile(file: string, token: StoredHubToken): Promise<void> {
    await fs.writeFile(
      file,
      `${JSON.stringify(storedHubTokenSchema.parse(token))}\n`,
      {
        encoding: "utf8",
        mode: 0o600,
      },
    );
  }

  private tokenPath(hostId: string): string {
    const safeHostId = z
      .string()
      .regex(/^[A-Za-z0-9_-]+$/u)
      .parse(hostId);
    return path.join(this.secretsDir, `${HUB_TOKEN_PREFIX}${safeHostId}.json`);
  }

  private async serialized<T>(
    hostId: string,
    action: () => Promise<T>,
  ): Promise<T> {
    const previous = this.hostLocks.get(hostId) ?? Promise.resolve();
    let release = () => {};
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => current);
    this.hostLocks.set(hostId, tail);
    await previous;
    try {
      return await action();
    } finally {
      release();
      if (this.hostLocks.get(hostId) === tail) this.hostLocks.delete(hostId);
    }
  }
}

function generationMatches(token: StoredHubToken, digest: string): boolean {
  return [
    token.value,
    ...token.previous.map((previous) => previous.value),
  ].some((value) =>
    safeTokenEqual(createHash("sha256").update(value).digest("hex"), digest),
  );
}

function matchesStoredToken(
  token: StoredHubToken,
  presented: string,
  now: number,
): boolean {
  const currentMatches = safeTokenEqual(presented, token.value);
  let previousMatches = false;
  for (const previous of token.previous) {
    const equal = safeTokenEqual(presented, previous.value);
    if (previous.expiresAt > now && equal) previousMatches = true;
  }
  return currentMatches || previousMatches;
}

const ACTOR_ROUTED_WRITE_INTERVAL_MS = 60_000;

const actorRoutedSchema = z
  .object({
    threadId: z.string(),
    actorId: z.string(),
    hostId: z.string(),
    provider: providerSchema,
    routedAt: z.number(),
  })
  .strict();

export class RoutingStore {
  private readonly actorRoutedAt = new Map<string, number>();
  constructor(
    private readonly kv: PluginKvStorage,
    private readonly now: () => number = Date.now,
  ) {}

  async isBypassed(threadId: string): Promise<boolean> {
    return (await this.kv.get(this.bypassKey(threadId))) === true;
  }

  async selectedAccount(
    threadId: string,
    provider: PoolProvider,
  ): Promise<string | null> {
    const value = await this.kv.get(
      `selection:${provider}:${z.string().min(1).parse(threadId)}`,
    );
    return value === undefined || value === null
      ? null
      : z.string().uuid().parse(value);
  }

  async selectAccount(
    threadId: string,
    provider: PoolProvider,
    accountId: string | null,
  ): Promise<void> {
    const key = `selection:${provider}:${z.string().min(1).parse(threadId)}`;
    if (accountId === null) await this.kv.delete(key);
    else await this.kv.set(key, z.string().uuid().parse(accountId));
  }

  async recordActorRouted(entry: {
    threadId: string;
    actorId: string;
    hostId: string;
    provider: PoolProvider;
  }): Promise<void> {
    const key = this.actorRoutedKey(entry);
    const now = this.now();
    const last = this.actorRoutedAt.get(key);
    if (last !== undefined && now - last < ACTOR_ROUTED_WRITE_INTERVAL_MS)
      return;
    this.actorRoutedAt.set(key, now);
    await this.kv.set(key, { ...entry, routedAt: now });
  }

  async actorLastRoutedAt(entry: {
    threadId: string;
    actorId: string;
    provider: PoolProvider;
  }): Promise<number | null> {
    const value = actorRoutedSchema.safeParse(
      await this.kv.get(this.actorRoutedKey(entry)),
    );
    return value.success ? value.data.routedAt : null;
  }

  async removeActorRouted(filter: {
    actorId: string;
    threadId?: string;
  }): Promise<void> {
    for (const key of await this.kv.list("actor-routed:")) {
      const value = actorRoutedSchema.safeParse(await this.kv.get(key));
      if (
        value.success &&
        value.data.actorId === filter.actorId &&
        (filter.threadId === undefined ||
          value.data.threadId === filter.threadId)
      ) {
        this.actorRoutedAt.delete(key);
        await this.kv.delete(key);
      }
    }
  }

  async removeThread(threadId: string): Promise<void> {
    for (const key of await this.kv.list(`actor-routed:${threadId}:`)) {
      this.actorRoutedAt.delete(key);
      await this.kv.delete(key);
    }
    await Promise.all([
      this.kv.delete(`selection:claude:${threadId}`),
      this.kv.delete(`selection:codex:${threadId}`),
      this.kv.delete(`selection:gemini:${threadId}`),
      this.kv.delete(`retry-route:${threadId}`),
      this.kv.delete(this.bypassKey(threadId)),
      this.kv.delete(this.routedKey(threadId)),
    ]);
  }

  async isProviderEnabled(provider: PoolProvider): Promise<boolean> {
    return (await this.kv.get(`routing.${provider}`)) !== false;
  }

  async setProviderEnabled(
    provider: PoolProvider,
    enabled: boolean,
  ): Promise<void> {
    await this.kv.set(`routing.${provider}`, enabled);
  }

  async setBypassed(threadId: string, bypassed: boolean): Promise<void> {
    if (bypassed) await this.kv.set(this.bypassKey(threadId), true);
    else await this.kv.delete(this.bypassKey(threadId));
  }

  async recordRouted(threadId: string, hostId: string): Promise<void> {
    await this.kv.set(this.routedKey(threadId), {
      hostId,
      routedAt: this.now(),
    });
  }

  async listRoutedSince(cutoff: number): Promise<RoutedThread[]> {
    const routed: RoutedThread[] = [];
    for (const key of await this.kv.list("routed:")) {
      const value = routedThreadSchema.parse(await this.kv.get(key));
      if (value.routedAt < cutoff) {
        await this.kv.delete(key);
        continue;
      }
      routed.push({ threadId: key.slice("routed:".length), ...value });
    }
    return routed;
  }

  private bypassKey(threadId: string): string {
    return `bypass:${z.string().min(1).parse(threadId)}`;
  }

  private actorRoutedKey(entry: {
    threadId: string;
    actorId: string;
    provider: PoolProvider;
  }): string {
    return `actor-routed:${entry.threadId}:${entry.actorId}:${entry.provider}`;
  }

  private routedKey(threadId: string): string {
    return `routed:${z.string().min(1).parse(threadId)}`;
  }
}

function safeTokenEqual(left: string, right: string): boolean {
  const leftBytes = Buffer.from(left);
  const rightBytes = Buffer.from(right);
  return (
    leftBytes.length === rightBytes.length &&
    timingSafeEqual(leftBytes, rightBytes)
  );
}

const quotaRowSchema = z.object({
  account_id: z.string().uuid(),
  representative_claim: z.string().nullable(),
  bucket_exhaustion_json: z.string(),
  family_weekly_json: z.string(),
  limit_windows_json: z.string(),
  extra_usage_json: z.string(),
  usage_restriction_json: z.string(),
  observed_at: z.number().int().nullable(),
  held_until: z.number().int().nullable(),
  error: z.string().nullable(),
  five_hour_utilization: z.number().nullable().optional(),
  five_hour_reset_at: z.number().int().nullable().optional(),
  seven_day_utilization: z.number().nullable().optional(),
  seven_day_reset_at: z.number().int().nullable().optional(),
});

const EMPTY_QUOTA = {
  usageRestriction: null,
  extraUsage: null,
  representativeClaim: null,
  familyWeekly: EMPTY_FAMILY_WEEKLY,
  limitWindows: [],
  observedAt: null,
  heldUntil: null,
  error: null,
};

export interface QuotaWriteGuard {
  id: string;
  generation: string;
  project?: string | null;
}

export async function writeQuotaIfCurrent(
  accounts: Pick<AccountStore, "get">,
  captured: QuotaWriteGuard,
  write: () => void,
): Promise<boolean> {
  const stored = await accounts.get(captured.id);
  if (stored === null || stored.generation !== captured.generation) return false;
  if (
    captured.project !== undefined &&
    (stored.geminiProject ?? null) !== captured.project
  )
    return false;
  write();
  return true;
}

export class QuotaStore {
  modelWeekly(accountId: string): ModelWeekly | undefined {
    const row = z
      .object({ windows_json: z.string() })
      .optional()
      .parse(
        this.db
          .prepare(
            "SELECT windows_json FROM pool_model_weekly WHERE account_id = ?",
          )
          .get(accountId),
      );
    return row === undefined
      ? undefined
      : modelWeeklySchema.parse(JSON.parse(row.windows_json));
  }

  putModelWeekly(accountId: string, windows: ModelWeekly): void {
    this.db
      .prepare(
        `INSERT INTO pool_model_weekly (account_id, windows_json) VALUES (?, ?)
      ON CONFLICT(account_id) DO UPDATE SET windows_json = excluded.windows_json`,
      )
      .run(accountId, JSON.stringify(modelWeeklySchema.parse(windows)));
  }

  constructor(private readonly db: Database.Database) {}

  commitReading(quota: AccountQuota, windows: ModelWeekly): void {
    const value = quotaSchema.parse(quota);
    const display = modelWeeklySchema.parse(windows);
    this.db.transaction(() => {
      this.putModelWeekly(value.accountId, display);
      this.put(value);
    })();
  }

  get(accountId: string): AccountQuota {
    const row = quotaRowSchema
      .optional()
      .parse(
        this.db
          .prepare("SELECT * FROM account_quota WHERE account_id = ?")
          .get(accountId),
      );
    if (row === undefined) {
      return quotaSchema.parse({ accountId, ...EMPTY_QUOTA });
    }
    return quotaSchema.parse({
      accountId: row.account_id,
      representativeClaim: row.representative_claim,
      familyWeekly: JSON.parse(row.family_weekly_json),
      limitWindows: JSON.parse(row.limit_windows_json),
      extraUsage: JSON.parse(row.extra_usage_json),
      usageRestriction: JSON.parse(row.usage_restriction_json),
      fiveHourUtilization: row.five_hour_utilization,
      fiveHourResetAt: row.five_hour_reset_at,
      sevenDayUtilization: row.seven_day_utilization,
      sevenDayResetAt: row.seven_day_reset_at,
      observedAt: row.observed_at,
      heldUntil: row.held_until,
      error: row.error,
    });
  }

  put(quota: AccountQuota): void {
    const value = quotaSchema.parse(quota);
    this.db
      .prepare(
        `INSERT INTO account_quota (
          account_id, representative_claim, bucket_exhaustion_json,
          family_weekly_json, limit_windows_json, extra_usage_json, usage_restriction_json, observed_at, held_until, error
        ) VALUES (?, ?, '{}', ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(account_id) DO UPDATE SET
          representative_claim = excluded.representative_claim,
          family_weekly_json = excluded.family_weekly_json,
          limit_windows_json = excluded.limit_windows_json,
          extra_usage_json = excluded.extra_usage_json,
          usage_restriction_json = excluded.usage_restriction_json,
          observed_at = excluded.observed_at,
          held_until = excluded.held_until,
          error = excluded.error`,
      )
      .run(
        value.accountId,
        value.representativeClaim,
        JSON.stringify(value.familyWeekly),
        JSON.stringify(value.limitWindows),
        JSON.stringify(value.extraUsage),
        JSON.stringify(value.usageRestriction),
        value.observedAt,
        value.heldUntil,
        value.error,
      );
  }

  private readonly removalListeners: Array<(accountId: string) => void> =
    [];

  onRemove(listener: (accountId: string) => void): void {
    this.removalListeners.push(listener);
  }

  remove(accountId: string): void {
    this.db
      .prepare("DELETE FROM pool_model_weekly WHERE account_id = ?")
      .run(accountId);
    this.db
      .prepare("DELETE FROM account_quota WHERE account_id = ?")
      .run(accountId);
    for (const listener of this.removalListeners) listener(accountId);
  }
}

const affinityRowSchema = z.object({
  affinity_key: z.string(),
  account_id: z.string().uuid(),
  last_used_at: z.number().int(),
});

const activeAccountRowSchema = z.object({
  provider: providerSchema,
  account_id: z.string().uuid(),
});

export interface AccountBinding {
  accountId: string;
  lastUsedAt: number;
}

export class PoolAffinityStore {
  constructor(private readonly db: Database.Database) {}

  loadBindings(since: number, limit: number): Map<string, AccountBinding> {
    this.db
      .prepare("DELETE FROM pool_affinity WHERE last_used_at <= ?")
      .run(since);
    this.db
      .prepare(
        `DELETE FROM pool_affinity WHERE affinity_key NOT IN (
        SELECT affinity_key FROM pool_affinity ORDER BY last_used_at DESC, rowid DESC LIMIT ?
      )`,
      )
      .run(limit);
    return new Map(
      z
        .array(affinityRowSchema)
        .parse(
          this.db
            .prepare("SELECT * FROM pool_affinity ORDER BY last_used_at, rowid")
            .all(),
        )
        .map((row) => [
          row.affinity_key,
          { accountId: row.account_id, lastUsedAt: row.last_used_at },
        ]),
    );
  }

  loadActiveAccounts(): Map<PoolProvider, { accountId: string }> {
    return new Map(
      z
        .array(activeAccountRowSchema)
        .parse([
          ...this.db.prepare("SELECT * FROM pool_active_account").all(),
          ...this.db.prepare("SELECT * FROM pool_gemini_active_account").all(),
        ])
        .map((row) => [row.provider, { accountId: row.account_id }]),
    );
  }

  putBinding(key: string, binding: AccountBinding): void {
    this.db
      .prepare(
        `INSERT INTO pool_affinity (affinity_key, account_id, last_used_at) VALUES (?, ?, ?)
       ON CONFLICT(affinity_key) DO UPDATE SET account_id = excluded.account_id, last_used_at = excluded.last_used_at`,
      )
      .run(key, binding.accountId, binding.lastUsedAt);
  }

  removeBinding(key: string): void {
    this.db
      .prepare("DELETE FROM pool_affinity WHERE affinity_key = ?")
      .run(key);
  }

  putActiveAccount(provider: PoolProvider, accountId: string): void {
    const table =
      provider === "gemini" ? "pool_gemini_active_account" : "pool_active_account";
    this.db
      .prepare(
        `INSERT INTO ${table} (provider, account_id) VALUES (?, ?)
       ON CONFLICT(provider) DO UPDATE SET account_id = excluded.account_id`,
      )
      .run(provider, accountId);
  }

  loadAutomaticChoices(): Map<string, LastAutomaticChoice> {
    const rows = z
      .array(
        z.object({
          provider: providerSchema,
          account_id: z.string().uuid(),
          chosen_at: z.number().int().nonnegative(),
          reason: z.string().min(1),
          family: z.enum(["fable", "sonnet", "opus", "haiku", "other"]),
          balance_json: z.string(),
        }),
      )
      .parse([
        ...this.db.prepare("SELECT * FROM pool_automatic_choice").all(),
        ...this.db.prepare("SELECT * FROM pool_gemini_automatic_choice").all(),
      ]);
    return new Map(
      rows.map((row) => [
        `${row.provider}:${row.account_id}`,
        {
          chosenAt: row.chosen_at,
          reason: row.reason,
          family: row.family,
          balance: accountBalanceSchema.parse(JSON.parse(row.balance_json)),
        },
      ]),
    );
  }

  putAutomaticChoice(
    provider: PoolProvider,
    accountId: string,
    choice: LastAutomaticChoice,
  ): void {
    const table =
      provider === "gemini"
        ? "pool_gemini_automatic_choice"
        : "pool_automatic_choice";
    this.db
      .prepare(
        `INSERT INTO ${table}
          (provider, account_id, chosen_at, reason, family, balance_json)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(provider, account_id) DO UPDATE SET
          chosen_at = excluded.chosen_at,
          reason = excluded.reason,
          family = excluded.family,
          balance_json = excluded.balance_json`,
      )
      .run(
        provider,
        accountId,
        choice.chosenAt,
        choice.reason,
        choice.family,
        JSON.stringify(choice.balance),
      );
  }
}

export const QUOTA_MIGRATIONS = [
  `CREATE TABLE account_quota (
    account_id TEXT PRIMARY KEY,
    five_hour_utilization REAL,
    five_hour_reset_at INTEGER,
    five_hour_status TEXT,
    seven_day_utilization REAL,
    seven_day_reset_at INTEGER,
    seven_day_status TEXT,
    representative_claim TEXT,
    bucket_exhaustion_json TEXT NOT NULL DEFAULT '{}',
    observed_at INTEGER,
    held_until INTEGER,
    error TEXT
  )`,
  `ALTER TABLE account_quota ADD COLUMN family_weekly_json TEXT NOT NULL DEFAULT '{"fable":null,"sonnet":null,"opus":null,"haiku":null,"other":null}'`,
  `ALTER TABLE account_quota ADD COLUMN limit_windows_json TEXT NOT NULL DEFAULT '[]'`,
  `CREATE TABLE pool_affinity (
    affinity_key TEXT PRIMARY KEY,
    account_id TEXT NOT NULL,
    last_used_at INTEGER NOT NULL
  );
  CREATE TABLE pool_active_account (
    provider TEXT PRIMARY KEY,
    account_id TEXT NOT NULL
  )`,
  `ALTER TABLE account_quota ADD COLUMN extra_usage_json TEXT NOT NULL DEFAULT 'null'`,
  `ALTER TABLE account_quota ADD COLUMN usage_restriction_json TEXT NOT NULL DEFAULT 'null'`,
  `CREATE TABLE pool_automatic_choice (
    provider TEXT NOT NULL,
    account_id TEXT NOT NULL,
    chosen_at INTEGER NOT NULL,
    reason TEXT NOT NULL,
    family TEXT NOT NULL,
    balance_json TEXT NOT NULL,
    PRIMARY KEY(provider, account_id)
  )`,
  `CREATE TABLE pool_model_weekly (
    account_id TEXT PRIMARY KEY,
    windows_json TEXT NOT NULL
  )`,
  `UPDATE account_quota SET limit_windows_json = (
    SELECT json_group_array(json(entry)) FROM (
      SELECT json_object(
        'slot', 'primary', 'windowMinutes', 300,
        'utilization', five_hour_utilization, 'resetAt', five_hour_reset_at,
        'status', five_hour_status, 'observedAt', coalesce(observed_at, 0),
        'source', 'header'
      ) AS entry
      WHERE five_hour_utilization IS NOT NULL
        OR five_hour_reset_at IS NOT NULL
        OR five_hour_status IS NOT NULL
      UNION ALL
      SELECT json_object(
        'slot', 'secondary', 'windowMinutes', 10080,
        'utilization', seven_day_utilization, 'resetAt', seven_day_reset_at,
        'status', seven_day_status, 'observedAt', coalesce(observed_at, 0),
        'source', 'header'
      )
      WHERE seven_day_utilization IS NOT NULL
        OR seven_day_reset_at IS NOT NULL
        OR seven_day_status IS NOT NULL
    )
  )
  WHERE limit_windows_json = '[]';
  UPDATE account_quota SET
    five_hour_utilization = NULL, five_hour_reset_at = NULL,
    five_hour_status = NULL, seven_day_utilization = NULL,
    seven_day_reset_at = NULL, seven_day_status = NULL`,
  `CREATE TABLE pool_gemini_active_account (
    provider TEXT PRIMARY KEY,
    account_id TEXT NOT NULL
  );
  CREATE TABLE pool_gemini_automatic_choice (
    provider TEXT NOT NULL,
    account_id TEXT NOT NULL,
    chosen_at INTEGER NOT NULL,
    reason TEXT NOT NULL,
    family TEXT NOT NULL,
    balance_json TEXT NOT NULL,
    PRIMARY KEY(provider, account_id)
  )`,
];
