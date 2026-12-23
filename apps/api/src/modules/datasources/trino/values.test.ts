import { describe, expect, it } from 'vitest';
import { normalizeTrinoRows, trinoJsonReviver, type TrinoTypeSignature } from './values';

const type = (rawType: string, args: unknown[] = []): TrinoTypeSignature => ({
  rawType,
  arguments: args.map((value) => ({ kind: 'TYPE', value })),
});

const named = (fields: Array<[string, TrinoTypeSignature]>): TrinoTypeSignature => ({
  rawType: 'row',
  arguments: fields.map(([name, typeSignature]) => ({
    kind: 'NAMED_TYPE',
    value: { fieldName: { name }, typeSignature },
  })),
});

describe('Trino exact JSON values', () => {
  it('preserves unsafe integer tokens from their JSON source and keeps safe integers numeric', () => {
    const parsed = JSON.parse(
      '{"data":[[9007199254740993,9007199254740991,-9007199254740993,1.25]]}',
      trinoJsonReviver,
    ) as { data: unknown[][] };

    expect(parsed.data).toEqual([
      ['9007199254740993', 9007199254740991, '-9007199254740993', 1.25],
    ]);
  });

  it('normalizes BIGINT and DECIMAL losslessly without changing temporal strings', () => {
    const result = normalizeTrinoRows([
      {
        id: 'query-1',
        columns: [
          { name: 'big', type: 'bigint', typeSignature: type('bigint') },
          { name: 'safe', type: 'bigint', typeSignature: type('bigint') },
          { name: 'amount', type: 'decimal(38,10)', typeSignature: type('decimal') },
          { name: 'ordinary', type: 'decimal(10,2)', typeSignature: type('decimal') },
          { name: 'day', type: 'date', typeSignature: type('date') },
          { name: 'time', type: 'time(3)', typeSignature: type('time') },
          { name: 'stamp', type: 'timestamp(6)', typeSignature: type('timestamp') },
        ],
        data: [
          [
            '9007199254740993',
            42,
            '0.12345678901234567890123456789012345678',
            '1.25',
            '2026-12-23',
            '03:04:05.006',
            '2026-12-23 03:04:05.006789',
          ],
        ],
      },
    ]);

    expect(result.rows).toEqual([
      {
        big: '9007199254740993',
        safe: 42,
        amount: '0.12345678901234567890123456789012345678',
        ordinary: 1.25,
        day: '2026-12-23',
        time: '03:04:05.006',
        stamp: '2026-12-23 03:04:05.006789',
      },
    ]);
  });

  it('recursively decodes ARRAY, MAP, and named ROW values', () => {
    const item = named([
      ['id', type('bigint')],
      ['amount', type('decimal')],
    ]);
    const result = normalizeTrinoRows([
      {
        id: 'query-1',
        columns: [
          { name: 'items', type: 'array(row(...))', typeSignature: type('array', [item]) },
          {
            name: 'metrics',
            type: 'map(varchar,decimal)',
            typeSignature: type('map', [type('varchar'), type('decimal')]),
          },
          { name: 'pair', type: 'row(...)', typeSignature: item },
        ],
        data: [
          [
            [
              [9007199254740991, '1.25'],
              ['9007199254740993', '2.50'],
            ],
            { exact: '0.12345678901234567890123456789012345678', ordinary: '3.75' },
            ['9007199254740993', '4.50'],
          ],
        ],
      },
    ]);

    expect(result.rows).toEqual([
      {
        items: [
          { id: 9007199254740991, amount: 1.25 },
          { id: '9007199254740993', amount: 2.5 },
        ],
        metrics: {
          exact: '0.12345678901234567890123456789012345678',
          ordinary: 3.75,
        },
        pair: { id: '9007199254740993', amount: 4.5 },
      },
    ]);
  });

  it('keeps unnamed ROW positional and preserves NULL at every depth', () => {
    const pair = type('row', [type('bigint'), type('varchar')]);
    const result = normalizeTrinoRows([
      {
        id: 'query-1',
        columns: [
          { name: 'pair', type: 'row(bigint,varchar)', typeSignature: pair },
          { name: 'items', type: 'array(row(...))', typeSignature: type('array', [pair]) },
          { name: 'nothing', type: 'varchar', typeSignature: type('varchar') },
        ],
        data: [[['9007199254740993', null], null, null]],
      },
    ]);

    expect(result.rows).toEqual([{ pair: ['9007199254740993', null], items: null, nothing: null }]);
  });

  it('recursively normalizes non-null unnamed ROW TYPE arguments', () => {
    const pair = type('row', [
      type('decimal'),
      type('array', [type('map', [type('varchar'), type('decimal')])]),
    ]);
    const result = normalizeTrinoRows([
      {
        id: 'query-1',
        columns: [
          { name: 'pair', type: 'row(decimal,array(map(varchar,decimal)))', typeSignature: pair },
        ],
        data: [[['1.25', [{ total: '2.50' }]]]],
      },
    ]);

    expect(result.rows).toEqual([{ pair: [1.25, [{ total: 2.5 }]] }]);
  });

  it('keeps page order and columns announced before later data pages', () => {
    const result = normalizeTrinoRows([
      {
        id: 'query-1',
        columns: [{ name: 'n', type: 'integer', typeSignature: type('integer') }],
      },
      { id: 'query-1', data: [[1], [2]] },
      { id: 'query-1', data: [[3]] },
    ]);

    expect(result).toEqual({ columns: ['n'], rows: [{ n: 1 }, { n: 2 }, { n: 3 }] });
  });
});
