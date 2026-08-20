const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 } as const;
type Level = keyof typeof LEVELS;

let threshold: number = LEVELS.info;

export function setLogLevel(level: string) {
  threshold = LEVELS[level as Level] ?? LEVELS.info;
}

function stamp(): string {
  return new Date().toISOString().slice(11, 23);
}

function emit(level: Level, tag: string, msg: string, extra?: unknown) {
  if (LEVELS[level] < threshold) return;
  const line = `${stamp()} ${level.toUpperCase().padEnd(5)} [${tag}] ${msg}`;
  const stream = LEVELS[level] >= LEVELS.warn ? console.error : console.log;
  if (extra === undefined) stream(line);
  else stream(line, typeof extra === "string" ? extra : JSON.stringify(extra));
}

export function logger(tag: string) {
  return {
    debug: (m: string, e?: unknown) => emit("debug", tag, m, e),
    info: (m: string, e?: unknown) => emit("info", tag, m, e),
    warn: (m: string, e?: unknown) => emit("warn", tag, m, e),
    error: (m: string, e?: unknown) => emit("error", tag, m, e),
  };
}

export const usd = (n: number) => `$${n.toFixed(2)}`;
export const pct = (n: number) => `${(n * 100).toFixed(2)}%`;
