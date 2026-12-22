import { createRequire } from 'node:module';
import type { readValue } from 'tedious/lib/value-parser.js';

const OFFSET = Symbol.for('carbone-reports.mssql.datetimeoffset');
const PARSER_HOOK = Symbol.for('carbone-reports.mssql.value-parser');
const require = createRequire(import.meta.url);
const parser = require('tedious/lib/value-parser.js') as {
  readValue: typeof readValue;
  [PARSER_HOOK]?: boolean;
};

type Metadata = Parameters<typeof readValue>[2];
type BufferArg = Parameters<typeof readValue>[0];
type Result = ReturnType<typeof readValue>;

type OffsetDate = Date & { [OFFSET]?: number; nanosecondsDelta?: number };

function exactDecimal(buffer: BufferArg, offset: number, scale: number): Result {
  const start = offset;
  const length = buffer.readUInt8(offset++);
  if (length === 0) return { value: null, offset } as Result;
  const positive = buffer.readUInt8(offset++) === 1;
  let value = 0n;
  for (let index = length - 2; index >= 0; index--) {
    value = (value << 8n) | BigInt(buffer.readUInt8(offset + index));
  }
  let digits = value.toString();
  if (scale > 0) digits = digits.padStart(scale + 1, '0');
  const whole = scale > 0 ? digits.slice(0, -scale) : digits;
  const fraction = scale > 0 ? `.${digits.slice(-scale)}` : '';
  return {
    value: `${positive ? '' : '-'}${whole}${fraction}`,
    offset: start + length + 1,
  } as Result;
}

/** Tedious otherwise rounds DECIMAL to number and discards the offset component of DATETIMEOFFSET. */
export function preserveTediousValues(): void {
  if (parser[PARSER_HOOK]) return;
  const original = parser.readValue;
  parser.readValue = (buffer, offset, metadata: Metadata, options) => {
    const type = metadata.type.name;
    if (type === 'DecimalN' || type === 'NumericN') {
      return exactDecimal(buffer, offset, metadata.scale ?? 0);
    }
    const result = original(buffer, offset, metadata, options);
    if (type === 'DateTimeOffset' && result.value instanceof Date) {
      Object.defineProperty(result.value, OFFSET, {
        value: buffer.readInt16LE(result.offset - 2),
      });
    }
    return result;
  };
  Object.defineProperty(parser, PARSER_HOOK, { value: true });
}

function typeName(type: unknown): string {
  if (typeof type === 'function') return type.name;
  if (type && typeof type === 'object') {
    const name = (type as { name?: unknown }).name;
    if (typeof name === 'string') return name;
    const factory = (type as { type?: unknown }).type;
    if (typeof factory === 'function') return factory.name;
  }
  return '';
}

export function safeNumber(value: unknown): unknown {
  if (value === null) return null;
  const n = Number(value);
  if (!Number.isFinite(n) || Math.abs(n) > Number.MAX_SAFE_INTEGER) return value;
  const decimal = typeof value === 'string' ? /^-?\d+(?:\.(\d+))?$/.exec(value) : null;
  if (!decimal) return n;
  const scale = decimal[1]?.length ?? 0;
  if (scale > 100 || (scale === 0 && !Number.isSafeInteger(n))) return value;
  return n.toFixed(scale) === value ? n : value;
}

const pad = (value: number, length = 2) => String(value).padStart(length, '0');

function wallClock(date: OffsetDate): string {
  const base = `${pad(date.getUTCFullYear(), 4)}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
  return `${base}T${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}${fraction(date)}`;
}

function fraction(date: OffsetDate): string {
  const ticks =
    BigInt(date.getUTCMilliseconds()) * 10_000n +
    BigInt(Math.round((date.nanosecondsDelta ?? 0) * 10_000_000));
  if (ticks === 0n) return '';
  return `.${ticks.toString().padStart(7, '0').replace(/0+$/, '')}`;
}

function offsetText(minutes: number): string {
  const sign = minutes < 0 ? '-' : '+';
  const absolute = Math.abs(minutes);
  return `${sign}${pad(Math.floor(absolute / 60))}:${pad(absolute % 60)}`;
}

export function normalizeMssqlValue(value: unknown, type: unknown): unknown {
  if (value === null) return null;
  switch (typeName(type)) {
    case 'BigInt':
    case 'Decimal':
    case 'Numeric':
      return safeNumber(value);
    case 'Date':
      return value instanceof Date ? wallClock(value).slice(0, 10) : value;
    case 'DateTime':
    case 'DateTime2':
    case 'SmallDateTime':
      return value instanceof Date ? wallClock(value) : value;
    case 'DateTimeOffset': {
      if (!(value instanceof Date)) return value;
      const offset = (value as OffsetDate)[OFFSET];
      const local = new Date(value.getTime() + (offset ?? 0) * 60_000) as OffsetDate;
      local.nanosecondsDelta = (value as OffsetDate).nanosecondsDelta;
      return `${wallClock(local)}${offset === undefined ? 'Z' : offsetText(offset)}`;
    }
    case 'Time':
      return value instanceof Date ? wallClock(value).slice(11) : value;
    default:
      return value;
  }
}

preserveTediousValues();
