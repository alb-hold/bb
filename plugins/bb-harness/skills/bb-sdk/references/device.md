# bb SDK: device

1 methods of `device`: device.
Call one from a script with `await tools.bb({ method, args })`. Never pass `signal`.
Generated from the SDK's types by `scripts/generate-sdk-catalog.mjs`; do not edit.

## device.request

`args`:

```ts
{
  kind: "open-url";
  origin: {
    terminalSessionId?: string;
    threadId?: string;
    turnId?: string;
  };
  url: string;
} | {
  kind: "copy-text";
  origin: {
    terminalSessionId?: string;
    threadId?: string;
    turnId?: string;
  };
  text: string;
}
```

Returns: `{ delivered: number; }`
