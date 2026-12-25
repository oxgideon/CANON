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

## Good to know

- The addresses and keys are new after every restart, and the website is built again with them. So an open page has to be reloaded.
- An empty block every 30 seconds keeps the data fresh. That writes about 0.7 GB a day to `~/.foundry/anvil/tmp`, which stays there after a stop. Delete it when nothing runs, or start in a new container each time.
- The demo agents run on the machine of the stack. They do not send the shared password, so they cannot come in from outside.
- "From URL" in the sandbox makes the server fetch a public address.
