# BB Devin provider plugin

This plugin adds Devin as a BB provider by launching the local Devin CLI in
ACP mode (`devin acp`). BB's generic ACP bridge handles the session protocol,
streaming events, tools, and model discovery.

## Requirements

Install the Devin CLI on every host that should offer the provider, then
authenticate one or more Devin accounts:

```sh
bb devin login --link
```

Or open **Settings → Plugins → Devin** in BB to add, verify, pause, or sync
multiple Devin accounts across your connected BB hosts.

## Multi-account pooling

You can sign into two or more Devin subscriptions on the same BB host. Each
account is stored in its own isolated XDG directory under `~/.devin-pool/`
(`BB_DEVIN_POOL_DIR` overrides the path):

- When a **new BB thread** starts on Devin, the host bridge assigns the next
  active signed-in account in round-robin order (`Thread 1 → Account 1`,
  `Thread 2 → Account 2`, `Thread 3 → Account 1`, …).
- All turns, resumes (`thread/resume`), and forks (`thread/fork`) in an opened
  thread stay pinned to that thread's assigned account so session history is
  preserved.
- Existing `~/.local/share/devin/credentials.toml` CLI logins are automatically
  imported as the first account in the pool on first run.

### CLI commands

```sh
bb devin list                          # List pooled accounts and rotation order
bb devin login --link --label "Sub 2"  # Get a sign-in link (open in incognito for a 2nd account)
bb devin code <VERIFICATION_CODE>      # Complete the link sign-in
bb devin login --label "Sub 2"         # Open browser OAuth directly on the host
bb devin import-cli --label "Primary"  # Import current ~/.local/share/devin/credentials.toml
bb devin check [account-id]            # Re-verify account status via `devin auth status`
bb devin next <account-id>             # Make an account next in the round-robin queue
bb devin disable <account-id>          # Pause an account in rotation
bb devin enable <account-id>           # Resume an account in rotation
bb devin remove <account-id>           # Remove an account from the pool
bb devin sync                          # Copy signed-in accounts to all connected BB hosts
```

## Remote hosts

When the BB server and a host daemon run on different machines, the server's
launch spec points at the server's Node binary and plugin checkout, which do
not exist on the host. The host bridge rewrites such specs to the host's own
Node binary and a copy of `lib/acp-stdio-shim.mjs` that it writes to
`$TMPDIR/bb-plugin-devin/`. After editing the shim, run
`npm run generate:shim` so the embedded copy in
`lib/acp-stdio-shim-source.ts` stays in sync (a test enforces this).

## Install locally

From this directory:

```sh
bb plugin install .
bb plugin reload devin
```

Select **Devin** in a new BB thread. If the provider is unavailable, verify
that `devin` is on the BB host's `PATH` and run `devin auth status`.

## Development

```sh
npm install
npm run typecheck
npm test
bb plugin build
```
