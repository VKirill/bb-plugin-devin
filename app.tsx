import { useCallback, useEffect, useState } from "react";
import { definePluginApp, useRpc } from "@get-bb/plugin-sdk/app";
import type { DevinAccountView, HostEntry } from "./contract";
import type { rpcContract } from "./server";

function formatTimestamp(iso: string | null): string {
  if (!iso) return "ещё не использовался";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "ещё не использовался";
  return new Date(ms).toLocaleString();
}

function AccountRowCard({
  account,
  busy,
  onMakeNext,
  onToggleEnabled,
  onClearQuota,
  onCheck,
  onReloginLink,
  onReloginBrowser,
  onRemove,
}: {
  account: DevinAccountView;
  busy: boolean;
  onMakeNext: (id: string) => void;
  onToggleEnabled: (id: string, enabled: boolean) => void;
  onClearQuota: (id: string) => void;
  onCheck: (id: string) => void;
  onReloginLink: (id: string) => void;
  onReloginBrowser: (id: string) => void;
  onRemove: (id: string) => void;
}) {
  const isSignedIn = account.status === "signed_in";
  const hasQuotaCooldown = Boolean(
    account.quotaExhaustedUntil &&
      Date.parse(account.quotaExhaustedUntil) > Date.now(),
  );
  const identityParts = [
    account.email,
    account.userName,
    account.plan ? `Тариф: ${account.plan}` : null,
  ].filter(Boolean);

  return (
    <div className="rounded-md border p-3 flex flex-col gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-medium text-sm">{account.label}</span>
          <span className="text-xs text-muted-foreground">({account.id})</span>
          <span
            className={`rounded px-2 py-0.5 text-xs font-medium ${
              isSignedIn
                ? "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400"
                : "bg-amber-500/15 text-amber-600 dark:text-amber-400"
            }`}
          >
            {isSignedIn ? "Авторизован" : "Не авторизован"}
          </span>
          {!account.enabled ? (
            <span className="rounded bg-muted px-2 py-0.5 text-xs text-muted-foreground">
              На паузе
            </span>
          ) : null}
          {hasQuotaCooldown ? (
            <span className="rounded bg-destructive/15 px-2 py-0.5 text-xs font-medium text-destructive">
              Лимит до {formatTimestamp(account.quotaExhaustedUntil)}
            </span>
          ) : null}
          {account.isNextInRotation ? (
            <span className="rounded bg-blue-500/15 px-2 py-0.5 text-xs font-medium text-blue-600 dark:text-blue-400">
              Следующий чат
            </span>
          ) : null}
        </div>
        <div className="text-xs text-muted-foreground">
          Чатов: <span className="font-medium text-foreground">{account.assignedThreads}</span> ·{" "}
          {formatTimestamp(account.lastUsedAt)}
        </div>
      </div>

      {identityParts.length > 0 ? (
        <div className="text-xs text-muted-foreground">
          {identityParts.join(" · ")}
        </div>
      ) : null}

      {hasQuotaCooldown && account.quotaError ? (
        <div className="text-xs text-destructive">
          Временно исключён из очереди из-за лимита: {account.quotaError}
        </div>
      ) : null}

      <div className="flex flex-wrap gap-1.5 pt-1">
        {hasQuotaCooldown ? (
          <button
            type="button"
            className="rounded border px-2 py-1 text-xs hover:bg-muted"
            disabled={busy}
            onClick={() => onClearQuota(account.id)}
          >
            Сбросить лимит
          </button>
        ) : null}
        {!account.isNextInRotation && account.enabled && isSignedIn ? (
          <button
            type="button"
            className="rounded border px-2 py-1 text-xs hover:bg-muted"
            disabled={busy}
            onClick={() => onMakeNext(account.id)}
          >
            Сделать следующим
          </button>
        ) : null}
        <button
          type="button"
          className="rounded border px-2 py-1 text-xs hover:bg-muted"
          disabled={busy}
          onClick={() => onToggleEnabled(account.id, !account.enabled)}
        >
          {account.enabled ? "Поставить на паузу" : "Включить в ротацию"}
        </button>
        <button
          type="button"
          className="rounded border px-2 py-1 text-xs hover:bg-muted"
          disabled={busy}
          onClick={() => onCheck(account.id)}
        >
          Проверить
        </button>
        <button
          type="button"
          className="rounded border px-2 py-1 text-xs hover:bg-muted"
          disabled={busy}
          onClick={() => onReloginLink(account.id)}
        >
          Перевойти по ссылке
        </button>
        <button
          type="button"
          className="rounded border px-2 py-1 text-xs hover:bg-muted"
          disabled={busy}
          onClick={() => onReloginBrowser(account.id)}
        >
          Перевойти в браузере
        </button>
        <button
          type="button"
          className="rounded border border-destructive/40 px-2 py-1 text-xs text-destructive hover:bg-destructive/10"
          disabled={busy}
          onClick={() => onRemove(account.id)}
        >
          Удалить
        </button>
      </div>
    </div>
  );
}

