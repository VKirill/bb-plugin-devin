import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type {
  BbPluginApi,
  PluginProviderDeclaration,
} from "@get-bb/plugin-sdk";
import {
  hostContract,
  rpcContract,
  type HostEntry,
  type HostStatus,
  type SyncRow,
} from "./contract";

export { rpcContract } from "./contract";

// BB's ACP bridge answers fs/write_text_file with `result: null`, which
// Devin's ACP client rejects with a -32700 parse error (the write still
// lands, but the tool call renders as failed). Route launches through the
// stdio shim, which rewrites those responses to `result: {}` and identifies
// the client as bb-plugin-devin so Devin exposes the full model catalog.
const acpShimPath = fileURLToPath(
  existsSync(new URL("./lib/acp-stdio-shim.mjs", import.meta.url))
    ? new URL("./lib/acp-stdio-shim.mjs", import.meta.url)
    : new URL("../lib/acp-stdio-shim.mjs", import.meta.url),
);

const acpBridgeOptions = {
  acpLaunchSpec: {
    displayName: "Devin",
    command: process.execPath,
    args: [acpShimPath, "devin", "acp"],
    env: {},
  },
  acpDialect: "generic",
};

export const devinProvider = {
  id: "devin",
  displayName: "Devin",
  icon: "./icons/devin.svg",
  experimental_visibility: "installed",
  maintenance: {
    health: true,
  },
  experimental_bridgeOptions: acpBridgeOptions,
  capabilities: {
    supportsServiceTier: true,
    supportsNativeUserQuestion: false,
    fork: "none",
    supportsManualCompaction: false,
    supportsThreadArchive: false,
    supportsThreadRename: false,
    permissionModes: ["accept-edits", "full"],
    reasoningLevels: ["none", "low", "medium", "high", "xhigh", "max"],
  },
  reasoningLevels: [
    { id: "none", label: "None" },
    { id: "low", label: "Low" },
    { id: "medium", label: "Medium" },
    { id: "high", label: "High" },
    { id: "xhigh", label: "Extra High" },
    { id: "max", label: "Max" },
  ],
  serviceTiers: [
    {
      id: "fast",
      label: "Fast",
      description:
        "SWE-2.1 Ultrafast at a paid per-token price; other Devin models stay on their free variant.",
    },
  ],
  composerActions: [],
  strings: {
    signInHint:
      "Add or sign in to a Devin account in Settings → Plugins → Devin (or run `bb devin login`).",
    expiredHint:
      "Re-authenticate your Devin account in Settings → Plugins → Devin (or run `bb devin login`), then reload the provider.",
    installUrl: "https://docs.devin.ai/cli/index",
    brandPrefix: "Devin ",
  },
  models: {
    scope: "host",
    fallback: [
      {
        id: "swe-2-high",
        displayName: "SWE-2",
        description: "Cognition's coding model.",
        supportedReasoningEfforts: [
          { reasoningEffort: "medium", description: "SWE-2 Medium" },
          { reasoningEffort: "high", description: "SWE-2 High" },
          { reasoningEffort: "max", description: "SWE-2 Max" },
        ],
        defaultReasoningEffort: "high",
        isDefault: true,
      },
      {
        id: "claude-opus-5-medium",
        displayName: "Claude Opus 5",
        description: "Anthropic's frontier model.",
        supportedReasoningEfforts: [
          { reasoningEffort: "low", description: "Claude Opus 5 Low" },
          { reasoningEffort: "medium", description: "Claude Opus 5 Medium" },
          { reasoningEffort: "high", description: "Claude Opus 5 High" },
          { reasoningEffort: "xhigh", description: "Claude Opus 5 XHigh" },
          { reasoningEffort: "max", description: "Claude Opus 5 Max" },
        ],
        defaultReasoningEffort: "medium",
        isDefault: false,
      },
      {
        id: "gpt-5-6-sol-medium",
        displayName: "GPT-5.6 Sol",
        description: "OpenAI's frontier model.",
        supportedReasoningEfforts: [
          { reasoningEffort: "none", description: "GPT-5.6 Sol No Thinking" },
          { reasoningEffort: "low", description: "GPT-5.6 Sol Low Thinking" },
          {
            reasoningEffort: "medium",
            description: "GPT-5.6 Sol Medium Thinking",
          },
          { reasoningEffort: "high", description: "GPT-5.6 Sol High Thinking" },
          {
            reasoningEffort: "xhigh",
            description: "GPT-5.6 Sol XHigh Thinking",
          },
          { reasoningEffort: "max", description: "GPT-5.6 Sol Max Thinking" },
        ],
        defaultReasoningEffort: "medium",
        isDefault: false,
      },
    ],
  },
} satisfies PluginProviderDeclaration;

