import type { SchemaTableDetails, SchemaTableList } from '@carbone-reports/shared';
import type { QueryResult } from '@trinodb/trino-js-client';
import type { TrinoConnection } from './connection';
import { compileTrinoParams } from './sql-params';
import { normalizeTrinoRows } from './values';

const MAX_TABLES = 100;
const MAX_COLUMNS = 300;

type Run = (statement: string) => Promise<QueryResult[]>;

interface TableRow {
  schema: string;
  name: string;
  kind: string;
  comment: string | null;
}

interface ColumnRow {
  name: string;
  type: string;
  is_nullable: string;
  comment: string | null;
}

function quotedIdentifier(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

async function queryRows<T>(run: Run, statement: string, values: Record<string, unknown>) {
  const pages = await run(compileTrinoParams(statement, values).text);
  return normalizeTrinoRows(pages).rows as T[];
}

function tableRelation(connection: TrinoConnection): string {
  return `${quotedIdentifier(connection.catalog)}.information_schema.tables`;
}

export async function listTables(
  run: Run,
  connection: TrinoConnection,
  search?: string,
): Promise<SchemaTableList> {
  const rows = await queryRows<TableRow>(
    run,
    `SELECT table_schema AS schema, table_name AS name, table_type AS kind, table_comment AS comment
     FROM ${tableRelation(connection)}
     WHERE table_catalog = :catalog
       AND table_schema <> 'information_schema'
       AND table_type IN ('BASE TABLE', 'VIEW')
     ORDER BY CASE WHEN table_schema = :configuredSchema THEN 0 ELSE 1 END,
              table_name, table_schema`,
    { catalog: connection.catalog, configuredSchema: connection.schema ?? null },
  );
  const q = search?.trim().toLowerCase() || null;
  const found = q
    ? rows.filter(
        (row) =>
          row.name.toLowerCase().includes(q) || (row.comment?.toLowerCase().includes(q) ?? false),
      )
    : rows;
  return {
    total: found.length,
    tables: found.slice(0, MAX_TABLES).map((row) => ({
      schema: row.schema,
      name: row.name,
      kind: row.kind === 'VIEW' ? 'view' : 'table',
      comment: row.comment,
    })),
  };
}

export async function describeTable(
  run: Run,
  connection: TrinoConnection,
  ref: string,
): Promise<SchemaTableDetails | null> {
  const dot = ref.indexOf('.');
  const schema = dot > 0 ? ref.slice(0, dot) : null;
  const name = dot > 0 ? ref.slice(dot + 1) : ref;
  const tables = await queryRows<TableRow>(
    run,
    `SELECT table_schema AS schema, table_name AS name, table_type AS kind, table_comment AS comment
     FROM ${tableRelation(connection)}
     WHERE table_catalog = :catalog
       AND table_schema = COALESCE(:schema, table_schema)
       AND table_name = :name
       AND table_schema <> 'information_schema'
       AND table_type IN ('BASE TABLE', 'VIEW')
     ORDER BY CASE WHEN table_schema = :configuredSchema THEN 0 ELSE 1 END, table_schema
     LIMIT 1`,
    { catalog: connection.catalog, schema, name, configuredSchema: connection.schema ?? null },
  );
  const table = tables[0];
  if (!table) return null;

  const columns = await queryRows<ColumnRow>(
    run,
    `SELECT column_name AS name, data_type AS type, is_nullable, comment
     FROM ${quotedIdentifier(connection.catalog)}.information_schema.columns
     WHERE table_catalog = :catalog AND table_schema = :schema AND table_name = :name
     ORDER BY ordinal_position
     LIMIT ${MAX_COLUMNS}`,
    { catalog: connection.catalog, schema: table.schema, name: table.name },
  );
  return {
    schema: table.schema,
    name: table.name,
    kind: table.kind === 'VIEW' ? 'view' : 'table',
    comment: table.comment,
    columns: columns.slice(0, MAX_COLUMNS).map((column) => ({
      name: column.name,
      type: column.type,
      notNull: column.is_nullable === 'NO',
      comment: column.comment,
    })),
    primaryKey: [],
    foreignKeys: [],
  };
}
