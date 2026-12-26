/**
 * The website of the staging stack. Its addresses and keys are new at every start, and Next.js fixes them when it builds. A build
 * takes more memory than all the rest together, so an image has it done already, with stand-ins that are replaced at the start.
 *
 *   node --import tsx test/staging-website.ts <folder>     builds it into a folder, for STAGING_WEBSITE
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** Not in use by any public chain that viem knows. A signature for it is worth nothing on Robinhood Chain. */
export const STAGING_CHAIN_ID = 846_630_999;
/**
 * How many old states of the chain stay on the disk. The API, the checker and the keepers read the state of blocks near the last one
 * only. What is older they find in receipts and events, which all stay. With 500, the disk of a small host is full within days.
 */
export const KEEP_STATES = 200;
export const WEB = fileURLToPath(new URL("../../web/", import.meta.url));
export const NEXT = join(WEB, "node_modules/next/dist/bin/next");

const hex = (name: string, length: number) => `0x${createHash("sha256").update(`stand-in for ${name}`).digest("hex").slice(0, length)}`;
const STAND_IN_URL = "https://stand-in-for-the-staging-url.invalid";
/** What the website is told about this start. All of it can be read by every visitor. */
const STAND_INS = {
  NEXT_PUBLIC_CANON_SIGNER: hex("signer", 40), NEXT_PUBLIC_OPERATOR_LIST: `1:${hex("list", 64)}`, NEXT_PUBLIC_CANON_VAULT: hex("vault", 40),
  NEXT_PUBLIC_TEST_WALLET_KEY: hex("wallet", 64), NEXT_PUBLIC_TEST_TOKEN: hex("token", 40),
};
export type Site = Record<keyof typeof STAND_INS, string>;

/** Only what is named here, so that the password and the keys of the stack never reach the website. */
export const websiteEnv = (url: string, site: Site) => ({
  PATH: process.env.PATH, HOME: process.env.HOME, NODE_ENV: "production", NEXT_TELEMETRY_DISABLED: "1",
  NEXT_PUBLIC_CHAIN_ID: String(STAGING_CHAIN_ID), NEXT_PUBLIC_API_URL: `${url}/api`, NEXT_PUBLIC_RPC_URL: `${url}/rpc`, ...site,
}) as unknown as NodeJS.ProcessEnv;

const filesIn = (folder: string) => readdirSync(folder, { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).map((f) => join(f.parentPath, f.name));

/** React writes the length before a long text. The address of the website has another length than its stand-in, so it must not be in one. */
export function checkLengths(folder: string): void {
  for (const file of filesIn(folder).filter((f) => f.endsWith(".rsc"))) {
    const text = readFileSync(file, "latin1");
    for (const { 0: start, 1: length, index } of text.matchAll(/(?:^|\n)[0-9a-f]+:T([0-9a-f]+),/g))
      if (text.substr(index + start.length, Number.parseInt(length as string, 16)).includes(STAND_IN_URL)) throw new Error(`${file} has the website's address in a text whose length is fixed`);
  }
}

/** Copies the finished website, and puts this start's address and keys in. Refuses to leave a stand-in behind, or not to find one. */
export function fillIn(from: string, to: string, url: string, site: Site): void {
  const swaps = [[STAND_IN_URL, url], ...Object.entries(STAND_INS).map(([name, standIn]) => [standIn, site[name as keyof Site]])] as [string, string][];
  for (const [, value] of swaps) if (!value || !/^[\w:./[\]-]+$/.test(value)) throw new Error("A setting of the website is missing, or could break out of the text it is put in");
  rmSync(to, { recursive: true, force: true });
  cpSync(from, to, { recursive: true });
  const found = new Set<string>();
  for (const file of filesIn(to)) {
    const old = readFileSync(file, "latin1"); // Every byte stays what it is, also in a picture.
    let text = old;
    for (const [standIn, value] of swaps) {
      if (text.includes(standIn)) found.add(standIn);
      text = text.replaceAll(standIn, value);
      if (text.toLowerCase().includes(standIn.toLowerCase())) throw new Error(`A stand-in is still in ${file}`);
    }
    if (text !== old) writeFileSync(file, text, "latin1");
  }
  if (found.size !== swaps.length) throw new Error("The finished website does not have all stand-ins. Build it again");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const folder = process.argv[2];
  if (!folder) throw new Error("Say which folder to build the website into");
  if (spawnSync(process.execPath, [NEXT, "build"], { cwd: WEB, stdio: "inherit", env: websiteEnv(STAND_IN_URL, STAND_INS) }).status !== 0) process.exit(1);
  const built = join(WEB, ".next");
  rmSync(join(built, "cache"), { recursive: true, force: true });
  checkLengths(built);
  renameSync(built, folder);
}
