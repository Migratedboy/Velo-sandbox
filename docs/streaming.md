# Streaming output

## SDK method

`runStream(code, options?)` / `runStream(options, { onStdout?, onStderr? })` runs code with streaming output. It calls `onStdout`/`onStderr` as chunks arrive. The returned `RunResult` also contains the full accumulated stdout/stderr.

## TypeScript example

```ts
const result = await sb.runStream("console.log('hi')", {
  onStdout: (chunk) => process.stdout.write(chunk),
  onStderr: (chunk) => process.stderr.write(chunk),
});
```

## Notes

- The full output is still available in `result.stdout` and `result.stderr`.
- Other `RunResult` fields (`exitCode`, `durationMs`, `fileDiffs`, etc.) are populated as usual.