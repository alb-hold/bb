import { execFileSync } from "node:child_process";

export class InvalidForkablePluginError extends Error {
  constructor(pluginDir) {
    super(`${pluginDir} is not listed in scripts/forkable-plugins.json`);
    this.name = "InvalidForkablePluginError";
  }
}

export function selectForkablePluginDirs(
  selectedPluginDirs,
  forkable,
  shardArg,
) {
  let shard;
  if (shardArg !== undefined) {
    const match = /^--shard=([1-9]\d*)\/([1-9]\d*)$/u.exec(shardArg);
    const index = Number(match?.[1]);
    const count = Number(match?.[2]);
    if (
      !Number.isSafeInteger(index) ||
      !Number.isSafeInteger(count) ||
      index > count
    ) {
      throw new Error(
        "--shard requires an index/count with 1 <= index <= count",
      );
    }
    shard = { index, count };
  }

  const invalidPlugin = selectedPluginDirs.find(
    (pluginDir) => !forkable.includes(pluginDir),
  );
  if (invalidPlugin !== undefined) {
    throw new InvalidForkablePluginError(invalidPlugin);
  }

  if (shard === undefined) return selectedPluginDirs;
  return selectedPluginDirs.filter(
    (_, position) => position % shard.count === shard.index - 1,
  );
}

export function affectedPluginForks(root, base, forkable) {
  if (!base) return forkable;
  try {
    if (!/^[a-f0-9]{40,64}$/u.test(base)) throw new Error("Invalid base SHA");
    const paths = execFileSync(
      "git",
      ["diff", "--name-only", "--no-renames", "-z", base, "HEAD", "--"],
      {
        cwd: root,
        encoding: "utf8",
        stdio: "pipe",
        timeout: 30_000,
        maxBuffer: 16 * 1024 * 1024,
      },
    )
      .split("\0")
      .filter(Boolean);
    const selected = new Set();
    for (const path of paths) {
      const plugin = forkable.find((dir) => path.startsWith(`${dir}/`));
      if (plugin) selected.add(plugin);
      else return forkable;
    }
    return forkable.filter((dir) => selected.has(dir));
  } catch {
    console.error(
      "Could not determine changed plugins; checking all forkable plugins.",
    );
    return forkable;
  }
}
