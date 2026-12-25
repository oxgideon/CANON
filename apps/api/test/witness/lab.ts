// The two real keepers, the real register on a local chain, and everyone else's keys in the hands of the test. So a test can
// be the API, the checker, a payer or whoever stole one of their keys.
import { randomUUID } from "node:crypto";
import {
  type Agreed, type Bundle, type CanonicalEnvelope, type CanonicalPayload, type Confirmation, type JournalKind, type KeeperAnswer, type OperatorList, type PaidCheck, type Proposal, type Reader, type RefundRecord, type Release, type Rule, type Statement, canonicalJson, contentHash, createChain,
  followLists, journalTypedData, listText, paymentId, paymentNonce, proposalHash, randomNonce, refundNonce, sealText, signEnvelope, verifyPaidResponse, TRANSFER_WITH_AUTHORIZATION, approvalTypedData, MAX_APPROVAL_SECONDS,
} from "@canon/core";
import { type Address, type Hex, type LocalAccount, encodeFunctionData } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { recordOf } from "../../src/refunds.js";
import { loadConfig } from "../../src/config.js";
import { usdgAbi } from "../../src/contracts.js";
import { WALLET } from "../attacks/client.js";
import { type Chain, USDG, accounts, key, startApi, startChain } from "../harness.js";
import { FREE_KEY, KEEPER_KEYS, type Keepers, PUBLISHER_KEY, createKeepers, deployRegister } from "./keepers.js";
import { checkerKey, firstList, keys, pinOf, seconds } from "./operators.js";

export const ENDPOINT = "/v1/wallet/state";
export const PRICE = 2000n;
export interface Paid {
  key: string;
  secret: Hex;
  nonce: Hex;
  binding: { api: string; deployment: string; epoch: string };
  transaction: Hex;
  units: bigint;
}
/** Whose keys sign what. */
export interface Signers {
  api: LocalAccount;
  checker: LocalAccount;
  keepers: [LocalAccount, LocalAccount];
}

interface How { units?: bigint; to?: Address; payer?: LocalAccount; binding?: Paid["binding"] }
export interface Made { by?: Signers; envelope?: CanonicalEnvelope; change?: Partial<Proposal>; confirm?: Partial<Confirmation>; text?: string; sealed?: string }
export interface Agreeing { by?: string[]; change?: object; at?: { seq: number; head: Hex } }
type Answer = KeeperAnswer<object>;

