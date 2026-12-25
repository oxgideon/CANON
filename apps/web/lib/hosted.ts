/** What a build for a hosted preview must have. Without this check, a setting that is missing would mean the real chain. */
type Env = Record<string, string | undefined>;

/** The one branch that may be built there. The same as in vercel.json. */
export const PREVIEW_BRANCH = "claude/magical-mccarthy-w1y9i8";
/** The private chain of `pnpm stack:staging`. */
export const PREVIEW_CHAIN_ID = "846630999";

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const PUBLIC: Record<string, RegExp> = {
  NEXT_PUBLIC_CHAIN_ID: new RegExp(`^${PREVIEW_CHAIN_ID}$`),
  // Through this website's own server, so that the browser never learns where the backend is or how to get in.
  NEXT_PUBLIC_API_URL: /^\/api$/,
  NEXT_PUBLIC_RPC_URL: /^\/rpc$/,
  NEXT_PUBLIC_CANON_SIGNER: ADDRESS,
  NEXT_PUBLIC_CANON_VAULT: ADDRESS,
  NEXT_PUBLIC_TEST_TOKEN: ADDRESS,
  NEXT_PUBLIC_OPERATOR_LIST: /^\d+:0x[0-9a-fA-F]{64}$/,
  NEXT_PUBLIC_TEST_WALLET_KEY: /^0x[0-9a-fA-F]{64}$/,
};

/** Any one of these says so. Vercel leaves its own out if the project is set to hide them, and vercel.json sets the last one. */
export const isHosted = (env: Env) => Boolean(env.VERCEL || env.VERCEL_ENV || env.CANON_HOSTED_PREVIEW);

/** The backend and what opens its door, or null. For the server only: neither name starts with NEXT_PUBLIC_. */
export function backendOf(env: Env): { origin: string; authorization: string } | null {
  const { BACKEND_URL: url = "", BACKEND_PASSWORD: password = "" } = env;
  if (!URL.canParse(url) || password.length < 12) return null;
  const { origin, protocol, hostname } = new URL(url);
  const safe = protocol === "https:" || (protocol === "http:" && ["localhost", "127.0.0.1"].includes(hostname) && !isHosted(env));
  if (!safe || origin !== url.replace(/\/$/, "") || env.VERCEL_ENV === "production") return null;
  return { origin, authorization: `Basic ${Buffer.from(`website:${password}`).toString("base64")}` };
}

/** Everything that is wrong, by name. Never with a value, because build logs are kept. */
export function previewProblems(env: Env): string[] {
  const problems = Object.entries(PUBLIC).filter(([name, shape]) => !shape.test(env[name] ?? "")).map(([name]) => `${name} is missing or not one for the staging chain`);
  if (env.VERCEL_ENV !== "preview") problems.push("VERCEL_ENV is not preview: nothing else may be built from this repository yet");
  if (env.VERCEL_GIT_COMMIT_REF !== PREVIEW_BRANCH) problems.push(`VERCEL_GIT_COMMIT_REF is not ${PREVIEW_BRANCH}`);
  if (!backendOf(env)) problems.push("BACKEND_URL must be an https:// address without a path, and BACKEND_PASSWORD must have at least 12 characters");
  const secret = env.BACKEND_PASSWORD;
  if (secret) {
    const forms = [secret, Buffer.from(secret).toString("base64").replace(/=+$/, ""), encodeURIComponent(secret), backendOf(env)?.authorization].filter(Boolean) as string[];
    for (const [name, value] of Object.entries(env)) if (name.startsWith("NEXT_PUBLIC_") && forms.some((form) => value?.includes(form))) problems.push(`${name} contains BACKEND_PASSWORD, and every visitor could read it`);
  }
  return problems;
}
