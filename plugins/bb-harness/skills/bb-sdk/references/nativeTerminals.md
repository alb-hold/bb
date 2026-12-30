# bb SDK: nativeTerminals

9 methods of `nativeTerminals`: nativeTerminals.
Call one from a script with `await tools.bb({ method, args })`. Never pass `signal`.
Generated from the SDK's types by `scripts/generate-sdk-catalog.mjs`; do not edit.

## nativeTerminals.agentTools

`args`:

```ts
{
  authorization?: string;
  threadId: string;
}
```

Returns: `{ tools: { name: string; description: string; inputSchema: unknown; presentation?: { label: { pending: string; completed: string; }; icon: { glyph: string; }; title?: string | undefined; detail?: string | undefined; suppress?: boolean | undefined; tint?: { light: string; dark: string; } | undefined…`

## nativeTerminals.callAgentTool

`args`:

```ts
{
  arguments: { [key: string]: unknown };
  authorization?: string;
  callId: string;
  threadId: string;
  tool: string;
}
```

Returns: `{ contentItems: ({ type: "inputText"; text: string; } | { type: "inputImage"; imageUrl: string; })[]; success: boolean; }`

## nativeTerminals.get

`args`:

```ts
{
  threadId: string;
}
```

Returns: `{ threadId: string; providerId: string; displayName: string; model: string | null; nativeSessionId: string | null; canReturnToChat: boolean; terminal: { id: string; threadId: string | null; environmentId: string | null; hostId: string; title: string; initialCwd: string; cols: number; rows: number; …`

## nativeTerminals.launch

`args`:

```ts
{
  authorization?: string;
  imagesAsArgv?: boolean;
  reportsSessionStart?: boolean;
  threadId: string;
}
```

Returns: `{ threadId: string; providerId: string; cli: { executable: string; launchArgs: string[]; modelArgs: string[]; pastePlaceholders: string[]; sessionRoot: { env: string | null; home: string; }; session: { kind: "assigned"; startArgs: string[]; resumeArgs: string[]; transcript: string; } | { kind: "dis…`

## nativeTerminals.open

`args`:

```ts
{
  cols?: number;
  rows?: number;
  threadId: string;
}
```

Returns: `{ threadId: string; providerId: string; displayName: string; model: string | null; nativeSessionId: string | null; canReturnToChat: boolean; terminal: { id: string; threadId: string | null; environmentId: string | null; hostId: string; title: string; initialCwd: string; cols: number; rows: number; …`

## nativeTerminals.recordSession

`args`:

```ts
{
  authorization?: string;
  nativeSessionId: string;
  replacesNativeSessionId?: string;
  threadId: string;
}
```

Returns: `{ threadId: string; providerId: string; displayName: string; model: string | null; nativeSessionId: string | null; canReturnToChat: boolean; terminal: { id: string; threadId: string | null; environmentId: string | null; hostId: string; title: string; initialCwd: string; cols: number; rows: number; …`

## nativeTerminals.reportActivity

`args`:

```ts
{
  authorization?: string;
  closes?: string[];
  confirms?: boolean;
  lastAssistantText?: string;
  prompt?: string;
  questions?: {
    id: string;
    prompt: string;
  }[];
  state: "idle" | "waiting" | "working";
  threadId: string;
}
```

Returns: `{ ok: true; progress: "complete" | "in-progress"; }`

## nativeTerminals.switchMode

`args`:

```ts
{
  mode: "chat" | "terminal";
  threadId: string;
}
```

Returns: `{ threadId: string; providerId: string; displayName: string; model: string | null; nativeSessionId: string | null; canReturnToChat: boolean; terminal: { id: string; threadId: string | null; environmentId: string | null; hostId: string; title: string; initialCwd: string; cols: number; rows: number; …`

## nativeTerminals.updateIdleReap

`args`:

```ts
{
  authorization: string;
  idleForMs: number;
  nativeSessionId: string;
  phase: "claim";
  threadId: string;
  token: string;
} | {
  authorization: string;
  nativeSessionId: string;
  phase: "commit";
  threadId: string;
  token: string;
} | {
  authorization: string;
  nativeSessionId: string;
  phase: "release";
  threadId: string;
  token: string;
}
```

Returns: `{ approved: boolean; }`

## Types named above

### NativeTerminalAgentToolsArgs

```ts
{
  authorization?: string;
  threadId: string;
}
```

### NativeTerminalCallAgentToolArgs

```ts
{
  arguments: { [key: string]: unknown };
  authorization?: string;
  callId: string;
  threadId: string;
  tool: string;
}
```

### NativeTerminalLaunchArgs

```ts
{
  authorization?: string;
  imagesAsArgv?: boolean;
  reportsSessionStart?: boolean;
  threadId: string;
}
```

### NativeTerminalOpenArgs

```ts
{
  cols?: number;
  rows?: number;
  threadId: string;
}
```

### NativeTerminalRecordSessionArgs

```ts
{
  authorization?: string;
  nativeSessionId: string;
  replacesNativeSessionId?: string;
  threadId: string;
}
```

### NativeTerminalReportActivityArgs

```ts
{
  authorization?: string;
  closes?: string[];
  confirms?: boolean;
  lastAssistantText?: string;
  prompt?: string;
  questions?: {
    id: string;
    prompt: string;
  }[];
  state: "idle" | "waiting" | "working";
  threadId: string;
}
```

### NativeTerminalSwitchModeArgs

```ts
{
  mode: "chat" | "terminal";
  threadId: string;
}
```

### NativeTerminalThreadArgs

```ts
{
  threadId: string;
}
```
