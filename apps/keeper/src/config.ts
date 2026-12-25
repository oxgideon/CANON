import { type Pin, parsePin } from "@canon/api/authority";
import { loadConfig as loadChain } from "@canon/api/config";
import type { ChainConfig } from "@canon/core";
import type { Hex } from "viem";

export interface Settings {
  production: boolean;
  /** The first keeper decides the order and publishes. The second one checks all of it again. */
  number: 1 | 2;
  host: string;
  port: number;
  /** A database of its own, with the login of the service, which can add to the journal and change nothing. */
  databaseUrl: string;
  /** The other keeper. */
  peerUrl: string;
  pin: Pin;
  /** The file with that list, for the first start of the first keeper. */
  listFile: string | null;
  key: Hex | null;
  signer: { url: string; token: string | undefined } | null;
  /** Pays the gas for the public register, and has no other rights. The first keeper only. */
  publisherKey: Hex | null;
  /** A provider of this keeper's own. */
  chain: ChainConfig;
  confirmations: number;
}

/** Reads and checks the environment. Error messages name variables but never print their values. */
export function loadSettings(source: Record<string, string | undefined>): Settings {
  const problems: string[] = [];
  const get = (name: string) => source[name] || undefined;
  const need = (name: string, shape: RegExp, what: string, fallback?: string): string => {
    const value = get(name) ?? fallback;
    if (value === undefined || !shape.test(value)) problems.push(`${name}: ${value === undefined ? "required" : `must be ${what}`}`);
    return value ?? "";
  };
  const production = get("NODE_ENV") === "production";
  const [url, secret] = [/^https?:\/\/\S+$/, /^0x[0-9a-fA-F]{64}$/];
  const number = Number(need("KEEPER_NUMBER", /^[12]$/, "1 or 2")) as 1 | 2;
  const [key, signerUrl, publisherKey] = [get("KEEPER_PRIVATE_KEY"), get("KEEPER_SIGNER_URL"), get("PUBLISHER_PRIVATE_KEY")];
  if (!key === !signerUrl) problems.push("KEEPER_SIGNER_URL or KEEPER_PRIVATE_KEY: set exactly one");
  for (const [name, value] of Object.entries({ KEEPER_PRIVATE_KEY: key, PUBLISHER_PRIVATE_KEY: publisherKey })) if (value && !secret.test(value)) problems.push(`${name}: must be a 0x-prefixed 32-byte hex key`);
  if (signerUrl && !url.test(signerUrl)) problems.push("KEEPER_SIGNER_URL: must be a URL");
  if (number === 1 && !publisherKey) problems.push("PUBLISHER_PRIVATE_KEY: required for the first keeper, which puts outcomes into the public register");
  if (number === 2 && publisherKey) problems.push("PUBLISHER_PRIVATE_KEY: belongs to the first keeper");
  if (key && key.toLowerCase() === publisherKey?.toLowerCase()) problems.push("PUBLISHER_PRIVATE_KEY: must be another key than KEEPER_PRIVATE_KEY");
  const settings = {
    production, number,
    host: get("KEEPER_HOST") ?? "127.0.0.1",
    port: Number(need("KEEPER_PORT", /^\d{1,5}$/, "a port", number === 2 ? "4202" : "4201")),
    databaseUrl: need("KEEPER_DATABASE_URL", /^postgres(ql)?:\/\//, "a URL that starts with postgres://"),
    peerUrl: need("KEEPER_PEER_URL", url, "a URL"),
    confirmations: Number(need("X402_CONFIRMATIONS", /^[1-9]\d{0,3}$/, "a number from 1 to 9999", "10")),
    listFile: get("KEEPER_LIST_FILE") ?? null,
  };
  const pin = parsePin(need("OPERATOR_LIST", /^[1-9]\d{0,8}:0x[0-9a-f]{64}$/, "a version and a hash, like 1:0x…"));
  const rpcUrl = need("KEEPER_RPC_URL", url, "a URL");
  if (production) {
    if (key) problems.push("KEEPER_PRIVATE_KEY: refused in production. The key has to stay in a service of its own: use KEEPER_SIGNER_URL");
    for (const [name, value] of Object.entries({ KEEPER_SIGNER_URL: signerUrl, KEEPER_PEER_URL: settings.peerUrl, KEEPER_RPC_URL: rpcUrl })) if (value && !value.startsWith("https://")) problems.push(`${name}: an https URL is required in production`);
    // Whoever has these as well could make a false response count, which is what a keeper is there to prevent.
    for (const name of ["ORACLE_PRIVATE_KEY", "HISTORY_PRIVATE_KEY", "HISTORY_SIGNER_URL", "CHECKER_PRIVATE_KEY", "CHECKER_SIGNER_URL", "X402_FACILITATOR_PRIVATE_KEY", "WITNESS_DATABASE_URL", "WITNESS_CHECKER_URL", "DATABASE_URL"])
      if (get(name)) problems.push(`${name}: belongs to the API or the checker. A keeper must not run with their settings`);
  }
  if (problems.length || !pin) throw new Error(`Invalid configuration:\n${problems.map((p) => `  ${p}`).join("\n")}`);
  const { chain } = loadChain({ CHAIN_ID: get("CHAIN_ID"), USDG_ADDRESS: get("USDG_ADDRESS"), HTTP_TIMEOUT_MS: get("HTTP_TIMEOUT_MS") });
  return { ...settings, pin, key: (key as Hex | undefined) ?? null, signer: signerUrl ? { url: signerUrl, token: get("KEEPER_SIGNER_TOKEN") } : null, publisherKey: (publisherKey as Hex | undefined) ?? null, chain: { ...chain, rpcUrl } };
}
