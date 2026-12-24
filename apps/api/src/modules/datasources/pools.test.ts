import { describe, expect, it, vi } from 'vitest';
import type { Config } from '../../config';
import type { Db } from '../../db/client';
import type { DatasourceRow } from '../../db/schema';
import { encryptSecret } from '../../lib/crypto';
import { createSourcePools } from './pools';
import { certErrorMessage, sslOptions } from './postgresql/connection';

describe('sslOptions', () => {
  it('disable → false', () => expect(sslOptions('disable', null)).toBe(false));
  it('require → без проверки', () =>
    expect(sslOptions('require', null)).toEqual({ rejectUnauthorized: false }));
  it('verify без CA → проверка по системным корням', () =>
    expect(sslOptions('verify', null)).toEqual({ rejectUnauthorized: true }));
  it('verify с CA → ca передаётся', () =>
    expect(sslOptions('verify', 'PEM')).toEqual({ rejectUnauthorized: true, ca: 'PEM' }));
});

describe('certErrorMessage', () => {
  it('ошибка сертификата получает понятный префикс', () => {
    const e = Object.assign(new Error('self-signed certificate'), {
      code: 'DEPTH_ZERO_SELF_SIGNED_CERT',
    });
    expect(certErrorMessage(e)).toBe('сертификат не прошёл проверку: self-signed certificate');
  });
  it('прочие ошибки — как есть', () => {
    expect(certErrorMessage(new Error('connection refused'))).toBe('connection refused');
  });
});

describe('SourcePools', () => {
  it('возвращает PostgreSQL-адаптер, кэширует его и пересоздаёт после invalidate', async () => {
    const encryptionKey = Buffer.alloc(32, 1);
    const row: DatasourceRow = {
      id: '11111111-1111-1111-1111-111111111111',
      kind: 'postgresql',
      name: 'Основной',
      host: 'localhost',
      port: 5432,
      database: 'reports',
      username: 'reader',
      passwordEnc: encryptSecret('secret', encryptionKey),
      catalog: null,
      schema: null,
      sslMode: 'disable',
      sslCa: null,
      createdAt: new Date('2026-12-22T00:00:00Z'),
    };
    const db = {
      select: () => ({ from: () => ({ where: async () => [row] }) }),
    } as unknown as Db;
    const pools = createSourcePools({
      db,
      config: { encryptionKey } as Config,
    });

    const first = await pools.get(row.id);
    expect(first.name).toBe('Основной');
    expect(first.adapter.kind).toBe('postgresql');
    expect(await pools.get(row.id)).toBe(first);

    await pools.invalidate(row.id);
    const second = await pools.get(row.id);
    expect(second.adapter).not.toBe(first.adapter);
    await pools.closeAll();
  });

  it('выбирает Trino-адаптер без пароля и закрывает его при invalidate/closeAll', async () => {
    const encryptionKey = Buffer.alloc(32, 3);
    const row: DatasourceRow = {
      id: '33333333-3333-3333-3333-333333333333',
      kind: 'trino',
      name: 'Trino',
      host: 'localhost',
      port: 8080,
      database: null,
      username: 'reader',
      passwordEnc: null,
      catalog: 'tpch',
      schema: 'tiny',
      sslMode: 'disable',
      sslCa: null,
      createdAt: new Date('2026-12-23T00:00:00Z'),
    };
    const db = {
      select: () => ({ from: () => ({ where: async () => [row] }) }),
    } as unknown as Db;
    const pools = createSourcePools({ db, config: { encryptionKey } as Config });

    const first = await pools.get(row.id);
    expect(first.adapter.kind).toBe('trino');
    const close = vi.spyOn(first.adapter, 'close');
    await pools.invalidate(row.id);
    expect(close).toHaveBeenCalledOnce();

    const second = await pools.get(row.id);
    expect(second.adapter).not.toBe(first.adapter);
    const closeAll = vi.spyOn(second.adapter, 'close');
    await pools.closeAll();
    expect(closeAll).toHaveBeenCalledOnce();
  });

  it('выбирает MSSQL-адаптер и закрывает его при invalidate/closeAll', async () => {
    const encryptionKey = Buffer.alloc(32, 2);
    const row: DatasourceRow = {
      id: '22222222-2222-2222-2222-222222222222',
      kind: 'mssql',
      name: 'MSSQL',
      host: 'localhost',
      port: 1433,
      database: 'reports',
      username: 'reader',
      passwordEnc: encryptSecret('secret', encryptionKey),
      catalog: null,
      schema: null,
      sslMode: 'disable',
      sslCa: null,
      createdAt: new Date('2026-12-22T00:00:00Z'),
    };
    const db = {
      select: () => ({ from: () => ({ where: async () => [row] }) }),
    } as unknown as Db;
    const pools = createSourcePools({ db, config: { encryptionKey } as Config });

    const first = await pools.get(row.id);
    expect(first.adapter.kind).toBe('mssql');
    const close = vi.spyOn(first.adapter, 'close');
    await pools.invalidate(row.id);
    expect(close).toHaveBeenCalledOnce();

    const second = await pools.get(row.id);
    expect(second.adapter).not.toBe(first.adapter);
    const closeAll = vi.spyOn(second.adapter, 'close');
    await pools.closeAll();
    expect(closeAll).toHaveBeenCalledOnce();
  });
});
