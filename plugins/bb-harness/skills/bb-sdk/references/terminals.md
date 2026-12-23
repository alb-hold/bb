# bb SDK: terminals

21 methods of `terminals`: terminal sessions, driven by create, input (base64) and output; for one command the bash tool is simpler.
Call one from a script with `await tools.bb({ method, args })`. Never pass `signal`.
Generated from the SDK's types by `scripts/generate-sdk-catalog.mjs`; do not edit.

## terminals.close

`args`:

```ts
{
  mode: "force" | "if-clean";
  reason?: "client-cleanup" | "user";
  terminalId: string;
}
```

Returns: `{ id: string; threadId: string | null; environmentId: string | null; hostId: string; title: string; initialCwd: string; cols: number; rows: number; status: "running" | "disconnected" | "starting" | "exited"; exitCode: number | null; closeReason: "user" | "process-exit" | "daemon-disconnect" | "envi…`

## terminals.create

`args`:

```ts
{
  cols: number;
  cwd?: string;
  id?: string;
  rows: number;
  scope: TerminalThreadCreateScope | TerminalEnvironmentScope | TerminalHostPathCreateScope;
  start?: {
    mode: "shell";
  } | {
    command: string;
    mode: "command";
  } | {
    argv: string[];
    mode: "argv";
  };
  title?: string;
}
```

Returns: `{ id: string; threadId: string | null; environmentId: string | null; hostId: string; title: string; initialCwd: string; cols: number; rows: number; status: "running" | "disconnected" | "starting" | "exited"; exitCode: number | null; closeReason: "user" | "process-exit" | "daemon-disconnect" | "envi…`

## terminals.experimental_attention.clear

`args`:

```ts
{
  terminalId: string;
}
```

Returns: `{ id: string; threadId: string | null; environmentId: string | null; hostId: string; title: string; initialCwd: string; cols: number; rows: number; status: "running" | "disconnected" | "starting" | "exited"; exitCode: number | null; closeReason: "user" | "process-exit" | "daemon-disconnect" | "envi…`

## terminals.experimental_attention.list

Takes no arguments.

Returns: `{ id: string; threadId: string | null; environmentId: string | null; hostId: string; title: string; initialCwd: string; cols: number; rows: number; status: "running" | "disconnected" | "starting" | "exited"; exitCode: number | null; closeReason: "user" | "process-exit" | "daemon-disconnect" | "envi…`

## terminals.experimental_attention.next

Takes no arguments.

Returns: `{ id: string; threadId: string | null; environmentId: string | null; hostId: string; title: string; initialCwd: string; cols: number; rows: number; status: "running" | "disconnected" | "starting" | "exited"; exitCode: number | null; closeReason: "user" | "process-exit" | "daemon-disconnect" | "envi…`

## terminals.experimental_focus

`args`:

```ts
{
  all?: boolean;
  callerThreadId?: string;
  terminalId: string;
}
```

Returns: `{ deliveredClients: number; skipReason: "no_caller_thread" | "no_client_viewing_caller_thread" | null; }`

## terminals.experimental_follow

**Cannot be called from a script (stream).** It returns a live stream (AsyncGenerator) that a script cannot read. Use the method that returns a page or a snapshot instead.

`args`:

```ts
{
  limitChunks?: number;
  lines?: number;
  pollIntervalMs?: number;
  sinceSeq?: number;
  tailBytes?: number;
  terminalId: string;
}
```

Returns: `AsyncGenerator<Uint8Array<ArrayBufferLike>, any, any>`

## terminals.experimental_layout.move

`args`:

```ts
{
  all?: boolean;
  callerThreadId?: string;
  targetTerminalId: string;
  terminalId: string;
}
```

Returns: `{ deliveredClients: number; skipReason: "no_caller_thread" | "no_client_viewing_caller_thread" | null; }`

## terminals.experimental_layout.split

`args`:

```ts
{
  all?: boolean;
  callerThreadId?: string;
  side: "down" | "left" | "right" | "up";
  terminalId: string;
}
```

Returns: `{ deliveredClients: number; skipReason: "no_caller_thread" | "no_client_viewing_caller_thread" | null; }`

## terminals.experimental_openBrowser

`args`:

```ts
{
  all?: boolean;
  callerThreadId?: string;
  terminalId: string;
  url: string;
}
```

Returns: `{ deliveredClients: number; skipReason: "no_caller_thread" | "no_client_viewing_caller_thread" | null; }`

## terminals.experimental_screen

`args`:

```ts
{
  lines?: number;
  terminalId: string;
  threadId?: string;
}
```

Returns: `{ rows: string[]; cursor: { col: number; row: number; }; cols: number; gridRows: number; truncated: boolean; complete: boolean; checkpointSeq?: number | undefined; dataBase64?: string | undefined; }`

## terminals.experimental_setDefaultColors

`args`:

```ts
{
  background: number[];
  foreground: number[];
  terminalId: string;
  viewerToken: string;
}
```

Returns: `{ id: string; threadId: string | null; environmentId: string | null; hostId: string; title: string; initialCwd: string; cols: number; rows: number; status: "running" | "disconnected" | "starting" | "exited"; exitCode: number | null; closeReason: "user" | "process-exit" | "daemon-disconnect" | "envi…`

## terminals.experimental_surfaces.list

`args`:

```ts
{
  threadId: string;
}
```

Returns: `ExperimentalTerminalSurface[]`

## terminals.get

`args`:

```ts
{
  terminalId: string;
}
```

Returns: `{ id: string; threadId: string | null; environmentId: string | null; hostId: string; title: string; initialCwd: string; cols: number; rows: number; status: "running" | "disconnected" | "starting" | "exited"; exitCode: number | null; closeReason: "user" | "process-exit" | "daemon-disconnect" | "envi…`

