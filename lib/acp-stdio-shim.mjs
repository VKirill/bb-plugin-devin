#!/usr/bin/env node
// Stdio proxy between BB's ACP bridge and `devin acp`.
//
// 1. BB's bridge answers agent fs/write_text_file requests with `result: null`.
//    Devin's ACP client expects `{}` and reports -32700 "Parse error" on null.
//    This shim rewrites those null results to `{}`.
// 2. It renames the client in `initialize` to `bb-plugin-devin` so Devin
//    exposes the full model catalog instead of only SWE-1.6 Slow.
// 3. When running with an account pool (`BB_DEVIN_POOL_DIR` and
//    `BB_DEVIN_ACCOUNT_ID`), if `session/prompt` fails with a quota or
//    rate-limit error on the current account, this shim marks the account as
//    quota-exhausted in `pool.json`, switches to the next healthy account in
//    the pool, reloads the session from the shared `DEVIN_SESSIONS_DIR`, and
//    transparently retries the prompt on the new account.
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";

const CLIENT_NAME = "bb-plugin-devin";

const QUOTA_ERROR_PATTERN =
  /usage quota has been exhausted|quota exhausted|rate limited|rate limit|usage limit|acu limit|usage paused|usage frozen|resource_exhausted|too many requests|\b429\b/i;

const DEFAULT_ROLLING_QUOTA_COOLDOWN_MS = 15 * 60 * 1000;

function parseDurationFromErrorText(text) {
  const minMatch = text.match(/\b(\d+)\s*(?:m|min|mins|minute|minutes)\b/i);
  const secMatch = text.match(/\b(\d+)\s*(?:s|sec|secs|second|seconds)\b/i);
  const hourMatch = text.match(/\b(\d+)\s*(?:h|hr|hrs|hour|hours)\b/i);
  let totalSec = 0;
  if (hourMatch?.[1]) totalSec += Number(hourMatch[1]) * 3600;
  if (minMatch?.[1]) totalSec += Number(minMatch[1]) * 60;
  if (secMatch?.[1]) totalSec += Number(secMatch[1]);
  return totalSec > 0 ? totalSec * 1000 : null;
}

const [command = "devin", ...rawArgs] = process.argv.slice(2);
const commandArgs = rawArgs.length ? rawArgs : ["acp"];

const poolDir = process.env.BB_DEVIN_POOL_DIR?.trim() || "";
let currentAccountId = process.env.BB_DEVIN_ACCOUNT_ID?.trim() || "";

let savedInitializeParams = null;
let savedSessionParams = null;
let savedModeId = null;
const savedConfigOptions = new Map();

let clientSessionId = null;
let childSessionId = null;

const pendingWriteIds = new Set();
const pendingSessionNewIds = new Set();
const activePrompts = new Map();
const triedAccountsByPrompt = new Map();
const internalRequests = new Map();
let internalSeq = 0;
let switchingAccount = false;
const queuedStdinLines = [];

function isQuotaError(errorLike) {
  if (!errorLike) return false;
  if (typeof errorLike === "string") return QUOTA_ERROR_PATTERN.test(errorLike);
  if (typeof errorLike === "object") {
    if (errorLike.code === -32011) return true;
    const kind = errorLike.data?.["cognition.ai/errorKind"];
    if (
      kind === "resource_exhausted" ||
      kind === "quota_exhausted" ||
      kind === "rate_limited"
    ) {
      return true;
    }
    const text = `${typeof errorLike.message === "string" ? errorLike.message : ""} ${JSON.stringify(errorLike.data ?? {})}`;
    return QUOTA_ERROR_PATTERN.test(text);
  }
  return false;
}

function computeCooldownUntil(errorLike) {
  const nowMs = Date.now();
  const retryAfter = errorLike?.data?.["cognition.ai/retryAfterSeconds"];
  if (
    typeof retryAfter === "number" &&
    Number.isFinite(retryAfter) &&
    retryAfter > 0
  ) {
    return new Date(nowMs + Math.max(30, retryAfter) * 1000).toISOString();
  }
  const text =
    typeof errorLike === "string"
      ? errorLike
      : typeof errorLike?.message === "string"
        ? errorLike.message
        : JSON.stringify(errorLike ?? "");
  const durationMs =
    parseDurationFromErrorText(text) ?? DEFAULT_ROLLING_QUOTA_COOLDOWN_MS;
  return new Date(nowMs + durationMs).toISOString();
}

