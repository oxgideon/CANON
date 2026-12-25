# Staging: a demo for colleagues

`pnpm stack:staging` runs the whole of CANON for people who are somewhere else. It is a demo. It is not secure enough for anything of value, and it says nothing about whether CANON is ready for production.

| | |
| --- | --- |
| Chain | A private one with ID `846630999`. Robinhood Chain is `4663`. A payment signed here is worth nothing there |
| Money | Test USDG and prices that were made up. The website pays from a shared test wallet, whose key every visitor can read |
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
| `STAGING_PASSWORD` | Required as soon as others can reach it. The browser asks for it. Any user name will do |
| `STAGING_HOST`, `STAGING_PORT` | Where the one public port listens [127.0.0.1] [8080] |
| `STAGING_API_PORT`, `STAGING_WEB_PORT` | Ports on this machine only [4100] [3100] |

## What others can reach

One port. Put something that ends TLS in front of it, which sends everything on and keeps the `Authorization` header.

- `/` is the website, and `/api/` is the API with its MCP server at `/api/mcp`.
- `/rpc` is the test chain. It reads, and takes transactions that are signed already. The commands with which anvil is administered are refused, and so is `eth_sendTransaction`.
- `/healthz` answers without the password, for the hosting service.

The databases, the witness, the checker, the keepers and the chain itself listen on this machine only. Leave their ports closed.

## The website on Vercel

The website can also run as a Vercel preview, with this stack as its backend. The browser then talks to the preview only. Its server passes `/api` and `/rpc` on to the stack, and adds the password (`apps/web/lib/backend.ts`).

- Project settings: root directory `apps/web` with files outside it included, Node 22, production branch `main`, Vercel Authentication on for all deployments, and system environment variables exposed. `apps/web/vercel.json` has the rest.
- Variables, for Preview and this branch only: everything in `canon-staging-website.env`, whose path the stack prints, and `BACKEND_PASSWORD`, which is `STAGING_PASSWORD`. Mark that one as sensitive. **Never give it a name that starts with `NEXT_PUBLIC_`**: those are readable by every visitor.
- After a restart of the stack the variables are out of date. Set them again and redeploy.
- A hosted build stops if a variable is missing, if it is not for chain `846630999`, for production, and for any other branch (`apps/web/lib/hosted.ts`). `vercel.json` also turns off automatic deployments for all other branches. A branch without this file is not covered by it.
- Whoever can open the preview can use the backend without its password. So access to the preview has to stay protected.

## Good to know

- The addresses and keys are new after every restart, and the website is built again with them. So an open page has to be reloaded.
- An empty block every 30 seconds keeps the data fresh. That writes about 0.7 GB a day to `~/.foundry/anvil/tmp`, which stays there after a stop. Delete it when nothing runs, or start in a new container each time.
- The demo agents run on the machine of the stack. They do not send the shared password, so they cannot come in from outside.
- "From URL" in the sandbox makes the server fetch a public address.