export async function createLab({ terms = {} }: { terms?: Partial<OperatorList["terms"]> } = {}) {
  const chain: Chain = await startChain();
  const deployment = randomUUID();
  const small = (address: string) => address.toLowerCase() as Address;
  const refundWallet = small(await chain.deploy("Fixtures", "MockMultisig", [[accounts.deployer, accounts.oracle, accounts.stranger].map((o) => o.address), 2n]));
  const register = await deployRegister(chain);
  const list = await firstList(deployment, { vaults: [small(chain.vault)], refundWallet, register, ...terms });
  const keepers: Keepers = await createKeepers(chain, list);
  // Any real payload will do.
  const free = await startApi({ RPC_URL: chain.rpcUrl, FREE_SIGNER_PRIVATE_KEY: FREE_KEY });
  const { attestation: _, ...payload } = (await (await fetch(free.url + WALLET)).json()) as CanonicalEnvelope;
  await free.close();
  const client = createChain({ ...loadConfig({}).chain, rpcUrl: chain.rpcUrl }).client as Reader;
  const place: { deployment: string; chainId: number } = { deployment, chainId: 4663 };
  const signers: Signers = { api: accounts.oracle, checker: checkerKey, keepers: [privateKeyToAccount(KEEPER_KEYS[0]), privateKeyToAccount(KEEPER_KEYS[1])] };
  const sign = (kind: JournalKind, message: object, account: LocalAccount, at = place) => account.signTypedData(journalTypedData(kind, at, message as never) as never);

  let sender = 0;
  const lab = {
    chain, keepers, list, client, place, signers, sign, payload, refundWallet, register,
    rules: () => keepers.clients[0].lists().then((lists) => followLists(pinOf(list), lists)) as Promise<Rule[]>,
    /** A payment as a client signs it. It is not on the chain yet. */
    async authorize({ units = PRICE, to = chain.vault as Address, payer = accounts.payer, binding = { api: "http://canon.test", deployment, epoch: "1" } }: How = {}): Promise<Omit<Paid, "transaction"> & { data: Hex }> {
      const secret = randomNonce() as Hex;
      const nonce = paymentNonce(binding, secret);
      const message = { from: payer.address, to, value: units, validAfter: 0n, validBefore: BigInt(seconds() + 900), nonce };
      const signature = await payer.signTypedData({ domain: { name: loadConfig({}).env.X402_ASSET_NAME, version: loadConfig({}).env.X402_ASSET_VERSION, chainId: 4663, verifyingContract: USDG }, types: TRANSFER_WITH_AUTHORIZATION, primaryType: "TransferWithAuthorization", message });
      const data = encodeFunctionData({ abi: usdgAbi, functionName: "transferWithAuthorization", args: [message.from, message.to, message.value, message.validAfter, message.validBefore, nonce, signature] });
      return { key: `eip155:4663:${USDG}:${payer.address}:${nonce}`.toLowerCase(), secret, nonce, binding, units, data };
    },
    /** Many payments at once, all of them in finalized blocks afterwards unless `final` is false. */
    async pay(count = 1, { final = true, ...how }: How & { final?: boolean } = {}): Promise<Paid[]> {
      const made: Paid[] = [];
      const from = [accounts.deployer, accounts.stranger, accounts.facilitator][sender++ % 3] as LocalAccount;
      const { createWalletClient, http } = await import("viem");
      const wallet = createWalletClient({ account: from, transport: http(chain.rpcUrl) });
      for (let i = 0; i < count; i += 50) {
        const some = await Promise.all(Array.from({ length: Math.min(50, count - i) }, () => lab.authorize(how)));
        let next = await chain.test.getTransactionCount({ address: from.address });
        // In order: anvil can keep one for good that came before the one that it has to follow.
        const hashes: Hex[] = [];
        for (const { data } of some) hashes.push(await wallet.sendTransaction({ to: USDG, data, chain: null, nonce: next++, gas: 200_000n, maxFeePerGas: 10n ** 10n, maxPriorityFeePerGas: 10n ** 9n }));
        for (const [n, { data: __, ...one }] of some.entries()) {
          const { status } = await chain.test.waitForTransactionReceipt({ hash: hashes[n] as Hex, pollingInterval: 20 });
          if (status !== "success") throw new Error("a payment of this test failed");
          made.push({ ...one, transaction: hashes[n] as Hex });
        }
      }
      if (final) await chain.test.mine({ blocks: 3 });
      return made;
    },
    async payOne(how: How & { final?: boolean } = {}): Promise<Paid> {
      return (await lab.pay(1, how))[0] as Paid;
    },

    envelope: (paid: Pick<Paid, "nonce" | "transaction">, by: LocalAccount = signers.api, more: Partial<CanonicalPayload> = {}) =>
      signEnvelope({ ...payload, ...more }, { chainId: 4663, ttlSeconds: 300, nonce: randomNonce(), payment: { transactionHash: paid.transaction, authorizationNonce: paid.nonce }, now: new Date() }, by) as Promise<CanonicalEnvelope>,
    /** What the API proposes and the checker confirms, whether or not any of it is true. */
    async bundle(paid: Paid, { by = signers, envelope, change = {}, confirm = {}, text, sealed }: Made = {}): Promise<{ bundle: Bundle; sealed: string; envelope: CanonicalEnvelope }> {
      const signed = envelope ?? (await lab.envelope(paid, by.api));
      const body = text ?? canonicalJson(signed);
      const payment = paymentId(paid.key);
      const cipher = sealed ?? (await sealText(body, paid.secret, payment));
      const state = await keepers.clients[0].state();
      const proposal: Proposal = { request: randomNonce() as Hex, epoch: state.epoch, payment, endpoint: ENDPOINT, content: contentHash(canonicalJson(signed)), cipher: contentHash(cipher), seq: state.seq, head: state.head, issuedAt: seconds(), expiresAt: seconds() + 300, ...change };
      const confirmation: Confirmation = { proposal: proposalHash(place, proposal), payment: proposal.payment, content: proposal.content, transaction: paid.transaction, epoch: proposal.epoch, expiresAt: proposal.expiresAt, ...confirm };
      return { bundle: { key: paid.key, proposal, apiSignature: await sign("Proposal", proposal, by.api), confirmation, checkerSignature: await sign("Confirmation", confirmation, by.checker) }, sealed: cipher, envelope: signed };
    },
    /** The whole way of a response, until it is public. */
    async respond(paid: Paid, how: Made = {}): Promise<{ response: CanonicalEnvelope & { release: Release }; bundle: Bundle; envelope: CanonicalEnvelope; sealed: string }> {
      const { bundle, sealed, envelope } = await lab.bundle(paid, how);
      const first = await keepers.clients[0].respond(bundle, sealed);
      if (!first.ok) throw new Error(first.why);
      return { response: await lab.released(paid, envelope), bundle, envelope, sealed };
    },
    async released(paid: Pick<Paid, "key">, envelope: CanonicalEnvelope): Promise<CanonicalEnvelope & { release: Release }> {
      for (const end = Date.now() + 20_000; ; await new Promise((resolve) => setTimeout(resolve, 50))) {
        const [first, second] = await Promise.all(keepers.clients.map((one) => one.recorded(paymentId(paid.key))));
        if (first?.ok && second?.ok && first.register) return { ...envelope, release: { bundle: first.bundle, receipt: first.receipt, signatures: [first.signature, second.signature], register: first.register } };
        if (Date.now() > end) throw new Error(`it did not become public: ${JSON.stringify([first, second])}`);
      }
    },
    check: async (response: unknown, more: Partial<Parameters<typeof verifyPaidResponse>[1]> = {}): Promise<PaidCheck> => verifyPaidResponse(response, { rules: await lab.rules(), client, ...more }),

    /** What two operators sign for the keepers. */
    async agree<T extends object>(action: "record" | "reopen" | "list", target: string, statement: T, { by = ["alice", "bob"], change = {}, at }: Agreeing = {}): Promise<Agreed<T>> {
      const state = at ?? (await keepers.clients[0].state());
      const approval = { ...place, action, target, content: contentHash(canonicalJson(statement)), seq: state.seq, head: state.head, listVersion: list.version, listHash: contentHash(listText(list)), requestId: randomNonce() as Hex, issuedAt: seconds(), expiresAt: seconds() + MAX_APPROVAL_SECONDS, ...change };
      const signatures = Object.fromEntries(await Promise.all(by.map(async (who) => [who, await (keys[who] as LocalAccount).signTypedData(approvalTypedData(approval))])));
      return { approval, signatures, statement };
    },
    async record(paid: Paid, change: Partial<RefundRecord> = {}): Promise<RefundRecord> {
      const { epoch } = await keepers.clients[0].state();
      const { logs } = await chain.test.getTransactionReceipt({ hash: paid.transaction });
      return { ...recordOf({ key: paid.key, payer: paid.key.split(":")[3] as Hex, asset: USDG, vault: chain.vault, amountUnits: String(paid.units), transactionHash: paid.transaction, logIndex: Number(logs.at(-1)?.logIndex) }, refundWallet, refundNonce(deployment, paid.key), epoch), ...change };
    },
    async refund(paid: Paid, how: Agreeing = {}, change: Partial<RefundRecord> = {}): Promise<Answer> {
      return keepers.clients[0].refund(await lab.agree("record", paid.key, await lab.record(paid, change), how));
    },
    /** Lets a stopped journal go on, with whatever the register has and it has not. The checker's key signs without a witness. */
    async reopen(change: (statement: Statement) => Statement = (s) => s, how: Agreeing = {}): Promise<Answer> {
      const state = await keepers.clients[0].state();
      const { lost, unexplained } = await keepers.running[0]!.keeper.missing();
      const statement = change({ outcomes: state.outcomes, epoch: state.epoch, lost, ignored: unexplained });
      const agreed = await lab.agree("reopen", String(state.epoch), statement, how);
      const message = { statement: contentHash(canonicalJson(statement)), epoch: state.epoch, seq: state.seq, head: state.head, outcomes: state.outcomes };
      return keepers.clients[0].reopen({ ...agreed, checkerSignature: (await sign("Reopen", message, signers.checker)) as Hex });
    },
    async freeze(reason = "a test", by: LocalAccount = keys.carol as LocalAccount): Promise<Answer> {
      const message = { request: randomNonce() as Hex, epoch: (await keepers.clients[0].state()).epoch, reason };
      return keepers.clients[0].freeze({ message, signature: (await sign("Freeze", message, by)) as Hex });
    },
    async close(): Promise<void> {
      await keepers.close();
      chain.stop();
    },
  };
  return lab;
}
export type Lab = Awaited<ReturnType<typeof createLab>>;
export const thief = () => privateKeyToAccount(randomNonce() as Hex);
export { PUBLISHER_KEY, key };