function formatHostStatusText(entries: HostEntry[]): string {
  const lines: string[] = [];
  for (const h of entries) {
    lines.push(
      `Host: ${h.name} (${h.hostId}) — ${h.connected ? "connected" : "offline"}`,
    );
    if (h.error) {
      lines.push(`  Error: ${h.error}`);
      continue;
    }
    if (!h.status) {
      lines.push("  No status available.");
      continue;
    }
    const st = h.status;
    lines.push(
      `  Devin CLI: ${st.devinFound ? `${st.devinVersion ?? "found"} (${st.devinPath})` : "not found"}`,
    );
    lines.push(
      `  Pool directory: ${st.poolDir} · Threads assigned: ${st.totalAssignedThreads}`,
    );
    if (st.accounts.length === 0) {
      lines.push(
        "  Accounts: none (run `bb devin login` or `bb devin import-cli`)",
      );
    } else {
      lines.push(`  Accounts (${st.accounts.length}):`);
      for (const acc of st.accounts) {
        const flags = [
          acc.status,
          acc.enabled ? "enabled" : "paused",
          ...(acc.quotaExhaustedUntil
            ? [`QUOTA LIMIT until ${acc.quotaExhaustedUntil}`]
            : []),
          ...(acc.isNextInRotation ? ["NEXT"] : []),
        ].join(", ");
        const identity = [acc.email, acc.userName, acc.plan]
          .filter(Boolean)
          .join(" · ");
        lines.push(
          `    - ${acc.id} (${acc.label}) [${flags}]${identity ? ` — ${identity}` : ""} · threads: ${acc.assignedThreads}`,
        );
      }
    }
    if (st.pendingAuth) {
      lines.push(
        `  Pending sign-in (${st.pendingAuth.accountId}): ${st.pendingAuth.authUrl}`,
      );
      lines.push(`  Complete with: bb devin code <CODE> --host ${h.hostId}`);
    }
    for (const problem of st.problems) {
      lines.push(`  Problem: ${problem}`);
    }
  }
  return lines.join("\n");
}

function parseCliFlags(argv: string[]): {
  positionals: string[];
  flags: Record<string, string | boolean>;
} {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq > 0) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("--")) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positionals.push(arg);
    }
  }
  return { positionals, flags };
}

