// Single-line, timestamped logs. Level comes from CADUCEUS_LOG_LEVEL.
const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
const threshold = LEVELS[(process.env.CADUCEUS_LOG_LEVEL || "info").toLowerCase()] ?? LEVELS.info;

function emit(level, stream, args) {
  if (LEVELS[level] < threshold) return;
  const ts = new Date().toISOString().slice(11, 19);
  stream(`[${ts}] ${level.toUpperCase().padEnd(5)}`, ...args);
}

export const log = {
  debug: (...a) => emit("debug", console.log, a),
  info: (...a) => emit("info", console.log, a),
  warn: (...a) => emit("warn", console.error, a),
  error: (...a) => emit("error", console.error, a),
};
