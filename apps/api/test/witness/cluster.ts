import { execFile } from "node:child_process";
import { chownSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { promisify } from "node:util";
import pg from "pg";

const run = promisify(execFile);
const root = "/usr/lib/postgresql";
const BIN = process.env.PG_BIN ?? (existsSync(root) ? readdirSync(root).sort((a, b) => Number(b) - Number(a)).map((v) => join(root, v, "bin")).find((bin) => existsSync(join(bin, "initdb"))) : undefined);
/** The witness needs functions of a real server, so these tests need its programs. CI must not skip them. */
export const HAS_CLUSTERS = BIN !== undefined;
if (!HAS_CLUSTERS && process.env.CI) throw new Error("The witness tests need the Postgres server programs. Set PG_BIN");

export const freePort = () => new Promise<number>((resolve) => {
  const server = createServer().listen(0, "127.0.0.1", () => {
    const { port } = server.address() as { port: number };
    server.close(() => resolve(port));
  });
});

/** Postgres refuses to run as root. */
let owner: { uid: number; gid: number } | null = null;
async function user() {
  if (process.getuid?.() !== 0) return {};
  owner ??= { uid: Number((await run("id", ["-u", "postgres"])).stdout), gid: Number((await run("id", ["-g", "postgres"])).stdout) };
  return owner;
}
const program = async (name: string, args: string[]) => run(join(BIN as string, name), args, { ...(await user()), cwd: "/tmp", maxBuffer: 1 << 26 });

/** One Postgres server of its own, in a temporary folder. */
export class Server {
  constructor(readonly base: string, readonly name: string, readonly port: number) {}
  get dir() {
    return join(this.base, this.name);
  }
  static async create(settings: string[] = []): Promise<Server> {
    const base = mkdtempSync("/tmp/canon-pg-");
    const { uid, gid } = (await user()) as { uid?: number; gid?: number };
    mkdirSync(join(base, "archive"));
    if (uid !== undefined) for (const dir of [base, join(base, "archive")]) chownSync(dir, uid, gid as number);
    const server = new Server(base, "main", await freePort());
    await program("initdb", ["-D", server.dir, "-U", "postgres", "-A", "trust", "--no-sync", "-E", "UTF8"]);
    // Tests kill the server and not the machine, so nothing is lost without fsync.
    const all = ["fsync=off", "listen_addresses=127.0.0.1", `unix_socket_directories=${base}`, "max_wal_senders=5", "wal_level=replica", "hot_standby=on", "shared_buffers=16MB", "wal_sender_timeout=2s", "archive_mode=on", `archive_command=cp %p ${base}/archive/%f`, ...settings];
    server.settings = all;
    await server.start();
    return server;
  }
  settings: string[] = [];
  async start(extra: string[] = []): Promise<void> {
    const options = [`-p ${this.port}`, ...[...this.settings, ...extra].map((s) => `-c "${s}"`)].join(" ");
    await program("pg_ctl", ["-D", this.dir, "-w", "-t", "30", "-l", `${this.dir}.log`, "-o", options, "start"]);
  }
  stop = (mode: "fast" | "immediate" = "fast") => program("pg_ctl", ["-D", this.dir, "-w", "-m", mode, "stop"]);
  /** As if the machine had lost power. */
  async kill(): Promise<void> {
    const pid = Number(readFileSync(join(this.dir, "postmaster.pid"), "utf8").split("\n")[0]);
    process.kill(pid, "SIGKILL");
    for (let i = 0; i < 100; i++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      try {
        process.kill(pid, 0);
      } catch {
        break;
      }
    }
    // Its children notice within moments.
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  /** A server with a copy of everything here now. As a standby, it follows this one. */
  async clone(name: string, { standby = false, settings = this.settings } = {}): Promise<Server> {
    const other = new Server(this.base, name, await freePort());
    other.settings = settings;
    await program("pg_basebackup", ["-D", other.dir, "-h", "127.0.0.1", "-p", String(this.port), "-U", "postgres", "-X", "stream", "-c", "fast", "--no-sync", ...(standby ? ["-R"] : [])]);
    return other;
  }
  /** Turns a clone of a server that keeps its log in `archive` into that server as it was at a named moment. */
  async recoverTo(point: string): Promise<void> {
    await run("touch", [join(this.dir, "recovery.signal")], await user());
    await this.start([`restore_command=cp ${this.base}/archive/%f %p`, `recovery_target_name=${point}`, "recovery_target_action=promote"]);
    for (let i = 0; i < 100 && (await this.sql<{ r: boolean }>("SELECT pg_is_in_recovery() AS r"))[0]?.r; i++) await new Promise((resolve) => setTimeout(resolve, 100));
  }
  promote = () => program("pg_ctl", ["-D", this.dir, "-w", "promote"]);
  /** Puts another server's files in the place of this one's. Both have to be stopped. */
  async replaceWith(other: Server): Promise<void> {
    await run("rm", ["-rf", this.dir]);
    await run("cp", ["-a", other.dir, this.dir]);
    await run("rm", ["-f", join(this.dir, "postmaster.pid")]);
  }
  dump = async (file: string, database = "postgres") => void (await program("pg_dump", ["-h", "127.0.0.1", "-p", String(this.port), "-U", "postgres", "-Fc", "-f", join(this.base, file), database]));
  restoreDump = async (file: string, database = "postgres"): Promise<void> => {
    // Whoever still reads there can stand in its way. All of it is one transaction, so nothing was changed.
    for (let tries = 1; ; tries++)
      try {
        return void (await program("pg_restore", ["-h", "127.0.0.1", "-p", String(this.port), "-U", "postgres", "--clean", "--if-exists", "--single-transaction", "-d", database, join(this.base, file)]));
      } catch (error) {
        if (tries === 5 || !/deadlock detected/.test(String(error))) throw error;
      }
  };
  url = (login = "postgres", port = this.port, database = "postgres") => `postgres://${login}@127.0.0.1:${port}/${database}`;
  async sql<T = Record<string, unknown>>(text: string, values: unknown[] = [], login = "postgres"): Promise<T[]> {
    const client = new pg.Client({ connectionString: this.url(login) });
    client.on("error", () => {});
    await client.connect();
    try {
      return (await client.query(text, values)).rows as T[];
    } finally {
      await client.end();
    }
  }
  async destroy(): Promise<void> {
    for (const name of readdirSync(this.base)) if (existsSync(join(this.base, name, "postmaster.pid"))) await new Server(this.base, name, 0).stop("immediate").catch(() => {});
    rmSync(this.base, { recursive: true, force: true });
  }
}

/** Installs the witness as DEPLOYMENT.md says, with a login for the API, for the checker and for three people. */
export async function installWitness(server: Server, withStandby = false): Promise<void> {
  const { spawnCli } = await import("./cli.js");
  const { output, code } = await spawnCli("witness", ["install", ...(withStandby ? [] : ["--without-standby"])], { WITNESS_ADMIN_URL: server.url(), DATABASE_URL: ":memory:" });
  if (code) throw new Error(output);
  await server.sql("CREATE ROLE api LOGIN IN ROLE canon_witness_api; CREATE ROLE checker LOGIN IN ROLE canon_witness_checker; CREATE ROLE alice LOGIN IN ROLE canon_witness_operator; CREATE ROLE bob LOGIN IN ROLE canon_witness_operator; CREATE ROLE carol LOGIN IN ROLE canon_witness_operator");
}
