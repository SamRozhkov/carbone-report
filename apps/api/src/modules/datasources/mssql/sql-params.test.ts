import { describe, expect, it } from 'vitest';
import { SqlParamError } from '../../queries/sql-params';
import { compileMssqlParams } from './sql-params';

describe('compileMssqlParams', () => {
  it('повторный scalar использует один уникальный input, значения не попадают в text', () => {
    const result = compileMssqlParams('SELECT :x AS a, :x AS b, :n AS n', {
      x: 'secret-value',
      n: 42,
    });
    expect(result).toEqual({
      text: 'SELECT @p1 AS a, @p1 AS b, @p2 AS n',
      inputs: [
        { name: 'p1', value: 'secret-value' },
        { name: 'p2', value: 42 },
      ],
    });
    expect(result.text).not.toContain('secret-value');
    expect(result.text).not.toContain('42');
  });

  it('передаёт NULL, finite numbers, boolean и Date отдельными input bindings', () => {
    const at = new Date('2026-12-22T03:04:05.006Z');
    expect(
      compileMssqlParams('SELECT :nil, :negative, :zero, :enabled, :at', {
        nil: null,
        negative: -1.25,
        zero: 0,
        enabled: true,
        at,
      }),
    ).toEqual({
      text: 'SELECT @p1, @p2, @p3, @p4, @p5',
      inputs: [
        { name: 'p1', value: null },
        { name: 'p2', value: -1.25 },
        { name: 'p3', value: 0 },
        { name: 'p4', value: true },
        { name: 'p5', value: at },
      ],
    });
  });

  it('разворачивает повторный array в IN (:ids) без дублирования inputs', () => {
    const result = compileMssqlParams('SELECT * FROM t WHERE id IN (:ids) OR parent_id IN (:ids)', {
      ids: [10, 20, 30],
    });
    expect(result).toEqual({
      text:
        'SELECT * FROM t WHERE id IN (@p1_1, @p1_2, @p1_3) ' +
        'OR parent_id IN (@p1_1, @p1_2, @p1_3)',
      inputs: [
        { name: 'p1_1', value: 10 },
        { name: 'p1_2', value: 20 },
        { name: 'p1_3', value: 30 },
      ],
    });
    expect(result.text).not.toMatch(/10|20|30/);
  });

  it.each([2099, 2100])('разрешает SQL Server input budget на границе %s', (count) => {
    const result = compileMssqlParams('SELECT * FROM t WHERE id IN (:ids)', {
      ids: Array.from({ length: count }, (_, index) => index),
    });
    expect(result.inputs).toHaveLength(count);
  });

  it('отклоняет 2101 input с отдельной SqlParamError', () => {
    const compile = () =>
      compileMssqlParams('SELECT * FROM t WHERE id IN (:ids)', {
        ids: Array.from({ length: 2101 }, (_, index) => index),
      });
    expect(compile).toThrow(SqlParamError);
    try {
      compile();
      expect.unreachable();
    } catch (error) {
      expect(error).toMatchObject({ key: 'sql.tooManyInputs' });
    }
  });

  it('empty array компилируется в заведомо пустой IN без input bindings', () => {
    expect(compileMssqlParams('SELECT * FROM t WHERE id IN (:ids)', { ids: [] })).toEqual({
      text: 'SELECT * FROM t WHERE id IN (SELECT NULL WHERE 1 = 0)',
      inputs: [],
    });
  });

  it('не разбирает параметры внутри строк, comments и quoted/bracket identifiers', () => {
    expect(
      compileMssqlParams('SELECT \':x\', [:x], ":x", :x -- :x\n/* :x */', { x: 'bound' }),
    ).toEqual({
      text: 'SELECT \':x\', [:x], ":x", @p1 -- :x\n/* :x */',
      inputs: [{ name: 'p1', value: 'bound' }],
    });
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
    'отклоняет неfinite number %s',
    (value) => {
      expect(() => compileMssqlParams('SELECT :x', { x: value })).toThrow(/finite/i);
    },
  );

  it.each([{ x: { secret: 'object-value' } }, { x: [{ secret: 'object-value' }] }])(
    'отклоняет object значения до запроса',
    (values) => {
      expect(() => compileMssqlParams('SELECT :x', values)).toThrow(/parameter|value/i);
      expect(() => compileMssqlParams('SELECT :x', values)).not.toThrow(/object-value/);
    },
  );
});
