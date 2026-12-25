import type { ReactNode } from "react";
import { MAINNET_ID, NETWORK } from "@/lib/network";

/** No public explorer knows the transactions of a test chain, so there it is only text, with the hash as its title. */
export function ExplorerLink({ href, title, children }: { href: string; title: string; children: ReactNode }) {
  if (NETWORK.chainId !== MAINNET_ID) return <span title={title}>{children}</span>;
  return <a className="link" href={href} target="_blank" rel="noreferrer">{children}</a>;
}
