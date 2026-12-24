export interface TrinoTypeSignature {
  rawType: string;
  arguments?: Array<{ kind?: string; value?: unknown }>;
}

export interface TrinoColumn {
  name: string;
  type: string;
  typeSignature?: TrinoTypeSignature;
}

export interface TrinoPage {
  id: string;
  columns?: TrinoColumn[];
  data?: unknown[][];
}

export function trinoJsonReviver(
  _key: string,
  value: unknown,
  context?: { source?: string },
): unknown {
  if (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    !Number.isSafeInteger(value) &&
    context?.source !== undefined
  ) {
    return context.source;
  }
  return value;
}

function safeNumber(value: unknown): unknown {
  if (value === null) return null;
  const n = Number(value);
  if (!Number.isFinite(n) || Math.abs(n) > Number.MAX_SAFE_INTEGER) return value;
  const decimal = typeof value === 'string' ? /^-?\d+(?:\.(\d+))?$/.exec(value) : null;
  if (!decimal) return n;
  const scale = decimal[1]?.length ?? 0;
  if (scale > 100 || (scale === 0 && !Number.isSafeInteger(n))) return value;
  return n.toFixed(scale) === value ? n : value;
}

function argument(
  signature: TrinoTypeSignature | undefined,
  index: number,
): TrinoTypeSignature | undefined {
  return signature?.arguments?.[index]?.value as TrinoTypeSignature | undefined;
}

function rowFields(signature: TrinoTypeSignature | undefined) {
  return (signature?.arguments ?? []).map((entry) => {
    if (entry.kind === 'TYPE') {
      return { name: undefined, signature: entry.value as TrinoTypeSignature | undefined };
    }
    const field =
      entry.kind === 'NAMED_TYPE'
        ? (entry.value as
            { fieldName?: { name?: unknown }; typeSignature?: TrinoTypeSignature } | undefined)
        : undefined;
    return {
      name: typeof field?.fieldName?.name === 'string' ? field.fieldName.name : undefined,
      signature: field?.typeSignature,
    };
  });
}

export function normalizeTrinoValue(value: unknown, signature?: TrinoTypeSignature): unknown {
  if (value === null || value === undefined || !signature) return value;
  switch (signature.rawType.toLowerCase()) {
    case 'bigint':
    case 'decimal':
      return safeNumber(value);
    case 'array':
      return Array.isArray(value)
        ? value.map((item) => normalizeTrinoValue(item, argument(signature, 0)))
        : value;
    case 'map': {
      if (typeof value !== 'object' || Array.isArray(value)) return value;
      const valueSignature = argument(signature, 1);
      return Object.fromEntries(
        Object.entries(value).map(([key, item]) => [
          key,
          normalizeTrinoValue(item, valueSignature),
        ]),
      );
    }
    case 'row': {
      const fields = rowFields(signature);
      const named = fields.every((field) => field.name !== undefined);
      if (Array.isArray(value)) {
        const normalized = value.map((item, index) =>
          normalizeTrinoValue(item, fields[index]?.signature),
        );
        return named
          ? Object.fromEntries(fields.map((field, index) => [field.name!, normalized[index]]))
          : normalized;
      }
      if (named && typeof value === 'object') {
        return Object.fromEntries(
          fields.map((field) => [
            field.name!,
            normalizeTrinoValue((value as Record<string, unknown>)[field.name!], field.signature),
          ]),
        );
      }
      return value;
    }
    default:
      return value;
  }
}

export function normalizeTrinoRows(pages: readonly TrinoPage[]): {
  columns: string[];
  rows: Record<string, unknown>[];
} {
  let columns: TrinoColumn[] = [];
  const rows: Record<string, unknown>[] = [];
  for (const page of pages) {
    if (page.columns) columns = page.columns;
    for (const data of page.data ?? []) {
      rows.push(
        Object.fromEntries(
          columns.map((column, index) => [
            column.name,
            normalizeTrinoValue(data[index], column.typeSignature),
          ]),
        ),
      );
    }
  }
  return { columns: columns.map((column) => column.name), rows };
}
