import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createBridgeIo,
  type ProviderBridgeEntry,
} from "@get-bb/plugin-sdk/provider-bridge";
import { createDevinProviderBridge } from "../host";
import {
  accountConfigDir,
  accountDataDir,
  createDevinAccountPool,
  parseDevinAuthStatusOutput,
} from "../lib/account-pool";
import type { DevinAcpLaunchSpec } from "../lib/devin-acp-discovery";

const BASE_SPEC: DevinAcpLaunchSpec & { displayName: string } = {
  displayName: "Devin",
  command: "devin",
  args: ["acp"],
  env: {},
};

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function writeDefaultCliLogin(
  homeDir: string,
  apiKey: string,
  orgId = "org-default",
): void {
  const dataDir = path.join(homeDir, ".local", "share", "devin");
  const cfgDir = path.join(homeDir, ".config", "devin");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(cfgDir, { recursive: true });
  writeFileSync(
    path.join(dataDir, "credentials.toml"),
    `windsurf_api_key = "${apiKey}"\napi_server_url = "https://server.codeium.com"\n`,
  );
  writeFileSync(
    path.join(cfgDir, "config.json"),
    JSON.stringify({ version: 1, devin: { org_id: orgId } }),
  );
}

describe("parseDevinAuthStatusOutput", () => {
  it("extracts user and account metadata from devin auth status output", () => {
    const sample = `
Logged in (via Devin).

Credentials:
  File:              /Users/test/.local/share/devin/credentials.toml

User:
  Name:              Кирилл Вечкасов
  Email:             first@example.com
  User ID:           user-111

Account:
  Tier:              Devin Pro
  Plan:              Pro
  Team ID:           devin-team$account-111
`;
    expect(parseDevinAuthStatusOutput(sample)).toEqual({
      status: "signed_in",
      userName: "Кирилл Вечкасов",
      email: "first@example.com",
      userId: "user-111",
      plan: "Devin Pro",
      teamId: "devin-team$account-111",
    });
  });

  it("recognizes signed-out output", () => {
    expect(
      parseDevinAuthStatusOutput(
        "Not logged in.\nRun `devin auth login` to authenticate.",
      ),
    ).toMatchObject({
      status: "signed_out",
      email: null,
    });
  });
});

