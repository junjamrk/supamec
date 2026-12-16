import { z } from 'zod'
import { defineRoute } from '../contract.ts'

export const remoteDeviceSchema = z.object({
  deviceId: z.string(),
  name: z.string(),
  createdAt: z.number().int(),
  lastSeenAt: z.number().int().nullable(),
  lastSeenLogin: z.string().nullable().describe('Tailscale login that last used this device. Informational only.'),
  revokedAt: z.number().int().nullable(),
})

export const tailscaleStatusSchema = z.object({
  installed: z.boolean(),
  running: z.boolean().describe('Signed in and connected to a tailnet.'),
  dnsName: z.string().nullable(),
  httpsEnabled: z.boolean().describe('The tailnet has HTTPS certificates enabled, which Tailscale Serve needs.'),
  error: z.string().nullable(),
})

export const remoteAccessStatusSchema = z.object({
  enabled: z.boolean(),
  source: z.enum(['owner', 'config']).describe('owner: set from the app; config: the config.json default.'),
  port: z.number().int(),
  listening: z.boolean(),
  serving: z.boolean().describe('Published on the tailnet with Tailscale Serve.'),
  url: z.string().nullable().describe('Tailnet HTTPS address for the web and mobile clients.'),
  allowedOrigins: z.array(z.string()),
  tailscale: tailscaleStatusSchema,
  error: z.string().nullable(),
  devices: z.array(remoteDeviceSchema),
})

export const getRemoteAccess = defineRoute({
  method: 'GET', path: '/api/remote',
  summary: 'Remote access status: Tailscale, the tailnet address, and paired devices. Owner listener only.',
  response: remoteAccessStatusSchema,
})

export const setRemoteAccess = defineRoute({
  method: 'PUT', path: '/api/remote',
  summary: 'Turns remote access on or off. On publishes Core on the tailnet only (never the public internet).',
  body: z.object({ enabled: z.boolean() }).strict(),
  response: remoteAccessStatusSchema,
})

export const pairRemoteDevice = defineRoute({
  method: 'POST', path: '/api/remote/devices',
  summary: 'Pairs a device. The device token is returned once and cannot be shown again.',
  body: z.object({ name: z.string().trim().min(1).max(80) }).strict(),
  response: z.object({
    device: remoteDeviceSchema,
    token: z.string().describe('Shown once. Store it on the device.'),
    url: z.string().nullable(),
  }),
})

export const revokeRemoteDevice = defineRoute({
  method: 'DELETE', path: '/api/remote/devices/{deviceId}',
  summary: 'Revokes a paired device immediately.',
  params: z.object({ deviceId: z.string().min(1) }),
  response: z.object({ device: remoteDeviceSchema }),
})