function hasCredentials(dir, accountId) {
  const credsPath = path.join(
    dir,
    "accounts",
    accountId,
    "data",
    "devin",
    "credentials.toml",
  );
  if (!existsSync(credsPath)) return false;
  try {
    return /^\s*windsurf_api_key\s*=\s*["'][^"']+["']/m.test(
      readFileSync(credsPath, "utf8"),
    );
  } catch {
    return false;
  }
}

function rotateAccountOnQuotaError(errorObj, triedSet) {
  if (!poolDir || !currentAccountId) return null;
  const statePath = path.join(poolDir, "pool.json");
  if (!existsSync(statePath)) return null;
  try {
    const state = JSON.parse(readFileSync(statePath, "utf8"));
    const accounts = Array.isArray(state.accounts) ? state.accounts : [];
    const nowIso = new Date().toISOString();
    const nowMs = Date.now();

    const current = accounts.find((a) => a.id === currentAccountId);
    if (current) {
      current.quotaExhaustedUntil = computeCooldownUntil(errorObj);
      current.quotaError =
        typeof errorObj?.message === "string"
          ? errorObj.message
          : "Quota exhausted";
    }

    const untriedActive = accounts.filter((a) => {
      if (!a || a.enabled === false || a.status === "signed_out") return false;
      if (a.id === currentAccountId || triedSet.has(a.id)) return false;
      if (!hasCredentials(poolDir, a.id)) return false;
      return true;
    });

    const healthy = untriedActive.filter((a) => {
      if (!a.quotaExhaustedUntil) return true;
      const untilMs = Date.parse(a.quotaExhaustedUntil);
      return !Number.isFinite(untilMs) || untilMs <= nowMs;
    });

    const poolCandidates =
      healthy.length > 0
        ? healthy
        : [...untriedActive].sort((a, b) => {
            const aMs = a.quotaExhaustedUntil
              ? Date.parse(a.quotaExhaustedUntil)
              : 0;
            const bMs = b.quotaExhaustedUntil
              ? Date.parse(b.quotaExhaustedUntil)
              : 0;
            return aMs - bMs;
          });

    const chosen = poolCandidates[0] ?? null;
    if (chosen) {
      chosen.lastUsedAt = nowIso;
      chosen.quotaExhaustedUntil = null;
      chosen.quotaError = null;
      if (state.sessionAccounts && typeof state.sessionAccounts === "object") {
        if (clientSessionId) {
          state.sessionAccounts[clientSessionId] = chosen.id;
        }
        if (childSessionId) {
          state.sessionAccounts[childSessionId] = chosen.id;
        }
      }
      if (state.threadAccounts && typeof state.threadAccounts === "object") {
        for (const [tid, aid] of Object.entries(state.threadAccounts)) {
          if (aid === currentAccountId) {
            state.threadAccounts[tid] = chosen.id;
          }
        }
      }
    }
    state.cursor = 0;
    mkdirSync(poolDir, { recursive: true });
    const tmp = `${statePath}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, statePath);
    return chosen ? String(chosen.id) : null;
  } catch {
    return null;
  }
}

function buildChildEnv(accountId) {
  if (!poolDir || !accountId) {
    return process.env;
  }
  return {
    ...process.env,
    XDG_DATA_HOME: path.join(poolDir, "accounts", accountId, "data"),
    XDG_CONFIG_HOME: path.join(poolDir, "accounts", accountId, "config"),
    DEVIN_SESSIONS_DIR: path.join(poolDir, "sessions"),
    BB_DEVIN_POOL_DIR: poolDir,
    BB_DEVIN_ACCOUNT_ID: accountId,
  };
}

function rewriteSessionIdInMessage(message, fromId, toId) {
  if (!fromId || !toId || fromId === toId || !message || typeof message !== "object") {
    return message;
  }
  let next = message;
  if (next.params && typeof next.params === "object" && next.params.sessionId === fromId) {
    next = { ...next, params: { ...next.params, sessionId: toId } };
  }
  if (next.result && typeof next.result === "object" && next.result.sessionId === fromId) {
    next = { ...next, result: { ...next.result, sessionId: toId } };
  }
  return next;
}

let child = null;

function sendInternalRequest(targetChild, method, params) {
  return new Promise((resolve, reject) => {
    const id = `__bb_failover_${++internalSeq}`;
    const timer = setTimeout(() => {
      internalRequests.delete(id);
      reject(new Error(`Internal ACP request ${method} timed out`));
    }, 30000);
    internalRequests.set(id, {
      resolve: (res) => {
        clearTimeout(timer);
        resolve(res);
      },
      reject: (err) => {
        clearTimeout(timer);
        reject(err);
      },
    });
    targetChild.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`,
    );
  });
}

