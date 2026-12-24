import { parentPort } from "node:worker_threads";
import { CanonError } from "../errors.js";
import { type DocumentOptions, parseToJson } from "./document.js";

/** An answer to one document. `error` carries only what callers may see. */
export type WorkerReply = { json: string } | { error: { code: CanonError["code"]; message: string } };

const reply = ({ text, options }: { text: string; options: DocumentOptions }): WorkerReply => {
  try {
    return { json: parseToJson(text, options) };
  } catch (error) {
    if (error instanceof CanonError) return { error: { code: error.code, message: error.message } };
    return { error: { code: "PARSE_FAILED", message: "The document could not be parsed" } };
  }
};
parentPort?.on("message", (request) => parentPort?.postMessage(reply(request)));
parentPort?.postMessage("ready");
