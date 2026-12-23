// Syntax/type check across the TypeScript source. Compiles with tsc --noEmit,
// which is the authoritative check for the whole project.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";

const root = new URL("..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
const tsconfig = `${root}tsconfig.json`;
if (!existsSync(tsconfig)) {
  console.error("tsconfig.json missing — nothing to check");
  process.exit(1);
}
// Pure type check: no emit, does not touch dist.
const r = spawnSync(process.execPath, [`${root}node_modules/typescript/bin/tsc`, "--noEmit", "-p", tsconfig], {
  encoding: "utf8",
  shell: false,
});
if (r.status !== 0) {
  console.error(r.stdout);
  console.error(r.stderr);
  process.exit(1);
}
console.log("typecheck ok");
