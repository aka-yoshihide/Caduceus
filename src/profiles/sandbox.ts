// Profile sandbox. Code runs in a fresh vm context with codeGeneration
// disabled — no require, no import(), no process, no fs. The profile's only
// doors to the outside are the `ctx` argument (tools, http client, state,
// logging) and the tracked timers installed as sandbox globals. Resource
// limits are enforced by the runtime's call budget; vm gives no hard async
// timeout, which is documented in the README.
import vm from "node:vm";
import { createSandboxHttp } from "./http.js";

export function compileProfile(code: string, name: string): vm.Script {
  const wrapped = `(async (ctx) => {\n"use strict";\n${code}\n})`;
  return new vm.Script(wrapped, { filename: `profile:${name}` });
}

export async function runInSandbox({
  script,
  name,
  ctx,
  timers,
  syncTimeoutMs = 5000,
}: {
  script: vm.Script;
  name: string;
  ctx: Record<string, unknown>;
  timers: Set<NodeJS.Timeout | number>;
  syncTimeoutMs?: number;
}): Promise<unknown> {
  const tracked = (fn: () => NodeJS.Timeout | number): NodeJS.Timeout | number => {
    const handle = fn();
    timers?.add(handle);
    return handle;
  };

  const sandbox: Record<string, unknown> = {
    // A few host globals profile code may reasonably expect. Nothing here
    // reaches process, fs, child_process. Network goes through ctx.http,
    // which applies per-call timeouts and a size cap.
    URL,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
    AbortSignal,
    crypto: { randomUUID: () => globalThis.crypto.randomUUID() },
    console: {
      log: (...a: unknown[]) => (ctx.log as (...a: unknown[]) => void)(...a),
      warn: (...a: unknown[]) => (ctx.log as (...a: unknown[]) => void)("warn:", ...a),
      error: (...a: unknown[]) => (ctx.log as (...a: unknown[]) => void)("error:", ...a),
    },
    setTimeout: (fn: (...a: unknown[]) => void, ms: number, ...rest: unknown[]) =>
      tracked(() => setTimeout(fn, ms, ...rest)),
    clearTimeout: (h: NodeJS.Timeout | number) => {
      timers?.delete(h);
      clearTimeout(h);
    },
    setInterval: (fn: (...a: unknown[]) => void, ms: number, ...rest: unknown[]) =>
      tracked(() => setInterval(fn, ms, ...rest)),
    clearInterval: (h: NodeJS.Timeout | number) => {
      timers?.delete(h);
      clearInterval(h);
    },
  };
  const context = vm.createContext(sandbox, {
    name: `profile:${name}`,
    codeGeneration: { strings: false, wasm: false },
  });
  const fn = script.runInContext(context, { timeout: syncTimeoutMs, displayErrors: true });
  if (typeof fn !== "function") throw new Error(`profile "${name}" did not compile to a function`);
  return await fn(ctx);
}

// Exported for tests that assert the http surface exists on ctx.
export { createSandboxHttp };