async function performFailover(promptId, quotaError) {
  let tried = triedAccountsByPrompt.get(promptId);
  if (!tried) {
    tried = new Set();
    if (currentAccountId) tried.add(currentAccountId);
    triedAccountsByPrompt.set(promptId, tried);
  }
  const nextAccountId = rotateAccountOnQuotaError(quotaError, tried);
  const promptEntry = activePrompts.get(promptId);
  if (!nextAccountId || !promptEntry) {
    activePrompts.delete(promptId);
    triedAccountsByPrompt.delete(promptId);
    process.stdout.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: promptId, error: quotaError })}\n`,
    );
    return;
  }

  tried.add(nextAccountId);
  switchingAccount = true;
  const previousChild = child;
  currentAccountId = nextAccountId;
  const nextChild = spawnChild(currentAccountId);
  child = nextChild;
  try {
    previousChild?.kill();
  } catch {
    // already exited
  }

  try {
    await sendInternalRequest(
      nextChild,
      "initialize",
      savedInitializeParams ?? {
        protocolVersion: 1,
        clientInfo: { name: CLIENT_NAME, version: "1.0.0" },
        clientCapabilities: {
          fs: { readTextFile: true, writeTextFile: true },
          terminal: false,
        },
      },
    );

    const sessParams = savedSessionParams ?? {
      cwd: process.cwd(),
      mcpServers: [],
    };
    let loaded = false;
    if (clientSessionId) {
      try {
        await sendInternalRequest(nextChild, "session/load", {
          sessionId: clientSessionId,
          cwd: sessParams.cwd,
          mcpServers: sessParams.mcpServers ?? [],
        });
        childSessionId = clientSessionId;
        loaded = true;
      } catch {
        loaded = false;
      }
    }
    if (!loaded) {
      const created = await sendInternalRequest(nextChild, "session/new", {
        cwd: sessParams.cwd,
        mcpServers: sessParams.mcpServers ?? [],
      });
      if (created && typeof created.sessionId === "string") {
        childSessionId = created.sessionId;
        if (!clientSessionId) {
          clientSessionId = created.sessionId;
        }
      }
    }

    if (savedModeId && childSessionId) {
      await sendInternalRequest(nextChild, "session/set_mode", {
        sessionId: childSessionId,
        modeId: savedModeId,
      }).catch(() => {});
    }
    if (childSessionId) {
      for (const [configId, value] of savedConfigOptions.entries()) {
        await sendInternalRequest(nextChild, "session/set_config_option", {
          sessionId: childSessionId,
          configId,
          value,
        }).catch(() => {});
      }
    }

    switchingAccount = false;
    const retryMsg = rewriteSessionIdInMessage(
      promptEntry.rawMessage,
      clientSessionId,
      childSessionId,
    );
    nextChild.stdin.write(`${JSON.stringify(retryMsg)}\n`);
    while (queuedStdinLines.length > 0) {
      const queued = queuedStdinLines.shift();
      forwardClientLineToChild(queued);
    }
  } catch {
    switchingAccount = false;
    activePrompts.delete(promptId);
    triedAccountsByPrompt.delete(promptId);
    process.stdout.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: promptId, error: quotaError })}\n`,
    );
  }
}

