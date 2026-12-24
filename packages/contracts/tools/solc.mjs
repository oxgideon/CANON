#!/usr/bin/env node
// Presents the pinned npm `solc` (official solc-js build) as a native `solc` binary, so
// `forge` works without downloading a compiler from binaries.soliditylang.org.
import { readFileSync } from "node:fs";
import solc from "solc";
if (process.argv.includes("--version")) {
  console.log(`solc, the solidity compiler commandline interface\nVersion: ${solc.version().replace("Emscripten.clang", "Linux.g++")}`);
} else if (process.argv.includes("--standard-json")) {
  process.stdout.write(solc.compile(readFileSync(0, "utf8")));
} else {
  console.error("solc shim supports only --version and --standard-json");
  process.exit(1);
}
