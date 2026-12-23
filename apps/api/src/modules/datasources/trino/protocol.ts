import type { Query, QueryResult, Trino } from '@trinodb/trino-js-client';
import { reportTimeout, type Deadline } from '../../../lib/deadline';
import { AppError, text, type Msg } from '../../../lib/errors';

export type TrinoClient = Pick<Trino, 'query' | 'cancelUri' | 'close'>;

export interface TrinoStatementOptions {
  timeoutMs?: number;
  deadline?: Deadline;
  signal?: AbortSignal;
  what?: Msg;
  sourceName?: string;
  secrets?: readonly string[];
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  maxRows?: number;
  cancelTimeoutMs?: number;
}

class TrinoSqlError extends Error {
  constructor(
    message: string,
    readonly errorName: string,
  ) {
    super(message);
  }
}

export function redactTrinoSecrets(message: string, secrets: readonly string[] = []): string {
  let safe = message;
  for (const secret of secrets) {
    if (secret) safe = safe.split(secret).join('[redacted]');
  }
  return safe;
}

export function trinoSecrets(connection: { username: string; password?: string }): string[] {
  if (connection.password === undefined) return [];
  const basic = Buffer.from(`${connection.username}:${connection.password}`).toString('base64');
  return [connection.password, basic, `Basic ${basic}`];
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function responseStatus(error: unknown): number | undefined {
  return (error as { response?: { status?: number } } | null)?.response?.status;
}

function retryAfter(error: unknown, now: number): number | undefined {
  const headers = (error as { response?: { headers?: unknown } } | null)?.response?.headers;
  let value: unknown;
  if (headers && typeof (headers as { get?: unknown }).get === 'function') {
    value = (headers as { get(name: string): unknown }).get('retry-after');
  } else if (headers && typeof headers === 'object') {
    value = (headers as Record<string, unknown>)['retry-after'];
  }
  if (Array.isArray(value)) value = value[0];
  if (typeof value !== 'string' && typeof value !== 'number') return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds * 1000);
  const date = Date.parse(String(value));
  return Number.isFinite(date) ? Math.max(0, date - now) : undefined;
}

function unavailable(sourceName: string, error: unknown, secrets: readonly string[]): AppError {
  const message = redactTrinoSecrets(errorMessage(error), secrets);
  const code = (error as { code?: unknown } | null)?.code;
  const internal = Object.assign(new Error(message), {
    ...(typeof code === 'string' ? { code } : {}),
  });
  return new AppError(
    'DATASOURCE_UNAVAILABLE',
    502,
    { key: 'datasource.connectionLost', params: { name: sourceName } },
    undefined,
    internal,
  );
}

function mapError(error: unknown, options: TrinoStatementOptions): AppError {
  if (error instanceof AppError) return error;
  const secrets = options.secrets ?? [];
  if (error instanceof TrinoSqlError) {
    const message = redactTrinoSecrets(error.message, secrets);
    return new AppError(
      'SQL_ERROR',
      400,
      { key: 'sql.error', params: { what: options.what ?? text('sql.check'), message } },
      undefined,
      message,
    );
  }
  return unavailable(options.sourceName ?? 'Trino', error, secrets);
}

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function runTrinoStatement(
  client: TrinoClient,
  statement: string | Query,
  options: TrinoStatementOptions = {},
): Promise<QueryResult[]> {
  const deadline = options.deadline;
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? 5000;
  deadline?.check();
  const effectiveMs = deadline ? deadline.cap(timeoutMs) : timeoutMs;
  const end = now() + effectiveMs;
  const controller = new AbortController();
  let timedOut = false;
  let latestNextUri: string | undefined;
  const abort = () => controller.abort();
  options.signal?.addEventListener('abort', abort, { once: true });
  if (options.signal?.aborted) controller.abort();
  const timer = setTimeout(
    () => {
      timedOut = true;
      controller.abort();
    },
    Math.max(1, Math.floor(effectiveMs)),
  );

  const remaining = () => Math.min(deadline?.remaining() ?? Infinity, end - now());
  const check = () => {
    if (controller.signal.aborted || remaining() <= 0) throw reportTimeout();
    deadline?.check();
  };
  const wait = async (ms: number) => {
    const left = remaining();
    if (left <= 0 || controller.signal.aborted) throw reportTimeout();
    await (options.sleep ?? pause)(Math.min(ms, Math.max(0, Math.floor(left))));
    if (ms >= left || controller.signal.aborted) throw reportTimeout();
    check();
  };
  const retry = async <T>(operation: () => Promise<T>): Promise<T> => {
    for (;;) {
      check();
      try {
        return await operation();
      } catch (error) {
        if (controller.signal.aborted || error instanceof AppError) throw error;
        const status = responseStatus(error);
        if (!status || ![429, 502, 503, 504].includes(status)) throw error;
        const delay =
          status === 429
            ? (retryAfter(error, now()) ?? 50 + Math.floor(Math.random() * 51))
            : 50 + Math.floor(Math.random() * 51);
        await wait(delay);
      }
    }
  };
  const cancelLatest = async () => {
    controller.abort();
    if (!latestNextUri) return;
    const cleanup = new AbortController();
    let cleanupTimer: NodeJS.Timeout | undefined;
    const bounded = new Promise<void>((resolve) => {
      cleanupTimer = setTimeout(
        () => {
          cleanup.abort();
          resolve();
        },
        Math.max(1, Math.floor(options.cancelTimeoutMs ?? 1000)),
      );
    });
    try {
      await Promise.race([
        Promise.resolve()
          .then(() => client.cancelUri(latestNextUri!, cleanup.signal))
          .catch(() => {}),
        bounded,
      ]);
    } finally {
      if (cleanupTimer) clearTimeout(cleanupTimer);
    }
  };

  try {
    const base: Query = typeof statement === 'string' ? { query: statement } : statement;
    const query: Query = {
      ...base,
      session: { ...base.session, query_max_run_time: `${effectiveMs}ms` },
      signal: controller.signal,
      pageByPage: true,
    };
    const iterator = await retry(() => client.query(query));
    const pages: QueryResult[] = [];
    let rowCount = 0;
    for (;;) {
      const result = await retry(() => iterator.next());
      const page = result.value;
      latestNextUri = page.nextUri;
      if (page.error) throw new TrinoSqlError(page.error.message, page.error.errorName);
      if (result.done) {
        if (pages.at(-1) !== page) pages.push(page);
        return pages;
      }
      pages.push(page);
      rowCount += page.data?.length ?? 0;
      if (options.maxRows !== undefined && rowCount >= options.maxRows) {
        await cancelLatest();
        return pages;
      }
    }
  } catch (error) {
    if (
      timedOut ||
      controller.signal.aborted ||
      (error instanceof AppError && error.code === 'TIMEOUT') ||
      (error instanceof TrinoSqlError && error.errorName === 'EXCEEDED_TIME_LIMIT')
    ) {
      await cancelLatest();
      throw reportTimeout();
    }
    throw mapError(error, options);
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', abort);
  }
}
