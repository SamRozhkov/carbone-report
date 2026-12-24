import { describe, expect, it, vi } from 'vitest';
import type { DatasourceConnection } from '../adapter';
import { mssqlPoolConfig, testMssqlConnection } from './connection';

const connection: DatasourceConnection = {
  kind: 'mssql',
  host: 'db.internal',
  port: 1433,
  database: 'reports',
  username: 'reader',
  password: 'super-secret-password',
  sslMode: 'verify',
  sslCa: null,
};

describe('mssqlPoolConfig', () => {
  it('disable отключает encryption', () => {
    expect(mssqlPoolConfig({ ...connection, sslMode: 'disable' }).options).toMatchObject({
      encrypt: false,
      trustServerCertificate: false,
      useUTC: true,
    });
  });

  it('require включает encryption без проверки сертификата', () => {
    expect(mssqlPoolConfig({ ...connection, sslMode: 'require' }).options).toMatchObject({
      encrypt: true,
      trustServerCertificate: true,
    });
  });

  it('verify проверяет сертификат системными корнями', () => {
    expect(mssqlPoolConfig(connection).options).toMatchObject({
      encrypt: true,
      trustServerCertificate: false,
    });
    expect(mssqlPoolConfig(connection).options?.cryptoCredentialsDetails).toBeUndefined();
  });

  it('verify передаёт дополнительный CA', () => {
    expect(mssqlPoolConfig({ ...connection, sslCa: 'PEM' }).options).toMatchObject({
      encrypt: true,
      trustServerCertificate: false,
      cryptoCredentialsDetails: { ca: 'PEM' },
    });
  });

  it('ограничивает Tedious pool пятью соединениями и отключает lossy native JSON pre-parsing', () => {
    expect(mssqlPoolConfig(connection).pool).toMatchObject({ min: 0, max: 5 });
    expect(mssqlPoolConfig(connection).parseJSON).toBe(false);
  });
});

describe('testMssqlConnection', () => {
  it('выполняет SELECT 1 и закрывает проверочный pool', async () => {
    const request = { query: vi.fn().mockResolvedValue({}) };
    const pool = {
      connect: vi.fn().mockResolvedValue(undefined),
      request: () => request,
      close: vi.fn().mockResolvedValue(undefined),
    };

    await expect(testMssqlConnection(connection, 'en', () => pool as never)).resolves.toEqual({
      ok: true,
    });
    expect(request.query).toHaveBeenCalledWith('SELECT 1');
    expect(pool.close).toHaveBeenCalledOnce();
  });

  it('сохраняет локализованное сообщение ошибки сертификата', async () => {
    const error = Object.assign(new Error('self-signed certificate'), {
      code: 'DEPTH_ZERO_SELF_SIGNED_CERT',
    });
    const pool = {
      connect: vi.fn().mockRejectedValue(error),
      close: vi.fn().mockResolvedValue(undefined),
    };

    const result = await testMssqlConnection(connection, 'ru', () => pool as never);
    expect(result).toMatchObject({ ok: false });
    if (!result.ok) expect(result.message).toContain('сертификат не прошёл проверку');
    expect(pool.close).toHaveBeenCalledOnce();
  });

  it('не возвращает пароль в ошибке подключения', async () => {
    const pool = {
      connect: vi.fn().mockRejectedValue(new Error(`login failed: ${connection.password}`)),
      close: vi.fn().mockResolvedValue(undefined),
    };

    const result = await testMssqlConnection(connection, 'en', () => pool as never);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.message).not.toContain(connection.password);
      expect(result.message).toContain('[redacted]');
    }
  });
});
