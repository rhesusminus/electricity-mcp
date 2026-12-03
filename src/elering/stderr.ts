export function writeStderrWarning(context: string, error: unknown): void {
  const raw = error instanceof Error ? error.message : String(error);
  const singleLine = raw.replace(/\s+/g, " ").trim();
  process.stderr.write(`electricity-mcp: ${context}: ${singleLine}\n`);
}
