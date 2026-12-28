const TOOLS_ALLOWED_WITHOUT_ASKING = [
  "Agent",
  "Bash",
  "Edit",
  "Glob",
  "Grep",
  "Monitor",
  "NotebookEdit",
  "Read",
  "Skill",
  "WebFetch",
  "WebSearch",
  "Write",
  "mcp__bb-bridge",
];

export function claudeNativeLaunchArgs(settings: {
  fullAccessApprovalsEnabled: boolean;
}): string[] {
  if (!settings.fullAccessApprovalsEnabled) {
    return ["--dangerously-skip-permissions"];
  }
  return [
    "--allow-dangerously-skip-permissions",
    "--permission-mode",
    "acceptEdits",
    `--allowedTools=${TOOLS_ALLOWED_WITHOUT_ASKING.join(",")}`,
  ];
}
