interface QuitPromptArgs {
  platform: NodeJS.Platform;
  count: number | null;
  nativeTerminals: number;
}

function describeRunning(args: QuitPromptArgs): string {
  const server =
    args.platform === "darwin"
      ? "this Mac's bb server"
      : "this computer's bb server";
  if (args.count === null) return `Agents may be working on ${server}`;
  const terminals = args.nativeTerminals;
  const agents = Math.max(0, args.count - terminals);
  const terminalText = `${terminals} attached native terminal${terminals === 1 ? "" : "s"}`;
  if (agents > 0 && terminals > 0)
    return `${agents} agent${agents === 1 ? "" : "s"} and ${terminalText} are active on ${server}`;
  if (terminals > 0)
    return `${terminalText} ${terminals === 1 ? "is" : "are"} active on ${server}`;
  return `${agents} agent${agents === 1 ? " is" : "s are"} working on ${server}`;
}

function describeEffect(args: QuitPromptArgs): string {
  if (args.platform === "win32") return "Quitting bb may stop them.";
  if (args.count !== null && args.count === args.nativeTerminals) {
    return args.count === 1
      ? "It keeps running while bb is closed. Open bb again within 6 hours, or it stops."
      : "They keep running while bb is closed. Open bb again within 6 hours, or they stop.";
  }
  return "Agents keep working while bb is closed, and bb reconnects to them when it opens. Open bb again within 30 minutes, or agents without an attached terminal stop. An agent that is still starting may stop.";
}

export function describeQuitPrompt(args: QuitPromptArgs): {
  message: string;
  detail: string;
} {
  return { message: describeRunning(args), detail: describeEffect(args) };
}
