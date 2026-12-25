// Tries every order of events in a small model of the witness's rules. This checks the design and not the code: the other
// files here do that. Within its bounds: one payment, two instances, three copies, two restores, no visible restart, and no
// import, which the model leaves out.
import { describe, expect, it } from "vitest";

interface Rules {
  /** Every change states the history it expects. */
  history: boolean;
  /** What is undecided at a cold start waits for operators. */
  hold: boolean;
  /** Payments name the epoch. */
  epoch: boolean;
  /** Only one instance has the right to decide, and one that lost it remembers nothing. */
  lease: boolean;
  /** Operators confirm only if nothing was lost. */
  honest: boolean;
  /** A payment that was registered late waits for operators. */
  late: boolean;
  /** Operators release it only if it has no outcome yet. Nothing but their work makes this true. */
  investigated: boolean;
}
type Decision = "" | "refund" | "void" | `response ${number}`;
/** `history` has a letter for each entry: `a` by the API, `o` by an operator. */
interface Witness { epoch: number; history: string; known: boolean; held: "" | "cold" | "late"; decision: Decision }
/** `row`: it saw the payment. */
interface Primary { row: boolean; history: string; saved: number[] }
interface Instance { on: boolean; epoch: number; seen: string; draft: number }
interface State {
  w: Witness; p: Primary; i: [Instance, Instance]; epochs: number; copies: { w: Witness; p: Primary }[]; restores: number; lost: boolean; reads: number;
  /** What a finalized block says: the payment was made, it never will be, or neither yet. */
  chain: "" | "paid" | "never";
  delivered: number[]; refunds: number;
}

const FULL: Rules = { history: true, hold: true, epoch: true, lease: true, honest: true, late: true, investigated: true };
const LONGEST = 6;
const off: Instance = { on: false, epoch: -1, seen: "", draft: -1 };

function* steps(s: State, rules: Rules): Generator<[string, Partial<State>]> {
  const { w, p } = s;
  if (!s.chain) for (const chain of ["paid", "never"] as const) yield [`the chain is final: ${chain}`, { chain }];
  for (const n of [0, 1] as const) {
    const me = s.i[n];
    const other = s.i[1 - n] as Instance;
    const instance = (change: Partial<Instance>) => ({ i: (n ? [other, { ...me, ...change }] : [{ ...me, ...change }, other]) as State["i"] });
    if (!me.on) {
      // The copy in the primary database has to be the beginning of the witness's history.
      if (!other.on && s.epochs < 3 && w.history.length < LONGEST && w.history.startsWith(p.history)) {
        const history = `${w.history}a`;
        yield [`${n} starts`, { w: { ...w, epoch: s.epochs, history, held: w.held || (rules.hold && w.known && !w.decision ? "cold" : "") }, p: { ...p, history }, epochs: s.epochs + 1, ...instance({ on: true, epoch: s.epochs, seen: history, draft: -1 }) }];
      }
      if (!rules.lease && me.epoch >= 0) yield [`${n} wakes up`, instance({ on: true })];
      continue;
    }
    yield [`${n} stops`, instance(rules.lease ? off : { on: false })];
    // It reads on over what operators did, and over nothing else.
    if (w.history.length > me.seen.length && w.history.startsWith(me.seen) && /^o+$/.test(w.history.slice(me.seen.length))) yield [`${n} follows`, { p: { ...p, history: w.history }, ...instance({ seen: w.history }) }];
    if (me.draft < 0 && s.reads < 2) yield [`${n} signs response ${s.reads}`, { reads: s.reads + 1, p: { ...p, saved: [...p.saved, s.reads] }, ...instance({ draft: s.reads }) }];
    if (me.epoch !== w.epoch || (rules.history && me.seen !== w.history)) continue;
    const change = (next: Partial<Witness>, more: Partial<State> = {}) => {
      const history = `${w.history}a`;
      return { w: { ...w, ...next, history }, p: { ...p, history }, ...instance({ seen: history }), ...more };
    };
    const room = w.history.length < LONGEST;
    if (room) yield [`${n} decides another payment`, change({})];
    if (!w.known && p.row && w.epoch !== 0 && s.chain === "paid" && room) yield [`${n} registers it late`, change({ known: true, held: rules.late ? "late" : "" })];
    // The payment was made in the first epoch. One that names no epoch would pass for a new one.
    if (!w.known && !(rules.epoch ? w.epoch === 0 : true)) continue;
    if (w.decision.startsWith("response")) {
      const id = Number(w.decision.slice(9));
      if (p.saved.includes(id) && !s.delivered.includes(id)) yield [`${n} delivers what was decided`, { delivered: [...s.delivered, id] }];
    }
    if (w.decision || !room) continue;
    if (w.held) continue;
    if (s.chain === "never") yield [`${n} decides void`, change({ known: true, decision: "void" })];
    if (s.chain !== "paid") continue;
    if (me.draft >= 0) yield [`${n} decides and delivers response ${me.draft}`, change({ known: true, decision: `response ${me.draft}` }, { delivered: [...new Set([...s.delivered, me.draft])] })];
    yield [`${n} decides a refund, and it is paid`, change({ known: true, decision: "refund" }, { refunds: s.refunds + 1 })];
  }
  if (w.held === "cold" && !w.decision && w.history.length < LONGEST && (!s.lost || !rules.honest)) yield ["operators confirm", { w: { ...w, held: "", history: `${w.history}o` } }];
  if (w.held === "late" && w.history.length < LONGEST && (s.delivered.length + s.refunds === 0 || !rules.investigated)) yield ["operators release it", { w: { ...w, held: "", history: `${w.history}o` } }];
  if (s.copies.length < 3) yield ["a copy of both is kept", { copies: [...s.copies, { w, p }] }];
  if (s.restores < 2)
    for (const [k, copy] of s.copies.entries()) {
      yield [`the witness goes back to copy ${k}`, { w: copy.w, restores: s.restores + 1, lost: true }];
      yield [`the primary goes back to copy ${k}`, { p: copy.p, restores: s.restores + 1 }];
      yield [`both go back to copy ${k}`, { ...copy, restores: s.restores + 1, lost: true }];
    }
}

