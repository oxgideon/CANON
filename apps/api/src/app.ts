import { CanonError, ENDPOINT_PATHS, useEnvironmentProxy } from "@canon/core";
import cors from "@fastify/cors";
import helmet from "@fastify/helmet";
import rateLimit from "@fastify/rate-limit";
import { decodePaymentSignatureHeader, encodePaymentRequiredHeader, encodePaymentResponseHeader } from "@x402/core/http";
import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import { type LocalAccount } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { z } from "zod";
import type { Access } from "./access.js";
import { type Caller, callerOf } from "./callers.js";
import type { Config } from "./config.js";
import type { PaymentRow, Store } from "./db/store.js";
import { llmsTxt, openApi } from "./docs.js";
import type { ErrorBody } from "./errors.js";
import { handleMcp, mcpDataRequest } from "./mcp.js";
import { CanonService, type DataRequest, ENDPOINTS } from "./service.js";

declare module "fastify" {
  interface FastifyRequest {
    access: Access;
    caller: Caller;
    /** Over the shared limit, but may still collect a payment that is on record. */
    onlyRecorded: boolean;
    /** The payment on record that this request holds. Set only over the limit. */
    collecting: PaymentRow | null;
  }
}

const MAINTENANCE_INTERVAL_MS = 30_000;
/** Requests a minute for a payment on record, after the limit that a payer shares with neighbours is used up. */
const PAID_RETRIES = 10;
/** Requests a minute that one caller, over its limit, may make with a payment on record before the proof is checked. */
const PROOFS_PER_CALLER = 60;
/** Counters kept per limit. With few, a caller could flush out everyone's counters by changing address. */
const PER_MINUTE = { timeWindow: 60_000, cache: 200_000 };

const receiptsQuery = z.strictObject({
  limit: z.coerce.number().int().min(1).max(100).default(25),
  cursor: z.string().max(64).optional(),
  endpoint: z.enum(ENDPOINT_PATHS).optional(),
  paid: z.enum(["true", "false"]).transform((v) => v === "true").optional(),
});

const header = (request: FastifyRequest, name: string) => {
  const value = request.headers[name];
  return typeof value === "string" ? value : undefined;
};

/** What a request for data asks for, over REST or MCP. Null on every other route and tool, which nobody pays for. */
function dataRequest(request: FastifyRequest): DataRequest | null {
  const { url } = request.routeOptions;
  if (url === "/mcp") return mcpDataRequest(request.body);
  const endpoint = ENDPOINTS.find((e) => e.path === url);
  if (!endpoint) return null;
  const about = { endpoint, input: endpoint.method === "GET" ? request.query : request.body, nonce: header(request, "x-canon-nonce"), retrievalNonce: header(request, "x-canon-retrieval-nonce") };
  const text = header(request, "payment-signature");
  if (text === undefined) return about;
  try {
    return { ...about, payment: decodePaymentSignatureHeader(text) };
  } catch {
    return { ...about, payment: null };
  }
}

