import { isSqlIdentChar, scanSql } from '@carbone-reports/shared';

export interface CompiledTrinoSql {
  text: string;
}

const IDENT_START = /[A-Za-z_]/;

function encodeTrinoExpression(name: string, value: unknown): string {
  if (value === null) return 'NULL';
  if (typeof value === 'string') return `'${value.replaceAll("'", "''")}'`;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error(`Trino parameter "${name}" must be finite`);
    return String(value);
  }
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
  throw new Error(`Trino parameter "${name}" has an unsupported value`);
}

export function compileTrinoParams(sql: string, values: Record<string, unknown>): CompiledTrinoSql {
  const using: string[] = [];
  let out = '';
  const prevIsIdent = (pos: number) => pos > 0 && isSqlIdentChar(sql[pos - 1]);

  for (const seg of scanSql(sql, 'trino')) {
    if (seg.kind !== 'code') {
      out += sql.slice(seg.start, seg.end);
      continue;
    }
    let i = seg.start;
    while (i < seg.end) {
      const c = sql[i]!;
      const next = sql[i + 1];
      if (c === ':' && next === ':') {
        out += '::';
        i += 2;
        continue;
      }
      if (c !== ':' || next === undefined || !IDENT_START.test(next) || prevIsIdent(i)) {
        out += c;
        i++;
        continue;
      }

      let end = i + 1;
      while (end < seg.end && isSqlIdentChar(sql[end])) end++;
      const name = sql.slice(i + 1, end);
      if (!Object.prototype.hasOwnProperty.call(values, name)) {
        throw new Error(`Trino parameter "${name}" has no value`);
      }
      const value = values[name];
      if (Array.isArray(value)) {
        if (value.length === 0) {
          out += 'SELECT NULL WHERE 1 = 0';
        } else {
          const expressions = Array.from(value, (item) => encodeTrinoExpression(name, item));
          using.push(...expressions);
          out += expressions.map(() => '?').join(', ');
        }
      } else {
        using.push(encodeTrinoExpression(name, value));
        out += '?';
      }
      i = end;
    }
  }

  const embedded = out.replaceAll("'", "''");
  return {
    text: `EXECUTE IMMEDIATE '${embedded}'${using.length ? ` USING ${using.join(', ')}` : ''}`,
  };
}