describe("createDevinAccountPool", () => {
  it("auto-seeds the existing CLI login on first load", () => {
    const homeDir = makeTempDir("devin-home-");
    const poolDir = makeTempDir("devin-pool-");
    writeDefaultCliLogin(homeDir, "key-one", "org-111");

    const pool = createDevinAccountPool({
      poolDir,
      homeDir,
      findDevinBinary: () => null,
    });
    const state = pool.loadState();
    expect(state.accounts).toHaveLength(1);
    expect(state.accounts[0]?.id).toBe("account-1");
    expect(state.accounts[0]?.orgId).toBe("org-111");
  });

  it("rotates accounts round-robin across new threads and keeps each open thread pinned to its account", async () => {
    const homeDir = makeTempDir("devin-home-");
    const poolDir = makeTempDir("devin-pool-");
    const pool = createDevinAccountPool({
      poolDir,
      homeDir,
      findDevinBinary: () => null,
    });

    await pool.importAccount({
      id: "sub-1",
      label: "Subscription 1",
      enabled: true,
      credentialsToml: 'windsurf_api_key = "key-sub-1"\n',
      configJson: JSON.stringify({ version: 1, devin: { org_id: "org-1" } }),
      email: "one@example.com",
      userName: "User One",
      userId: "u-1",
      plan: "Devin Pro",
      teamId: "t-1",
      orgId: "org-1",
    });
    await pool.importAccount({
      id: "sub-2",
      label: "Subscription 2",
      enabled: true,
      credentialsToml: 'windsurf_api_key = "key-sub-2"\n',
      configJson: JSON.stringify({ version: 1, devin: { org_id: "org-2" } }),
      email: "two@example.com",
      userName: "User Two",
      userId: "u-2",
      plan: "Devin Pro",
      teamId: "t-2",
      orgId: "org-2",
    });

    // Thread 1 -> sub-1
    const spec1 = pool.resolveLaunchSpec(BASE_SPEC, {
      method: "thread/start",
      threadId: "thr_1",
    });
    expect(spec1.env.XDG_DATA_HOME).toBe(accountDataDir(poolDir, "sub-1"));
    expect(spec1.env.XDG_CONFIG_HOME).toBe(accountConfigDir(poolDir, "sub-1"));

    // Thread 2 -> sub-2
    const spec2 = pool.resolveLaunchSpec(BASE_SPEC, {
      method: "thread/start",
      threadId: "thr_2",
    });
    expect(spec2.env.XDG_DATA_HOME).toBe(accountDataDir(poolDir, "sub-2"));

    // Thread 3 -> wraps around to sub-1
    const spec3 = pool.resolveLaunchSpec(BASE_SPEC, {
      method: "thread/start",
      threadId: "thr_3",
    });
    expect(spec3.env.XDG_DATA_HOME).toBe(accountDataDir(poolDir, "sub-1"));

    // Subsequent turns and resumes on Thread 1 and Thread 2 stay pinned to their assigned subscription
    const turn1 = pool.resolveLaunchSpec(BASE_SPEC, {
      method: "turn/start",
      threadId: "thr_1",
      providerThreadId: "devin-sess-1",
    });
    expect(turn1.env.XDG_DATA_HOME).toBe(accountDataDir(poolDir, "sub-1"));

    const resume2 = pool.resolveLaunchSpec(BASE_SPEC, {
      method: "thread/resume",
      threadId: "thr_2",
      providerThreadId: "devin-sess-2",
    });
    expect(resume2.env.XDG_DATA_HOME).toBe(accountDataDir(poolDir, "sub-2"));

    // Forking from devin-sess-2 stays on sub-2 where the parent session database lives
    const fork2 = pool.resolveLaunchSpec(BASE_SPEC, {
      method: "thread/fork",
      threadId: "thr_2_fork",
      sourceProviderThreadId: "devin-sess-2",
    });
    expect(fork2.env.XDG_DATA_HOME).toBe(accountDataDir(poolDir, "sub-2"));
  });

  it("supports pausing an account, making an account next, and removing an account", async () => {
    const homeDir = makeTempDir("devin-home-");
    const poolDir = makeTempDir("devin-pool-");
    const pool = createDevinAccountPool({
      poolDir,
      homeDir,
      findDevinBinary: () => null,
    });

    for (const id of ["acc-a", "acc-b", "acc-c"]) {
      await pool.importAccount({
        id,
        label: id.toUpperCase(),
        enabled: true,
        credentialsToml: `windsurf_api_key = "key-${id}"\n`,
        configJson: null,
        email: `${id}@example.com`,
        userName: null,
        userId: null,
        plan: "Devin Pro",
        teamId: null,
        orgId: null,
      });
    }

    // Make acc-c next in rotation
    await pool.updateAccount({ id: "acc-c", makeNext: true });
    const first = pool.resolveLaunchSpec(BASE_SPEC, {
      method: "thread/start",
      threadId: "thr_first",
    });
    expect(first.env.XDG_DATA_HOME).toBe(accountDataDir(poolDir, "acc-c"));

    // Pause acc-a; next after acc-c should skip acc-a and pick acc-b
    await pool.updateAccount({ id: "acc-a", enabled: false });
    const second = pool.resolveLaunchSpec(BASE_SPEC, {
      method: "thread/start",
      threadId: "thr_second",
    });
    expect(second.env.XDG_DATA_HOME).toBe(accountDataDir(poolDir, "acc-b"));

    // Export and remove acc-b
    const exported = pool.exportAccount("acc-b");
    expect(exported.id).toBe("acc-b");
    const afterRemove = await pool.removeAccount("acc-b");
    expect(afterRemove.accounts.map((a) => a.id)).toEqual(["acc-a", "acc-c"]);
  });

  it("rewrites thread/start launch specs through createDevinProviderBridge", async () => {
    const homeDir = makeTempDir("devin-home-");
    const poolDir = makeTempDir("devin-pool-");
    const pool = createDevinAccountPool({
      poolDir,
      homeDir,
      findDevinBinary: () => null,
    });
    await pool.importAccount({
      id: "first",
      label: "First",
      enabled: true,
      credentialsToml: 'windsurf_api_key = "key-1"\n',
      configJson: null,
      email: "first@example.com",
      userName: null,
      userId: null,
      plan: null,
      teamId: null,
      orgId: null,
    });
    await pool.importAccount({
      id: "second",
      label: "Second",
      enabled: true,
      credentialsToml: 'windsurf_api_key = "key-2"\n',
      configJson: null,
      email: "second@example.com",
      userName: null,
      userId: null,
      plan: null,
      teamId: null,
      orgId: null,
    });

    const forwarded: string[] = [];
    const inner: ProviderBridgeEntry = {
      experimental_apiVersion: 1,
      handleLine: (line) => forwarded.push(line),
    };
    const bridge = createDevinProviderBridge({
      inner,
      io: createBridgeIo({ write: () => {} }),
      discover: async () => null,
      pool,
    });

    const startLine = (id: number, threadId: string) =>
      JSON.stringify({
        jsonrpc: "2.0",
        id,
        method: "thread/start",
        params: {
          threadId,
          cwd: "/repo",
          options: {
            model: "acp-default",
            providerOptions: { acpLaunchSpec: BASE_SPEC },
          },
        },
      });

    bridge.handleLine(startLine(1, "thr_alpha"));
    bridge.handleLine(startLine(2, "thr_beta"));
    bridge.handleLine(startLine(3, "thr_gamma"));
    for (let i = 0; i < 20; i += 1) {
      await new Promise((r) => setImmediate(r));
    }

    expect(forwarded).toHaveLength(3);
    const envs = forwarded.map(
      (line) =>
        (
          JSON.parse(line) as {
            params: {
              options: {
                providerOptions: {
                  acpLaunchSpec: { env: Record<string, string> };
                };
              };
            };
          }
        ).params.options.providerOptions.acpLaunchSpec.env.XDG_DATA_HOME,
    );
    expect(envs).toEqual([
      accountDataDir(poolDir, "first"),
      accountDataDir(poolDir, "second"),
      accountDataDir(poolDir, "first"),
    ]);
  });
});
