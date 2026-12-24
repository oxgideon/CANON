import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";

export interface RpcCall { id: number; method: string; params: any[] }
/** Decides what happens to a call: pass it on, never answer, or answer with an error. `after` passes it on and then loses the answer. */
export type Verdict = "pass" | "drop" | "refuse" | "after";

/** Sits between the API and the chain, so that tests can lose messages without any hook in the product. */
export async function rpcProxy(target: string, judge: (call: RpcCall) => Verdict | Promise<Verdict> = () => "pass") {
  const state = {
    judge, calls: [] as RpcCall[],
    /** Changes an answer, as a provider that is wrong or lies would. If it throws, there is no answer. */
    alter: null as ((call: RpcCall, result: unknown) => unknown) | null,
  };
  const server: Server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const parsed = JSON.parse(body) as RpcCall | RpcCall[];
    const calls = Array.isArray(parsed) ? parsed : [parsed];
    state.calls.push(...calls);
    const verdicts = await Promise.all(calls.map((call) => state.judge(call)));
    if (verdicts.includes("drop")) return void request.socket.destroy();
    if (verdicts.includes("refuse")) return void response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: calls[0]!.id, error: { code: -32000, message: "refused by the test" } }));
    const answer = await fetch(target, { method: "POST", headers: { "content-type": "application/json" }, body }).then((r) => r.text(), () => null);
    if (answer === null || verdicts.includes("after")) return void request.socket.destroy();
    let sent = answer;
    if (state.alter) {
      try {
        const edit = (item: { id: number; result?: unknown }) => ("result" in item ? { ...item, result: state.alter!(calls.find(({ id }) => id === item.id) as RpcCall, item.result) } : item);
        const all = JSON.parse(answer);
        sent = JSON.stringify(Array.isArray(all) ? all.map(edit) : edit(all));
      } catch {
        return void request.socket.destroy();
      }
    }
    response.writeHead(200, { "content-type": "application/json" }).end(sent);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return Object.assign(state, { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => (server.closeAllConnections(), server.close()) });
}
