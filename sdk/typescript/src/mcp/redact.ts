/** Remove auth tokens and obvious secret values from log/error text. */
export function redactText(text: string, token?: string): string {
  let out = text;
  if (token && token.length > 0) {
    out = out.split(token).join("***");
  }
  return out.replace(/(SANDBOX_ENGINE_TOKEN\s*[=:]\s*)\S+/gi, "$1***");
}

export function redactError(err: unknown, token?: string): string {
  const message = err instanceof Error ? err.message : String(err);
  return redactText(message, token);
}
