import { cp, mkdir, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";

export async function checkPluginForkAndReleaseNodeModules({
  checkPlugin,
  keep,
  pluginDir,
  workDir,
}) {
  try {
    return await checkPlugin();
  } finally {
    if (!keep) {
      await rm(join(workDir, basename(pluginDir), "node_modules"), {
        recursive: true,
        force: true,
      });
    }
  }
}

export async function copyPluginForkEvidence({
  evidenceDir,
  pluginDir,
  result,
  workDir,
}) {
  const target = join(evidenceDir, basename(pluginDir));
  await mkdir(target, { recursive: true });
  for (const name of ["package.json", "package-lock.json"]) {
    await cp(
      join(workDir, basename(pluginDir), name),
      join(target, name),
    ).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
  }
  await writeFile(
    join(target, "result.json"),
    `${JSON.stringify(result, null, 2)}\n`,
  );
}
