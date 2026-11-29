import { execFile, spawn } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  DevinAccountView,
  ExportedAccountPayload,
  HostStatus,
  PendingAuthView,
} from "../contract";
import type { DevinAcpLaunchSpec } from "./devin-acp-discovery";

export interface StoredDevinAccount {
  id: string;
  label: string;
  enabled: boolean;
  status: "signed_in" | "signed_out" | "unknown";
  email: string | null;
  userName: string | null;
  userId: string | null;
  plan: string | null;
  teamId: string | null;
  orgId: string | null;
  lastUsedAt: string | null;
  lastCheckedAt: string | null;
  quotaExhaustedUntil: string | null;
  quotaError: string | null;
}

export interface StoredDevinPoolState {
  version: 1;
  initialized: boolean;
  cursor: number;
  accounts: StoredDevinAccount[];
  threadAccounts: Record<string, string>;
  sessionAccounts: Record<string, string>;
}

export interface ParsedDevinAuthStatus {
  status: "signed_in" | "signed_out" | "unknown";
  email: string | null;
  userName: string | null;
  userId: string | null;
  plan: string | null;
  teamId: string | null;
}

export interface PoolRequestContext {
  method?: string;
  threadId?: string;
  providerThreadId?: string;
  sourceProviderThreadId?: string;
}

export interface DevinAccountPoolOptions {
  poolDir?: string;
  homeDir?: string;
  findDevinBinary?: () => string | null;
  now?: () => string;
}

const DEFAULT_CONFIG_JSON = JSON.stringify(
  {
    version: 1,
    shell: {
      setup_complete: true,
    },
    theme_mode: "dark",
  },
  null,
  2,
);

const MAX_THREAD_BINDINGS = 2000;

export function defaultPoolDir(homeDir: string = os.homedir()): string {
  const override = process.env.BB_DEVIN_POOL_DIR?.trim();
  return override || path.join(homeDir, ".devin-pool");
}

export function accountSlotDir(poolDir: string, accountId: string): string {
  return path.join(poolDir, "accounts", accountId);
}

export function accountDataDir(poolDir: string, accountId: string): string {
  return path.join(accountSlotDir(poolDir, accountId), "data");
}

export function accountConfigDir(poolDir: string, accountId: string): string {
  return path.join(accountSlotDir(poolDir, accountId), "config");
}

export function accountCredentialsPath(
  poolDir: string,
  accountId: string,
): string {
  return path.join(
    accountDataDir(poolDir, accountId),
    "devin",
    "credentials.toml",
  );
}

export function accountConfigPath(poolDir: string, accountId: string): string {
  return path.join(
    accountConfigDir(poolDir, accountId),
    "devin",
    "config.json",
  );
}

export function sharedSessionsDir(poolDir: string): string {
  return path.join(poolDir, "sessions");
}

const QUOTA_ERROR_PATTERN =
  /usage quota has been exhausted|quota exhausted|rate limited|rate limit|usage limit|acu limit|usage paused|usage frozen|resource_exhausted|too many requests|\b429\b/i;

const DEFAULT_ROLLING_QUOTA_COOLDOWN_MS = 15 * 60 * 1000;

function parseDurationFromErrorText(text: string): number | null {
  const minMatch = text.match(/\b(\d+)\s*(?:m|min|mins|minute|minutes)\b/i);
  const secMatch = text.match(/\b(\d+)\s*(?:s|sec|secs|second|seconds)\b/i);
  const hourMatch = text.match(/\b(\d+)\s*(?:h|hr|hrs|hour|hours)\b/i);
  let totalSec = 0;
  if (hourMatch?.[1]) totalSec += Number(hourMatch[1]) * 3600;
  if (minMatch?.[1]) totalSec += Number(minMatch[1]) * 60;
  if (secMatch?.[1]) totalSec += Number(secMatch[1]);
  return totalSec > 0 ? totalSec * 1000 : null;
}

export function isDevinQuotaError(errorLike: unknown): boolean {
  if (!errorLike) return false;
  if (typeof errorLike === "string") {
    return QUOTA_ERROR_PATTERN.test(errorLike);
  }
  if (typeof errorLike === "object") {
    const err = errorLike as {
      code?: unknown;
      message?: unknown;
      data?: Record<string, unknown>;
    };
    if (err.code === -32011) return true;
    const kind = err.data?.["cognition.ai/errorKind"];
    if (
      kind === "resource_exhausted" ||
      kind === "quota_exhausted" ||
      kind === "rate_limited"
    ) {
      return true;
    }
    const text = `${typeof err.message === "string" ? err.message : ""} ${JSON.stringify(err.data ?? {})}`;
    return QUOTA_ERROR_PATTERN.test(text);
  }
  return false;
}

export function computeQuotaCooldownUntil(
  errorLike: unknown,
  nowMs: number = Date.now(),
): string {
  if (errorLike && typeof errorLike === "object") {
    const err = errorLike as {
      message?: unknown;
      data?: Record<string, unknown>;
    };
    const retryAfter = err.data?.["cognition.ai/retryAfterSeconds"];
    if (
      typeof retryAfter === "number" &&
      Number.isFinite(retryAfter) &&
      retryAfter > 0
    ) {
      return new Date(nowMs + Math.max(30, retryAfter) * 1000).toISOString();
    }
  }
  const text =
    typeof errorLike === "string"
      ? errorLike
      : typeof (errorLike as { message?: unknown })?.message === "string"
        ? String((errorLike as { message: string }).message)
        : JSON.stringify(errorLike ?? "");
  const parsedDurationMs = parseDurationFromErrorText(text);
  const durationMs = parsedDurationMs ?? DEFAULT_ROLLING_QUOTA_COOLDOWN_MS;
  return new Date(nowMs + durationMs).toISOString();
}

export function isAccountQuotaExhausted(
  account: Pick<StoredDevinAccount, "quotaExhaustedUntil">,
  nowMs: number = Date.now(),
): boolean {
  if (!account.quotaExhaustedUntil) return false;
  const untilMs = Date.parse(account.quotaExhaustedUntil);
  return Number.isFinite(untilMs) && untilMs > nowMs;
}

