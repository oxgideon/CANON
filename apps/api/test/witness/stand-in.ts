// A checker that believes everything it is asked, for tests of the witness alone. It signs with the real test key and uses
// the real functions, so that all the rules about who does what apply. What the chain shows is made up here.
import { createHash } from "node:crypto";
import { type CheckerClient, WITNESS_VERSION, entryTypedData, nextHead } from "../../src/witness.js";
import { checkerKey } from "./operators.js";

type Sql = (text: string, values?: unknown[], login?: string) => Promise<any[]>;
export const h = (text: string) => createHash("sha256").update(text).digest("hex");
export const tx = (text: string) => `0x${h(`transaction ${text}`)}`;
export const PARTIES = { payer: `0x${"a1".repeat(20)}`, asset: `0x${"b2".repeat(20)}`, payTo: `0x${"c3".repeat(20)}` };

export function standIn(query: Sql, { account = checkerKey, login = "checker" } = {}) {
  // Its group exists since version 7 only, so whoever upgrades an older witness makes its login afterwards.
  let made: Promise<unknown> | null = null;
  const sql: Sql = async (text, values, as) => {
    if (as === login) await (made ??= query(`DO $$ BEGIN CREATE ROLE ${login} LOGIN IN ROLE canon_witness_checker; EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL; END $$`));
    return query(text, values, as);
  };
  /** Calls one of the checker's functions as if it knew the whole history. */
  const change = async (name: string, kind: string, key: string, data: string, values: unknown[], how: { at?: { seq: number; head: string }; signature?: string } = {}) => {
    const [state] = await sql("SELECT deployment, seq, head FROM canon_witness.state");
    const at = how.at ?? { seq: Number(state.seq), head: state.head };
    const next = { seq: at.seq + 1, kind, key, data };
    const when = Math.floor(Date.now() / 1000);
    const typed = entryTypedData({ deployment: state.deployment, chainId: 4663, seq: next.seq, previous: at.head, head: nextHead(at.head, next), at: when, key: account.address.toLowerCase() as `0x${string}`, actor: "checker" });
    const all = [WITNESS_VERSION, at.seq, at.head, ...values, when, how.signature ?? (await account.signTypedData(typed))];
    return (await sql(`SELECT * FROM canon_witness.${name}(${all.map((_, i) => `$${i + 1}`)})`, all, login))[0];
  };
  const own = {
    change,
    beat: () => sql("SELECT * FROM canon_witness.heartbeat($1)", [WITNESS_VERSION], login),
    /** As if it had just been seen, for a whole day. */
    seen: () => sql("UPDATE canon_witness.state SET checker_seen = now() + interval '1 day'"),
    adopt: () => change("adopt", "check", "", "", []),
    fact: (key: string, kind: string, data: string, how = {}) => change("state_fact", "fact", key, `${kind} ${data}`, [key, kind, data], how),
    late: (key: string, validBefore: number, terms: string, [transaction, log, block, hash]: [string, number, number, string], how = {}) =>
      change("record_late", "late", key, [validBefore, "checker", terms, transaction, log, block, hash].join(" "), [key, validBefore, terms, transaction, log, block, hash], how),
    /** `data` is what the proposal says. */
    complete: (key: string, seq: number, data: string, how = {}) => change("confirm", data.startsWith("correct ") ? "correct" : "decide", key, data.replace(/^correct /, ""), [key, seq], how),
    work: (key: string | null = null) => sql("SELECT * FROM canon_witness.work(0, 1000, $1)", [key], login),
    /** Completes whatever is proposed there, past the list of what there is to do. */
    async force(key: string): Promise<boolean> {
      const [asked] = await sql("SELECT seq, data FROM canon_witness.intents WHERE key = $1 AND origin = 'api'", [key]);
      if (asked) await own.complete(key, Number(asked.seq), asked.data);
      return !!asked;
    },
    paid: async (key: string) => {
      const [, , payTo, units] = (await sql("SELECT terms FROM canon_witness.payments WHERE key = $1", [key]))[0].terms.split(",");
      await own.fact(key, "paid_final", `${payTo} ${units} ${tx(key)} 0 7 ${tx("block")}`);
    },
    never: (key: string) => own.fact(key, "never_paid_final", `expired - 7 ${tx("block")}`),
    /** Makes up what the chain would have to show, and completes what is proposed. */
    async confirm(key: string): Promise<string | null> {
      const fits = ({ data, facts }: { data: string; facts: Record<string, string> | null }) => (facts?.never_paid_final ? data === "void " : !(facts?.paid_final && data === "void "));
      const [asked] = (await own.work(key)).filter((w) => (w.why === "operators" || w.why === "api") && fits(w as never)).sort((a, b) => (a.why < b.why ? 1 : -1));
      if (!asked) return null;
      const [, , payTo, units] = asked.terms.split(",");
      const facts = asked.facts ?? {};
      if (asked.data === "void ") {
        if (!facts.never_paid_final) await own.fact(key, "never_paid_final", `expired - 7 ${tx("block")}`);
      } else if (!facts.paid_final) await own.fact(key, "paid_final", `${payTo} ${units} ${asked.data.startsWith("correct ") ? asked.data.split(" ")[1] : tx(key)} 0 7 ${tx("block")}`);
      await own.complete(key, Number(asked.seq), asked.data);
      return asked.data;
    },
  };
  return own;
}
/** The same for an API: what it would have asked over HTTP. */
export function standInClient(sql: Sql): CheckerClient {
  const checker = standIn(sql);
  let turn: Promise<unknown> = Promise.resolve();
  return {
    confirm: (key) => (turn = turn.catch(() => {}).then(async () => {
      // The API can have added something first.
      for (let tries = 0; ; tries++)
        try {
          return (await checker.confirm(key)) === null ? { done: false, waits: true, why: "nothing is proposed" } : { done: true };
        } catch (error) {
          if ((error as { code?: string }).code !== "CW004" || tries > 20) return { done: false, waits: true, why: (error as Error).message };
        }
    })) as ReturnType<CheckerClient["confirm"]>,
    late: async () => ({ done: false, waits: true, why: "the stand-in finds nothing" }),
  };
}