function spawnChild(accountId) {
  const proc = spawn(command, commandArgs, {
    stdio: ["pipe", "pipe", "inherit"],
    env: buildChildEnv(accountId),
  });

  proc.on("error", (error) => {
    if (proc !== child) return;
    console.error(`devin acp shim: failed to spawn ${command}: ${error.message}`);
    process.exit(1);
  });

  proc.on("exit", (code, signal) => {
    if (proc !== child || switchingAccount) return;
    process.exit(code ?? (signal ? 1 : 0));
  });

  createInterface({ input: proc.stdout }).on("line", (line) => {
    if (proc !== child) return;
    try {
      const message = JSON.parse(line);
      if (
        typeof message?.id === "string" &&
        internalRequests.has(message.id)
      ) {
        const waiter = internalRequests.get(message.id);
        internalRequests.delete(message.id);
        if (message.error) {
          waiter.reject(new Error(message.error.message || "ACP error"));
        } else {
          waiter.resolve(message.result);
        }
        return;
      }

      if (message?.method === "fs/write_text_file" && message.id !== undefined) {
        pendingWriteIds.add(message.id);
      }

      if (
        message?.id !== undefined &&
        pendingSessionNewIds.delete(message.id) &&
        typeof message?.result?.sessionId === "string"
      ) {
        clientSessionId = message.result.sessionId;
        childSessionId = message.result.sessionId;
      }

      if (message?.id !== undefined && activePrompts.has(message.id)) {
        if (message.error && isQuotaError(message.error)) {
          void performFailover(message.id, message.error);
          return;
        }
        activePrompts.delete(message.id);
        triedAccountsByPrompt.delete(message.id);
      }

      if (
        clientSessionId &&
        childSessionId &&
        clientSessionId !== childSessionId
      ) {
        const rewritten = rewriteSessionIdInMessage(
          message,
          childSessionId,
          clientSessionId,
        );
        if (rewritten !== message) {
          process.stdout.write(`${JSON.stringify(rewritten)}\n`);
          return;
        }
      }
    } catch {
      // Forward non-JSON output verbatim.
    }
    process.stdout.write(`${line}\n`);
  });

  return proc;
}

child = spawnChild(currentAccountId);

function forwardClientLineToChild(line) {
  let out = line;
  try {
    const message = JSON.parse(line);
    if (message?.method === "initialize" && message.params) {
      const nextParams = {
        ...message.params,
        clientInfo: { ...message.params.clientInfo, name: CLIENT_NAME },
      };
      savedInitializeParams = nextParams;
      out = JSON.stringify({
        ...message,
        params: nextParams,
      });
    } else if (message?.method === "session/new" && message.params) {
      savedSessionParams = {
        cwd: message.params.cwd,
        mcpServers: message.params.mcpServers,
      };
      if (message.id !== undefined) {
        pendingSessionNewIds.add(message.id);
      }
    } else if (message?.method === "session/load" && message.params) {
      savedSessionParams = {
        cwd: message.params.cwd,
        mcpServers: message.params.mcpServers,
      };
      if (typeof message.params.sessionId === "string") {
        clientSessionId = message.params.sessionId;
        childSessionId = message.params.sessionId;
      }
    } else if (message?.method === "session/set_mode" && message.params) {
      if (typeof message.params.modeId === "string") {
        savedModeId = message.params.modeId;
      }
      const rewritten = rewriteSessionIdInMessage(
        message,
        clientSessionId,
        childSessionId,
      );
      if (rewritten !== message) out = JSON.stringify(rewritten);
    } else if (
      message?.method === "session/set_config_option" &&
      message.params
    ) {
      if (typeof message.params.configId === "string") {
        savedConfigOptions.set(message.params.configId, message.params.value);
      }
      const rewritten = rewriteSessionIdInMessage(
        message,
        clientSessionId,
        childSessionId,
      );
      if (rewritten !== message) out = JSON.stringify(rewritten);
    } else if (message?.method === "session/prompt" && message.id !== undefined) {
      if (
        !clientSessionId &&
        typeof message.params?.sessionId === "string"
      ) {
        clientSessionId = message.params.sessionId;
        if (!childSessionId) childSessionId = message.params.sessionId;
      }
      activePrompts.set(message.id, { rawMessage: message });
      const rewritten = rewriteSessionIdInMessage(
        message,
        clientSessionId,
        childSessionId,
      );
      if (rewritten !== message) out = JSON.stringify(rewritten);
    } else if (message?.id !== undefined && pendingWriteIds.delete(message.id)) {
      if ("result" in message && message.result === null) {
        out = JSON.stringify({ ...message, result: {} });
      }
    } else if (
      clientSessionId &&
      childSessionId &&
      clientSessionId !== childSessionId
    ) {
      const rewritten = rewriteSessionIdInMessage(
        message,
        clientSessionId,
        childSessionId,
      );
      if (rewritten !== message) out = JSON.stringify(rewritten);
    }
  } catch {
    // Forward non-JSON input verbatim.
  }
  try {
    child.stdin.write(`${out}\n`);
  } catch {
    process.exit(1);
  }
}

createInterface({ input: process.stdin }).on("line", (line) => {
  if (switchingAccount) {
    queuedStdinLines.push(line);
    return;
  }
  forwardClientLineToChild(line);
});

process.stdin.on("end", () => {
  try {
    child.stdin.end();
  } catch {
    // Child already exited.
  }
});