export async function buildApp(config: Config, store: Store, logStream?: { write(line: string): void }): Promise<{ app: FastifyInstance; service: CanonService }> {
  const { env } = config;
  if (env.OUTBOUND_USE_ENV_PROXY) useEnvironmentProxy();
  const app = Fastify({
    // Trusts only our own proxies' X-Forwarded-For entries, so callers cannot choose the IP they are limited by.
    trustProxy: env.TRUST_PROXY_HOPS > 0 ? (_address: string, hop: number) => hop < env.TRUST_PROXY_HOPS : false,
    bodyLimit: 4_000_000,
    logger: {
      level: env.LOG_LEVEL,
      ...(logStream && { stream: logStream }),
      redact: {
        paths: ["authorization", "cookie", '["payment-signature"]', '["x-canon-signature"]', '["x-canon-retrieval-nonce"]'].map((k) => `req.headers${k.startsWith("[") ? k : `.${k}`}`),
        censor: "[redacted]",
      },
      serializers: {
        // Viem errors quote the RPC URL, which often has an API key in its path.
        err(error: Error & { code?: string; shortMessage?: string }) {
          const secrets = [env.RPC_URL, env.X402_FACILITATOR_TOKEN, env.FINNHUB_API_KEY, env.TWELVE_DATA_API_KEY].filter((s) => s !== undefined);
          const scrub = (t: string) => secrets.reduce((out, secret) => out.replaceAll(secret, "[redacted]"), t);
          const causes: string[] = [];
          for (let e = error.cause; e instanceof Error && causes.length < 4; e = e.cause) causes.push(scrub(`${e.name}: ${(e as typeof error).shortMessage ?? e.message}`));
          return { type: error.name, code: error.code, message: scrub(error.shortMessage ?? error.message), stack: scrub(error.stack ?? ""), causes };
        },
      },
    },
  });

  let signer: LocalAccount;
  if (env.ORACLE_PRIVATE_KEY) signer = privateKeyToAccount(env.ORACLE_PRIVATE_KEY);
  else {
    signer = privateKeyToAccount(generatePrivateKey());
    app.log.warn({ signer: signer.address }, "ORACLE_PRIVATE_KEY is not set: signing with a temporary key that changes on restart");
  }
  if (!env.X402_ENFORCE) app.log.warn("X402_ENFORCE is false: data endpoints are free");
  const service = new CanonService(config, store, signer, app.log);

  await app.register(helmet, { contentSecurityPolicy: { directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] } }, crossOriginResourcePolicy: { policy: "cross-origin" } });
  await app.register(cors, {
    origin: config.corsOrigins,
    methods: ["GET", "POST", "DELETE"],
    exposedHeaders: ["PAYMENT-REQUIRED", "PAYMENT-RESPONSE", "X-Canon-Receipt", "Retry-After", "Mcp-Session-Id", "Mcp-Protocol-Version"],
  });
  // First limit: by IP and before any signature or chain work, at the highest tier's allowance.
  app.decorateRequest("access");
  app.decorateRequest("caller");
  app.decorateRequest("onlyRecorded", false);
  app.decorateRequest("collecting", null);
  app.addHook("onRequest", async (request) => void (request.caller = callerOf(request.ip, env.SHARED_IPV6_RANGES)));
  await app.register(rateLimit, { max: env.TIER_RATE_LIMITS[3], hook: "onRequest", ...PER_MINUTE, keyGenerator: (request) => request.caller.unit });
  const tierLimit = app.createRateLimit({
    ...PER_MINUTE,
    max: (request: FastifyRequest) => service.access.rateLimit(request.access.tier),
    keyGenerator: (request: FastifyRequest) => (request.access.tier > 0 ? `wallet:${request.access.wallet}` : request.caller.unit),
  });
  // One customer can hold a whole /48, which is 65,536 /64s. Together they get what the highest tier gets, which is
  // room for 100 ordinary homes in one /48, and no more than a caller could have by staking.
  const siteLimit = app.createRateLimit({ ...PER_MINUTE, max: env.TIER_RATE_LIMITS[3], keyGenerator: (request: FastifyRequest) => request.caller.site as string });
  const lookupLimit = app.createRateLimit({ ...PER_MINUTE, max: env.TIER_RATE_LIMITS[3], keyGenerator: (request: FastifyRequest) => request.caller.site ?? request.caller.unit });
  const proofLimit = app.createRateLimit({ ...PER_MINUTE, max: PROOFS_PER_CALLER, keyGenerator: (request: FastifyRequest) => request.caller.unit });
  const retryLimit = app.createRateLimit({ ...PER_MINUTE, max: PAID_RETRIES, keyGenerator: (request: FastifyRequest) => (request.collecting as PaymentRow).id });
  /**
   * Whether a request over the limit comes from someone who paid for exactly what it asks for. Anyone can make up a
   * payment header, so the payment must be on record with this signature, and the secret must be the payer's. Cheapest
   * check first. A made-up payment fails the first one, so it does not use up what a payer at the same address needs.
   */
  const isCollecting = async (request: FastifyRequest): Promise<boolean> => {
    const passes = async (limit: typeof retryLimit) => {
      const result = await limit(request);
      return result.isAllowed || !result.isExceeded;
    };
    const data = dataRequest(request);
    if (!data?.payment || !data.retrievalNonce || !(await passes(lookupLimit))) return false;
    request.collecting = await service.payments.collectable(data.payment);
    return request.collecting !== null && (await passes(proofLimit)) && service.proves(request.collecting, data) && (await passes(retryLimit));
  };
  // Second limit: by staking tier, on everything that does real work.
  const metered = {
    preHandler: async (request: FastifyRequest) => {
      request.access = await service.access.resolve(request.headers);
      const { access: { tier }, caller } = request;
      let result = await tierLimit(request);
      let scope = tier > 0 ? "" : ` It is shared by everyone at ${caller.unit}`;
      // Counted only if the first limit let the request pass, so one home cannot use up its neighbours' share alone.
      if ((result.isAllowed || !result.isExceeded) && tier === 0 && caller.site) {
        result = await siteLimit(request);
        scope = ` It is shared by everyone in ${caller.site}`;
      }
      if (result.isAllowed || !result.isExceeded) return;
      // Neighbours must not be able to keep a payer from a response that is already paid for.
      if (await isCollecting(request)) return void (request.onlyRecorded = true);
      throw new CanonError("RATE_LIMITED", `Limit of ${result.max} requests per minute reached; retry in ${result.ttlInSeconds}s.${scope}${scope && ". A staked wallet has its own limit"}`);
    },
  };

  app.setErrorHandler(async (error, request, reply) => {
    const { status, body, required } = await service.failure(error, dataRequest(request));
    if (required) return reply.status(status).header("PAYMENT-REQUIRED", encodePaymentRequiredHeader(required)).header("Cache-Control", "no-store").send(body);
    if (status >= 500) request.log[status === 500 ? "error" : "warn"]({ err: error }, "request failed");
    if (status === 429 && !reply.hasHeader("retry-after")) reply.header("Retry-After", "60");
    const { code } = (body as ErrorBody).error;
    if (code === "PAYMENT_IN_PROGRESS" || code === "PAYMENT_ERROR") reply.header("Retry-After", "2");
    return reply.status(status).header("Cache-Control", "no-store").send({ ...body, requestId: request.id });
  });
  app.setNotFoundHandler((request, reply) => reply.status(404).send({ error: { code: "NOT_FOUND", message: `No route ${request.method} ${request.url.split("?")[0]}` }, requestId: request.id }));

  for (const endpoint of ENDPOINTS) {
    app.route({
      method: endpoint.method, url: endpoint.path, ...metered,
      handler: async (request, reply) => {
        const { input, payment, nonce, retrievalNonce } = dataRequest(request) as DataRequest;
        if (payment === null) throw new CanonError("INVALID_REQUEST", "PAYMENT-SIGNATURE is not a valid x402 payment payload");
        const { envelope, receiptId, settlement } = await service.call(endpoint, input, {
          access: request.access, caller: request.caller.unit, onlyRecorded: request.onlyRecorded, transport: "rest", payment, nonce, retrievalNonce,
        });
        if (settlement) reply.header("PAYMENT-RESPONSE", encodePaymentResponseHeader(settlement));
        return reply.header("X-Canon-Receipt", receiptId).header("Cache-Control", "no-store").send(envelope);
      },
    });
  }

  app.post("/v1/verify", metered, (request) => service.verify(request.body));
  app.get("/v1/oracle/info", metered, () => service.info());
  app.get("/v1/operators", metered, () => service.operators());
  app.get("/v1/stats", metered, () => service.stats());
  app.get("/v1/receipts", metered, async (request) => {
    const { receipts, nextCursor } = await store.listReceipts(receiptsQuery.parse(request.query));
    return { receipts: receipts.map((r) => service.receiptView(r)), nextCursor };
  });
  app.get<{ Params: { id: string } }>("/v1/receipts/:id", metered, (request) => service.receipt(request.params.id));

  app.post("/mcp", metered, (request, reply) => handleMcp(service, request, reply));
  // There are no sessions, so there is no stream to open or close.
  app.route({ method: ["GET", "DELETE"], url: "/mcp", handler: (_, reply) => reply.status(405).header("Allow", "POST").send({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed" }, id: null }) });

  app.get("/health", async (_, reply) => {
    const within = <T>(work: Promise<T>) => Promise.race([work, new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timeout")), 3000).unref())]);
    const [database, rpcStatus, payments] = await Promise.all([
      within(store.ping()).then(() => "ok", () => "unavailable"),
      within(service.chain.assertChain().then(() => service.chain.client.getBlockNumber())).then((block) => ({ status: "ok", blockNumber: block.toString() }), () => ({ status: "unavailable", blockNumber: null })),
      service.payments.enforced ? within(service.payments.ready().then(() => service.payments.decider.identity())).then(() => "ready", () => "unavailable") : "disabled",
    ]);
    // Documents can still be normalized and verified without the RPC, so only the database decides the status code.
    const status = database !== "ok" ? "unavailable" : rpcStatus.status !== "ok" || payments === "unavailable" ? "degraded" : "ok";
    return reply.status(database === "ok" ? 200 : 503).send({ status, database, rpc: rpcStatus, payments });
  });
  const spec = openApi(config);
  const guide = llmsTxt(config);
  app.get("/openapi.json", () => spec);
  app.get("/llms.txt", (_, reply) => reply.type("text/plain; charset=utf-8").send(guide));

  let maintaining: Promise<void> | null = null;
  const maintain = () => (maintaining ??= service.maintain().catch((err) => app.log.error({ err }, "payment housekeeping failed")).finally(() => (maintaining = null)));
  const maintenance = setInterval(maintain, MAINTENANCE_INTERVAL_MS);
  app.addHook("onReady", async () => service.payments.decider.start());
  app.addHook("onReady", async () => void maintain());
  app.addHook("onClose", async () => {
    clearInterval(maintenance);
    await maintaining;
  });
  if (env.CHECKPOINT_INTERVAL_SECONDS > 0) {
    const timer = setInterval(() => service.checkpoints.commit().catch((err) => app.log.error({ err }, "checkpoint failed")), env.CHECKPOINT_INTERVAL_SECONDS * 1000);
    app.addHook("onClose", async () => clearInterval(timer));
  }
  app.addHook("onClose", () => service.close());
  app.addHook("onClose", () => store.close());
  return { app, service };
}
