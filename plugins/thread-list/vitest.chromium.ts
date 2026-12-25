import { existsSync, globSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { experimental_execHostFile } from "@get-bb/plugin-sdk/process";

const execFileAsync = experimental_execHostFile;

export function listChromiumCandidates(): string[] {
  const candidates = [
    process.env.BB_TEST_CHROMIUM,
    ...globSync(
      join(homedir(), ".cache/ms-playwright/chromium-*/chrome-linux*/chrome"),
    ),
    ...globSync(
      join(
        homedir(),
        ".cache/ms-playwright/chromium_headless_shell-*/chrome-*/headless_shell",
      ),
    ),
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ];
  return [
    ...new Set(
      candidates.filter(
        (candidate): candidate is string =>
          candidate !== undefined && existsSync(candidate),
      ),
    ),
  ];
}

export function findChromium(): string | null {
  return listChromiumCandidates()[0] ?? null;
}

const CHROMIUM_SOCKET = "org.chromium.Chromium.XXXXXX/SingletonSocket";
const MAX_SOCKET_PATH_BYTES = 103;

export async function makeChromiumTempDir(
  prefix: string,
): Promise<{ dir: string; env: NodeJS.ProcessEnv }> {
  const longestSocketPath = join(tmpdir(), `${prefix}XXXXXX`, CHROMIUM_SOCKET);
  const fits = Buffer.byteLength(longestSocketPath) <= MAX_SOCKET_PATH_BYTES;
  const root = fits || !existsSync("/tmp") ? tmpdir() : "/tmp";
  const dir = await mkdtemp(join(root, prefix));
  return { dir, env: { ...process.env, TMPDIR: dir } };
}

export async function warmUpChromium(
  chromiumPath: string,
  timeoutMs = 120_000,
): Promise<boolean> {
  const { dir, env } = await makeChromiumTempDir("bb-chromium-warmup-");
  try {
    const { stdout } = await execFileAsync(
      chromiumPath,
      [
        "--headless",
        `--user-data-dir=${join(dir, "profile")}`,
        "--no-sandbox",
        "--disable-gpu",
        "--disable-dev-shm-usage",
        "--disable-extensions",
        "--disable-background-networking",
        "--no-first-run",
        "--dump-dom",
        "about:blank",
      ],
      { timeout: timeoutMs, env },
    );
    return /<html[\s>]/i.test(stdout);
  } catch {
    return false;
  } finally {
    await rm(dir, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
  }
}

export async function resolveWorkingChromium(): Promise<string | null> {
  const candidates = listChromiumCandidates();
  for (const candidate of candidates) {
    if (await warmUpChromium(candidate, 15_000)) return candidate;
    console.warn(
      `[vitest.chromium] candidate failed --headless --dump-dom probe: ${candidate}`,
    );
  }
  return candidates[0] ?? null;
}
