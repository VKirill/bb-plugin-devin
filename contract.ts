import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const devinAccountSchema = z.object({
  id: z.string(),
  label: z.string(),
  enabled: z.boolean(),
  status: z.enum(["signed_in", "signed_out", "unknown"]),
  email: z.string().nullable(),
  userName: z.string().nullable(),
  userId: z.string().nullable(),
  plan: z.string().nullable(),
  teamId: z.string().nullable(),
  orgId: z.string().nullable(),
  lastUsedAt: z.string().nullable(),
  lastCheckedAt: z.string().nullable(),
  quotaExhaustedUntil: z.string().nullable(),
  quotaError: z.string().nullable(),
  assignedThreads: z.number().int().nonnegative(),
  isNextInRotation: z.boolean(),
});
export type DevinAccountView = z.infer<typeof devinAccountSchema>;

export const pendingAuthSchema = z.object({
  sessionId: z.string(),
  accountId: z.string(),
  label: z.string(),
  authUrl: z.string(),
  startedAt: z.string(),
});
export type PendingAuthView = z.infer<typeof pendingAuthSchema>;

export const hostStatusSchema = z.object({
  platform: z.string(),
  devinFound: z.boolean(),
  devinPath: z.string().nullable(),
  devinVersion: z.string().nullable(),
  poolDir: z.string(),
  cursor: z.number().int().nonnegative(),
  totalAssignedThreads: z.number().int().nonnegative(),
  accounts: z.array(devinAccountSchema),
  pendingAuth: pendingAuthSchema.nullable(),
  problems: z.array(z.string()),
});
export type HostStatus = z.infer<typeof hostStatusSchema>;

export const exportedAccountSchema = z.object({
  id: z.string(),
  label: z.string(),
  enabled: z.boolean(),
  credentialsToml: z.string(),
  configJson: z.string().nullable(),
  email: z.string().nullable(),
  userName: z.string().nullable(),
  userId: z.string().nullable(),
  plan: z.string().nullable(),
  teamId: z.string().nullable(),
  orgId: z.string().nullable(),
});
export type ExportedAccountPayload = z.infer<typeof exportedAccountSchema>;

export const importAccountResultSchema = z.object({
  ok: z.boolean(),
  id: z.string(),
  error: z.string().nullable(),
});

export const hostContract = defineRpcContract({
  status: {
    input: z.object({}).strict(),
    output: hostStatusSchema,
    experimental_retryable: true,
  },
  checkAccounts: {
    input: z.object({ id: z.string().optional() }).strict(),
    output: hostStatusSchema,
  },
  loginBrowser: {
    input: z
      .object({
        id: z.string().optional(),
        label: z.string().optional(),
      })
      .strict(),
    output: hostStatusSchema,
  },
  startCodeLogin: {
    input: z
      .object({
        id: z.string().optional(),
        label: z.string().optional(),
      })
      .strict(),
    output: hostStatusSchema,
  },
  completeCodeLogin: {
    input: z
      .object({
        sessionId: z.string().optional(),
        code: z.string().min(1),
      })
      .strict(),
    output: hostStatusSchema,
  },
  cancelCodeLogin: {
    input: z
      .object({
        sessionId: z.string().optional(),
      })
      .strict(),
    output: hostStatusSchema,
  },
  importCliAccount: {
    input: z
      .object({
        label: z.string().optional(),
      })
      .strict(),
    output: hostStatusSchema,
  },
  updateAccount: {
    input: z
      .object({
        id: z.string(),
        enabled: z.boolean().optional(),
        label: z.string().optional(),
        makeNext: z.boolean().optional(),
        clearQuota: z.boolean().optional(),
      })
      .strict(),
    output: hostStatusSchema,
  },
  removeAccount: {
    input: z.object({ id: z.string() }).strict(),
    output: hostStatusSchema,
  },
  exportAccount: {
    input: z.object({ id: z.string() }).strict(),
    output: exportedAccountSchema,
  },
  importAccount: {
    input: exportedAccountSchema,
    output: importAccountResultSchema,
  },
});

export const hostEntrySchema = z.object({
  hostId: z.string(),
  name: z.string(),
  connected: z.boolean(),
  status: hostStatusSchema.nullable(),
  error: z.string().nullable(),
});
export type HostEntry = z.infer<typeof hostEntrySchema>;

export const syncRowSchema = z.object({
  accountId: z.string(),
  hostId: z.string(),
  ok: z.boolean(),
  error: z.string().nullable(),
});
export type SyncRow = z.infer<typeof syncRowSchema>;

export const rpcContract = defineRpcContract({
  hosts: {
    input: z.object({ hostId: z.string().optional() }).strict(),
    output: z.object({ hosts: z.array(hostEntrySchema) }),
  },
  checkAccounts: {
    input: z
      .object({
        hostId: z.string(),
        id: z.string().optional(),
      })
      .strict(),
    output: z.object({ hosts: z.array(hostEntrySchema) }),
  },
  loginBrowser: {
    input: z
      .object({
        hostId: z.string(),
        id: z.string().optional(),
        label: z.string().optional(),
      })
      .strict(),
    output: z.object({
      hosts: z.array(hostEntrySchema),
      synced: z.array(syncRowSchema),
    }),
  },
  startCodeLogin: {
    input: z
      .object({
        hostId: z.string(),
        id: z.string().optional(),
        label: z.string().optional(),
      })
      .strict(),
    output: z.object({ hosts: z.array(hostEntrySchema) }),
  },
  completeCodeLogin: {
    input: z
      .object({
        hostId: z.string(),
        sessionId: z.string().optional(),
        code: z.string().min(1),
      })
      .strict(),
    output: z.object({
      hosts: z.array(hostEntrySchema),
      synced: z.array(syncRowSchema),
    }),
  },
  cancelCodeLogin: {
    input: z
      .object({
        hostId: z.string(),
        sessionId: z.string().optional(),
      })
      .strict(),
    output: z.object({ hosts: z.array(hostEntrySchema) }),
  },
  importCliAccount: {
    input: z
      .object({
        hostId: z.string(),
        label: z.string().optional(),
      })
      .strict(),
    output: z.object({
      hosts: z.array(hostEntrySchema),
      synced: z.array(syncRowSchema),
    }),
  },
  updateAccount: {
    input: z
      .object({
        hostId: z.string(),
        id: z.string(),
        enabled: z.boolean().optional(),
        label: z.string().optional(),
        makeNext: z.boolean().optional(),
        clearQuota: z.boolean().optional(),
      })
      .strict(),
    output: z.object({ hosts: z.array(hostEntrySchema) }),
  },
  removeAccount: {
    input: z
      .object({
        hostId: z.string(),
        id: z.string(),
      })
      .strict(),
    output: z.object({ hosts: z.array(hostEntrySchema) }),
  },
  syncAccounts: {
    input: z
      .object({
        hostId: z.string(),
        id: z.string().optional(),
      })
      .strict(),
    output: z.object({
      hosts: z.array(hostEntrySchema),
      synced: z.array(syncRowSchema),
    }),
  },
});
