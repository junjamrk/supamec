import { z } from 'zod';
import type {
  CustomResponsesProviderConfig,
  ProvidersStoreData,
} from './types.js';

export const ProviderCommandAuthSchema = z.object({
  command: z.string().min(1),
  args: z.array(z.string()).default([]),
  timeoutMs: z.number().int().positive().max(30_000).optional(),
  refreshIntervalMs: z.number().int().min(0).max(3_600_000).optional(),
});

export const CustomModelEntrySchema = z.object({
  id: z.string().min(1),
  displayName: z.string().min(1).optional(),
  contextWindow: z.number().int().positive().optional(),
  supportedEfforts: z.array(z.string().min(1)).optional(),
});

export const CustomResponsesProviderSchema = z.object({
  id: z
    .string()
    .min(2)
    .max(48)
    .regex(/^[a-z0-9][a-z0-9_-]*$/i, 'Provider id must be alphanumeric/dash/underscore')
    .refine(
      (v) => !['openai', 'ollama', 'lmstudio', 'codex-native', 'local-gateway'].includes(v.toLowerCase()),
      'Reserved provider id',
    ),
  kind: z.literal('custom-responses'),
  name: z.string().min(1).max(80),
  enabled: z.boolean().default(true),
  baseUrl: z
    .string()
    .url()
    .refine((u) => /^https?:\/\//i.test(u), 'baseUrl must use http:// or https://'),
  envKey: z
    .string()
    .regex(/^[A-Z_][A-Z0-9_]*$/, 'envKey must be an UPPER_SNAKE_CASE environment variable name')
    .optional(),
  authCommand: ProviderCommandAuthSchema.optional(),
  httpHeaders: z.record(z.string(), z.string()).optional(),
  envHttpHeaders: z.record(z.string(), z.string()).optional(),
  requiresOpenaiAuth: z.boolean().optional(),
  modelCatalogJsonPath: z.string().min(1).optional(),
  models: z.array(CustomModelEntrySchema).min(1),
  defaultModel: z.string().min(1).optional(),
});

export const RoleOverrideEntrySchema = z.object({
  providerId: z.string().min(1),
  model: z.string().min(1),
});

export const RoleRouteBindingSchema = z.object({
  primary: RoleOverrideEntrySchema,
  fallbacks: z.array(RoleOverrideEntrySchema).optional(),
});

export const DeclarativeSdkProviderSchema = z.object({
  id: z
    .string()
    .min(2)
    .max(48)
    .regex(/^[a-z0-9][a-z0-9_-]*$/i, 'Provider id must be alphanumeric/dash/underscore'),
  kind: z.enum(['local-gateway', 'openai', 'openai-compatible', 'anthropic']),
  name: z.string().min(1).max(80),
  enabled: z.boolean().default(true),
  baseUrl: z
    .string()
    .url()
    .refine((u) => /^https?:\/\//i.test(u), 'baseUrl must use http:// or https://')
    .optional(),
  wireMode: z.enum(['responses', 'chat']).optional(),
  envKey: z
    .string()
    .regex(/^[A-Z_][A-Z0-9_]*$/, 'envKey must be an UPPER_SNAKE_CASE environment variable name')
    .optional(),
  authCommand: ProviderCommandAuthSchema.optional(),
  httpHeaders: z.record(z.string(), z.string()).optional(),
  defaultModel: z.string().min(1).optional(),
});

export const ProvidersStoreSchema = z.object({
  version: z.literal(1).default(1),
  activeProviderId: z.string().min(1),
  activeModel: z.string().default(''),
  roleOverrides: z
    .object({
      fast: RoleOverrideEntrySchema.optional(),
      deep: RoleOverrideEntrySchema.optional(),
      judge: RoleOverrideEntrySchema.optional(),
      coding: RoleOverrideEntrySchema.optional(),
      triage: RoleOverrideEntrySchema.optional(),
      chat: RoleOverrideEntrySchema.optional(),
      investigate: RoleOverrideEntrySchema.optional(),
      code: RoleOverrideEntrySchema.optional(),
      meeting: RoleOverrideEntrySchema.optional(),
      briefing: RoleOverrideEntrySchema.optional(),
    })
    .optional(),
  roleBindings: z
    .object({
      fast: RoleRouteBindingSchema.optional(),
      deep: RoleRouteBindingSchema.optional(),
      judge: RoleRouteBindingSchema.optional(),
      coding: RoleRouteBindingSchema.optional(),
    })
    .optional(),
  sdkProviders: z.array(DeclarativeSdkProviderSchema).optional(),
  customProviders: z.array(CustomResponsesProviderSchema).default([]),
  updatedAt: z.number().int().nonnegative().default(() => Date.now()),
});

export function parseCustomResponsesProvider(input: unknown): CustomResponsesProviderConfig {
  return CustomResponsesProviderSchema.parse(input) as CustomResponsesProviderConfig;
}

export function parseProvidersStore(input: unknown): ProvidersStoreData | null {
  const res = ProvidersStoreSchema.safeParse(input);
  if (!res.success) return null;
  return res.data as ProvidersStoreData;
}
