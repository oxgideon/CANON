import { lookup as dnsLookup } from "node:dns";
import { BlockList, isIP } from "node:net";
import { Agent, type Dispatcher, EnvHttpProxyAgent, request, setGlobalDispatcher } from "undici";
import { keccak256 } from "viem";
import type { Source } from "./envelope.js";
import { CanonError } from "./errors.js";

export interface FetchedDocument {
  text: string;
  source: Source;
}

export interface HttpOptions {
  timeoutMs: number;
  maxBytes: number;
  /** Route through HTTPS_PROXY. The proxy then resolves DNS and must block internal destinations itself. */
  useEnvProxy: boolean;
}

export const DEFAULT_HTTP: HttpOptions = { timeoutMs: 10_000, maxBytes: 2_000_000, useEnvProxy: false };

const blocked = new BlockList();
for (const [net, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
  ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const)
  blocked.addSubnet(net, prefix, "ipv4");
const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");
for (const [net, prefix] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]] as const)
  blocked.addSubnet(net, prefix, "ipv6");

export function isPublicAddress(ip: string): boolean {
  if (isIP(ip) === 4) return !blocked.check(ip, "ipv4");
  // Only global unicast is allowed, which also excludes IPv4-mapped, NAT64, ULA and link-local ranges.
  return isIP(ip) === 6 && globalV6.check(ip, "ipv6") && !blocked.check(ip, "ipv6");
}

// Checked at connect time on the address actually dialled, so DNS rebinding cannot get past it.
const publicOnly = new Agent({
  connect: {
    lookup(hostname, options, callback) {
      dnsLookup(hostname, { ...options, all: true }, (error, addresses) => {
        if (error) return callback(error, "", 0);
        const first = addresses[0];
        if (!first || addresses.some((a) => !isPublicAddress(a.address)))
          return callback(new CanonError("URL_NOT_ALLOWED", "URL resolves to a non-public address"), "", 0);
        if (options.all) (callback as unknown as (e: null, a: typeof addresses) => void)(null, addresses);
        else callback(null, first.address, first.family);
      });
    },
  },
});
let envProxy: Dispatcher | undefined;

/**
 * Sends every global fetch (RPC, facilitator) through HTTPS_PROXY. NODE_USE_ENV_PROXY is not enough here,
 * because loading undici replaces the dispatcher that Node sets up for it.
 */
export function useEnvironmentProxy(): void {
  setGlobalDispatcher((envProxy ??= new EnvHttpProxyAgent()));
}

export function assertPublicHttpsUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new CanonError("URL_NOT_ALLOWED", "URL is not valid");
  }
  if (url.protocol !== "https:") throw new CanonError("URL_NOT_ALLOWED", "Only https URLs are allowed");
  if (url.username || url.password) throw new CanonError("URL_NOT_ALLOWED", "URLs must not contain credentials");
  if (url.port) throw new CanonError("URL_NOT_ALLOWED", "Only the default https port is allowed");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host) ? !isPublicAddress(host) : !host.includes(".") || /\.(local|internal|localhost)\.?$/i.test(host))
    throw new CanonError("URL_NOT_ALLOWED", "URL does not point to a public host");
  return url;
}

/** Fetches a public HTTPS document with limits on size, time, redirects and destination. */
export async function fetchDocument(
  rawUrl: string,
  options: HttpOptions,
  extra: { name?: string; maxAgeSeconds: number; role?: Source["role"]; headers?: Record<string, string>; redactParams?: string[] },
): Promise<FetchedDocument> {
  const dispatcher = options.useEnvProxy ? (envProxy ??= new EnvHttpProxyAgent()) : publicOnly;
  const started = Date.now();
  const signal = AbortSignal.timeout(options.timeoutMs);
  let url = assertPublicHttpsUrl(rawUrl);
  const origin = url.origin;
  try {
    for (let hop = 0; hop <= 3; hop++) {
      const response = await request(url, {
        dispatcher,
        signal,
        headers: {
          accept: "*/*",
          "user-agent": "CANON-Oracle/0.1",
          // Provider keys must not follow a redirect to another site.
          ...(url.origin === origin ? extra.headers : undefined),
        },
      });
      const location = response.headers.location;
      if ([301, 302, 303, 307, 308].includes(response.statusCode) && typeof location === "string") {
        await response.body.dump();
        url = assertPublicHttpsUrl(new URL(location, url).href);
        continue;
      }
      if (response.statusCode !== 200) {
        await response.body.dump();
        if (response.statusCode === 404) throw new CanonError("NOT_FOUND", `${url.hostname} has no such document`);
        throw new CanonError("UPSTREAM_UNAVAILABLE", `${url.hostname} responded with HTTP ${response.statusCode}`);
      }
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of response.body as AsyncIterable<Buffer>) {
        size += chunk.length;
        if (size > options.maxBytes)
          throw new CanonError("PAYLOAD_TOO_LARGE", `Document exceeds ${options.maxBytes} bytes`);
        chunks.push(chunk);
      }
      const bytes = Buffer.concat(chunks);
      const modified = Date.parse(String(response.headers["last-modified"] ?? ""));
      const locator = new URL(url);
      for (const param of extra.redactParams ?? []) locator.searchParams.delete(param);
      return {
        text: decode(bytes, String(response.headers["content-type"] ?? "")),
        source: {
          name: extra.name ?? url.hostname,
          type: "web",
          role: extra.role ?? "data",
          locator: locator.href,
          fetchedAt: new Date().toISOString(),
          observedAt: Number.isNaN(modified) ? null : new Date(modified).toISOString(),
          maxAgeSeconds: extra.maxAgeSeconds,
          latencyMs: Date.now() - started,
          blockNumber: null,
          contentHash: keccak256(bytes),
        },
      };
    }
    throw new CanonError("UPSTREAM_UNAVAILABLE", "Too many redirects");
  } catch (error) {
    for (let e = error; e instanceof Error; e = e.cause as Error) if (e instanceof CanonError) throw e;
    const reason = signal.aborted ? "timed out" : "could not be reached";
    throw new CanonError("UPSTREAM_UNAVAILABLE", `${url.hostname} ${reason}`, { cause: error });
  }
}

function decode(bytes: Buffer, contentType: string): string {
  const declared =
    /charset="?([\w-]+)/i.exec(contentType)?.[1] ??
    /^<\?xml[^>]*encoding=["']([\w-]+)/i.exec(bytes.subarray(0, 200).toString("latin1"))?.[1] ??
    "utf-8";
  try {
    return new TextDecoder(declared, { fatal: true }).decode(bytes);
  } catch (error) {
    throw new CanonError("PARSE_FAILED", `Document is not valid ${declared} text`, { cause: error });
  }
}
