import { scanSql } from '@carbone-reports/shared';
import { safeNumber } from './values';

export const MSSQL_JSON_RECORDSET_COLUMN = 'JSON_F52E2B61-18A1-11d1-B105-00805F49916B';

type Token = { kind: 'word' | 'name' | 'punct' | 'other'; text: string };

const isWord = (token: Token | undefined, word: string) =>
  token?.kind === 'word' && token.text.toUpperCase() === word;

function tokens(sql: string): Token[] {
  const out: Token[] = [];
  for (const segment of scanSql(sql, 'mssql')) {
    if (segment.kind === 'lineComment' || segment.kind === 'blockComment') continue;
    const raw = sql.slice(segment.start, segment.end);
    if (segment.kind === 'quotedIdent') {
      const bracket = raw.startsWith('[');
      const quote = bracket ? ']' : '"';
      const closed = raw.endsWith(quote);
      const body = raw.slice(1, closed ? -1 : undefined);
      out.push({ kind: 'name', text: body.replaceAll(bracket ? ']]' : '""', quote) });
      continue;
    }
    if (segment.kind !== 'code') {
      out.push({ kind: 'other', text: raw });
      continue;
    }
    for (const match of raw.matchAll(/[A-Za-z_-￿][A-Za-z0-9_$-￿]*|[()]/g)) {
      const text = match[0];
      out.push({ kind: text === '(' || text === ')' ? 'punct' : 'word', text });
    }
  }
  return out;
}

export function isMssqlDirectJson(sql: string): boolean {
  const sqlTokens = tokens(sql);
  let depth = 0;
  for (let index = 0; index < sqlTokens.length - 1; index++) {
    if (sqlTokens[index]?.text === '(') depth++;
    else if (sqlTokens[index]?.text === ')') depth = Math.max(0, depth - 1);
    else if (depth === 0 && isWord(sqlTokens[index], 'FOR') && isWord(sqlTokens[index + 1], 'JSON'))
      return true;
  }
  return false;
}

export function findMssqlJsonColumns(sql: string): ReadonlySet<string> {
  const sqlTokens = tokens(sql);
  const columns = new Set<string>();
  for (let index = 0; index < sqlTokens.length - 2; index++) {
    if (
      !isWord(sqlTokens[index], 'FOR') ||
      !isWord(sqlTokens[index + 1], 'JSON') ||
      !isWord(sqlTokens[index + 2], 'PATH')
    )
      continue;

    let open = -1;
    let depth = 0;
    for (let cursor = index - 1; cursor >= 0; cursor--) {
      if (sqlTokens[cursor]?.text === ')') depth++;
      if (sqlTokens[cursor]?.text !== '(') continue;
      if (depth === 0) {
        open = cursor;
        break;
      }
      depth--;
    }
    if (open < 0 || !isWord(sqlTokens[open + 1], 'SELECT')) continue;

    let close = -1;
    depth = 0;
    for (let cursor = open + 1; cursor < sqlTokens.length; cursor++) {
      if (sqlTokens[cursor]?.text === '(') depth++;
      if (sqlTokens[cursor]?.text !== ')') continue;
      if (depth === 0) {
        close = cursor;
        break;
      }
      depth--;
    }
    if (close < 0) continue;
    let alias = close + 1;
    if (isWord(sqlTokens[alias], 'AS')) alias++;
    const token = sqlTokens[alias];
    if (token?.kind === 'word' || token?.kind === 'name') columns.add(token.text);
  }
  return columns;
}

type JsonReviverContext = { source?: string };
const parseJson = JSON.parse as (
  text: string,
  reviver: (key: string, value: unknown, context?: JsonReviverContext) => unknown,
) => unknown;

function parseLossless(text: string): unknown {
  return parseJson(text, (_key, value, context) => {
    if (typeof value !== 'number') return value;
    if (typeof context?.source !== 'string') throw new Error('JSON number source is unavailable');
    return safeNumber(context.source);
  });
}

export function materializeMssqlJson(value: unknown): unknown {
  if (value === null) return [];
  if (typeof value !== 'string') return value;
  try {
    return parseLossless(value);
  } catch {
    throw new Error('Failed to materialize MSSQL JSON');
  }
}
