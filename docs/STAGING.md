# Staging: a demo for colleagues

`pnpm stack:staging` runs the whole of KYRO for people who are somewhere else. It is a demo. It is not secure enough for anything of value, and it says nothing about whether KYRO is ready for production.

| | |
| --- | --- |
| Chain | A private one with ID `846630999`. Robinhood Chain is `4663`. A payment signed here is worth nothing there |
| Money | Test USDG and prices that were made up. The website pays from a shared test wallet, whose key stays on the server |
| Keys | All made at random at every start, and used nowhere else. **Never put real assets on any of them** |
| Data | Gone when it stops |

## Start

It needs Node 22.21, pnpm 10 and the programs of Postgres 16, on Linux or macOS.

```bash
pnpm install
STAGING_URL=https://staging.example.com STAGING_PASSWORD='at least 12 characters' pnpm stack:staging
```

Without settings it runs on `http://localhost:8080`, for this machine only and without a password. When it is ready it prints the command that runs both demo agents.

| Setting | |
| --- | --- |
| `STAGING_URL` | The address in the browser, without a path. `https://`, unless it is localhost |
| `STAGING_PASSWORD` | Required as soon as others can reach it, also for the public demo. The browser asks for it. Any user name will do |
| `STAGING_ACCESS` | `password`, or `public` to let visitors in without the password, see below [password] |
| `STAGING_HOST`, `STAGING_PORT` | Where the one public port listens [127.0.0.1] [8080] |
| `STAGING_API_PORT`, `STAGING_WEB_PORT` | Ports on this machine only [4100] [3100] |
| `STAGING_WEBSITE` | A folder with the website built already, as `Dockerfile` makes it. Without it the website is built at every start |
| `STAGING_DEMO_AGENTS` | `true` runs both demo agents once, as soon as everything is ready |

## In a container

`Dockerfile` has everything in one image, for a host with 0.5 GB of memory and one CPU. The website is built into the image with stand-ins, and every start puts its own address and keys in their place. Both demo agents run at the start. Do not run `pnpm demo` in a container that small: pnpm and tsx take more memory than the agents, and the whole stack would be stopped.

```bash
docker build -t kyro-staging .
docker run --memory 512m --cpus 1 -p 127.0.0.1:8080:8080 -e STAGING_HOST=0.0.0.0 -e STAGING_URL=https://staging.example.com -e STAGING_PASSWORD kyro-staging
```

## What others can reach

One port. Put something that ends TLS in front of it, which sends everything on and keeps the `Authorization` header.

- `/` is the website, and `/api/` is the API with its MCP server at `/api/mcp`.
- `/rpc` is the test chain. It reads, and takes transactions that are signed already. The commands with which anvil is administered are refused, and so is `eth_sendTransaction`.
- `/healthz` answers without the password, for the hosting service.

The databases, the witness, the checker, the keepers and the chain itself listen on this machine only. Leave their ports closed.

While the stack starts, the port shows a page that says so and that opens the website by itself. `/healthz` answers 503 until everything is ready.

## The public demo

With `STAGING_ACCESS=public` nobody is asked for a password. What is not in the first column still needs it, in a Basic `Authorization` header. Without it the answer is a 403 that says so.

| Open to everybody | Needs the password | Closed to everybody |
| --- | --- | --- |
| The website | The MCP server, `/api/mcp` | The commands with which anvil is administered |
| Stats, receipts, operators, oracle info, and the documents of the API | "From URL" and lookups at the SEC, which make the server fetch something | `eth_sendTransaction` |
| Checking a response, and the few chain reads that it needs | `eth_sendRawTransaction`, and all other chain reads | |
| Sandbox calls, paid for by the test wallet | Everything else | |

**The test wallet.** Its key stays in the process that listens on the port. The website gets the key of a *ticket*: an address that holds nothing. The page signs with it as if it paid, and the gateway makes the same payment from the wallet. It does so only for at most 0.05 test USDG, to the vault of this stack, on chain `846630999`. Every visitor can read the key of the ticket. All that it is good for is asking for such a payment, within the limits.

**Limits**, for one visitor and for all together: 600 and 3000 page files a minute, 300 and 1200 reads, 60 and 240 calls, 600 and 2400 chain reads, 12 and 40 payments (300 and 1500 a day), and 10 and 300 wrong passwords. Whoever has the password is held only to those for payments and wrong passwords. The counts start again when the stack does.

**Who is one visitor.** `X-Forwarded-For` is ignored, because anybody can write into it. `X-Real-IP` counts if the connection comes from a private address, as the one of a hosting service's proxy does. So use this only behind a proxy that sets `X-Real-IP` itself and replaces what a visitor sent. If yours does not, a visitor can pass for many, and only the limits for all together hold. People in one office can count as one visitor. Somebody who uses up the limits for all makes the others wait: this does not stop an attack by many machines.

## The website on Vercel

The website can also run as a Vercel preview, with this stack as its backend. The browser then talks to the preview only. Its server passes `/api` and `/rpc` on to the stack, and adds the password (`apps/web/lib/backend.ts`).

- Project settings: root directory `apps/web` with files outside it included, Node 22, production branch `main`, Vercel Authentication on for all deployments, and system environment variables exposed. `apps/web/vercel.json` has the rest.
- Variables, for Preview and this branch only: everything in `canon-staging-website.env`, whose path the stack prints, and `BACKEND_PASSWORD`, which is `STAGING_PASSWORD`. Mark that one as sensitive. **Never give it a name that starts with `NEXT_PUBLIC_`**: those are readable by every visitor.
- After a restart of the stack the variables are out of date. Set them again and redeploy.
- A hosted build stops if a variable is missing, if it is not for chain `846630999`, for production, and for any other branch (`apps/web/lib/hosted.ts`). `vercel.json` also turns off automatic deployments for all other branches. A branch without this file is not covered by it.
- Whoever can open the preview can use the backend without its password. So access to the preview has to stay protected.

## Good to know

- The addresses and keys are new after every restart, and the website gets the new ones. So an open page has to be reloaded.
- An empty block every 30 seconds keeps the data fresh. Only the last 200 states of the chain stay on the disk, in `~/.foundry/anvil/tmp`, a few hundred MB that are still there after a stop. Blocks, receipts and events are all kept, so an old payment can still be verified. Delete it when nothing runs, or start in a new container each time.
- The demo agents run on the machine of the stack. They do not send the shared password, so they cannot come in from outside.
- "From URL" in the sandbox makes the server fetch a public address. In the public demo it needs the password.
