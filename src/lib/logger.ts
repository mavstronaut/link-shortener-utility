/**
 * Minimal structured JSON logger (SPEC.md §6.4).
 *
 * Emits one JSON object per line to stdout/stderr (picked up by CloudWatch).
 * Deliberately tiny and dependency-free to keep the redirect hot path light.
 *
 * IMPORTANT: this logger does not (and must not) redact after the fact. Callers
 * are responsible for passing ONLY privacy-safe fields — never full IPs, JWTs,
 * Authorization headers, request bodies, rejected destination URLs, or any
 * customer PII. See the click-log construction in the redirect handler.
 */

export type LogFields = Record<string, unknown>;

export interface Logger {
  info(fields: LogFields): void;
  warn(fields: LogFields): void;
  error(fields: LogFields): void;
}

function emit(
  stream: 'stdout' | 'stderr',
  level: string,
  base: LogFields,
  fields: LogFields,
): void {
  const line = JSON.stringify({ level, ...base, ...fields });
  if (stream === 'stderr') process.stderr.write(line + '\n');
  else process.stdout.write(line + '\n');
}

/**
 * Create a logger. `base` fields (e.g. `{ service: 'shortlink', env }`) are
 * merged into every line.
 */
export function createLogger(base: LogFields = {}): Logger {
  return {
    info: (fields) => emit('stdout', 'info', base, fields),
    warn: (fields) => emit('stderr', 'warn', base, fields),
    error: (fields) => emit('stderr', 'error', base, fields),
  };
}
