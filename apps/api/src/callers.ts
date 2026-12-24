import { isIPv4, isIPv6 } from "node:net";

/** Hosting ranges in which one /64 is split between customers, and the size of one customer's part. */
export interface SharedRange {
  network: bigint;
  prefix: number;
  unit: number;
}

function toBits(address: string): bigint {
  const [head = "", tail] = address.replace(/(\d+)\.(\d+)\.(\d+)\.(\d+)$/, (_, a, b, c, d) => `${((+a << 8) | +b).toString(16)}:${((+c << 8) | +d).toString(16)}`).split("::");
  const groups = (part: string) => (part ? part.split(":") : []);
  const [left, right] = [groups(head), groups(tail ?? "")];
  const all = [...left, ...Array<string>(tail === undefined ? 0 : 8 - left.length - right.length).fill("0"), ...right];
  return all.reduce((bits, group) => (bits << 16n) | BigInt(`0x${group}`), 0n);
}
const masked = (bits: bigint, prefix: number) => (bits >> BigInt(128 - prefix)) << BigInt(128 - prefix);
function toText(bits: bigint): string {
  const groups = Array.from({ length: 8 }, (_, i) => ((bits >> BigInt(112 - 16 * i)) & 0xffffn).toString(16));
  return groups.join(":").replace(/(^|:)0(:0)+$/, "::");
}

/** Reads `2001:db8::/32=124, ...`: in this range, each /124 is a separate customer. Null if it is malformed. */
export function parseSharedRanges(text: string): SharedRange[] | null {
  const ranges: SharedRange[] = [];
  for (const entry of text.split(",").map((e) => e.trim()).filter(Boolean)) {
    const [, address = "", prefix, unit] = /^([0-9a-f:.]+)\/(\d{1,3})=(\d{1,3})$/i.exec(entry) ?? [];
    const range = { prefix: Number(prefix), unit: Number(unit) };
    // A /64 is the normal unit, so a larger one would only make strangers share.
    if (!isIPv6(address) || range.prefix < 16 || range.prefix > 128 || range.unit <= 64 || range.unit > 128 || range.unit < range.prefix) return null;
    ranges.push({ ...range, network: masked(toBits(address), range.prefix) });
  }
  return ranges;
}

export interface Caller {
  /** The addresses that count as one caller: an IPv4 address, or an IPv6 /64, which is what one home or machine gets. */
  unit: string;
  /** The IPv6 /48 around it, the most that one customer of a provider normally gets. Null for IPv4. */
  site: string | null;
}

export function callerOf(ip: string, shared: SharedRange[]): Caller {
  const address = ip.replace(/%.*$/, "");
  if (isIPv4(address)) return { unit: address, site: null };
  if (!isIPv6(address)) return { unit: ip, site: null };
  const bits = toBits(address);
  if (bits >> 32n === 0xffffn) return { unit: [24n, 16n, 8n, 0n].map((shift) => (bits >> shift) & 0xffn).join("."), site: null };
  const prefix = shared.find((range) => masked(bits, range.prefix) === range.network)?.unit ?? 64;
  return { unit: `${toText(masked(bits, prefix))}/${prefix}`, site: `${toText(masked(bits, 48))}/48` };
}
