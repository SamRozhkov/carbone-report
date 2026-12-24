import type {
  DatasourceKind,
  ParamValue,
  QueryCheck,
  QueryProbe,
  SchemaTableDetails,
  SchemaTableList,
  SslMode,
} from '@carbone-reports/shared';
import type { Locale } from '@carbone-reports/shared/i18n';
import type { Deadline } from '../../lib/deadline';
import type { Msg } from '../../lib/errors';

interface DatasourceConnectionBase {
  host: string;
  port: number;
  username: string;
  sslMode: SslMode;
  sslCa: string | null;
}

export type PostgresqlDatasourceConnection = DatasourceConnectionBase & {
  kind: 'postgresql';
  database: string;
  password: string;
};

export type MssqlDatasourceConnection = DatasourceConnectionBase & {
  kind: 'mssql';
  database: string;
  password: string;
};

export type TrinoDatasourceConnection = DatasourceConnectionBase & {
  kind: 'trino';
  database?: null;
  password?: string;
  catalog: string;
  schema?: string;
};

export type DatasourceConnection =
  PostgresqlDatasourceConnection | MssqlDatasourceConnection | TrinoDatasourceConnection;

export interface SourceExecuteRequest {
  what: Msg;
  sql: string;
  params: Record<string, ParamValue>;
  limit: number;
  deadline?: Deadline;
}

export interface SourceDraftRequest {
  sql: string;
  locale: Locale;
}

export interface SourceSession {
  execute(request: SourceExecuteRequest): Promise<{
    columns: string[];
    rows: Record<string, unknown>[];
    truncated: boolean;
  }>;
  check(request: SourceDraftRequest): Promise<QueryCheck>;
  probe(request: SourceDraftRequest): Promise<QueryProbe>;
  listTables(search?: string): Promise<SchemaTableList>;
  describeTable(ref: string): Promise<SchemaTableDetails | null>;
}

export interface SourceAdapter {
  readonly kind: DatasourceKind;
  testConnection(locale?: Locale): Promise<{ ok: true } | { ok: false; message: string }>;
  withReadOnly<T>(
    sourceName: string,
    timeoutMs: number,
    fn: (session: SourceSession) => Promise<T>,
  ): Promise<T>;
  close(): Promise<void>;
}
