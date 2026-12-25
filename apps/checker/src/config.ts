import { loadConfig as loadChain } from "@canon/api/config";
import { type Pin, parsePin } from "@canon/api/authority";
import type { ChainConfig } from "@canon/core";
import type { Address, Hex } from "viem";

export interface Settings {
  production: boolean;
  host: string;
  port: number;
  /** What the API has to send with each request. */
  token: string;
  /** The checker's own login to the witness, which can record what it found and read the history. */
  witnessUrl: string;
  pin: Pin;
  /** One of the two. In production the key stays in a service of its own. */
  key: Hex | null;
  signer: { url: string; token: string | undefined } | null;
  /** Two providers of the checker's own. */
  chains: [ChainConfig, ChainConfig];
  /** Whose signature a paid response has. The API's word for it is not taken. */
  responseSigner: Address;
  confirmations: number;
  /** The two keepers, first and second, whose journals it compares with the witness. */
  keeperUrls: [string, string] | null;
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
  const url = /^https?:\/\/\S+$/;
  const [key, signerUrl] = [get("CHECKER_PRIVATE_KEY"), get("CHECKER_SIGNER_URL")];
  if (!key === !signerUrl) problems.push("CHECKER_SIGNER_URL or CHECKER_PRIVATE_KEY: set exactly one");
  if (key && !/^0x[0-9a-fA-F]{64}$/.test(key)) problems.push("CHECKER_PRIVATE_KEY: must be a 0x-prefixed 32-byte hex key");
  if (signerUrl && !url.test(signerUrl)) problems.push("CHECKER_SIGNER_URL: must be a URL");
  const settings = {
    production,
    host: get("CHECKER_HOST") ?? "127.0.0.1",
    port: Number(need("CHECKER_PORT", /^\d{1,5}$/, "a port", "4100")),
    token: need("CHECKER_TOKEN", /^\S{32,}$/, "at least 32 characters"),
    witnessUrl: need("WITNESS_CHECKER_URL", /^postgres(ql)?:\/\//, "a URL that starts with postgres://"),
    confirmations: Number(need("X402_CONFIRMATIONS", /^[1-9]\d{0,3}$/, "a number from 1 to 9999", "10")),
    responseSigner: need("RESPONSE_SIGNER", /^0x[0-9a-fA-F]{40}$/, "an address").toLowerCase() as Address,
  };
  const keepers = get("KEEPER_URLS")?.split(",").map((one) => one.trim()) ?? null;
  if (keepers && (keepers.length !== 2 || keepers.some((one) => !url.test(one)))) problems.push("KEEPER_URLS: must be two URLs with a comma between them");
  const pin = parsePin(need("OPERATOR_LIST", /^[1-9]\d{0,8}:0x[0-9a-f]{64}$/, "a version and a hash, like 1:0x…"));
  const urls = ["CHECKER_RPC_URL", "CHECKER_RPC_URL_SECOND"].map((name) => need(name, url, "a URL"));
  if (urls.every((u) => URL.canParse(u)) && new URL(urls[0] as string).host === new URL(urls[1] as string).host) problems.push("CHECKER_RPC_URL_SECOND: must be another provider than CHECKER_RPC_URL, because it checks what that one says");
  if (production) {
    if (!keepers) problems.push("KEEPER_URLS: required in production, because no paid response counts without both keepers");
    if (keepers?.some((one) => !one.startsWith("https://"))) problems.push("KEEPER_URLS: https URLs are required in production");
    if (key) problems.push("CHECKER_PRIVATE_KEY: refused in production. The key has to stay in a service of its own: use CHECKER_SIGNER_URL");
    if (signerUrl && !signerUrl.startsWith("https://")) problems.push("CHECKER_SIGNER_URL: an https URL is required in production");
    if (urls.some((u) => !u.startsWith("https://"))) problems.push("CHECKER_RPC_URL and CHECKER_RPC_URL_SECOND: https URLs are required in production");
    // Together they could decide alone, which is what this program is there to prevent.
    for (const name of ["ORACLE_PRIVATE_KEY", "HISTORY_PRIVATE_KEY", "HISTORY_SIGNER_URL", "X402_FACILITATOR_PRIVATE_KEY", "WITNESS_DATABASE_URL", "DATABASE_URL"]) if (get(name)) problems.push(`${name}: belongs to the API. The checker must not run with its settings`);
  }
  if (problems.length || !pin) throw new Error(`Invalid configuration:\n${problems.map((p) => `  ${p}`).join("\n")}`);
  const { chain } = loadChain({ CHAIN_ID: get("CHAIN_ID"), USDG_ADDRESS: get("USDG_ADDRESS"), HTTP_TIMEOUT_MS: get("HTTP_TIMEOUT_MS") });
  return {
    ...settings, keeperUrls: keepers as [string, string] | null, pin, key: (key as Hex | undefined) ?? null, signer: signerUrl ? { url: signerUrl, token: get("CHECKER_SIGNER_TOKEN") } : null,
    chains: urls.map((rpcUrl) => ({ ...chain, rpcUrl })) as [ChainConfig, ChainConfig],
  };
}
