/** Error raised by the daemon or the local IPC transport. */
export class SandboxError extends Error {
  readonly code: string;
  readonly requestId?: string;

  constructor(code: string, message: string, requestId?: string) {
    super(message);
    this.name = "SandboxError";
    this.code = code;
    this.requestId = requestId;
  }
}