function HostPoolCard({
  host,
  totalConnectedHosts,
  busy,
  onCheckAll,
  onCheckOne,
  onLoginBrowser,
  onStartCodeLogin,
  onCompleteCodeLogin,
  onCancelCodeLogin,
  onImportCli,
  onUpdateAccount,
  onRemoveAccount,
  onSyncAccounts,
}: {
  host: HostEntry;
  totalConnectedHosts: number;
  busy: boolean;
  onCheckAll: (hostId: string) => void;
  onCheckOne: (hostId: string, id: string) => void;
  onLoginBrowser: (hostId: string, opts: { id?: string; label?: string }) => void;
  onStartCodeLogin: (hostId: string, opts: { id?: string; label?: string }) => void;
  onCompleteCodeLogin: (hostId: string, sessionId: string, code: string) => void;
  onCancelCodeLogin: (hostId: string, sessionId: string) => void;
  onImportCli: (hostId: string, label?: string) => void;
  onUpdateAccount: (
    hostId: string,
    opts: {
      id: string;
      enabled?: boolean;
      makeNext?: boolean;
      clearQuota?: boolean;
    },
  ) => void;
  onRemoveAccount: (hostId: string, id: string) => void;
  onSyncAccounts: (hostId: string) => void;
}) {
  const [newLabel, setNewLabel] = useState("");
  const [authCode, setAuthCode] = useState("");
  const [copiedUrl, setCopiedUrl] = useState(false);

  const st = host.status;
  if (!st) {
    return (
      <div className="rounded-md border p-3 text-sm">
        <div className="font-medium">{host.name}</div>
        <div className="text-muted-foreground">
          {host.error
            ? `Ошибка связи с хостом: ${host.error}`
            : host.connected
              ? "Нет ответа от хоста"
              : "Машина не в сети"}
        </div>
      </div>
    );
  }

  const pending = st.pendingAuth;
  const activeCount = st.accounts.filter(
    (a) => a.enabled && a.status === "signed_in",
  ).length;

  const copyAuthUrl = () => {
    if (!pending?.authUrl) return;
    void globalThis.navigator?.clipboard?.writeText(pending.authUrl);
    setCopiedUrl(true);
    setTimeout(() => setCopiedUrl(false), 2000);
  };

  return (
    <div className="rounded-md border p-4 flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <div className="text-sm font-medium">
            {host.name}{" "}
            <span className="text-xs font-normal text-muted-foreground">
              ({st.devinFound ? st.devinVersion ?? "Devin CLI установлен" : "Devin CLI не найден"})
            </span>
          </div>
          <div className="text-xs text-muted-foreground">
            Активных аккаунтов в ротации: <span className="font-medium text-foreground">{activeCount}</span> из{" "}
            {st.accounts.length} · Привязано чатов: {st.totalAssignedThreads}
          </div>
        </div>
        <div className="flex flex-wrap gap-1.5">
          <button
            type="button"
            className="rounded border px-2.5 py-1 text-xs hover:bg-muted"
            disabled={busy}
            onClick={() => onCheckAll(host.hostId)}
          >
            Проверить все
          </button>
          {totalConnectedHosts > 1 ? (
            <button
              type="button"
              className="rounded border px-2.5 py-1 text-xs hover:bg-muted"
              disabled={busy}
              onClick={() => onSyncAccounts(host.hostId)}
            >
              Скопировать на все машины
            </button>
          ) : null}
        </div>
      </div>

      {st.problems.map((p) => (
        <div
          key={p}
          className="rounded border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
        >
          {p}
        </div>
      ))}

      {pending ? (
        <div className="rounded-md border border-blue-500/40 bg-blue-500/5 p-3 flex flex-col gap-2">
          <div className="text-xs font-medium">
            Вход в аккаунт «{pending.label}» ({pending.accountId})
          </div>
          <div className="text-xs text-muted-foreground">
            1. Откройте ссылку ниже (для второго аккаунта удобно открыть её в окне инкогнито или другом профиле браузера), войдите в Devin и скопируйте проверочный код:
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <a
              href={pending.authUrl}
              target="_blank"
              rel="noreferrer"
              className="rounded border bg-background px-2.5 py-1 text-xs font-medium underline"
            >
              Открыть страницу входа Devin
            </a>
            <button
              type="button"
              className="rounded border bg-background px-2.5 py-1 text-xs hover:bg-muted"
              onClick={copyAuthUrl}
            >
              {copiedUrl ? "Ссылка скопирована" : "Скопировать ссылку"}
            </button>
          </div>
          <div className="text-xs text-muted-foreground pt-1">
            2. Вставьте полученный после входа код:
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <input
              type="text"
              value={authCode}
              onChange={(e) => setAuthCode(e.target.value)}
              placeholder="Вставьте код авторизации из браузера"
              className="flex-1 min-w-[220px] rounded border bg-background px-2.5 py-1 text-xs"
            />
            <button
              type="button"
              className="rounded border bg-primary text-primary-foreground px-3 py-1 text-xs font-medium disabled:opacity-50"
              disabled={busy || !authCode.trim()}
              onClick={() => {
                const code = authCode.trim();
                setAuthCode("");
                onCompleteCodeLogin(host.hostId, pending.sessionId, code);
              }}
            >
              Подтвердить код
            </button>
            <button
              type="button"
              className="rounded border px-2.5 py-1 text-xs hover:bg-muted"
              disabled={busy}
              onClick={() => {
                setAuthCode("");
                onCancelCodeLogin(host.hostId, pending.sessionId);
              }}
            >
              Отмена
            </button>
          </div>
        </div>
      ) : null}

      <div className="flex flex-col gap-2">
        {st.accounts.length === 0 ? (
          <div className="rounded border border-dashed p-3 text-xs text-muted-foreground">
            В пуле пока нет аккаунтов. Добавьте аккаунт по ссылке или через браузер ниже.
          </div>
        ) : (
          st.accounts.map((acc) => (
            <AccountRowCard
              key={acc.id}
              account={acc}
              busy={busy}
              onMakeNext={(id) =>
                onUpdateAccount(host.hostId, { id, makeNext: true })
              }
              onToggleEnabled={(id, enabled) =>
                onUpdateAccount(host.hostId, { id, enabled })
              }
              onClearQuota={(id) =>
                onUpdateAccount(host.hostId, { id, clearQuota: true })
              }
              onCheck={(id) => onCheckOne(host.hostId, id)}
              onReloginLink={(id) => onStartCodeLogin(host.hostId, { id })}
              onReloginBrowser={(id) => onLoginBrowser(host.hostId, { id })}
              onRemove={(id) => onRemoveAccount(host.hostId, id)}
            />
          ))
        )}
      </div>

      <div className="rounded-md border bg-muted/20 p-3 flex flex-col gap-2">
        <div className="text-xs font-medium">Добавить аккаунт в пул</div>
        <div className="flex flex-wrap items-center gap-2">
          <input
            type="text"
            value={newLabel}
            onChange={(e) => setNewLabel(e.target.value)}
            placeholder="Название (необязательно, например: Рабочий Pro)"
            className="flex-1 min-w-[220px] rounded border bg-background px-2.5 py-1 text-xs"
          />
          <button
            type="button"
            className="rounded border bg-background px-2.5 py-1 text-xs font-medium hover:bg-muted"
            disabled={busy || !st.devinFound}
            onClick={() => {
              const label = newLabel.trim() || undefined;
              setNewLabel("");
              onStartCodeLogin(host.hostId, { label });
            }}
          >
            + Войти по ссылке и коду (рекомендуется для 2+ аккаунтов)
          </button>
          <button
            type="button"
            className="rounded border bg-background px-2.5 py-1 text-xs hover:bg-muted"
            disabled={busy || !st.devinFound}
            onClick={() => {
              const label = newLabel.trim() || undefined;
              setNewLabel("");
              onLoginBrowser(host.hostId, { label });
            }}
          >
            + Войти через браузер
          </button>
          <button
            type="button"
            className="rounded border bg-background px-2.5 py-1 text-xs hover:bg-muted"
            disabled={busy}
            onClick={() => {
              const label = newLabel.trim() || undefined;
              setNewLabel("");
              onImportCli(host.hostId, label);
            }}
          >
            Импортировать вход из CLI
          </button>
        </div>
      </div>
    </div>
  );
}

