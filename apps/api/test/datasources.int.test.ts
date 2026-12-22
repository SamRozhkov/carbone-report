import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { datasources, templateQueries, templates } from '../src/db/schema';
import { decryptSecret } from '../src/lib/crypto';
import { text } from '../src/lib/errors';
import {
  createSourceDatabase,
  createTestApp,
  loginAs,
  type SourceConn,
  type TestApp,
} from './helpers';

let t: TestApp;
let admin: string;
let user: string;
let src: SourceConn;
beforeAll(async () => {
  t = await createTestApp();
  admin = (await loginAs(t, 'admin')).cookie;
  user = (await loginAs(t, 'user')).cookie;
  src = await createSourceDatabase(
    "create table items(id int, price numeric, d date); insert into items values (1, 9.5, '2026-01-31');",
  );
});
afterAll(() => t.close());

const body = () => ({ name: 'Склад', ...src, sslMode: 'disable' });

async function querySource(id: string, sql: string) {
  const { adapter, name } = await t.deps.sources.get(id);
  return adapter.withReadOnly(name, 5000, (session) =>
    session.execute({ what: text('sql.query', { key: 'test' }), sql, params: {}, limit: 10 }),
  );
}

describe('datasources', () => {
  it('user → 403', async () => {
    const r = await t.app.inject({
      method: 'GET',
      url: '/api/datasources',
      headers: { cookie: user },
    });
    expect(r.statusCode).toBe(403);
  });

  it('создание без пароля → 400', async () => {
    const { password: _, ...noPass } = body();
    const r = await t.app.inject({
      method: 'POST',
      url: '/api/datasources',
      headers: { cookie: admin },
      payload: noPass,
    });
    expect(r.statusCode).toBe(400);
  });

  it('создание, пароль не возвращается и хранится зашифрованным', async () => {
    const r = await t.app.inject({
      method: 'POST',
      url: '/api/datasources',
      headers: { cookie: admin },
      payload: body(),
    });
    expect(r.statusCode).toBe(201);
    expect(r.json().kind).toBe('postgresql');
    expect(r.json()).not.toHaveProperty('password');
    expect(r.json()).not.toHaveProperty('passwordEnc');
    const list = await t.app.inject({
      method: 'GET',
      url: '/api/datasources',
      headers: { cookie: admin },
    });
    // Пароль контейнера совпадает с логином ('test'), поэтому проверяем ключи, а не подстроку.
    for (const item of list.json()) {
      expect(item).not.toHaveProperty('password');
      expect(item).not.toHaveProperty('passwordEnc');
    }
    const options = await t.app.inject({
      method: 'GET',
      url: '/api/datasources/options',
      headers: { cookie: admin },
    });
    expect(options.json()).toEqual([{ id: r.json().id, name: 'Склад', kind: 'postgresql' }]);
    const [row] = await t.deps.db.select().from(datasources).where(eq(datasources.id, r.json().id));
    expect(row!.passwordEnc).not.toBe(src.password);
    expect(decryptSecret(row!.passwordEnc, t.deps.config.encryptionKey)).toBe(src.password);
  });

  it('проверка соединения: успешная и с неверным паролем', async () => {
    const ok = await t.app.inject({
      method: 'POST',
      url: '/api/datasources/test',
      headers: { cookie: admin },
      payload: body(),
    });
    expect(ok.json()).toEqual({ ok: true });
    const bad = await t.app.inject({
      method: 'POST',
      url: '/api/datasources/test',
      headers: { cookie: admin },
      payload: { ...body(), password: 'wrong' },
    });
    expect(bad.json().ok).toBe(false);
    expect(bad.json().message).toMatch(/password|парол/i);
  });

  it('пул применяет парсеры типов: numeric → number, date → строка', async () => {
    const created = await t.app.inject({
      method: 'POST',
      url: '/api/datasources',
      headers: { cookie: admin },
      payload: body(),
    });
    const r = await querySource(created.json().id, 'select price, d from items');
    expect(r.rows[0]).toEqual({ price: 9.5, d: '2026-01-31' });
  });

  it('bigint за пределами 2^53 остаётся строкой без потери точности', async () => {
    const created = await t.app.inject({
      method: 'POST',
      url: '/api/datasources',
      headers: { cookie: admin },
      payload: body(),
    });
    const r = await querySource(
      created.json().id,
      'select 9007199254740993::int8 as big, 42::int8 as small, 12345678901234567890.5::numeric as huge',
    );
    expect(r.rows[0]).toEqual({
      big: '9007199254740993',
      small: 42,
      huge: '12345678901234567890.5',
    });
  });

  it('PATCH без пароля сохраняет старый пароль, проверка по id проходит', async () => {
    const created = await t.app.inject({
      method: 'POST',
      url: '/api/datasources',
      headers: { cookie: admin },
      payload: body(),
    });
    const id = created.json().id;
    const { password: _, ...noPass } = body();
    const upd = await t.app.inject({
      method: 'PATCH',
      url: `/api/datasources/${id}`,
      headers: { cookie: admin },
      payload: { ...noPass, name: 'Склад 2' },
    });
    expect(upd.json().name).toBe('Склад 2');
    const test = await t.app.inject({
      method: 'POST',
      url: `/api/datasources/${id}/test`,
      headers: { cookie: admin },
    });
    expect(test.json()).toEqual({ ok: true });
  });

  it('PATCH с новым паролем сбрасывает закэшированный пул', async () => {
    const created = await t.app.inject({
      method: 'POST',
      url: '/api/datasources',
      headers: { cookie: admin },
      payload: body(),
    });
    const id = created.json().id;
    const first = await t.deps.sources.get(id);
    await querySource(id, 'select 1');
    await t.app.inject({
      method: 'PATCH',
      url: `/api/datasources/${id}`,
      headers: { cookie: admin },
      payload: { ...body(), password: 'wrong' },
    });
    const second = await t.deps.sources.get(id);
    expect(second.adapter).not.toBe(first.adapter);
    await expect(querySource(id, 'select 1')).rejects.toThrow();
  });

  it('удаление: 204, затем пул недоступен (404)', async () => {
    const created = await t.app.inject({
      method: 'POST',
      url: '/api/datasources',
      headers: { cookie: admin },
      payload: body(),
    });
    const id = created.json().id;
    await t.deps.sources.get(id);
    const del = await t.app.inject({
      method: 'DELETE',
      url: `/api/datasources/${id}`,
      headers: { cookie: admin },
    });
    expect(del.statusCode).toBe(204);
    await expect(t.deps.sources.get(id)).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });
  });

  it('удаление источника, используемого шаблоном → 409', async () => {
    const created = await t.app.inject({
      method: 'POST',
      url: '/api/datasources',
      headers: { cookie: admin },
      payload: body(),
    });
    const id = created.json().id;
    await t.deps.db.insert(templates).values({
      name: 'T',
      datasourceId: id,
      fileExt: 'docx',
      filePath: 'templates/x.docx',
      docKey: 'k1',
    });
    const del = await t.app.inject({
      method: 'DELETE',
      url: `/api/datasources/${id}`,
      headers: { cookie: admin },
    });
    expect(del.statusCode).toBe(409);
  });

  it('удаление источника, используемого только запросом → 409', async () => {
    const created = await t.app.inject({
      method: 'POST',
      url: '/api/datasources',
      headers: { cookie: admin },
      payload: body(),
    });
    const id = created.json().id;
    const other = await t.app.inject({
      method: 'POST',
      url: '/api/datasources',
      headers: { cookie: admin },
      payload: { ...body(), name: 'Склад 2' },
    });
    const [tpl] = await t.deps.db
      .insert(templates)
      .values({
        name: 'T',
        datasourceId: id,
        fileExt: 'docx',
        filePath: 'templates/q.docx',
        docKey: 'k2',
      })
      .returning();
    // Запрос создан в подключении шаблона, затем шаблон переведён на другое:
    // первое подключение использует только запрос.
    await t.deps.db.insert(templateQueries).values({
      templateId: tpl!.id,
      key: 'q',
      sql: 'select 1',
      mode: 'list',
      datasourceId: id,
      sortOrder: 0,
    });
    await t.deps.db
      .update(templates)
      .set({ datasourceId: other.json().id })
      .where(eq(templates.id, tpl!.id));
    const del = await t.app.inject({
      method: 'DELETE',
      url: `/api/datasources/${id}`,
      headers: { cookie: admin },
    });
    expect(del.statusCode).toBe(409);
    expect(del.json().error).toMatchObject({ code: 'CONFLICT' });
  });

  it('удаление несуществующего → 404', async () => {
    const r = await t.app.inject({
      method: 'DELETE',
      url: '/api/datasources/00000000-0000-0000-0000-000000000000',
      headers: { cookie: admin },
    });
    expect(r.statusCode).toBe(404);
  });

  it('sslMode и sslCa сохраняются и возвращаются; CA без verify → 400 с полем sslCa', async () => {
    const pem = '-----BEGIN CERTIFICATE-----\nAA\n-----END CERTIFICATE-----';
    const ok = await t.app.inject({
      method: 'POST',
      url: '/api/datasources',
      headers: { cookie: admin },
      payload: { ...body(), sslMode: 'verify', sslCa: pem },
    });
    expect(ok.statusCode).toBe(201);
    expect(ok.json()).toMatchObject({ sslMode: 'verify', sslCa: pem });
    const bad = await t.app.inject({
      method: 'POST',
      url: '/api/datasources',
      headers: { cookie: admin },
      payload: { ...body(), sslMode: 'require', sslCa: pem },
    });
    expect(bad.statusCode).toBe(400);
    expect(JSON.stringify(bad.json())).toContain('sslCa');
  });

  it('старая форма тела ({ ssl: true } без sslMode) → 400 VALIDATION, а не тихий disable', async () => {
    const { sslMode: _, ...legacy } = body();
    const r = await t.app.inject({
      method: 'POST',
      url: '/api/datasources',
      headers: { cookie: admin },
      payload: { ...legacy, ssl: true },
    });
    expect(r.statusCode).toBe(400);
    expect(r.json().error.code).toBe('VALIDATION');
    expect(JSON.stringify(r.json())).toContain('sslMode');
  });
});
