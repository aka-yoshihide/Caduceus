// Single-line, timestamped logs. Level comes from CADUCEUS_LOG_LEVEL.
const LEVELS: Record<string, number> = { debug: 10, info: 20, warn: 30, error: 40 };
const threshold = LEVELS[(process.env.CADUCEUS_LOG_LEVEL || "info").toLowerCase()] ?? LEVELS.info;

function emit(level: string, stream: (...a: unknown[]) => void, args: unknown[]) {
  if (LEVELS[level] < threshold) return;
  const ts = new Date().toISOString().slice(11, 19);
  stream(`[${ts}] ${level.toUpperCase().padEnd(5)}`, ...args);
}

export interface Logger {
  debug: (...a: unknown[]) => void;
  info: (...a: unknown[]) => void;
  warn: (...a: unknown[]) => void;
  error: (...a: unknown[]) => void;
}

export const log: Logger = {
  debug: (...a: unknown[]) => emit("debug", console.log, a),
  info: (...a: unknown[]) => emit("info", console.log, a),
  warn: (...a: unknown[]) => emit("warn", console.error, a),
  error: (...a: unknown[]) => emit("error", console.error, a),
};
