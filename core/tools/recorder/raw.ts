// Node 24 has JSON source text access and raw numeric literals. Preserve long
// native IDs and decimals even when a JSON reader would round them to a double.
const nativeJSON = JSON as JSON & {
  rawJSON(source: string): object;
  parse(text: string, reviver: (key: string, value: unknown, context: { source?: string }) => unknown): unknown;
};

export function parseRaw(text: string): unknown {
  try {
    return nativeJSON.parse(text, (_key: string, value: unknown, ctx: { source?: string }) =>
      typeof value === 'number' && ctx.source && (JSON.stringify(value) !== ctx.source || !Number.isSafeInteger(value))
        ? nativeJSON.rawJSON(ctx.source) : value);
  } catch { return text; }
}

export function jsonLine(value: unknown): string {
  return JSON.stringify(value, (_key, field: unknown) => {
    if (typeof field === 'bigint') return nativeJSON.rawJSON(field.toString());
    if (field instanceof Uint8Array) return { $blob: Buffer.from(field).toString('base64') };
    return field;
  }) + '\n';
}

export function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
