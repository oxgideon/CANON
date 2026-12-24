import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import type { NextConfig } from "next";

// All settings live in the root .env, which also holds server keys. Take only what is meant for the browser.
const envFile = fileURLToPath(new URL("../../.env", import.meta.url));
if (existsSync(envFile))
  for (const [name, value] of Object.entries(parseEnv(readFileSync(envFile, "utf8")))) if (name.startsWith("NEXT_PUBLIC_")) process.env[name] ??= value;

const config: NextConfig = {
  poweredByHeader: false,
  headers: async () => [
    {
      source: "/:path*",
      headers: [
        { key: "X-Content-Type-Options", value: "nosniff" },
        { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
        { key: "Content-Security-Policy", value: "frame-ancestors 'none'; base-uri 'self'; object-src 'none'" },
        { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
      ],
    },
  ],
};
export default config;
