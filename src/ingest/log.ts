/** One JSON line per event on stderr. Never pass secrets or request headers as values. */
export function log(event: string, fields: Record<string, unknown>): void {
  process.stderr.write(`${JSON.stringify({ ts: new Date().toISOString(), event, ...fields })}\n`);
}