## terminals.input

`args`:

```ts
{
  dataBase64: string;
  terminalId: string;
}
```

Returns: `{ id: string; threadId: string | null; environmentId: string | null; hostId: string; title: string; initialCwd: string; cols: number; rows: number; status: "running" | "disconnected" | "starting" | "exited"; exitCode: number | null; closeReason: "user" | "process-exit" | "daemon-disconnect" | "envi…`

## terminals.list

`args`:

```ts
{
  scope: TerminalEnvironmentScope |
    TerminalThreadScope |
    TerminalHostPathListScope;
}
```

Returns: `{ sessions: { id: string; threadId: string | null; environmentId: string | null; hostId: string; title: string; initialCwd: string; cols: number; rows: number; status: "running" | "disconnected" | "starting" | "exited"; exitCode: number | null; closeReason: "user" | "process-exit" | "daemon-disconn…`

## terminals.notify

`args`:

```ts
{
  body?: string;
  terminalId: string;
  title?: string;
}
```

Returns: `{ id: string; threadId: string | null; environmentId: string | null; hostId: string; title: string; initialCwd: string; cols: number; rows: number; status: "running" | "disconnected" | "starting" | "exited"; exitCode: number | null; closeReason: "user" | "process-exit" | "daemon-disconnect" | "envi…`

## terminals.output

`args`:

```ts
{
  limitChunks?: number;
  lines?: number;
  sinceSeq?: number;
  tailBytes?: number;
  terminalId: string;
}
```

Returns: `{ chunks: { seq: number; dataBase64: string; }[]; nextSeq: number; truncated: boolean; status: "running" | "disconnected" | "starting" | "exited"; exitCode: number | null; closeReason: "user" | "process-exit" | "daemon-disconnect" | "environment-destroyed" | "thread-archived" | "thread-deleted" | "…`

## terminals.rename

`args`:

```ts
{
  terminalId: string;
  title: string;
}
```

Returns: `{ id: string; threadId: string | null; environmentId: string | null; hostId: string; title: string; initialCwd: string; cols: number; rows: number; status: "running" | "disconnected" | "starting" | "exited"; exitCode: number | null; closeReason: "user" | "process-exit" | "daemon-disconnect" | "envi…`

## terminals.resize

`args`:

```ts
{
  cols: number;
  rows: number;
  terminalId: string;
}
```

Returns: `{ id: string; threadId: string | null; environmentId: string | null; hostId: string; title: string; initialCwd: string; cols: number; rows: number; status: "running" | "disconnected" | "starting" | "exited"; exitCode: number | null; closeReason: "user" | "process-exit" | "daemon-disconnect" | "envi…`

## terminals.restart

`args`:

```ts
{
  terminalId: string;
}
```

Returns: `{ id: string; threadId: string | null; environmentId: string | null; hostId: string; title: string; initialCwd: string; cols: number; rows: number; status: "running" | "disconnected" | "starting" | "exited"; exitCode: number | null; closeReason: "user" | "process-exit" | "daemon-disconnect" | "envi…`

## Types named above

### ExperimentalTerminalFocusArgs

```ts
{
  all?: boolean;
  callerThreadId?: string;
  terminalId: string;
}
```

### ExperimentalTerminalOpenBrowserArgs

```ts
{
  all?: boolean;
  callerThreadId?: string;
  terminalId: string;
  url: string;
}
```

### TerminalCloseArgs

```ts
{
  mode: "force" | "if-clean";
  reason?: "client-cleanup" | "user";
  terminalId: string;
}
```

### TerminalCreateArgs

```ts
{
  cols: number;
  cwd?: string;
  id?: string;
  rows: number;
  scope: TerminalThreadCreateScope | TerminalEnvironmentScope | TerminalHostPathCreateScope;
  start?: {
    mode: "shell";
  } | {
    command: string;
    mode: "command";
  } | {
    argv: string[];
    mode: "argv";
  };
  title?: string;
}
```

### TerminalDefaultColorsArgs

```ts
{
  background: number[];
  foreground: number[];
  terminalId: string;
  viewerToken: string;
}
```

### TerminalEnvironmentScope

```ts
{
  environmentId: string;
  kind: "environment";
}
```

### TerminalGetArgs

```ts
{
  terminalId: string;
}
```

### TerminalHostPathCreateScope

```ts
{
  cwd: string | null;
  hostId: string;
  kind: "host_path";
}
```

### TerminalHostPathListScope

```ts
{
  cwd?: string;
  hostId: string;
  kind: "host_path";
}
```

### TerminalInputArgs

```ts
{
  dataBase64: string;
  terminalId: string;
}
```

### TerminalListArgs

```ts
{
  scope: TerminalEnvironmentScope |
    TerminalThreadScope |
    TerminalHostPathListScope;
}
```

### TerminalNotifyArgs

```ts
{
  body?: string;
  terminalId: string;
  title?: string;
}
```

### TerminalOutputArgs

```ts
{
  limitChunks?: number;
  lines?: number;
  sinceSeq?: number;
  tailBytes?: number;
  terminalId: string;
}
```

### TerminalRenameArgs

```ts
{
  terminalId: string;
  title: string;
}
```

### TerminalResizeArgs

```ts
{
  cols: number;
  rows: number;
  terminalId: string;
}
```

### TerminalScreenArgs

```ts
{
  lines?: number;
  terminalId: string;
  threadId?: string;
}
```

### TerminalTargetArgs

```ts
{
  terminalId: string;
}
```

### TerminalThreadCreateScope

```ts
{
  environmentId?: string;
  kind: "thread";
  threadId: string;
}
```

### TerminalThreadScope

```ts
{
  kind: "thread";
  threadId: string;
}
```
