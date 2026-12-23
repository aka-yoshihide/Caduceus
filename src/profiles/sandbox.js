// Profile sandbox. Code runs in a fresh vm context with codeGeneration
// disabled — no require, no import(), no process, no fs, no fetch. Its only
// door to the outside is the `ctx` object handed in as an argument: tools,
// timers, state, logging. Resource limits are enforced by the runtime's call
// budget; vm gives no hard async timeout, which is documented in the README.
import vm from "node:vm";

export function compileProfile(code, name) {
  const wrapped = `(async (ctx) => {\n"use strict";\n${code}\n})`;
  return new vm.Script(wrapped, { filename: `profile:${name}` });
}

export async function runInSandbox({ script, name, ctx, timers, syncTimeoutMs = 5000 }) {
  const tracked = (fn) => {
    const handle = fn();
    timers?.add(handle);
    return handle;
  };

  const sandbox = {
    // A few host globals profile code may reasonably expect. Nothing here
    // reaches process, fs, child_process, or network.
    URL,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
    console: {
      log: (...a) => ctx.log(...a),
      warn: (...a) => ctx.log("warn:", ...a),
      error: (...a) => ctx.log("error:", ...a),
    },
    setTimeout: (fn, ms, ...rest) => tracked(() => setTimeout(fn, ms, ...rest)),
    clearTimeout: (h) => {
      timers?.delete(h);
      clearTimeout(h);
    },
    setInterval: (fn, ms, ...rest) => tracked(() => setInterval(fn, ms, ...rest)),
    clearInterval: (h) => {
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
