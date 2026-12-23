// Single-line, timestamped logs. Level comes from logging.level in config
// (env CADUCEUS_LOG_LEVEL still wins as an override) and logging.timestamps
// toggles the prefix. createLogger() reads options live on every call so a
// settings_set("logging.level", ...) takes effect immediately.
const LEVELS: Record<string, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export interface Logger {
  debug: (...a: unknown[]) => void;
  info: (...a: unknown[]) => void;
  warn: (...a: unknown[]) => void;
  error: (...a: unknown[]) => void;
}

export interface LoggerOptions {
  level?: string;
  timestamps?: boolean;
}

export function createLogger(getOptions: () => LoggerOptions = () => ({})): Logger {
  const emit = (level: string, stream: (...a: unknown[]) => void, args: unknown[]) => {
    const opts = getOptions() || {};
    const envLevel = process.env.CADUCEUS_LOG_LEVEL;
    const name = String(envLevel || opts.level || "info").toLowerCase();
    const threshold = LEVELS[name] ?? LEVELS.info;
    if (LEVELS[level] < threshold) return;
    if (opts.timestamps === false) {
      stream(level.toUpperCase().padEnd(5), ...args);
    } else {
      const ts = new Date().toISOString().slice(11, 19);
      stream(`[${ts}] ${level.toUpperCase().padEnd(5)}`, ...args);
    }
  };
  return {
    debug: (...a: unknown[]) => emit("debug", console.log, a),
    info: (...a: unknown[]) => emit("info", console.log, a),
    warn: (...a: unknown[]) => emit("warn", console.error, a),
    error: (...a: unknown[]) => emit("error", console.error, a),
  };
}

export const log: Logger = createLogger(() => ({
  level: process.env.CADUCEUS_LOG_LEVEL || "info",
  timestamps: true,
}));
