import { describe, expect, it } from 'vitest';
import { materializeMssqlJson } from './json';

describe('lossless MSSQL JSON materialization', () => {
  it('preserves unsafe BIGINT/DECIMAL sources and converts safe numbers', () => {
    expect(
      materializeMssqlJson(`[{
        "big": 9223372036854775807,
        "decimal": 12345678901234567890.1234567890,
        "safeInt": 42,
        "safeDecimal": 1.25,
        "safeZeroes": 1.2300
      }]`),
    ).toEqual([
      {
        big: '9223372036854775807',
        decimal: '12345678901234567890.1234567890',
        safeInt: 42,
        safeDecimal: 1.25,
        safeZeroes: 1.23,
      },
    ]);
  });

  it('supports WITHOUT_ARRAY_WRAPPER objects and empty results', () => {
    expect(materializeMssqlJson('{"value":9223372036854775807}')).toEqual({
      value: '9223372036854775807',
    });
    expect(materializeMssqlJson(null)).toEqual([]);
  });
});
