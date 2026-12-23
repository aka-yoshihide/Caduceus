#!/usr/bin/env node
import { main } from "../src/cli.js";

main(process.argv.slice(2)).catch((err) => {
  console.error(`caduceus: ${err?.message ?? err}`);
  if (process.env.CADUCEUS_DEBUG) console.error(err?.stack);
  process.exitCode = 1;
});
