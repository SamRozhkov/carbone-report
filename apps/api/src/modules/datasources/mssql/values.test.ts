import { createRequire } from 'node:module';
import sql from 'mssql';
import { TYPES } from 'tedious';
import { describe, expect, it, vi } from 'vitest';
import { normalizeMssqlValue, preserveTediousValues } from './values';

const parser = createRequire(import.meta.url)(
  'tedious/lib/value-parser.js',
) as typeof import('tedious/lib/value-parser.js');

function readRaw(buffer: Buffer, type: unknown, scale = 0) {
  preserveTediousValues();
  return parser.readValue(buffer, 0, { type, scale } as never, { useUTC: true } as never).value;
}

function dateOnly(value: string): Buffer {
  const days = Math.floor(Date.parse(`${value}T00:00:00Z`) / 86_400_000) + 719_162;
  const buffer = Buffer.alloc(4);
  buffer.writeUInt8(3, 0);
  buffer.writeUIntLE(days, 1, 3);
  return buffer;
}

function decimal(value: bigint): Buffer {
  const negative = value < 0;
  let remaining = negative ? -value : value;
  const bytes = Buffer.alloc(16);
  for (let index = 0; index < bytes.length; index++) {
    bytes[index] = Number(remaining & 0xffn);
    remaining >>= 8n;
  }
  return Buffer.concat([Buffer.from([17, negative ? 0 : 1]), bytes]);
}

function dateTimeOffset(offsetMinutes: number): Buffer {
  const instant = new Date(Date.parse('2026-12-22T03:04:05.006Z') - offsetMinutes * 60_000);
  const days = Math.floor(instant.getTime() / 86_400_000) + 719_162;
  const milliseconds =
    ((instant.getUTCHours() * 60 + instant.getUTCMinutes()) * 60 + instant.getUTCSeconds()) * 1000 +
    instant.getUTCMilliseconds();
  const buffer = Buffer.alloc(10);
  buffer.writeUInt8(9, 0);
  buffer.writeUInt32LE(milliseconds, 1);
  buffer.writeUIntLE(days, 5, 3);
  buffer.writeInt16LE(offsetMinutes, 8);
  return buffer;
}

describe('normalizeMssqlValue', () => {
  it('сохраняет NULL', () => {
    expect(normalizeMssqlValue(null, sql.TYPES.BigInt)).toBeNull();
  });

  it('возвращает безопасный BIGINT числом, unsafe BIGINT исходной строкой', () => {
    expect(normalizeMssqlValue('9007199254740991', sql.TYPES.BigInt)).toBe(9007199254740991);
    expect(normalizeMssqlValue('9007199254740992', sql.TYPES.BigInt)).toBe('9007199254740992');
  });

  it('сохраняет точный DECIMAL до безопасной нормализации', () => {
    const unsafe = readRaw(decimal(9_007_199_254_740_993n), { name: 'DecimalN' });
    expect(unsafe).toBe('9007199254740993');
    expect(normalizeMssqlValue(unsafe, sql.TYPES.Decimal)).toBe('9007199254740993');

    const safe = readRaw(decimal(42n), { name: 'NumericN' });
    expect(normalizeMssqlValue(safe, sql.TYPES.Numeric)).toBe(42);

    const fraction = readRaw(decimal(125n), { name: 'DecimalN' }, 2);
    expect(fraction).toBe('1.25');
    expect(normalizeMssqlValue(fraction, sql.TYPES.Decimal)).toBe(1.25);
  });

  it.each([
    ['1.25', 1.25],
    ['0.1', 0.1],
    ['-42.125', -42.125],
    ['1.2300', 1.23],
    ['0.0000001', 0.0000001],
  ])('безопасный обычный DECIMAL %s остаётся числом', (value, expected) => {
    expect(normalizeMssqlValue(value, sql.TYPES.Decimal)).toBe(expected);
  });

  it.each([
    '9007199254740990.5',
    '-9007199254740990.5',
    '0.12345678901234567890123456789012345678',
    '0.10000000000000000000000000000000000001',
  ])('DECIMAL %s сохраняется строкой при потере точности Number', (value) => {
    expect(normalizeMssqlValue(value, sql.TYPES.Decimal)).toBe(value);
  });

  it.each([
    ['9007199254740991', 9007199254740991],
    ['-9007199254740991', -9007199254740991],
    ['9007199254740992', '9007199254740992'],
    ['-9007199254740992', '-9007199254740992'],
  ])('граница безопасного целого DECIMAL %s', (value, expected) => {
    expect(normalizeMssqlValue(value, sql.TYPES.Decimal)).toBe(expected);
  });

  it('DATE возвращает YYYY-MM-DD независимо от timezone хоста', () => {
    const value = readRaw(dateOnly('2026-12-22'), TYPES.Date);
    expect(normalizeMssqlValue(value, sql.TYPES.Date)).toBe('2026-12-22');
  });

  it.each([
    ['DateTime', sql.TYPES.DateTime],
    ['DateTime2', sql.TYPES.DateTime2],
    ['SmallDateTime', sql.TYPES.SmallDateTime],
  ])('%s возвращает wall-clock строку без timezone', (_name, type) => {
    const value = new Date('2026-12-22T03:04:05.006Z');
    expect(normalizeMssqlValue(value, type)).toBe('2026-12-22T03:04:05.006');
  });

  it('DATETIMEOFFSET сохраняет исходный offset из Tedious wire value', () => {
    const value = readRaw(dateTimeOffset(330), TYPES.DateTimeOffset, 3);
    expect(normalizeMssqlValue(value, sql.TYPES.DateTimeOffset)).toBe(
      '2026-12-22T03:04:05.006+05:30',
    );
  });

  it('TIME возвращает wall-clock время без timezone', () => {
    expect(normalizeMssqlValue(new Date('1970-01-01T03:04:05.006Z'), sql.TYPES.Time)).toBe(
      '03:04:05.006',
    );
  });

  it('duplicate values module не оборачивает общий Tedious parser повторно', async () => {
    const installed = parser.readValue;
    vi.resetModules();
    const duplicate = await import('./values');
    duplicate.preserveTediousValues();
    expect(parser.readValue).toBe(installed);
    expect(readRaw(decimal(9_007_199_254_740_993n), { name: 'DecimalN' })).toBe('9007199254740993');
  });
});
