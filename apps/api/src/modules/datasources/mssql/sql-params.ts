import { isSqlIdentChar, scanSql } from '@carbone-reports/shared';
import { SqlParamError } from '../../queries/sql-params';

export type MssqlInputValue = string | number | boolean | Date | null;

export interface CompiledMssqlSql {
  text: string;
  inputs: Array<{ name: string; value: MssqlInputValue }>;
}

const IDENT_START = /[A-Za-z_]/;
const MAX_MSSQL_INPUTS = 2100;

function addInput(inputs: CompiledMssqlSql['inputs'], input: CompiledMssqlSql['inputs'][number]) {
  if (inputs.length >= MAX_MSSQL_INPUTS) throw new SqlParamError('sql.tooManyInputs');
  inputs.push(input);
}

function inputValue(name: string, value: unknown): MssqlInputValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error(`MSSQL parameter "${name}" must be finite`);
    return value;
  }
  if (value instanceof Date) return value;
  throw new Error(`MSSQL parameter "${name}" has an unsupported value`);
}

export function compileMssqlParams(sql: string, values: Record<string, unknown>): CompiledMssqlSql {
  const inputs: CompiledMssqlSql['inputs'] = [];
  const compiled = new Map<string, string>();
  let out = '';
  const prevIsIdent = (pos: number) => pos > 0 && isSqlIdentChar(sql[pos - 1]);

  for (const seg of scanSql(sql, 'mssql')) {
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
      let replacement = compiled.get(name);
      if (replacement === undefined) {
        if (!Object.prototype.hasOwnProperty.call(values, name)) {
          throw new Error(`MSSQL parameter "${name}" has no value`);
        }
        const value = values[name];
        const base = `p${compiled.size + 1}`;
        if (Array.isArray(value)) {
          if (value.length === 0) {
            replacement = 'SELECT NULL WHERE 1 = 0';
          } else {
            const names: string[] = [];
            for (const [index, item] of value.entries()) {
              const inputName = `${base}_${index + 1}`;
              addInput(inputs, { name: inputName, value: inputValue(name, item) });
              names.push(`@${inputName}`);
            }
            replacement = names.join(', ');
          }
        } else {
          addInput(inputs, { name: base, value: inputValue(name, value) });
          replacement = `@${base}`;
        }
        compiled.set(name, replacement);
      }
      out += replacement;
      i = end;
    }
  }
  return { text: out, inputs };
}
