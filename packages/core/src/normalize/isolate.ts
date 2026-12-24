import { Worker } from "node:worker_threads";
import { CanonError } from "../errors.js";
import type { DocumentOptions, ParseDocument, ParsedDocument } from "./document.js";
import type { WorkerReply } from "./worker.js";

export interface ParserLimits {
  /** Documents parsed at the same time. Others wait. */
  workers: number;
  /** For one document, once its turn has come. */
  timeoutMs: number;
  queueTimeoutMs: number;
  /** JavaScript heap for one document. */
  memoryMb: number;
}
export const DEFAULT_PARSER_LIMITS: ParserLimits = { workers: 2, timeoutMs: 5_000, queueTimeoutMs: 10_000, memoryMb: 512 };

/**
 * Parses documents in worker threads, each with its own heap and a time limit. A document that is too much for them
 * costs one worker, which is replaced. The process and its other requests carry on.
 */
export function createParser(limits: ParserLimits = DEFAULT_PARSER_LIMITS): { parse: ParseDocument; close(): Promise<void> } {
  const idle: Worker[] = [];
  const waiting: ((slot: boolean) => void)[] = [];
  const live = new Set<Worker>();
  let busy = 0;

  const start = () =>
    new Promise<Worker>((resolve, reject) => {
      const worker = new Worker(new URL("./worker.js", import.meta.url), { resourceLimits: { maxOldGenerationSizeMb: limits.memoryMb }, execArgv: [], stdin: false });
      live.add(worker);
      worker.on("error", () => {}); // Reported by the listeners below. Without any, it would end the process.
      worker.once("exit", () => {
        live.delete(worker);
        const at = idle.indexOf(worker);
        if (at >= 0) idle.splice(at, 1);
      });
      worker.once("error", reject);
      worker.once("message", () => (worker.off("error", reject), resolve(worker)));
    });

  async function turn(): Promise<void> {
    if (busy < limits.workers) return void busy++;
    const admitted = await new Promise<boolean>((resolve) => {
      const admit = (slot: boolean) => (clearTimeout(timer), resolve(slot));
      const timer = setTimeout(() => {
        waiting.splice(waiting.indexOf(admit), 1);
        resolve(false);
      }, limits.queueTimeoutMs);
      waiting.push(admit);
    });
    if (!admitted) throw new CanonError("OVERLOADED", "Too many documents are being parsed; retry shortly");
  }
  const done = () => {
    const next = waiting.shift();
    if (next) next(true);
    else busy--;
  };

  async function parse(text: string, options: DocumentOptions): Promise<ParsedDocument> {
    await turn();
    try {
      const worker = idle.pop() ?? (await start());
      worker.ref();
      const reply = await new Promise<WorkerReply>((resolve) => {
        const finish = (result: WorkerReply, reusable: boolean) => {
          clearTimeout(timer);
          worker.off("message", answered).off("error", failed).off("exit", failed);
          if (reusable) {
            worker.unref();
            idle.push(worker);
          } else void worker.terminate();
          resolve(result);
        };
        const refuse = (message: string) => finish({ error: { code: "PAYLOAD_TOO_LARGE", message } }, false);
        const answered = (result: WorkerReply) => finish(result, true);
        const failed = () => refuse("The document needs more memory than one request may use");
        const timer = setTimeout(() => refuse(`The document could not be parsed within ${limits.timeoutMs / 1000} seconds`), limits.timeoutMs);
        worker.once("message", answered).once("error", failed).once("exit", failed);
        worker.postMessage({ text, options });
      });
      if ("error" in reply) throw new CanonError(reply.error.code, reply.error.message);
      return JSON.parse(reply.json) as ParsedDocument;
    } finally {
      done();
    }
  }

  return { parse, close: async () => void (await Promise.all([...live].map((worker) => worker.terminate()))) };
}
