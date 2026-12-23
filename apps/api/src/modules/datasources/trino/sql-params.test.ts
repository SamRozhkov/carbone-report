import { describe, expect, it } from 'vitest';
import { compileTrinoParams } from './sql-params';

describe('compileTrinoParams', () => {
  it('оборачивает SQL без параметров в EXECUTE IMMEDIATE и кодирует кавычки исходного SQL', () => {
    expect(compileTrinoParams("SELECT 'O''Reilly' AS name", {})).toEqual({
      text: "EXECUTE IMMEDIATE 'SELECT ''O''''Reilly'' AS name'",
    });
  });

  it('кодирует string, Unicode и повторный параметр отдельными USING expressions', () => {
    expect(
      compileTrinoParams('SELECT :text AS value, :text AS repeated', {
        text: "Привет, 世界 — O'Reilly",
      }),
    ).toEqual({
      text:
        "EXECUTE IMMEDIATE 'SELECT ? AS value, ? AS repeated' " +
        "USING 'Привет, 世界 — O''Reilly', 'Привет, 世界 — O''Reilly'",
    });
  });

  it('кодирует finite numbers, boolean и NULL строго по типу', () => {
    expect(
      compileTrinoParams('SELECT :integer, :decimal, :exponent, :yes, :no, :nil', {
        integer: 42,
        decimal: -1.25,
        exponent: 1e21,
        yes: true,
        no: false,
        nil: null,
      }),
    ).toEqual({
      text:
        "EXECUTE IMMEDIATE 'SELECT ?, ?, ?, ?, ?, ?' " +
        'USING 42, -1.25, 1e+21, TRUE, FALSE, NULL',
    });
  });

  it('раскрывает массив и повторяет все USING expressions для повторного имени', () => {
    expect(
      compileTrinoParams(
        'SELECT * FROM t WHERE id IN (:ids) OR parent_id IN (:ids) OR name = :name',
        { ids: [10, 20, 30], name: 'x' },
      ),
    ).toEqual({
      text:
        "EXECUTE IMMEDIATE 'SELECT * FROM t WHERE id IN (?, ?, ?) " +
        "OR parent_id IN (?, ?, ?) OR name = ?' " +
        "USING 10, 20, 30, 10, 20, 30, 'x'",
    });
  });

  it('empty array компилируется в no-match subquery без USING', () => {
    expect(compileTrinoParams('SELECT * FROM t WHERE id IN (:ids)', { ids: [] })).toEqual({
      text: "EXECUTE IMMEDIATE 'SELECT * FROM t WHERE id IN (SELECT NULL WHERE 1 = 0)'",
    });
  });

  it('не заменяет параметры внутри strings, quoted identifiers и comments', () => {
    expect(compileTrinoParams('SELECT \':x\', ":x", :x -- :x\n/* :x */', { x: 'bound' })).toEqual({
      text: "EXECUTE IMMEDIATE 'SELECT '':x'', \":x\", ? -- :x\n/* :x */' USING 'bound'",
    });
  });

  it('не заменяет параметры внутри backtick identifiers, включая doubled backticks', () => {
    expect(compileTrinoParams('SELECT `:x`, `x``y`, :x', { x: 42 })).toEqual({
      text: "EXECUTE IMMEDIATE 'SELECT `:x`, `x``y`, ?' USING 42",
    });
  });

  it('продолжает компиляцию после первого */ в flat block comment', () => {
    expect(
      compileTrinoParams('SELECT :x /* outer /* inner */ || :y /* tail */', { x: 1, y: 2 }),
    ).toEqual({
      text: "EXECUTE IMMEDIATE 'SELECT ? /* outer /* inner */ || ? /* tail */' " + 'USING 1, 2',
    });
    expect(
      compileTrinoParams('SELECT :x /* outer /* inner */; SELECT :y /* tail */', { x: 1, y: 2 }),
    ).toEqual({
      text:
        "EXECUTE IMMEDIATE 'SELECT ? /* outer /* inner */; SELECT ? /* tail */' " + 'USING 1, 2',
    });
  });

  it('injection string остаётся одним USING expression и не меняет embedded SQL', () => {
    const sql = 'SELECT * FROM t WHERE name = :name';
    const injection = "x' OR 1 = 1; DELETE FROM t --";
    expect(compileTrinoParams(sql, { name: injection })).toEqual({
      text:
        "EXECUTE IMMEDIATE 'SELECT * FROM t WHERE name = ?' " +
        "USING 'x'' OR 1 = 1; DELETE FROM t --'",
    });
    expect(compileTrinoParams(sql, { name: injection }).text.split(' USING ')[0]).toBe(
      compileTrinoParams(sql, { name: 'safe' }).text.split(' USING ')[0],
    );
  });

  it('отклоняет missing и undefined values', () => {
    expect(() => compileTrinoParams('SELECT :x', {})).toThrow(/Trino parameter "x".*no value/i);
    expect(() => compileTrinoParams('SELECT :x', { x: undefined })).toThrow(/unsupported value/i);
  });

  it('отклоняет hole в sparse array как unsupported undefined value', () => {
    const ids = new Array<number>(3);
    ids[0] = 1;
    ids[2] = 3;
    expect(() => compileTrinoParams('SELECT * FROM t WHERE id IN (:ids)', { ids })).toThrow(
      /unsupported value/i,
    );
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
    'отклоняет non-finite number %s',
    (value) => {
      expect(() => compileTrinoParams('SELECT :x', { x: value })).toThrow(/finite/i);
    },
  );

  it.each([
    { x: { secret: 'object-value' } },
    { x: [{ secret: 'object-value' }] },
    { x: new Date('2026-12-23T00:00:00Z') },
    { x: 1n },
  ])('отклоняет unsupported object/scalar без утечки значения', (values) => {
    expect(() => compileTrinoParams('SELECT :x', values)).toThrow(/parameter|value/i);
    expect(() => compileTrinoParams('SELECT :x', values)).not.toThrow(/object-value/);
  });
});
