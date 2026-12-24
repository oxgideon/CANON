import { type Socket, connect, createServer } from "node:net";

/** Stands between a client and a server. `fault` is asked about every piece of data, and may lose it. */
export async function startProxy(first: number) {
  const sockets = new Set<Socket>();
  const proxy = {
    port: 0,
    /** The port that new connections go to. */
    target: first,
    /** `cut` loses the data and the connection. `hold` loses only the data, as a network that went silent would. */
    fault: (_from: "client" | "server", _data: Buffer): "pass" | "cut" | "hold" => "pass",
    cutAll: () => sockets.forEach((s) => s.destroy()),
    close: () => {
      proxy.cutAll();
      server.close();
    },
  };
  const server = createServer((client) => {
    const upstream = connect(proxy.target, "127.0.0.1");
    for (const [from, to, who] of [[client, upstream, "client"], [upstream, client, "server"]] as const) {
      sockets.add(from);
      from.on("error", () => {});
      from.on("close", () => (sockets.delete(from), to.destroy()));
      from.on("data", (data) => {
        const what = proxy.fault(who, data);
        if (what === "pass") to.write(data);
        if (what === "cut") (from.destroy(), to.destroy());
      });
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  proxy.port = (server.address() as { port: number }).port;
  return proxy;
}