function explore(rules: Rules, limit: number): { states: number; complete: boolean; violation: string[] | null } {
  const before: Witness = { epoch: 0, history: "a", known: false, held: "", decision: "" };
  const start: State = {
    w: { ...before, known: true, history: "aa" }, p: { row: true, history: "aa", saved: [] }, i: [{ on: true, epoch: 0, seen: "aa", draft: -1 }, off], epochs: 1,
    // Backups from before the payment, and from between our own record of it and the witness's.
    copies: [{ w: before, p: { row: false, history: "a", saved: [] } }, { w: before, p: { row: true, history: "a", saved: [] } }], restores: 0, lost: false, reads: 0, chain: "", delivered: [], refunds: 0,
  };
  const seen = new Map<string, [string, string] | null>([[JSON.stringify(start), null]]);
  const queue = [JSON.stringify(start)];
  for (let at = 0; at < queue.length; at++) {
    const from = queue[at] as string;
    const s = JSON.parse(from) as State;
    for (const [name, change] of steps(s, rules)) {
      const next: State = { ...s, ...change };
      const to = JSON.stringify(next);
      if (seen.has(to)) continue;
      seen.set(to, [from, name]);
      if (next.delivered.length + next.refunds > 1) {
        const path: string[] = [];
        for (let step = seen.get(to); step; step = seen.get(step[0])) path.unshift(step[1]);
        return { states: seen.size, complete: false, violation: path };
      }
      if (seen.size >= limit) return { states: seen.size, complete: false, violation: null };
      queue.push(to);
    }
  }
  return { states: seen.size, complete: true, violation: null };
}

describe("a model of the witness", () => {
  it("one payment never gets two outcomes, in any order of events within the bounds", () => {
    const result = explore(FULL, 3_000_000);
    console.log(`model: ${result.states} states, ${result.complete ? "all of them" : "stopped at the limit"}`);
    expect(result).toMatchObject({ violation: null, complete: true });
  }, 120_000);
  it.each(["history", "hold", "epoch", "lease", "honest", "late", "investigated"] as const)("without the rule `%s` it can", (rule) => {
    const { violation } = explore({ ...FULL, [rule]: false }, 3_000_000);
    expect(violation).not.toBeNull();
  }, 120_000);
});
