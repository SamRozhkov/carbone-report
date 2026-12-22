import type {
  SchemaColumn,
  SchemaForeignKey,
  SchemaTableDetails,
  SchemaTableList,
} from '@carbone-reports/shared';
import type { MssqlTransactionLike } from './session';

const MAX_TABLES = 100;
const MAX_COLUMNS = 300;
const SELECTABLE_TABLE = `HAS_PERMS_BY_NAME(
  QUOTENAME(s.name) + N'.' + QUOTENAME(t.name), 'OBJECT', 'SELECT'
) = 1`;

type CatalogTx = Pick<MssqlTransactionLike, 'request'>;

function withRequestTimeout(tx: CatalogTx, timeoutMs: number): CatalogTx {
  return { request: () => tx.request({ requestTimeout: Math.floor(timeoutMs) }) };
}

async function queryRows<T>(
  tx: CatalogTx,
  command: string,
  inputs: Record<string, unknown> = {},
): Promise<T[]> {
  const request = tx.request();
  request.stream = false;
  for (const [name, value] of Object.entries(inputs)) request.input(name, value);
  const result = (await request.query(command)) as { recordset?: T[] };
  return result.recordset ?? [];
}

async function optionalRows<T>(
  tx: CatalogTx,
  command: string,
  inputs: Record<string, unknown> = {},
): Promise<T[]> {
  try {
    return await queryRows<T>(tx, command, inputs);
  } catch (error) {
    const number = (error as { number?: unknown } | null)?.number;
    if (number === 229 || number === 230) return [];
    throw error;
  }
}

interface TableRow {
  id: number;
  schema: string;
  name: string;
}

interface CommentRow {
  id: number;
  minorId: number;
  name: string | null;
  comment: string | null;
}

export async function listTables(
  tx: CatalogTx,
  timeoutMs: number,
  search?: string,
): Promise<SchemaTableList> {
  tx = withRequestTimeout(tx, timeoutMs);
  const tables = await queryRows<TableRow>(
    tx,
    `SELECT t.object_id AS id, s.name AS [schema], t.name AS name
     FROM sys.tables t
     JOIN sys.schemas s ON s.schema_id = t.schema_id
     WHERE t.is_ms_shipped = 0 AND ${SELECTABLE_TABLE}
     ORDER BY CASE
       WHEN s.name = SCHEMA_NAME() THEN 0
       WHEN s.name = N'dbo' THEN 1
       ELSE 2
     END, t.name, s.name`,
  );
  const comments = await optionalRows<CommentRow>(
    tx,
    `SELECT t.object_id AS id, 0 AS minorId, NULL AS name,
            CONVERT(nvarchar(max), ep.value) AS comment
     FROM sys.extended_properties ep
     JOIN sys.tables t ON t.object_id = ep.major_id
     JOIN sys.schemas s ON s.schema_id = t.schema_id
     WHERE ep.class = 1 AND ep.minor_id = 0 AND ep.name = N'MS_Description'
       AND ${SELECTABLE_TABLE}`,
  );
  const commentsById = new Map(comments.map((row) => [row.id, row.comment]));
  const found = tables.map((table) => ({ ...table, comment: commentsById.get(table.id) ?? null }));
  const q = search?.trim().toLowerCase() || null;
  const filtered = q
    ? found.filter(
        (table) =>
          table.name.toLowerCase().includes(q) ||
          (table.comment?.toLowerCase().includes(q) ?? false),
      )
    : found;
  return {
    total: filtered.length,
    tables: filtered.slice(0, MAX_TABLES).map((table) => ({
      schema: table.schema,
      name: table.name,
      kind: 'table',
      comment: table.comment,
    })),
  };
}

interface ColumnRow extends SchemaColumn {
  name: string;
}

interface ForeignKeyRow {
  id: number;
  name: string;
  columnName: string;
  refSchema: string;
  refTable: string;
  refColumn: string;
  ordinal: number;
}