export default function plugin(bb: BbPluginApi) {
  bb.providers.register(devinProvider);
  const host = bb.hosts.experimental_client({ contract: hostContract });

  async function collectHosts(
    filterHostId?: string,
    override?: { hostId: string; status: HostStatus },
  ): Promise<HostEntry[]> {
    const listed = await bb.sdk.hosts.list();
    const rows = listed.filter((h) => !filterHostId || h.id === filterHostId);
    return Promise.all(
      rows.map(async (h): Promise<HostEntry> => {
        const connected = h.status === "connected";
        if (!connected) {
          return {
            hostId: h.id,
            name: h.name || h.id,
            connected,
            status: null,
            error: null,
          };
        }
        if (override && override.hostId === h.id) {
          return {
            hostId: h.id,
            name: h.name || h.id,
            connected,
            status: override.status,
            error: null,
          };
        }
        try {
          const status = await host.call("status", {}, { hostId: h.id });
          return {
            hostId: h.id,
            name: h.name || h.id,
            connected,
            status,
            error: null,
          };
        } catch (e) {
          return {
            hostId: h.id,
            name: h.name || h.id,
            connected,
            status: null,
            error: e instanceof Error ? e.message : String(e),
          };
        }
      }),
    );
  }

  async function syncAccountsFromHost(
    sourceHostId: string,
    sourceStatus: HostStatus,
    accountId?: string,
  ): Promise<SyncRow[]> {
    const listed = await bb.sdk.hosts.list();
    const targetHosts = listed.filter(
      (h) => h.status === "connected" && h.id !== sourceHostId,
    );
    if (targetHosts.length === 0) return [];

    const candidates = sourceStatus.accounts.filter(
      (a) =>
        a.status === "signed_in" && (!accountId || a.id === accountId),
    );
    const synced: SyncRow[] = [];
    for (const acc of candidates) {
      let exported;
      try {
        exported = await host.call(
          "exportAccount",
          { id: acc.id },
          { hostId: sourceHostId },
        );
      } catch (e) {
        for (const target of targetHosts) {
          synced.push({
            accountId: acc.id,
            hostId: target.id,
            ok: false,
            error: e instanceof Error ? e.message : String(e),
          });
        }
        continue;
      }
      for (const target of targetHosts) {
        try {
          const res = await host.call("importAccount", exported, {
            hostId: target.id,
          });
          synced.push({
            accountId: acc.id,
            hostId: target.id,
            ok: res.ok,
            error: res.error,
          });
        } catch (e) {
          synced.push({
            accountId: acc.id,
            hostId: target.id,
            ok: false,
            error: e instanceof Error ? e.message : String(e),
          });
        }
      }
    }
    return synced;
  }

  async function resolveDefaultHostId(explicitHostId?: string): Promise<string> {
    if (explicitHostId) return explicitHostId;
    const listed = await bb.sdk.hosts.list();
    const connected = listed.find((h) => h.status === "connected");
    if (!connected) {
      throw new Error("No connected BB host found.");
    }
    return connected.id;
  }

  bb.rpc.register(rpcContract, {
    async hosts({ hostId }) {
      return { hosts: await collectHosts(hostId) };
    },
    async checkAccounts({ hostId, id }) {
      const status = await host.call(
        "checkAccounts",
        { ...(id ? { id } : {}) },
        { hostId },
      );
      return { hosts: await collectHosts(undefined, { hostId, status }) };
    },
    async loginBrowser({ hostId, id, label }) {
      const status = await host.call(
        "loginBrowser",
        {
          ...(id ? { id } : {}),
          ...(label ? { label } : {}),
        },
        { hostId },
      );
      const synced = await syncAccountsFromHost(hostId, status, id);
      return {
        hosts: await collectHosts(undefined, { hostId, status }),
        synced,
      };
    },
    async startCodeLogin({ hostId, id, label }) {
      const status = await host.call(
        "startCodeLogin",
        {
          ...(id ? { id } : {}),
          ...(label ? { label } : {}),
        },
        { hostId },
      );
      return { hosts: await collectHosts(undefined, { hostId, status }) };
    },
    async completeCodeLogin({ hostId, sessionId, code }) {
      const status = await host.call(
        "completeCodeLogin",
        {
          ...(sessionId ? { sessionId } : {}),
          code,
        },
        { hostId },
      );
      const synced = await syncAccountsFromHost(hostId, status);
      return {
        hosts: await collectHosts(undefined, { hostId, status }),
        synced,
      };
    },
    async cancelCodeLogin({ hostId, sessionId }) {
      const status = await host.call(
        "cancelCodeLogin",
        { ...(sessionId ? { sessionId } : {}) },
        { hostId },
      );
      return { hosts: await collectHosts(undefined, { hostId, status }) };
    },
    async importCliAccount({ hostId, label }) {
      const status = await host.call(
        "importCliAccount",
        { ...(label ? { label } : {}) },
        { hostId },
      );
      const synced = await syncAccountsFromHost(hostId, status);
      return {
        hosts: await collectHosts(undefined, { hostId, status }),
        synced,
      };
    },
    async updateAccount({ hostId, id, enabled, label, makeNext, clearQuota }) {
      const status = await host.call(
        "updateAccount",
        {
          id,
          ...(typeof enabled === "boolean" ? { enabled } : {}),
          ...(label ? { label } : {}),
          ...(typeof makeNext === "boolean" ? { makeNext } : {}),
          ...(typeof clearQuota === "boolean" ? { clearQuota } : {}),
        },
        { hostId },
      );
      return { hosts: await collectHosts(undefined, { hostId, status }) };
    },
    async removeAccount({ hostId, id }) {
      const status = await host.call("removeAccount", { id }, { hostId });
      return { hosts: await collectHosts(undefined, { hostId, status }) };
    },
    async syncAccounts({ hostId, id }) {
      const status = await host.call("status", {}, { hostId });
      const synced = await syncAccountsFromHost(hostId, status, id);
      return {
        hosts: await collectHosts(),
        synced,
      };
    },
  });

  bb.cli.register({
    name: "devin",
    summary:
      "Manage the Devin account pool and per-thread round-robin rotation",
    commands: [
      {
        name: "list",
        summary: "List pooled Devin accounts and rotation state",
        usage: "bb devin list [--host <hostId>] [--json]",
      },
      {
        name: "login",
        summary:
          "Add or re-authenticate a Devin account in the pool (browser or --link code flow)",
        usage:
          "bb devin login [--label <label>] [--id <id>] [--link] [--host <hostId>]",
      },
      {
        name: "code",
        summary:
          "Finish a link sign-in started with `bb devin login --link`",
        usage: "bb devin code <verification-code> [--host <hostId>]",
      },
      {
        name: "import-cli",
        summary:
          "Import current ~/.local/share/devin/credentials.toml into the account pool",
        usage: "bb devin import-cli [--label <label>] [--host <hostId>]",
      },
      {
        name: "check",
        summary: "Verify authentication status for one or all pooled accounts",
        usage: "bb devin check [account-id] [--host <hostId>]",
      },
      {
        name: "enable",
        summary: "Enable an account in round-robin thread rotation",
        usage: "bb devin enable <account-id> [--host <hostId>]",
      },
      {
        name: "disable",
        summary: "Pause an account in round-robin thread rotation",
        usage: "bb devin disable <account-id> [--host <hostId>]",
      },
      {
        name: "next",
        summary: "Make an account next in the round-robin thread rotation",
        usage: "bb devin next <account-id> [--host <hostId>]",
      },
      {
        name: "remove",
        summary: "Remove an account from the pool",
        usage: "bb devin remove <account-id> [--host <hostId>]",
      },
      {
        name: "sync",
        summary: "Copy signed-in accounts from one host to all connected hosts",
        usage: "bb devin sync [account-id] [--host <hostId>]",
      },
    ],
    async run(argv) {
      const { positionals, flags } = parseCliFlags(argv);
      const sub = positionals[0] ?? "list";
      const asJson = flags["json"] === true;
      const explicitHost =
        typeof flags["host"] === "string" ? flags["host"] : undefined;

      try {
        if (sub === "list" || sub === "accounts" || sub === "status") {
          const entries = await collectHosts(explicitHost);
          return {
            exitCode: 0,
            stdout: asJson
              ? JSON.stringify({ hosts: entries }, null, 2)
              : formatHostStatusText(entries),
          };
        }

        const hostId = await resolveDefaultHostId(explicitHost);

        if (sub === "check") {
          const id =
            positionals[1] ??
            (typeof flags["id"] === "string" ? flags["id"] : undefined);
          const status = await host.call(
            "checkAccounts",
            { ...(id ? { id } : {}) },
            { hostId },
          );
          const entries = await collectHosts(explicitHost, { hostId, status });
          return {
            exitCode: 0,
            stdout: asJson
              ? JSON.stringify({ hosts: entries }, null, 2)
              : formatHostStatusText(entries),
          };
        }

        if (sub === "login" || sub === "add") {
          const id =
            typeof flags["id"] === "string" ? flags["id"] : undefined;
          const label =
            typeof flags["label"] === "string"
              ? flags["label"]
              : positionals[1];
          const useLink =
            flags["link"] === true || flags["manual"] === true;
          if (useLink) {
            const status = await host.call(
              "startCodeLogin",
              {
                ...(id ? { id } : {}),
                ...(label ? { label } : {}),
              },
              { hostId },
            );
            const entries = await collectHosts(explicitHost, {
              hostId,
              status,
            });
            return {
              exitCode: status.pendingAuth ? 0 : 1,
              stdout: asJson
                ? JSON.stringify({ hosts: entries }, null, 2)
                : formatHostStatusText(entries),
            };
          }
          const status = await host.call(
            "loginBrowser",
            {
              ...(id ? { id } : {}),
              ...(label ? { label } : {}),
            },
            { hostId },
          );
          const synced = await syncAccountsFromHost(hostId, status, id);
          const entries = await collectHosts(explicitHost, { hostId, status });
          return {
            exitCode: 0,
            stdout: asJson
              ? JSON.stringify({ hosts: entries, synced }, null, 2)
              : formatHostStatusText(entries),
          };
        }

        if (sub === "code") {
          const code =
            positionals[1] ??
            (typeof flags["code"] === "string" ? flags["code"] : "");
          if (!code) {
            return {
              exitCode: 1,
              stderr: "Usage: bb devin code <verification-code> [--host <hostId>]",
            };
          }
          const sessionId =
            typeof flags["session"] === "string"
              ? flags["session"]
              : undefined;
          const status = await host.call(
            "completeCodeLogin",
            {
              ...(sessionId ? { sessionId } : {}),
              code,
            },
            { hostId },
          );
          const synced = await syncAccountsFromHost(hostId, status);
          const entries = await collectHosts(explicitHost, { hostId, status });
          return {
            exitCode: 0,
            stdout: asJson
              ? JSON.stringify({ hosts: entries, synced }, null, 2)
              : formatHostStatusText(entries),
          };
        }

        if (sub === "cancel-login") {
          const status = await host.call("cancelCodeLogin", {}, { hostId });
          const entries = await collectHosts(explicitHost, { hostId, status });
          return {
            exitCode: 0,
            stdout: asJson
              ? JSON.stringify({ hosts: entries }, null, 2)
              : formatHostStatusText(entries),
          };
        }

        if (sub === "import-cli") {
          const label =
            typeof flags["label"] === "string"
              ? flags["label"]
              : positionals[1];
          const status = await host.call(
            "importCliAccount",
            { ...(label ? { label } : {}) },
            { hostId },
          );
          const synced = await syncAccountsFromHost(hostId, status);
          const entries = await collectHosts(explicitHost, { hostId, status });
          return {
            exitCode: 0,
            stdout: asJson
              ? JSON.stringify({ hosts: entries, synced }, null, 2)
              : formatHostStatusText(entries),
          };
        }

        if (
          sub === "enable" ||
          sub === "disable" ||
          sub === "next" ||
          sub === "clear-limit"
        ) {
          const id = positionals[1];
          if (!id) {
            return {
              exitCode: 1,
              stderr: `Usage: bb devin ${sub} <account-id> [--host <hostId>]`,
            };
          }
          const status = await host.call(
            "updateAccount",
            {
              id,
              ...(sub === "enable" ? { enabled: true, clearQuota: true } : {}),
              ...(sub === "disable" ? { enabled: false } : {}),
              ...(sub === "next" ? { makeNext: true, clearQuota: true } : {}),
              ...(sub === "clear-limit" ? { clearQuota: true } : {}),
            },
            { hostId },
          );
          const entries = await collectHosts(explicitHost, { hostId, status });
          return {
            exitCode: 0,
            stdout: asJson
              ? JSON.stringify({ hosts: entries }, null, 2)
              : formatHostStatusText(entries),
          };
        }

        if (sub === "remove" || sub === "rm") {
          const id = positionals[1];
          if (!id) {
            return {
              exitCode: 1,
              stderr: "Usage: bb devin remove <account-id> [--host <hostId>]",
            };
          }
          const status = await host.call("removeAccount", { id }, { hostId });
          const entries = await collectHosts(explicitHost, { hostId, status });
          return {
            exitCode: 0,
            stdout: asJson
              ? JSON.stringify({ hosts: entries }, null, 2)
              : formatHostStatusText(entries),
          };
        }

        if (sub === "sync") {
          const id = positionals[1];
          const status = await host.call("status", {}, { hostId });
          const synced = await syncAccountsFromHost(hostId, status, id);
          const entries = await collectHosts();
          return {
            exitCode: 0,
            stdout: asJson
              ? JSON.stringify({ hosts: entries, synced }, null, 2)
              : formatHostStatusText(entries),
          };
        }

        return {
          exitCode: 1,
          stderr: `Unknown subcommand "${sub}". Use: list, login, code, import-cli, check, enable, disable, next, remove, sync`,
        };
      } catch (e) {
        return {
          exitCode: 1,
          stderr: e instanceof Error ? e.message : String(e),
        };
      }
    },
  });
}
