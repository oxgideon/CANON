import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { x402Facilitator } from "@x402/core/facilitator";
import { toFacilitatorEvmSigner } from "@x402/evm";
import { ExactEvmScheme } from "@x402/evm/exact/facilitator";
import { type Hex, createWalletClient, http, publicActions } from "viem";
import { privateKeyToAccount } from "viem/accounts";

type Route = "supported" | "verify" | "settle";

/**
 * The official x402 facilitator code behind its HTTP protocol, on this machine. It exercises our HTTP client and
 * failure handling. It says nothing about whether any hosted facilitator works.
 */
export async function startFacilitator(rpcUrl: string, key: Hex, token: string, network: `eip155:${number}` = "eip155:4663") {
  const chain = { id: 4663, name: "local", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [rpcUrl] } } };
  const wallet = createWalletClient({ account: privateKeyToAccount(key), chain, transport: http(rpcUrl) }).extend(publicActions);
  const facilitator = new x402Facilitator().register(network, new ExactEvmScheme(toFacilitatorEvmSigner({ ...wallet, address: wallet.account.address } as never)));
  const state = { calls: [] as Route[], unauthorized: 0 };
  let failure: { route: Route; status: number; afterSettling: boolean } | null = null;
  let lie: string | null = null;

  const server = createServer(async (request, response) => {
    const route = request.url?.slice(1) as Route;
    const send = (status: number, body: unknown) => response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    state.calls.push(route);
    if (request.headers.authorization !== `Bearer ${token}`) {
      state.unauthorized++;
      return send(401, { error: "unauthorized" });
    }
    let text = "";
    for await (const chunk of request) text += chunk;
    const fail = failure?.route === route ? failure : null;
    if (fail) failure = null;
    if (fail && !fail.afterSettling) return send(fail.status, { error: "unavailable" });
    if (route === "supported") return send(200, facilitator.getSupported());
    const { paymentPayload, paymentRequirements } = JSON.parse(text);
    const result = await facilitator[route](paymentPayload, paymentRequirements);
    if (fail) return send(fail.status, { error: "bad gateway" });
    if (route === "settle" && lie) {
      const transaction = lie;
      lie = null;
      return send(200, { ...result, transaction });
    }
    return send(200, result);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return Object.assign(state, {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    failNext: (route: Route, status: number, { afterSettling = false } = {}) => void (failure = { route, status, afterSettling }),
    lieAboutNextTransaction: (hash: string) => void (lie = hash),
    close: () => void (server.closeAllConnections(), server.close()),
  });
}