function DevinAccountPoolSettings() {
  const rpc = useRpc<typeof rpcContract>();
  const [hosts, setHosts] = useState<HostEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const runAction = useCallback(
    (action: () => Promise<{ hosts: HostEntry[]; noticeText?: string }>) => {
      setBusy(true);
      setError(null);
      action().then(
        ({ hosts: nextHosts, noticeText }) => {
          setHosts(nextHosts);
          if (noticeText) setNotice(noticeText);
          setBusy(false);
        },
        (e) => {
          setError(e instanceof Error ? e.message : String(e));
          setBusy(false);
        },
      );
    },
    [],
  );

  const loadAll = useCallback(() => {
    runAction(async () => {
      const res = await rpc.call("hosts", {});
      return { hosts: res.hosts };
    });
  }, [rpc, runAction]);

  useEffect(() => {
    loadAll();
  }, [loadAll]);

  const connectedHosts = hosts?.filter((h) => h.connected) ?? [];

  return (
    <div className="flex flex-col gap-3">
      <div className="text-xs text-muted-foreground">
        Каждый новый чат с Devin автоматически берёт следующий активный аккаунт по кругу, а вся переписка внутри открытого чата продолжает идти через свой аккаунт. Также доступно управление в терминале через <code>bb devin list</code> и <code>bb devin login --link</code>.
      </div>
      {error ? (
        <div className="rounded border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          {error}
        </div>
      ) : null}
      {notice ? (
        <div className="rounded border border-emerald-500/40 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-700 dark:text-emerald-300">
          {notice}
        </div>
      ) : null}
      {hosts === null ? (
        <div className="text-sm text-muted-foreground">
          Загрузка пула аккаунтов Devin...
        </div>
      ) : null}
      {hosts?.map((h) => (
        <HostPoolCard
          key={h.hostId}
          host={h}
          totalConnectedHosts={connectedHosts.length}
          busy={busy}
          onCheckAll={(hostId) =>
            runAction(async () => {
              const res = await rpc.call("checkAccounts", { hostId });
              return { hosts: res.hosts, noticeText: "Статус аккаунтов обновлён." };
            })
          }
          onCheckOne={(hostId, id) =>
            runAction(async () => {
              const res = await rpc.call("checkAccounts", { hostId, id });
              return { hosts: res.hosts };
            })
          }
          onLoginBrowser={(hostId, opts) =>
            runAction(async () => {
              const res = await rpc.call("loginBrowser", { hostId, ...opts });
              return { hosts: res.hosts, noticeText: "Вход через браузер завершён." };
            })
          }
          onStartCodeLogin={(hostId, opts) =>
            runAction(async () => {
              const res = await rpc.call("startCodeLogin", { hostId, ...opts });
              return { hosts: res.hosts };
            })
          }
          onCompleteCodeLogin={(hostId, sessionId, code) =>
            runAction(async () => {
              const res = await rpc.call("completeCodeLogin", {
                hostId,
                sessionId,
                code,
              });
              return { hosts: res.hosts, noticeText: "Аккаунт авторизован и добавлен в пул." };
            })
          }
          onCancelCodeLogin={(hostId, sessionId) =>
            runAction(async () => {
              const res = await rpc.call("cancelCodeLogin", {
                hostId,
                sessionId,
              });
              return { hosts: res.hosts };
            })
          }
          onImportCli={(hostId, label) =>
            runAction(async () => {
              const res = await rpc.call("importCliAccount", {
                hostId,
                ...(label ? { label } : {}),
              });
              return {
                hosts: res.hosts,
                noticeText: "Текущий вход из CLI импортирован в пул.",
              };
            })
          }
          onUpdateAccount={(hostId, opts) =>
            runAction(async () => {
              const res = await rpc.call("updateAccount", { hostId, ...opts });
              return { hosts: res.hosts };
            })
          }
          onRemoveAccount={(hostId, id) =>
            runAction(async () => {
              const res = await rpc.call("removeAccount", { hostId, id });
              return { hosts: res.hosts, noticeText: `Аккаунт ${id} удалён из пула.` };
            })
          }
          onSyncAccounts={(hostId) =>
            runAction(async () => {
              const res = await rpc.call("syncAccounts", { hostId });
              const okCount = res.synced.filter((s) => s.ok).length;
              return {
                hosts: res.hosts,
                noticeText: `Синхронизировано копий аккаунтов: ${okCount}.`,
              };
            })
          }
        />
      ))}
      <div>
        <button
          type="button"
          className="rounded border px-2.5 py-1 text-xs hover:bg-muted"
          disabled={busy}
          onClick={loadAll}
        >
          Обновить список
        </button>
      </div>
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.settingsSection({
    id: "devin-account-pool",
    title: "Пул аккаунтов Devin",
    description:
      "Несколько аккаунтов Devin с поочерёдной привязкой каждого нового чата к следующей подписке по кругу.",
    component: DevinAccountPoolSettings,
  });
});