export async function describeTable(
  tx: CatalogTx,
  timeoutMs: number,
  ref: string,
): Promise<SchemaTableDetails | null> {
  tx = withRequestTimeout(tx, timeoutMs);
  const dot = ref.indexOf('.');
  const schema = dot > 0 ? ref.slice(0, dot) : null;
  const name = dot > 0 ? ref.slice(dot + 1) : ref;
  const tables = await queryRows<TableRow>(
    tx,
    `SELECT TOP (1) t.object_id AS id, s.name AS [schema], t.name AS name
     FROM sys.tables t
     JOIN sys.schemas s ON s.schema_id = t.schema_id
     WHERE t.is_ms_shipped = 0 AND t.name = @name
       AND (
         (@schema IS NOT NULL AND s.name = @schema)
         OR (@schema IS NULL AND s.name IN (SCHEMA_NAME(), N'dbo'))
       )
       AND ${SELECTABLE_TABLE}
     ORDER BY CASE WHEN s.name = SCHEMA_NAME() THEN 0 ELSE 1 END`,
    { schema, name },
  );
  const table = tables[0];
  if (!table) return null;

  const inputs = { objectId: table.id };
  const columns = (
    await queryRows<ColumnRow>(
      tx,
      `SELECT TOP (300) c.name AS name,
              CASE
                WHEN ty.name IN (N'varchar', N'char', N'varbinary', N'binary')
                  THEN ty.name + N'(' + CASE WHEN c.max_length = -1 THEN N'max'
                    ELSE CONVERT(nvarchar(10), c.max_length) END + N')'
                WHEN ty.name IN (N'nvarchar', N'nchar')
                  THEN ty.name + N'(' + CASE WHEN c.max_length = -1 THEN N'max'
                    ELSE CONVERT(nvarchar(10), c.max_length / 2) END + N')'
                WHEN ty.name IN (N'decimal', N'numeric')
                  THEN ty.name + N'(' + CONVERT(nvarchar(10), c.precision) + N',' +
                    CONVERT(nvarchar(10), c.scale) + N')'
                WHEN ty.name IN (N'datetime2', N'datetimeoffset', N'time')
                  THEN ty.name + N'(' + CONVERT(nvarchar(10), c.scale) + N')'
                ELSE ty.name
              END AS type,
              CONVERT(bit, CASE WHEN c.is_nullable = 1 THEN 0 ELSE 1 END) AS notNull
       FROM sys.columns c
       JOIN sys.types ty ON ty.user_type_id = c.user_type_id
       WHERE c.object_id = @objectId
       ORDER BY c.column_id`,
      inputs,
    )
  )
    .slice(0, MAX_COLUMNS)
    .map((column) => ({ ...column, comment: null }));

  const primaryKey = await queryRows<{ name: string }>(
    tx,
    `SELECT c.name AS name
     FROM sys.indexes i
     JOIN sys.index_columns ic
       ON ic.object_id = i.object_id AND ic.index_id = i.index_id
     JOIN sys.columns c
       ON c.object_id = ic.object_id AND c.column_id = ic.column_id
     WHERE i.object_id = @objectId AND i.is_primary_key = 1
     ORDER BY ic.key_ordinal`,
    inputs,
  );

  const foreignKeyRows = await optionalRows<ForeignKeyRow>(
    tx,
    `SELECT k.object_id AS id, k.name AS name, pc.name AS columnName,
            rs.name AS refSchema, rt.name AS refTable, rc.name AS refColumn,
            fkc.constraint_column_id AS ordinal
     FROM sys.foreign_keys k
     JOIN sys.foreign_key_columns fkc ON fkc.constraint_object_id = k.object_id
     JOIN sys.columns pc
       ON pc.object_id = fkc.parent_object_id AND pc.column_id = fkc.parent_column_id
     JOIN sys.tables rt ON rt.object_id = fkc.referenced_object_id
     JOIN sys.schemas rs ON rs.schema_id = rt.schema_id
     JOIN sys.columns rc
       ON rc.object_id = fkc.referenced_object_id AND rc.column_id = fkc.referenced_column_id
     WHERE k.parent_object_id = @objectId
       AND HAS_PERMS_BY_NAME(
         QUOTENAME(rs.name) + N'.' + QUOTENAME(rt.name), 'OBJECT', 'SELECT'
       ) = 1
     ORDER BY k.name, fkc.constraint_column_id`,
    inputs,
  );

  const comments = await optionalRows<CommentRow>(
    tx,
    `SELECT ep.major_id AS id, ep.minor_id AS minorId, c.name AS name,
            CONVERT(nvarchar(max), ep.value) AS comment
     FROM sys.extended_properties ep
     LEFT JOIN sys.columns c
       ON c.object_id = ep.major_id AND c.column_id = ep.minor_id
     WHERE ep.major_id = @objectId AND ep.class = 1 AND ep.name = N'MS_Description'`,
    inputs,
  );
  const tableComment = comments.find((comment) => comment.minorId === 0)?.comment ?? null;
  const columnComments = new Map(
    comments.filter((comment) => comment.name).map((comment) => [comment.name, comment.comment]),
  );

  const foreignKeys: SchemaForeignKey[] = [];
  const grouped = new Map<number, SchemaForeignKey>();
  for (const row of foreignKeyRows) {
    let foreignKey = grouped.get(row.id);
    if (!foreignKey) {
      foreignKey = {
        columns: [],
        references: { schema: row.refSchema, table: row.refTable, columns: [] },
      };
      grouped.set(row.id, foreignKey);
      foreignKeys.push(foreignKey);
    }
    foreignKey.columns.push(row.columnName);
    foreignKey.references.columns.push(row.refColumn);
  }

  return {
    schema: table.schema,
    name: table.name,
    kind: 'table',
    comment: tableComment,
    columns: columns.map((column) => ({
      ...column,
      comment: columnComments.get(column.name) ?? null,
    })),
    primaryKey: primaryKey.map((column) => column.name),
    foreignKeys,
  };
}
