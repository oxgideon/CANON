// The website as a hosted preview: what may be built, and what its server passes on to the backend.
import { readFileSync } from "node:fs";
import { type IncomingMessage, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { toBackend } from "../lib/backend";
import { PREVIEW_BRANCH, PREVIEW_CHAIN_ID, backendOf, isHosted, previewProblems } from "../lib/hosted";

const PASSWORD = "a long: password";
const BASIC = `Basic ${Buffer.from(`website:${PASSWORD}`).toString("base64")}`;
const ADDRESS = `0x${"12".repeat(20)}`;
const GOOD: Record<string, string> = {
  VERCEL: "1", VERCEL_ENV: "preview", VERCEL_GIT_COMMIT_REF: PREVIEW_BRANCH, BACKEND_URL: "https://staging.test", BACKEND_PASSWORD: PASSWORD,
  NEXT_PUBLIC_API_URL: "/api", NEXT_PUBLIC_RPC_URL: "/rpc", NEXT_PUBLIC_CHAIN_ID: PREVIEW_CHAIN_ID, NEXT_PUBLIC_CANON_SIGNER: ADDRESS, NEXT_PUBLIC_CANON_VAULT: ADDRESS,
  NEXT_PUBLIC_TEST_TOKEN: ADDRESS, NEXT_PUBLIC_OPERATOR_LIST: `1:0x${"ab".repeat(32)}`, NEXT_PUBLIC_TEST_WALLET_KEY: `0x${"cd".repeat(32)}`,
};
const text = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

describe("what may be built for a hosted preview", () => {
  it("is the staging branch with everything set, and nothing with one setting missing", () => {
    expect(previewProblems(GOOD)).toEqual([]);
    for (const name of Object.keys(GOOD).filter((n) => n !== "VERCEL")) {
      expect(previewProblems({ ...GOOD, [name]: undefined }).join(), name).toContain(name);
      expect(previewProblems({ ...GOOD, [name]: "" }), name).not.toEqual([]);
    }
  });
  it("is never the real chain, production or another branch", () => {
    const wrong = {
      NEXT_PUBLIC_CHAIN_ID: ["4663", "46630", "846630999 ", "0x1237"], NEXT_PUBLIC_RPC_URL: ["https://rpc.mainnet.chain.robinhood.com", "/rpc/"], NEXT_PUBLIC_API_URL: ["https://staging.test/api", "http://localhost:4000"],
      VERCEL_ENV: ["production", "development"], VERCEL_GIT_COMMIT_REF: ["main", `${PREVIEW_BRANCH}-2`], BACKEND_URL: ["http://staging.test", "http://localhost:8080", "https://staging.test/api", "https://me:pw@staging.test", "staging.test"], BACKEND_PASSWORD: ["short"],
    };
    for (const [name, values] of Object.entries(wrong)) for (const value of values) expect(previewProblems({ ...GOOD, [name]: value }), `${name}=${value}`).not.toEqual([]);
  });
  it("has no public setting with the password in it, and never prints a value", () => {
    for (const leak of [PASSWORD, `x${BASIC}`, encodeURIComponent(PASSWORD), Buffer.from(PASSWORD).toString("base64")]) {
      const problems = previewProblems({ ...GOOD, NEXT_PUBLIC_OTHER: leak }).join();
      expect(problems).toContain("NEXT_PUBLIC_OTHER contains BACKEND_PASSWORD");
      expect(problems).not.toContain(leak);
    }
  });
  it("is checked whenever anything says that the build is hosted, and not for the local ones", () => {
    expect([{ VERCEL: "1" }, { VERCEL_ENV: "production" }, { CANON_HOSTED_PREVIEW: "1" }].map(isHosted)).toEqual([true, true, true]);
    expect(isHosted({ NODE_ENV: "production" })).toBe(false);
  });
  it("agrees with vercel.json and with the staging stack", () => {
    const vercel = JSON.parse(text("../vercel.json"));
    expect(vercel.git.deploymentEnabled).toEqual({ "**": false, [PREVIEW_BRANCH]: true });
    expect(vercel.buildCommand).toContain("CANON_HOSTED_PREVIEW=1 ");
    expect(text("../../api/test/staging-website.ts").replaceAll("_", "")).toContain(`STAGINGCHAINID = ${PREVIEW_CHAIN_ID};`);
    expect(text("../../api/test/staging-stack.ts")).toMatch(/import \{.*\bSTAGING_CHAIN_ID\b.*\} from "\.\/staging-website\.js"/);
    expect(text("../../api/test/staging-stack.ts")).toContain("process.env.LOCAL_CHAIN_ID = String(STAGING_CHAIN_ID);");
  });
});

describe("passing on to the backend", () => {
  const seen: { method?: string; url?: string; headers: IncomingMessage["headers"]; body: string }[] = [];
  let env: Record<string, string>;
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const part of request) body += part;
    seen.push({ method: request.method, url: request.url, headers: request.headers, body });
    if (request.url === "/api/away") return void response.writeHead(302, { location: "https://elsewhere.test/" }).end();
    if (request.url === "/api/closed") return void response.writeHead(401, { "www-authenticate": "Basic" }).end("no");
    response.writeHead(request.url === "/api/pay" ? 402 : 200, {
      "content-type": "application/json", "cache-control": "public, max-age=600", "set-cookie": "a=b", server: "secret-host", "payment-required": "terms", "payment-response": "paid", "x-canon-receipt": "r1", "retry-after": "2", "mcp-session-id": "s1",
    });
    response.end('{"ok":true}');
  });
  beforeAll(async () => {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    env = { BACKEND_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, BACKEND_PASSWORD: PASSWORD };
  });
  afterAll(() => void server.close());
  const ask = (path: string, init?: RequestInit) => toBackend(new Request(`https://preview.test${path}`, init), env);

  it("adds the password, and sends on only what the API reads", async () => {
    await ask("/api/v1/normalize?a=%2F1", {
      method: "POST", body: '{"a":"é"}',
      headers: { "content-type": "application/json", "payment-signature": "p", "x-canon-retrieval-nonce": "n", "mcp-session-id": "m", cookie: "_vercel_jwt=x", authorization: "Bearer visitor", "x-vercel-id": "v", "x-forwarded-for": "1.2.3.4", "x-vercel-protection-bypass": "b" },
    });
    const { method, url, headers, body } = seen.at(-1)!;
    expect({ method, url, body }).toEqual({ method: "POST", url: "/api/v1/normalize?a=%2F1", body: '{"a":"é"}' });
    expect(headers).toMatchObject({ authorization: BASIC, "content-type": "application/json", "payment-signature": "p", "x-canon-retrieval-nonce": "n", "mcp-session-id": "m" });
    for (const name of ["cookie", "x-vercel-id", "x-forwarded-for", "x-vercel-protection-bypass"]) expect(headers[name], name).toBeUndefined();
  });
  it("gives back the answer with what a payment needs, and lets no cache keep it", async () => {
    const answer = await ask("/api/pay");
    expect([answer.status, await answer.json()]).toEqual([402, { ok: true }]);
    expect(Object.fromEntries(answer.headers)).toEqual({ "cache-control": "no-store", "content-type": "application/json", "payment-required": "terms", "payment-response": "paid", "x-canon-receipt": "r1", "retry-after": "2", "mcp-session-id": "s1" });
  });
  it("follows no redirect, never asks a visitor for the password, and tells nobody where the backend is", async () => {
    for (const path of ["/api/away", "/api/closed"]) {
      const answer = await ask(path);
      expect([answer.status, answer.headers.get("location"), answer.headers.get("www-authenticate")], path).toEqual([502, null, null]);
    }
    const down = await toBackend(new Request("https://preview.test/api"), { ...env, BACKEND_URL: "http://127.0.0.1:1" });
    expect([down.status, await down.json()]).toEqual([502, { error: { code: "BACKEND_DOWN", message: "The backend could not be reached" } }]);
  });
  it("reaches nothing but /api and /rpc of the backend", async () => {
    const before = seen.length;
    for (const path of ["/", "/healthz", "/api/../healthz", "/api/%2e%2e/sandbox", "/rpc/x", "/apis"]) expect((await ask(path)).status, path).toBe(404);
    expect(seen).toHaveLength(before);
    await ask("/api//elsewhere.test/x");
    expect(seen.at(-1)!.url).toBe("/api//elsewhere.test/x");
  });
  it("does nothing without a backend, over plain HTTP, or in production", async () => {
    for (const more of [{ BACKEND_URL: "" }, { BACKEND_PASSWORD: "" }, { BACKEND_URL: "http://staging.test" }, { VERCEL_ENV: "production" }]) expect((await toBackend(new Request("https://preview.test/api"), { ...env, ...more })).status).toBe(503);
    expect(backendOf({ ...env, VERCEL: "1" })).toBeNull();
  });
});