export function findDevinCommand(homeDir: string = os.homedir()): string | null {
  const dirs = [
    ...(process.env.PATH ?? "").split(path.delimiter).filter(Boolean),
    path.join(homeDir, ".local", "bin"),
    path.join(
      homeDir,
      ".local",
      "share",
      "devin",
      "cli",
      "_versions",
      "current",
      "bin",
    ),
    "/opt/homebrew/bin",
    "/usr/local/bin",
  ];
  const exe = process.platform === "win32" ? "devin.exe" : "devin";
  for (const dir of dirs) {
    const candidate = path.join(dir, exe);
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

export function parseCredentialsApiKey(tomlText: string): string | null {
  const match = tomlText.match(/^\s*windsurf_api_key\s*=\s*["']([^"']+)["']/m);
  return match?.[1]?.trim() || null;
}

export function parseOrgIdFromConfig(jsonText: string): string | null {
  try {
    const parsed = JSON.parse(jsonText) as {
      devin?: { org_id?: unknown };
    };
    return typeof parsed?.devin?.org_id === "string" &&
      parsed.devin.org_id.trim()
      ? parsed.devin.org_id.trim()
      : null;
  } catch {
    return null;
  }
}

export function parseDevinAuthStatusOutput(
  output: string,
): ParsedDevinAuthStatus {
  const field = (label: string): string | null => {
    const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const match = output.match(new RegExp(`^\\s*${escaped}:\\s*(.+)$`, "m"));
    return match?.[1]?.trim() || null;
  };
  if (/\bNot logged in\b/i.test(output)) {
    return {
      status: "signed_out",
      userName: null,
      email: null,
      userId: null,
      plan: null,
      teamId: null,
    };
  }
  if (/^\s*Logged in\b/im.test(output)) {
    return {
      status: "signed_in",
      userName: field("Name"),
      email: field("Email"),
      userId: field("User ID"),
      plan: field("Tier") ?? field("Plan"),
      teamId: field("Team ID"),
    };
  }
  return {
    status: "unknown",
    userName: null,
    email: null,
    userId: null,
    plan: null,
    teamId: null,
  };
}

function safeSymlink(target: string, linkPath: string): void {
  try {
    if (!existsSync(target)) return;
    try {
      lstatSync(linkPath);
      return;
    } catch {
      // linkPath does not exist yet
    }
    mkdirSync(path.dirname(linkPath), { recursive: true });
    symlinkSync(
      target,
      linkPath,
      process.platform === "win32" ? "junction" : undefined,
    );
  } catch {
    // Best-effort symlink for shared XDG entries.
  }
}

function mirrorSiblingXdgEntries(sourceRoot: string, targetRoot: string): void {
  try {
    if (!existsSync(sourceRoot)) return;
    mkdirSync(targetRoot, { recursive: true });
    for (const entry of readdirSync(sourceRoot)) {
      if (entry === "devin") continue;
      safeSymlink(path.join(sourceRoot, entry), path.join(targetRoot, entry));
    }
  } catch {
    // Ignore unreadable XDG directories.
  }
}

export function prepareAccountDirs(
  poolDir: string,
  accountId: string,
  homeDir: string = os.homedir(),
): void {
  const dataDir = accountDataDir(poolDir, accountId);
  const configDir = accountConfigDir(poolDir, accountId);
  const devinDataDir = path.join(dataDir, "devin");
  const devinConfigDir = path.join(configDir, "devin");
  const sharedSessions = sharedSessionsDir(poolDir);
  mkdirSync(path.join(devinDataDir, "cli"), { recursive: true });
  mkdirSync(devinConfigDir, { recursive: true });
  mkdirSync(sharedSessions, { recursive: true });

  // Migrate an existing per-account sessions.db into the shared pool sessions directory if not present yet.
  const slotSessionsDb = path.join(devinDataDir, "cli", "sessions.db");
  const poolSessionsDb = path.join(sharedSessions, "sessions.db");
  if (existsSync(slotSessionsDb) && !existsSync(poolSessionsDb)) {
    try {
      copyFileSync(slotSessionsDb, poolSessionsDb);
    } catch {
      // Best-effort migration of initial sessions.db
    }
  }

  const defaultDataRoot = path.join(homeDir, ".local", "share");
  const defaultConfigRoot = path.join(homeDir, ".config");
  mirrorSiblingXdgEntries(defaultDataRoot, dataDir);
  mirrorSiblingXdgEntries(defaultConfigRoot, configDir);

  // Share MCP config, skills, and Devin CLI plugins across all pooled accounts.
  safeSymlink(
    path.join(defaultConfigRoot, "devin", "mcp_config.json"),
    path.join(devinConfigDir, "mcp_config.json"),
  );
  safeSymlink(
    path.join(defaultConfigRoot, "devin", "skills"),
    path.join(devinConfigDir, "skills"),
  );
  safeSymlink(
    path.join(defaultDataRoot, "devin", "mcp"),
    path.join(devinDataDir, "mcp"),
  );
  safeSymlink(
    path.join(defaultDataRoot, "devin", "cli", "plugins"),
    path.join(devinDataDir, "cli", "plugins"),
  );

  const cfgPath = accountConfigPath(poolDir, accountId);
  if (!existsSync(cfgPath)) {
    writeFileSync(cfgPath, DEFAULT_CONFIG_JSON, { mode: 0o600 });
  }
}

export function hasAccountCredentials(
  poolDir: string,
  accountId: string,
): boolean {
  const credsPath = accountCredentialsPath(poolDir, accountId);
  if (!existsSync(credsPath)) return false;
  try {
    const content = readFileSync(credsPath, "utf8");
    return parseCredentialsApiKey(content) !== null;
  } catch {
    return false;
  }
}

function emptyPoolState(): StoredDevinPoolState {
  return {
    version: 1,
    initialized: false,
    cursor: 0,
    accounts: [],
    threadAccounts: {},
    sessionAccounts: {},
  };
}

function trimMap(
  record: Record<string, string>,
  maxEntries: number = MAX_THREAD_BINDINGS,
): Record<string, string> {
  const entries = Object.entries(record);
  if (entries.length <= maxEntries) return record;
  return Object.fromEntries(entries.slice(entries.length - maxEntries));
}

function sanitizeId(raw: string): string {
  const clean = raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  return clean || "account";
}

function allocateAccountId(
  existing: readonly StoredDevinAccount[],
  preferred?: string,
): string {
  const used = new Set(existing.map((a) => a.id));
  if (preferred) {
    const base = sanitizeId(preferred);
    if (!used.has(base)) return base;
    for (let i = 2; i < 1000; i += 1) {
      const candidate = `${base}-${i}`;
      if (!used.has(candidate)) return candidate;
    }
  }
  for (let i = 1; i < 1000; i += 1) {
    const candidate = `account-${i}`;
    if (!used.has(candidate)) return candidate;
  }
  return `account-${Date.now()}`;
}

export function applyAccountToLaunchSpec<T extends DevinAcpLaunchSpec>(
  spec: T,
  poolDir: string,
  accountId: string,
): T {
  return {
    ...spec,
    env: {
      ...spec.env,
      XDG_DATA_HOME: accountDataDir(poolDir, accountId),
      XDG_CONFIG_HOME: accountConfigDir(poolDir, accountId),
      DEVIN_SESSIONS_DIR: sharedSessionsDir(poolDir),
      BB_DEVIN_POOL_DIR: poolDir,
      BB_DEVIN_ACCOUNT_ID: accountId,
    },
  };
}

interface StoredPendingAuth {
  sessionId: string;
  accountId: string;
  label: string;
  authUrl: string;
  startedAt: string;
  isNewAccount: boolean;
  pid: number;
  port: number;
}

const CODE_LOGIN_BROKER_PYTHON = `
import fcntl, http.server, json, os, pty, re, select, struct, subprocess, sys, termios, threading, time

bin_path, xdg_data, xdg_config = sys.argv[1], sys.argv[2], sys.argv[3]
master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 24, 80, 0, 0))
env = dict(os.environ)
env["XDG_DATA_HOME"] = xdg_data
env["XDG_CONFIG_HOME"] = xdg_config

child = subprocess.Popen(
    [bin_path, "auth", "login", "--force-manual-token-flow", "--process-model", "in-process"],
    stdin=slave,
    stdout=slave,
    stderr=slave,
    env=env,
    start_new_session=True,
    close_fds=True,
)
os.close(slave)

buf_lock = threading.Lock()
buf_parts = []
url_ready = threading.Event()
prompt_ready = threading.Event()
found_url = [None]

ANSI_RE = re.compile(r"\\x1b(?:\\][0-9]*;[^\\x1b\\x07]*(?:\\x07|\\x1b\\\\)|\\[[0-9;?]*[A-Za-z]|[@-Z\\\\-_])")
URL_RE = re.compile(r"https://[^\\s\\"'<>\\x1b\\x07\\\\]+")

def reader_loop():
    while True:
        try:
            r, _, _ = select.select([master], [], [], 0.2)
        except Exception:
            break
        if r:
            try:
                data = os.read(master, 4096)
            except OSError:
                break
            if not data:
                break
            text = data.decode("utf-8", "ignore")
            if "\\x1b[6n" in text:
                try:
                    os.write(master, b"\\x1b[1;1R")
                except OSError:
                    pass
            with buf_lock:
                buf_parts.append(text)
                joined = "".join(buf_parts)
            if not found_url[0]:
                m = URL_RE.search(joined)
                if m:
                    found_url[0] = m.group(0)
                    url_ready.set()
            if "Paste the code" in joined or "Code:" in joined:
                prompt_ready.set()
        if child.poll() is not None:
            url_ready.set()
            prompt_ready.set()
            break

t = threading.Thread(target=reader_loop, daemon=True)
t.start()

url_ready.wait(timeout=15.0)
prompt_ready.wait(timeout=5.0)

if not found_url[0] or child.poll() is not None:
    with buf_lock:
        clean = ANSI_RE.sub("", "".join(buf_parts)).strip()
    sys.stdout.write(json.dumps({"ok": False, "error": clean or "Timed out waiting for Devin auth link"}) + "\\n")
    sys.stdout.flush()
    try:
        child.terminate()
    except Exception:
        pass
    os._exit(1)

class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, format, *args):
        pass
    def do_POST(self):
        length = int(self.headers.get("content-length", "0"))
        raw = self.rfile.read(length).decode("utf-8", "ignore") if length > 0 else "{}"
        self.send_response(200)
        self.send_header("content-type", "application/json")
        self.end_headers()
        if self.path == "/cancel":
            try:
                child.terminate()
            except Exception:
                pass
            self.wfile.write(json.dumps({"ok": True}).encode("utf-8"))
            threading.Timer(0.05, lambda: os._exit(0)).start()
            return
        if self.path == "/complete":
            try:
                code = str(json.loads(raw).get("code", "")).strip()
            except Exception:
                code = ""
            try:
                os.write(master, (code + "\\r").encode("utf-8"))
            except Exception as e:
                self.wfile.write(json.dumps({"ok": False, "output": str(e), "timedOut": False}).encode("utf-8"))
                threading.Timer(0.05, lambda: os._exit(0)).start()
                return
            deadline = time.time() + 45.0
            timed_out = False
            while child.poll() is None:
                if time.time() >= deadline:
                    timed_out = True
                    break
                time.sleep(0.1)
            time.sleep(0.2)
            with buf_lock:
                clean = ANSI_RE.sub("", "".join(buf_parts)).strip()
            try:
                child.terminate()
            except Exception:
                pass
            self.wfile.write(json.dumps({
                "ok": child.returncode == 0 and not timed_out,
                "code": child.returncode,
                "timedOut": timed_out,
                "output": clean,
            }).encode("utf-8"))
            threading.Timer(0.05, lambda: os._exit(0)).start()
            return

server = http.server.HTTPServer(("127.0.0.1", 0), Handler)
port = server.server_address[1]
sys.stdout.write(json.dumps({
    "ok": True,
    "authUrl": found_url[0],
    "port": port,
    "pid": os.getpid(),
}) + "\\n")
sys.stdout.flush()

threading.Timer(15 * 60.0, lambda: (child.terminate(), os._exit(0))).start()
server.serve_forever()
`;

export function createDevinAccountPool(options: DevinAccountPoolOptions = {}) {
  const poolDir = options.poolDir ?? defaultPoolDir(options.homeDir);
  const homeDir = options.homeDir ?? os.homedir();
  const findBinary = options.findDevinBinary ?? (() => findDevinCommand(homeDir));
  const now = options.now ?? (() => new Date().toISOString());
  const statePath = path.join(poolDir, "pool.json");
  const pendingAuthPath = path.join(poolDir, "pending-auth.json");

  function readPendingAuth(): StoredPendingAuth | null {
    if (!existsSync(pendingAuthPath)) return null;
    try {
      const parsed = JSON.parse(
        readFileSync(pendingAuthPath, "utf8"),
      ) as StoredPendingAuth;
      if (
        !parsed ||
        typeof parsed.pid !== "number" ||
        typeof parsed.port !== "number" ||
        typeof parsed.authUrl !== "string"
      ) {
        rmSync(pendingAuthPath, { force: true });
        return null;
      }
      try {
        process.kill(parsed.pid, 0);
      } catch {
        rmSync(pendingAuthPath, { force: true });
        return null;
      }
      return parsed;
    } catch {
      rmSync(pendingAuthPath, { force: true });
      return null;
    }
  }

  function writePendingAuth(pending: StoredPendingAuth | null): void {
    if (!pending) {
      rmSync(pendingAuthPath, { force: true });
      return;
    }
    mkdirSync(poolDir, { recursive: true });
    writeFileSync(
      pendingAuthPath,
      `${JSON.stringify(pending, null, 2)}\n`,
      { mode: 0o600 },
    );
  }

  function readStateFromDisk(): StoredDevinPoolState {
    if (!existsSync(statePath)) {
      return emptyPoolState();
    }
    try {
      const parsed = JSON.parse(
        readFileSync(statePath, "utf8"),
      ) as Partial<StoredDevinPoolState>;
      return {
        version: 1,
        initialized: parsed.initialized === true,
        cursor:
          typeof parsed.cursor === "number" &&
          Number.isInteger(parsed.cursor) &&
          parsed.cursor >= 0
            ? parsed.cursor
            : 0,
        accounts: Array.isArray(parsed.accounts)
          ? parsed.accounts.map((a) => ({
              id: String(a.id ?? ""),
              label: String(a.label ?? a.id ?? "Account"),
              enabled: a.enabled !== false,
              status:
                a.status === "signed_in" ||
                a.status === "signed_out" ||
                a.status === "unknown"
                  ? a.status
                  : "unknown",
              email: typeof a.email === "string" ? a.email : null,
              userName: typeof a.userName === "string" ? a.userName : null,
              userId: typeof a.userId === "string" ? a.userId : null,
              plan: typeof a.plan === "string" ? a.plan : null,
              teamId: typeof a.teamId === "string" ? a.teamId : null,
              orgId: typeof a.orgId === "string" ? a.orgId : null,
              lastUsedAt:
                typeof a.lastUsedAt === "string" ? a.lastUsedAt : null,
              lastCheckedAt:
                typeof a.lastCheckedAt === "string" ? a.lastCheckedAt : null,
              quotaExhaustedUntil:
                typeof a.quotaExhaustedUntil === "string"
                  ? a.quotaExhaustedUntil
                  : null,
              quotaError:
                typeof a.quotaError === "string" ? a.quotaError : null,
            }))
          : [],
        threadAccounts:
          parsed.threadAccounts && typeof parsed.threadAccounts === "object"
            ? (parsed.threadAccounts as Record<string, string>)
            : {},
        sessionAccounts:
          parsed.sessionAccounts && typeof parsed.sessionAccounts === "object"
            ? (parsed.sessionAccounts as Record<string, string>)
            : {},
      };
    } catch {
      return emptyPoolState();
    }
  }

  function writeStateToDisk(state: StoredDevinPoolState): void {
    mkdirSync(poolDir, { recursive: true });
    const clean: StoredDevinPoolState = {
      ...state,
      version: 1,
      threadAccounts: trimMap(state.threadAccounts),
      sessionAccounts: trimMap(state.sessionAccounts),
    };
    const tmp = `${statePath}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(clean, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, statePath);
  }

  function importDefaultCliIntoState(
    state: StoredDevinPoolState,
    customLabel?: string,
  ): { state: StoredDevinPoolState; accountId: string | null } {
    const cliCredsPath = path.join(
      homeDir,
      ".local",
      "share",
      "devin",
      "credentials.toml",
    );
    const cliConfigPath = path.join(homeDir, ".config", "devin", "config.json");
    if (!existsSync(cliCredsPath)) {
      return { state, accountId: null };
    }
    let credsText = "";
    try {
      credsText = readFileSync(cliCredsPath, "utf8");
    } catch {
      return { state, accountId: null };
    }
    const apiKey = parseCredentialsApiKey(credsText);
    if (!apiKey) {
      return { state, accountId: null };
    }
    let configText: string | null = null;
    if (existsSync(cliConfigPath)) {
      try {
        configText = readFileSync(cliConfigPath, "utf8");
      } catch {
        configText = null;
      }
    }
    const orgId = configText ? parseOrgIdFromConfig(configText) : null;

    // Check if an existing account in the pool already holds the same API key.
    let target = state.accounts.find((acc) => {
      const p = accountCredentialsPath(poolDir, acc.id);
      if (!existsSync(p)) return false;
      try {
        return parseCredentialsApiKey(readFileSync(p, "utf8")) === apiKey;
      } catch {
        return false;
      }
    });

    if (!target) {
      const id = allocateAccountId(
        state.accounts,
        customLabel || (state.accounts.length === 0 ? "account-1" : undefined),
      );
      target = {
        id,
        label: customLabel?.trim() || `Account ${state.accounts.length + 1}`,
        enabled: true,
        status: "signed_in",
        email: null,
        userName: null,
        userId: null,
        plan: null,
        teamId: null,
        orgId,
        lastUsedAt: null,
        lastCheckedAt: null,
        quotaExhaustedUntil: null,
        quotaError: null,
      };
      state.accounts.push(target);
    } else {
      if (customLabel?.trim()) {
        target.label = customLabel.trim();
      }
      target.status = "signed_in";
      if (orgId) target.orgId = orgId;
    }

    prepareAccountDirs(poolDir, target.id, homeDir);
    const dstCreds = accountCredentialsPath(poolDir, target.id);
    copyFileSync(cliCredsPath, dstCreds);
    try {
      chmodSync(dstCreds, 0o600);
    } catch {
      // ignore chmod errors on unsupported FS
    }
    if (configText !== null) {
      const dstConfig = accountConfigPath(poolDir, target.id);
      writeFileSync(dstConfig, configText, { mode: 0o600 });
    }
    return { state, accountId: target.id };
  }

  function currentNowMs(): number {
    const parsed = Date.parse(now());
    return Number.isFinite(parsed) ? parsed : Date.now();
  }

  function loadState(): StoredDevinPoolState {
    const state = readStateFromDisk();
    let dirty = false;
    if (!state.initialized) {
      state.initialized = true;
      if (state.accounts.length === 0) {
        importDefaultCliIntoState(state);
      }
      dirty = true;
    }
    const nowMs = currentNowMs();
    for (const account of state.accounts) {
      prepareAccountDirs(poolDir, account.id, homeDir);
      if (
        account.status === "signed_in" &&
        !hasAccountCredentials(poolDir, account.id)
      ) {
        account.status = "signed_out";
        dirty = true;
      }
      if (
        account.quotaExhaustedUntil &&
        !isAccountQuotaExhausted(account, nowMs)
      ) {
        account.quotaExhaustedUntil = null;
        account.quotaError = null;
        dirty = true;
      }
    }
    if (dirty) {
      writeStateToDisk(state);
    }
    return state;
  }

  function eligibleAccounts(
    state: StoredDevinPoolState,
  ): StoredDevinAccount[] {
    const active = state.accounts.filter(
      (account) =>
        account.enabled &&
        account.status !== "signed_out" &&
        hasAccountCredentials(poolDir, account.id),
    );
    const nowMs = currentNowMs();
    const healthy = active.filter(
      (account) => !isAccountQuotaExhausted(account, nowMs),
    );
    if (healthy.length > 0) {
      return healthy;
    }
    // If every active account is currently marked quota-exhausted, try the earliest-resetting one.
    return [...active].sort((a, b) => {
      const aMs = a.quotaExhaustedUntil ? Date.parse(a.quotaExhaustedUntil) : 0;
      const bMs = b.quotaExhaustedUntil ? Date.parse(b.quotaExhaustedUntil) : 0;
      return aMs - bMs;
    });
  }

  function nextEligibleAccountId(
    state: StoredDevinPoolState,
  ): string | null {
    const eligible = eligibleAccounts(state);
    if (eligible.length === 0) return null;
    const index = state.cursor % eligible.length;
    return eligible[index]?.id ?? null;
  }

  function resolveLaunchSpec<T extends DevinAcpLaunchSpec>(
    spec: T,
    context: PoolRequestContext = {},
  ): T {
    const state = loadState();
    const eligible = eligibleAccounts(state);
    if (eligible.length === 0) {
      return spec;
    }

    const { method, threadId, providerThreadId, sourceProviderThreadId } =
      context;

    if (method === "thread/start") {
      if (threadId && state.threadAccounts[threadId]) {
        const existingId = state.threadAccounts[threadId]!;
        const existingAcc = eligible.find((a) => a.id === existingId);
        if (existingAcc) {
          existingAcc.lastUsedAt = now();
          writeStateToDisk(state);
          return applyAccountToLaunchSpec(spec, poolDir, existingAcc.id);
        }
      }
      const index = state.cursor % eligible.length;
      const chosen = eligible[index]!;
      state.cursor = (index + 1) % eligible.length;
      chosen.lastUsedAt = now();
      if (threadId) {
        state.threadAccounts[threadId] = chosen.id;
      }
      writeStateToDisk(state);
      return applyAccountToLaunchSpec(spec, poolDir, chosen.id);
    }

    if (method === "thread/resume" || method === "thread/fork") {
      const mappedId =
        (threadId ? state.threadAccounts[threadId] : undefined) ??
        (providerThreadId
          ? state.sessionAccounts[providerThreadId]
          : undefined) ??
        (sourceProviderThreadId
          ? state.sessionAccounts[sourceProviderThreadId]
          : undefined);
      // Only keep the mapped account if it is still eligible (not quota-exhausted while a healthy account exists).
      const mappedAcc = mappedId
        ? eligible.find((a) => a.id === mappedId)
        : undefined;
      if (mappedAcc) {
        mappedAcc.lastUsedAt = now();
        if (threadId) state.threadAccounts[threadId] = mappedAcc.id;
        if (providerThreadId) {
          state.sessionAccounts[providerThreadId] = mappedAcc.id;
        }
        writeStateToDisk(state);
        return applyAccountToLaunchSpec(spec, poolDir, mappedAcc.id);
      }

      const index = state.cursor % eligible.length;
      const chosen = eligible[index]!;
      state.cursor = (index + 1) % eligible.length;
      chosen.lastUsedAt = now();
      if (threadId) state.threadAccounts[threadId] = chosen.id;
      if (providerThreadId) {
        state.sessionAccounts[providerThreadId] = chosen.id;
      }
      writeStateToDisk(state);
      return applyAccountToLaunchSpec(spec, poolDir, chosen.id);
    }

    if (method === "turn/start" || method === "turn/steer") {
      const mappedId =
        (threadId ? state.threadAccounts[threadId] : undefined) ??
        (providerThreadId
          ? state.sessionAccounts[providerThreadId]
          : undefined);
      // If the thread's assigned account hit its quota limit and another account is healthy,
      // switch the thread to the healthy account so `turn/start` rebuilds the ACP session on the healthy account.
      const mappedAcc = mappedId
        ? eligible.find((a) => a.id === mappedId)
        : undefined;
      if (mappedAcc) {
        let dirty = false;
        if (threadId && state.threadAccounts[threadId] !== mappedAcc.id) {
          state.threadAccounts[threadId] = mappedAcc.id;
          dirty = true;
        }
        if (
          providerThreadId &&
          state.sessionAccounts[providerThreadId] !== mappedAcc.id
        ) {
          state.sessionAccounts[providerThreadId] = mappedAcc.id;
          dirty = true;
        }
        if (dirty) writeStateToDisk(state);
        return applyAccountToLaunchSpec(spec, poolDir, mappedAcc.id);
      }
      const index = state.cursor % eligible.length;
      const chosen = eligible[index]!;
      state.cursor = (index + 1) % eligible.length;
      chosen.lastUsedAt = now();
      if (threadId) state.threadAccounts[threadId] = chosen.id;
      if (providerThreadId) {
        state.sessionAccounts[providerThreadId] = chosen.id;
      }
      writeStateToDisk(state);
      return applyAccountToLaunchSpec(spec, poolDir, chosen.id);
    }

    const fallback = eligible[state.cursor % eligible.length]!;
    return applyAccountToLaunchSpec(spec, poolDir, fallback.id);
  }

  function markAccountQuotaExhausted(opts: {
    accountId: string;
    errorLike: unknown;
    cooldownUntil?: string;
    threadId?: string;
    sessionId?: string;
  }): StoredDevinAccount | null {
    const state = loadState();
    const account = state.accounts.find((a) => a.id === opts.accountId);
    const nowMs = currentNowMs();
    if (account) {
      account.quotaExhaustedUntil =
        opts.cooldownUntil ?? computeQuotaCooldownUntil(opts.errorLike, nowMs);
      account.quotaError =
        typeof opts.errorLike === "string"
          ? opts.errorLike
          : typeof (opts.errorLike as { message?: unknown })?.message ===
              "string"
            ? String((opts.errorLike as { message: string }).message)
            : "Quota exhausted";
    }
    const eligible = eligibleAccounts(state).filter(
      (a) => a.id !== opts.accountId,
    );
    const replacement = eligible[0] ?? null;
    if (replacement) {
      if (opts.threadId) {
        state.threadAccounts[opts.threadId] = replacement.id;
      }
      if (opts.sessionId) {
        state.sessionAccounts[opts.sessionId] = replacement.id;
        for (const [tId, accId] of Object.entries(state.threadAccounts)) {
          if (accId === opts.accountId) {
            state.threadAccounts[tId] = replacement.id;
          }
        }
      }
      replacement.lastUsedAt = now();
    }
    state.cursor = 0;
    writeStateToDisk(state);
    return replacement;
  }

  function buildAccountViews(state: StoredDevinPoolState): DevinAccountView[] {
    const counts = new Map<string, number>();
    for (const accId of Object.values(state.threadAccounts)) {
      counts.set(accId, (counts.get(accId) ?? 0) + 1);
    }
    const nextId = nextEligibleAccountId(state);
    return state.accounts.map((acc) => ({
      ...acc,
      assignedThreads: counts.get(acc.id) ?? 0,
      isNextInRotation: acc.id === nextId,
    }));
  }

  async function readDevinVersion(bin: string | null): Promise<string | null> {
    if (!bin) return null;
    return new Promise((resolve) => {
      execFile(
        bin,
        ["--version"],
        { timeout: 10_000, encoding: "utf8" },
        (error, stdout) => {
          if (error) {
            resolve(null);
            return;
          }
          const line = String(stdout ?? "")
            .trim()
            .split(/\r?\n/)[0];
          resolve(line || null);
        },
      );
    });
  }

  async function probeAccountStatus(
    bin: string,
    account: StoredDevinAccount,
    timeoutMs: number = 25_000,
  ): Promise<void> {
    prepareAccountDirs(poolDir, account.id, homeDir);
    if (!hasAccountCredentials(poolDir, account.id)) {
      account.status = "signed_out";
      account.lastCheckedAt = now();
      return;
    }
    const env = {
      ...process.env,
      XDG_DATA_HOME: accountDataDir(poolDir, account.id),
      XDG_CONFIG_HOME: accountConfigDir(poolDir, account.id),
    };
    const output = await new Promise<string>((resolve) => {
      execFile(
        bin,
        ["auth", "status", "--process-model", "in-process"],
        { timeout: timeoutMs, encoding: "utf8", env },
        (error, stdout, stderr) => {
          resolve(`${String(stdout ?? "")}\n${String(stderr ?? "")}\n${error?.message ?? ""}`);
        },
      );
    });
    const parsed = parseDevinAuthStatusOutput(output);
    account.status = parsed.status;
    if (parsed.email) account.email = parsed.email;
    if (parsed.userName) account.userName = parsed.userName;
    if (parsed.userId) account.userId = parsed.userId;
    if (parsed.plan) account.plan = parsed.plan;
    if (parsed.teamId) account.teamId = parsed.teamId;
    try {
      const cfg = readFileSync(accountConfigPath(poolDir, account.id), "utf8");
      const orgId = parseOrgIdFromConfig(cfg);
      if (orgId) account.orgId = orgId;
    } catch {
      // ignore missing config
    }
    if (
      parsed.email &&
      (/^Account \d+$/i.test(account.label) || account.label === account.id)
    ) {
      account.label = parsed.email;
    }
    account.lastCheckedAt = now();
  }

  async function getStatus(extraProblems: string[] = []): Promise<HostStatus> {
    const state = loadState();
    const bin = findBinary();
    const problems = [...extraProblems];
    if (!bin) {
      problems.push("Devin CLI (`devin`) is not installed or not on PATH.");
    }
    const unprobed = bin
      ? state.accounts.filter(
          (a) =>
            a.lastCheckedAt === null && hasAccountCredentials(poolDir, a.id),
        )
      : [];
    if (bin && unprobed.length > 0) {
      await Promise.all(unprobed.map((a) => probeAccountStatus(bin, a, 15_000)));
      writeStateToDisk(state);
    }
    const version = await readDevinVersion(bin);
    const accounts = buildAccountViews(state);
    const storedPending = readPendingAuth();
    const pendingAuth: PendingAuthView | null = storedPending
      ? {
          sessionId: storedPending.sessionId,
          accountId: storedPending.accountId,
          label: storedPending.label,
          authUrl: storedPending.authUrl,
          startedAt: storedPending.startedAt,
        }
      : null;
    return {
      platform: process.platform,
      devinFound: bin !== null,
      devinPath: bin,
      devinVersion: version,
      poolDir,
      cursor: state.cursor,
      totalAssignedThreads: Object.keys(state.threadAccounts).length,
      accounts,
      pendingAuth,
      problems,
    };
  }

  async function checkAccounts(id?: string): Promise<HostStatus> {
    const state = loadState();
    const bin = findBinary();
    if (!bin) {
      return getStatus(["Devin CLI (`devin`) is not on PATH."]);
    }
    const targets = id
      ? state.accounts.filter((a) => a.id === id)
      : state.accounts;
    await Promise.all(targets.map((a) => probeAccountStatus(bin, a)));
    writeStateToDisk(state);
    return getStatus();
  }

  function ensureTargetAccount(
    state: StoredDevinPoolState,
    opts: { id?: string; label?: string },
  ): { account: StoredDevinAccount; isNew: boolean } {
    if (opts.id) {
      const existing = state.accounts.find((a) => a.id === opts.id);
      if (existing) {
        if (opts.label?.trim()) existing.label = opts.label.trim();
        prepareAccountDirs(poolDir, existing.id, homeDir);
        return { account: existing, isNew: false };
      }
    }
    const id = allocateAccountId(state.accounts, opts.id ?? opts.label);
    const label =
      opts.label?.trim() || `Account ${state.accounts.length + 1}`;
    const account: StoredDevinAccount = {
      id,
      label,
      enabled: true,
      status: "signed_out",
      email: null,
      userName: null,
      userId: null,
      plan: null,
      teamId: null,
      orgId: null,
      lastUsedAt: null,
      lastCheckedAt: null,
      quotaExhaustedUntil: null,
      quotaError: null,
    };
    state.accounts.push(account);
    prepareAccountDirs(poolDir, account.id, homeDir);
    writeStateToDisk(state);
    return { account, isNew: true };
  }

  async function loginBrowser(opts: {
    id?: string;
    label?: string;
    timeoutMs?: number;
  }): Promise<HostStatus> {
    const bin = findBinary();
    if (!bin) {
      return getStatus(["Devin CLI (`devin`) is not on PATH."]);
    }
    const state = loadState();
    const { account } = ensureTargetAccount(state, opts);
    // Remove previous credentials in that slot so `devin auth login` does not say "Already authenticated".
    rmSync(accountCredentialsPath(poolDir, account.id), { force: true });

    const env = {
      ...process.env,
      XDG_DATA_HOME: accountDataDir(poolDir, account.id),
      XDG_CONFIG_HOME: accountConfigDir(poolDir, account.id),
    };
    const timeout = opts.timeoutMs ?? 5 * 60 * 1000;
    const result = await new Promise<{ ok: boolean; stderr: string }>(
      (resolve) => {
        execFile(
          bin,
          ["auth", "login", "--process-model", "in-process"],
          { timeout, encoding: "utf8", env },
          (error, stdout, stderr) => {
            if (!error) {
              resolve({ ok: true, stderr: "" });
              return;
            }
            resolve({
              ok: false,
              stderr:
                `${String(stderr ?? "")}\n${String(stdout ?? "")}`.trim() ||
                error.message,
            });
          },
        );
      },
    );

    const refreshed = loadState();
    const target = refreshed.accounts.find((a) => a.id === account.id);
    if (target) {
      await probeAccountStatus(bin, target);
      writeStateToDisk(refreshed);
    }
    return getStatus(result.ok ? [] : [result.stderr]);
  }

  function cleanupActiveCodeLogin(): void {
    const pending = readPendingAuth();
    if (!pending) return;
    writePendingAuth(null);
    try {
      process.kill(pending.pid, "SIGTERM");
    } catch {
      // already exited
    }
  }

  async function startCodeLogin(opts: {
    id?: string;
    label?: string;
    retainWorker?: () => () => void;
  }): Promise<HostStatus> {
    const bin = findBinary();
    if (!bin) {
      return getStatus(["Devin CLI (`devin`) is not on PATH."]);
    }
    cleanupActiveCodeLogin();

    const state = loadState();
    const { account, isNew } = ensureTargetAccount(state, opts);
    rmSync(accountCredentialsPath(poolDir, account.id), { force: true });

    const xdgDataHome = accountDataDir(poolDir, account.id);
    const xdgConfigHome = accountConfigDir(poolDir, account.id);

    const broker = spawn(
      "python3",
      ["-u", "-c", CODE_LOGIN_BROKER_PYTHON, bin, xdgDataHome, xdgConfigHome],
      {
        env: { ...process.env },
        detached: true,
        stdio: ["ignore", "pipe", "ignore"],
      },
    );

    const sessionId = `auth-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const brokerInfo = await new Promise<{
      ok: boolean;
      authUrl?: string;
      port?: number;
      pid?: number;
      error?: string;
    }>((resolve) => {
      let buf = "";
      const timer = setTimeout(
        () => resolve({ ok: false, error: "Timed out starting Devin sign-in broker." }),
        18_000,
      );
      broker.stdout?.on("data", (chunk: Buffer | string) => {
        buf += String(chunk);
        const nl = buf.indexOf("\n");
        if (nl >= 0) {
          clearTimeout(timer);
          try {
            resolve(JSON.parse(buf.slice(0, nl).trim()));
          } catch {
            resolve({ ok: false, error: buf.trim() });
          }
        }
      });
      broker.on("error", (err) => {
        clearTimeout(timer);
        resolve({ ok: false, error: err.message });
      });
      broker.on("exit", () => {
        clearTimeout(timer);
        if (!buf.includes("\n")) {
          resolve({ ok: false, error: buf.trim() || "Sign-in broker exited unexpectedly." });
        }
      });
    });

    broker.stdout?.destroy();
    broker.unref();

    if (
      !brokerInfo.ok ||
      !brokerInfo.authUrl ||
      typeof brokerInfo.port !== "number" ||
      typeof brokerInfo.pid !== "number"
    ) {
      try {
        if (broker.pid) process.kill(broker.pid, "SIGTERM");
      } catch {
        // ignore
      }
      return getStatus([
        brokerInfo.error || "Could not start Devin manual sign-in link flow.",
      ]);
    }

    writePendingAuth({
      sessionId,
      accountId: account.id,
      label: account.label,
      authUrl: brokerInfo.authUrl,
      startedAt: now(),
      isNewAccount: isNew,
      pid: brokerInfo.pid,
      port: brokerInfo.port,
    });

    return getStatus();
  }

  async function completeCodeLogin(opts: {
    sessionId?: string;
    code: string;
  }): Promise<HostStatus> {
    const bin = findBinary();
    if (!bin) {
      return getStatus(["Devin CLI (`devin`) is not on PATH."]);
    }
    const session = readPendingAuth();
    if (
      !session ||
      (opts.sessionId && session.sessionId !== opts.sessionId)
    ) {
      return getStatus([
        "No active sign-in link session found. Start a new link sign-in first.",
      ]);
    }

    const trimmedCode = opts.code.trim();
    let outcome: {
      ok?: boolean;
      code?: number | null;
      timedOut?: boolean;
      output?: string;
    } = { ok: false };
    try {
      const res = await fetch(`http://127.0.0.1:${session.port}/complete`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: trimmedCode }),
      });
      outcome = (await res.json()) as typeof outcome;
    } catch (e) {
      cleanupActiveCodeLogin();
      return getStatus([
        `Failed to send verification code to Devin CLI: ${e instanceof Error ? e.message : String(e)}`,
      ]);
    }

    const accountId = session.accountId;
    writePendingAuth(null);

    const state = loadState();
    const account = state.accounts.find((a) => a.id === accountId);
    if (account) {
      await probeAccountStatus(bin, account);
      writeStateToDisk(state);
    }

    const problems: string[] = [];
    if (outcome.timedOut || !account || account.status !== "signed_in") {
      const outputTail = String(outcome.output ?? "").trim();
      const lastLines = outputTail
        .split(/\r?\n/)
        .filter((l) => !l.startsWith("Visit https://"))
        .slice(-5)
        .join(" ");
      problems.push(
        lastLines || "Devin code exchange failed or did not complete.",
      );
    }
    return getStatus(problems);
  }

  async function cancelCodeLogin(opts: {
    sessionId?: string;
  } = {}): Promise<HostStatus> {
    const session = readPendingAuth();
    if (
      session &&
      (!opts.sessionId || session.sessionId === opts.sessionId)
    ) {
      const { accountId, isNewAccount, port, pid } = session;
      writePendingAuth(null);
      try {
        await fetch(`http://127.0.0.1:${port}/cancel`, { method: "POST" });
      } catch {
        try {
          process.kill(pid, "SIGTERM");
        } catch {
          // already exited
        }
      }
      if (isNewAccount && !hasAccountCredentials(poolDir, accountId)) {
        const state = loadState();
        state.accounts = state.accounts.filter((a) => a.id !== accountId);
        rmSync(accountSlotDir(poolDir, accountId), {
          recursive: true,
          force: true,
        });
        writeStateToDisk(state);
      }
    }
    return getStatus();
  }

  async function importCliAccount(opts: {
    label?: string;
  } = {}): Promise<HostStatus> {
    const state = loadState();
    const { accountId } = importDefaultCliIntoState(state, opts.label);
    if (!accountId) {
      return getStatus([
        "No signed-in default Devin CLI credentials found in ~/.local/share/devin/credentials.toml.",
      ]);
    }
    const bin = findBinary();
    const target = state.accounts.find((a) => a.id === accountId);
    if (bin && target) {
      await probeAccountStatus(bin, target);
    }
    writeStateToDisk(state);
    return getStatus();
  }

  async function updateAccount(opts: {
    id: string;
    enabled?: boolean;
    label?: string;
    makeNext?: boolean;
    clearQuota?: boolean;
  }): Promise<HostStatus> {
    const state = loadState();
    const account = state.accounts.find((a) => a.id === opts.id);
    if (!account) {
      return getStatus([`Account "${opts.id}" not found.`]);
    }
    if (typeof opts.enabled === "boolean") {
      account.enabled = opts.enabled;
      if (opts.enabled) {
        account.quotaExhaustedUntil = null;
        account.quotaError = null;
      }
    }
    if (opts.clearQuota) {
      account.quotaExhaustedUntil = null;
      account.quotaError = null;
    }
    if (typeof opts.label === "string" && opts.label.trim()) {
      account.label = opts.label.trim();
    }
    if (opts.makeNext) {
      account.quotaExhaustedUntil = null;
      account.quotaError = null;
      const eligible = eligibleAccounts(state);
      const idx = eligible.findIndex((a) => a.id === account.id);
      if (idx >= 0) {
        state.cursor = idx;
      }
    }
    writeStateToDisk(state);
    return getStatus();
  }

  async function removeAccount(id: string): Promise<HostStatus> {
    const pending = readPendingAuth();
    if (pending?.accountId === id) {
      await cancelCodeLogin({ sessionId: pending.sessionId });
    }
    const state = loadState();
    const before = state.accounts.length;
    state.accounts = state.accounts.filter((a) => a.id !== id);
    if (state.accounts.length === before) {
      return getStatus([`Account "${id}" not found.`]);
    }
    for (const [threadId, accId] of Object.entries(state.threadAccounts)) {
      if (accId === id) delete state.threadAccounts[threadId];
    }
    for (const [sessId, accId] of Object.entries(state.sessionAccounts)) {
      if (accId === id) delete state.sessionAccounts[sessId];
    }
    const eligible = eligibleAccounts(state);
    state.cursor = eligible.length > 0 ? state.cursor % eligible.length : 0;
    rmSync(accountSlotDir(poolDir, id), { recursive: true, force: true });
    writeStateToDisk(state);
    return getStatus();
  }

  function exportAccount(id: string): ExportedAccountPayload {
    const state = loadState();
    const account = state.accounts.find((a) => a.id === id);
    if (!account) {
      throw new Error(`Account "${id}" not found.`);
    }
    const credsPath = accountCredentialsPath(poolDir, id);
    if (!existsSync(credsPath)) {
      throw new Error(`Account "${id}" has no credentials.toml on this host.`);
    }
    const credentialsToml = readFileSync(credsPath, "utf8");
    const cfgPath = accountConfigPath(poolDir, id);
    const configJson = existsSync(cfgPath)
      ? readFileSync(cfgPath, "utf8")
      : null;
    return {
      id: account.id,
      label: account.label,
      enabled: account.enabled,
      credentialsToml,
      configJson,
      email: account.email,
      userName: account.userName,
      userId: account.userId,
      plan: account.plan,
      teamId: account.teamId,
      orgId: account.orgId,
    };
  }

  async function importAccount(
    payload: ExportedAccountPayload,
  ): Promise<{ ok: boolean; id: string; error: string | null }> {
    try {
      const apiKey = parseCredentialsApiKey(payload.credentialsToml);
      if (!apiKey) {
        return {
          ok: false,
          id: payload.id,
          error: "Exported credentials.toml does not contain a valid key.",
        };
      }
      const state = loadState();
      let account =
        state.accounts.find((a) => a.id === payload.id) ??
        (payload.email
          ? state.accounts.find((a) => a.email === payload.email)
          : undefined);
      if (!account) {
        const id = allocateAccountId(state.accounts, payload.id);
        account = {
          id,
          label: payload.label,
          enabled: payload.enabled,
          status: "signed_in",
          email: payload.email,
          userName: payload.userName,
          userId: payload.userId,
          plan: payload.plan,
          teamId: payload.teamId,
          orgId: payload.orgId,
          lastUsedAt: null,
          lastCheckedAt: now(),
          quotaExhaustedUntil: null,
          quotaError: null,
        };
        state.accounts.push(account);
      } else {
        account.label = payload.label || account.label;
        account.enabled = payload.enabled;
        account.status = "signed_in";
        account.email = payload.email ?? account.email;
        account.userName = payload.userName ?? account.userName;
        account.userId = payload.userId ?? account.userId;
        account.plan = payload.plan ?? account.plan;
        account.teamId = payload.teamId ?? account.teamId;
        account.orgId = payload.orgId ?? account.orgId;
        account.lastCheckedAt = now();
      }
      prepareAccountDirs(poolDir, account.id, homeDir);
      writeFileSync(
        accountCredentialsPath(poolDir, account.id),
        payload.credentialsToml,
        { mode: 0o600 },
      );
      if (payload.configJson) {
        writeFileSync(
          accountConfigPath(poolDir, account.id),
          payload.configJson,
          { mode: 0o600 },
        );
      }
      const bin = findBinary();
      if (bin) {
        await probeAccountStatus(bin, account, 15_000);
      }
      writeStateToDisk(state);
      return { ok: true, id: account.id, error: null };
    } catch (e) {
      return {
        ok: false,
        id: payload.id,
        error: e instanceof Error ? e.message : String(e),
      };
    }
  }

  return {
    poolDir,
    loadState,
    resolveLaunchSpec,
    markAccountQuotaExhausted,
    getStatus,
    checkAccounts,
    loginBrowser,
    startCodeLogin,
    completeCodeLogin,
    cancelCodeLogin,
    importCliAccount,
    updateAccount,
    removeAccount,
    exportAccount,
    importAccount,
    dispose: cleanupActiveCodeLogin,
  };
}

export type DevinAccountPool = ReturnType<typeof createDevinAccountPool>;
