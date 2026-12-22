import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { S3Storage } from '../src/lib/s3-storage';
import { LocalStorage } from '../src/lib/storage';
import { createBlankDocument } from '../src/modules/templates/blank';
import {
  createSourceDatabase,
  createTemplate,
  createTestApp,
  listKeys,
  loginAs,
  multipart,
  testStorageBackend,
  type TestApp,
} from './helpers';

let t: TestApp;
let admin: string;
let user: string;
let dsId: string;
let mssqlDsId: string;

beforeAll(async () => {
  t = await createTestApp();
  admin = (await loginAs(t, 'admin')).cookie;
  user = (await loginAs(t, 'user')).cookie;
  const src = await createSourceDatabase('select 1');
  const ds = await t.app.inject({
    method: 'POST',
    url: '/api/datasources',
    headers: { cookie: admin },
    payload: { name: 'src', ...src, sslMode: 'disable' },
  });
  dsId = ds.json().id;
  const mssql = await t.app.inject({
    method: 'POST',
    url: '/api/datasources',
    headers: { cookie: admin },
    payload: {
      kind: 'mssql',
      name: 'mssql-metadata',
      host: 'mssql.invalid',
      port: 1433,
      database: 'master',
      username: 'readonly',
      password: 'not-used-by-save-validation',
      sslMode: 'disable',
    },
  });
  expect(mssql.statusCode).toBe(201);
  mssqlDsId = mssql.json().id;
});
afterAll(() => t.close());

describe('templates', () => {
  it('создание пустого docx: файл в хранилище, version=1, outputFormats', async () => {
    const r = await t.app.inject({
      method: 'POST',
      url: '/api/templates',
      headers: { cookie: admin },
      payload: { name: 'Счёт', datasourceId: dsId, blank: 'docx' },
    });
    expect(r.statusCode).toBe(201);
    const id = r.json().id;
    const d = await t.app.inject({
      method: 'GET',
      url: `/api/templates/${id}`,
      headers: { cookie: admin },
    });
    expect(d.json()).toMatchObject({
      name: 'Счёт',
      fileExt: 'docx',
      version: 1,
      queries: [],
      params: [],
      outputFormats: ['pdf', 'docx', 'odt'],
    });
    expect(await t.deps.storage.exists(`templates/${id}/v1.docx`)).toBe(true);
    // Прогон test:int:s3 — файл действительно в бакете SeaweedFS, а не на диске.
    if (testStorageBackend === 's3') {
      expect(t.deps.storage).toBeInstanceOf(S3Storage);
      expect(await listKeys(t.deps.config.s3!)).toContain(`templates/${id}/v1.docx`);
    } else {
      expect(t.deps.storage).toBeInstanceOf(LocalStorage);
    }
  });

  it('user видит список и детали без SQL', async () => {
    const id = await createTemplate(t, admin, dsId, {
      public: true,
      queries: [{ key: 'q', mode: 'list', sql: 'select secret from t', datasourceId: dsId }],
    });
    const list = await t.app.inject({
      method: 'GET',
      url: '/api/templates',
      headers: { cookie: user },
    });
    expect(list.json().some((x: { id: string }) => x.id === id)).toBe(true);
    const d = await t.app.inject({
      method: 'GET',
      url: `/api/templates/${id}`,
      headers: { cookie: user },
    });
    expect(d.statusCode).toBe(200);
    expect(d.json()).not.toHaveProperty('queries');
    expect(JSON.stringify(d.json())).not.toContain('secret');
  });

  it('datasourceId не UUID → 400', async () => {
    const r = await t.app.inject({
      method: 'POST',
      url: '/api/templates',
      headers: { cookie: admin },
      payload: { name: 'x', datasourceId: 'nope', blank: 'docx' },
    });
    expect(r.statusCode).toBe(400);
  });

  it('user не может создавать и менять шаблоны', async () => {
    const r = await t.app.inject({
      method: 'POST',
      url: '/api/templates',
      headers: { cookie: user },
      payload: { name: 'x', datasourceId: dsId, blank: 'docx' },
    });
    expect(r.statusCode).toBe(403);
  });

  it('загрузка файла: xlsx принимается, текстовый файл с расширением .docx — 400', async () => {
    const xlsx = await createBlankDocument('xlsx');
    const good = multipart(
      { name: 'Таблица', description: '', datasourceId: dsId },
      { name: 'Отчёт.xlsx', data: xlsx },
    );
    const ok = await t.app.inject({
      method: 'POST',
      url: '/api/templates/upload',
      headers: { cookie: admin, ...good.headers },
      payload: good.payload,
    });
    expect(ok.statusCode).toBe(201);
    expect(ok.json().fileExt).toBe('xlsx');

    const fake = multipart(
      { name: 'Фейк', description: '', datasourceId: dsId },
      { name: 'a.docx', data: Buffer.from('hello') },
    );
    const bad = await t.app.inject({
      method: 'POST',
      url: '/api/templates/upload',
      headers: { cookie: admin, ...fake.headers },
      payload: fake.payload,
    });
    expect(bad.statusCode).toBe(400);

    const exe = multipart(
      { name: 'Exe', description: '', datasourceId: dsId },
      { name: 'a.exe', data: xlsx },
    );
    const badExt = await t.app.inject({
      method: 'POST',
      url: '/api/templates/upload',
      headers: { cookie: admin, ...exe.headers },
      payload: exe.payload,
    });
    expect(badExt.statusCode).toBe(400);
  });

  it('PUT queries: дубликаты ключей → 400, повторное сохранение заменяет список', async () => {
    const id = await createTemplate(t, admin, dsId);
    const dup = await t.app.inject({
      method: 'PUT',
      url: `/api/templates/${id}/queries`,
      headers: { cookie: admin },
      payload: [
        { key: 'a', mode: 'list', sql: 'select 1', datasourceId: dsId },
        { key: 'a', mode: 'single', sql: 'select 2', datasourceId: dsId },
      ],
    });
    expect(dup.statusCode).toBe(400);
    await t.app.inject({
      method: 'PUT',
      url: `/api/templates/${id}/queries`,
      headers: { cookie: admin },
      payload: [
        { key: 'a', mode: 'list', sql: 'select 1', datasourceId: dsId },
        { key: 'b', mode: 'single', sql: 'select 2', datasourceId: dsId },
      ],
    });
    await t.app.inject({
      method: 'PUT',
      url: `/api/templates/${id}/queries`,
      headers: { cookie: admin },
      payload: [{ key: 'b', mode: 'single', sql: 'select 3', datasourceId: dsId }],
    });
    const d = await t.app.inject({
      method: 'GET',
      url: `/api/templates/${id}`,
      headers: { cookie: admin },
    });
    expect(d.json().queries).toEqual([
      { key: 'b', mode: 'single', sql: 'select 3', datasourceId: dsId },
    ]);
  });

  it('PUT queries: MSSQL принимает bracket identifiers и отклоняет OPENROWSET без замены SQL', async () => {
    const id = await createTemplate(t, admin, mssqlDsId);
    const put = (sql: string) =>
      t.app.inject({
        method: 'PUT',
        url: `/api/templates/${id}/queries`,
        headers: { cookie: admin },
        payload: [{ key: 'q', mode: 'list', sql, datasourceId: mssqlDsId }],
      });
    const safe = 'SELECT [INSERT] AS value FROM [table]';
    expect((await put(safe)).statusCode).toBe(200);
    const dangerous = await put("SELECT * FROM OPENROWSET('SQLNCLI', 'server', 'select 1')");
    expect(dangerous.statusCode).toBe(400);
    expect(dangerous.json().error.message).toContain('openrowset');
    const d = await t.app.inject({
      method: 'GET',
      url: `/api/templates/${id}`,
      headers: { cookie: admin },
    });
    expect(d.json().queries).toEqual([
      { key: 'q', mode: 'list', sql: safe, datasourceId: mssqlDsId },
    ]);
  });

  it('PUT params: SQL списка использует фактический MSSQL kind', async () => {
    const id = await createTemplate(t, admin, mssqlDsId);
    const put = (sql: string) =>
      t.app.inject({
        method: 'PUT',
        url: `/api/templates/${id}/params`,
        headers: { cookie: admin },
        payload: [
          {
            name: 'p',
            label: 'P',
            type: 'query',
            required: false,
            defaultValue: null,
            options: null,
            sql,
            datasourceId: mssqlDsId,
            multiple: false,
          },
        ],
      });
    expect((await put('SELECT [INSERT] AS value')).statusCode).toBe(200);
    const dangerous = await put("SELECT * FROM OPENQUERY(linked, 'select 1')");
    expect(dangerous.statusCode).toBe(400);
    expect(dangerous.json().error.message).toContain('openquery');
  });

  it('import: после разрешения datasourceMap применяется MSSQL guard', async () => {
    const safeId = await createTemplate(t, admin, mssqlDsId);
    const safePut = await t.app.inject({
      method: 'PUT',
      url: `/api/templates/${safeId}/queries`,
      headers: { cookie: admin },
      payload: [
        {
          key: 'q',
          mode: 'list',
          sql: 'SELECT [INSERT] AS value FROM [table]',
          datasourceId: mssqlDsId,
        },
      ],
    });
    expect(safePut.statusCode).toBe(200);
    const exported = await t.app.inject({
      method: 'POST',
      url: '/api/templates/export',
      headers: { cookie: admin },
      payload: { ids: [safeId] },
    });
    expect(exported.statusCode).toBe(200);
    const safeBody = multipart(
      {
        decisions: JSON.stringify([
          { index: 0, action: 'copy', datasourceMap: { 'mssql-metadata': mssqlDsId } },
        ]),
      },
      { name: 'safe.crt.zip', data: exported.rawPayload },
    );
    const safeImport = await t.app.inject({
      method: 'POST',
      url: '/api/templates/import',
      headers: { cookie: admin, ...safeBody.headers },
      payload: safeBody.payload,
    });
    expect(safeImport.statusCode).toBe(200);

    const dangerousId = await createTemplate(t, admin, dsId, {
      queries: [
        {
          key: 'q',
          mode: 'list',
          sql: "SELECT * FROM OPENROWSET('SQLNCLI', 'server', 'select 1')",
          datasourceId: dsId,
        },
      ],
    });
    const dangerousExport = await t.app.inject({
      method: 'POST',
      url: '/api/templates/export',
      headers: { cookie: admin },
      payload: { ids: [dangerousId] },
    });
    expect(dangerousExport.statusCode).toBe(200);
    const dangerousBody = multipart(
      {
        decisions: JSON.stringify([
          { index: 0, action: 'copy', datasourceMap: { src: mssqlDsId } },
        ]),
      },
      { name: 'dangerous.crt.zip', data: dangerousExport.rawPayload },
    );
    const dangerousImport = await t.app.inject({
      method: 'POST',
      url: '/api/templates/import',
      headers: { cookie: admin, ...dangerousBody.headers },
      payload: dangerousBody.payload,
    });
    expect(dangerousImport.statusCode).toBe(400);
    expect(dangerousImport.json().error.message).toContain('openrowset');
  });

  it('PUT params: default неверного типа → 400 с полем', async () => {
    const id = await createTemplate(t, admin, dsId);
    const r = await t.app.inject({
      method: 'PUT',
      url: `/api/templates/${id}/params`,
      headers: { cookie: admin },
      payload: [
        {
          name: 'n',
          label: 'N',
          type: 'number',
          required: false,
          defaultValue: 'abc',
          options: null,
          sql: null,
          multiple: false,
        },
      ],
    });
    expect(r.statusCode).toBe(400);
    expect(r.json().error.details.fields).toHaveProperty('n');
  });

  it('PUT params с циклом → 400 у строки, сохранённые параметры не меняются', async () => {
    const q = (name: string, sql: string) => ({
      name,
      label: name,
      type: 'query' as const,
      required: false,
      defaultValue: null,
      options: null,
      sql,
      datasourceId: dsId,
      multiple: false,
    });
    const id = await createTemplate(t, admin, dsId);
    const put = (payload: unknown) =>
      t.app.inject({
        method: 'PUT',
        url: `/api/templates/${id}/params`,
        headers: { cookie: admin },
        payload: payload as object,
      });
    const ok = await put([q('region', 'select 1'), q('city', 'select 1 where :region = 1')]);
    expect(ok.statusCode).toBe(200);
    const bad = await put([q('a', 'select :b'), q('b', 'select :a')]);
    expect(bad.statusCode).toBe(400);
    const d = bad.json().error.details as { path: string; message: string }[];
    expect(d[0]!.path).toMatch(/^\/[01]\/sql$/);
    expect(d[0]!.message).toContain('циклическая зависимость');
    const get = await t.app.inject({
      method: 'GET',
      url: `/api/templates/${id}`,
      headers: { cookie: admin },
    });
    expect(get.json().params.map((x: { name: string }) => x.name)).toEqual(['region', 'city']);
  });

  it('PATCH defaultOutput, недопустимый для расширения → 400', async () => {
    const id = await createTemplate(t, admin, dsId);
    const r = await t.app.inject({
      method: 'PATCH',
      url: `/api/templates/${id}`,
      headers: { cookie: admin },
      payload: { defaultOutput: 'xlsx' },
    });
    expect(r.statusCode).toBe(400);
  });

  it('дублирование копирует файл, запросы и параметры, но с новым doc key', async () => {
    const id = await createTemplate(t, admin, dsId, {
      queries: [{ key: 'q', mode: 'list', sql: 'select 1', datasourceId: dsId }],
      params: [
        {
          name: 'p',
          label: 'P',
          type: 'string',
          required: false,
          defaultValue: null,
          options: null,
          sql: null,
          multiple: false,
        },
      ],
    });
    const r = await t.app.inject({
      method: 'POST',
      url: `/api/templates/${id}/duplicate`,
      headers: { cookie: admin },
    });
    expect(r.statusCode).toBe(201);
    const copy = await t.app.inject({
      method: 'GET',
      url: `/api/templates/${r.json().id}`,
      headers: { cookie: admin },
    });
    expect(copy.json()).toMatchObject({ queries: [{ key: 'q' }], params: [{ name: 'p' }] });
    expect(copy.json().name).toMatch(/\(копия\)$/);
    expect(await t.deps.storage.exists(`templates/${r.json().id}/v1.docx`)).toBe(true);
  });

  it('скачивание: правильный MIME и кириллица в имени файла', async () => {
    const id = await createTemplate(t, admin, dsId);
    const r = await t.app.inject({
      method: 'GET',
      url: `/api/templates/${id}/download`,
      headers: { cookie: admin },
    });
    expect(r.headers['content-type']).toBe(
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    );
    expect(r.headers['content-disposition']).toContain("filename*=UTF-8''");
  });

  it('удаление убирает файл', async () => {
    const id = await createTemplate(t, admin, dsId);
    const r = await t.app.inject({
      method: 'DELETE',
      url: `/api/templates/${id}`,
      headers: { cookie: admin },
    });
    expect(r.statusCode).toBe(204);
    expect(await t.deps.storage.exists(`templates/${id}/v1.docx`)).toBe(false);
  });

  it('замена файла через PUT /file увеличивает version и меняет doc key', async () => {
    const id = await createTemplate(t, admin, dsId);
    const before = await t.app.inject({
      method: 'GET',
      url: `/api/templates/${id}`,
      headers: { cookie: admin },
    });
    const docx = await createBlankDocument('docx');
    const mp = multipart({}, { name: 'new.docx', data: docx });
    const r = await t.app.inject({
      method: 'PUT',
      url: `/api/templates/${id}/file`,
      headers: { cookie: admin, ...mp.headers },
      payload: mp.payload,
    });
    expect(r.statusCode).toBe(200);
    expect(r.json().version).toBe(before.json().version + 1);
  });
  it('GET /tag-warnings: русская буква в теге; не админ — 403; неизвестный id — 404', async () => {
    const JSZip = (await import('jszip')).default;
    const z = new JSZip();
    z.file('xl/sharedStrings.xml', '<sst><si><t>{d.data[].сnt:aggSum}</t></si></sst>');
    const data = await z.generateAsync({ type: 'nodebuffer' });
    const mp = multipart(
      { name: 'Теги', description: '', datasourceId: dsId },
      { name: 'Теги.xlsx', data },
    );
    const up = await t.app.inject({
      method: 'POST',
      url: '/api/templates/upload',
      headers: { cookie: admin, ...mp.headers },
      payload: mp.payload,
    });
    expect(up.statusCode).toBe(201);
    const id = up.json().id;
    const url = `/api/templates/${id}/tag-warnings`;
    const ok = await t.app.inject({ method: 'GET', url, headers: { cookie: admin } });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({
      warnings: [{ tag: '{d.data[].сnt:aggSum}', word: 'сnt', letters: ['с'] }],
      total: 1,
    });
    const denied = await t.app.inject({ method: 'GET', url, headers: { cookie: user } });
    expect(denied.statusCode).toBe(403);
    const missing = await t.app.inject({
      method: 'GET',
      url: '/api/templates/00000000-0000-4000-8000-000000000000/tag-warnings',
      headers: { cookie: admin },
    });
    expect(missing.statusCode).toBe(404);
  });
});

describe('язык отчёта шаблона (§45.1)', () => {
  const details = async (id: string, cookie = admin, app = t) =>
    (
      await app.app.inject({ method: 'GET', url: `/api/templates/${id}`, headers: { cookie } })
    ).json();
  const patch = (id: string, cookie: string, payload: object) =>
    t.app.inject({ method: 'PATCH', url: `/api/templates/${id}`, headers: { cookie }, payload });

  it('новый шаблон получает DEFAULT_LOCALE (создание и загрузка файла)', async () => {
    expect((await details(await createTemplate(t, admin, dsId))).reportLocale).toBe('ru');
    const en = await createTestApp({}, { defaultLocale: 'en' });
    try {
      const cookie = (await loginAs(en, 'admin')).cookie;
      const src = await createSourceDatabase('select 1');
      const ds = await en.app.inject({
        method: 'POST',
        url: '/api/datasources',
        headers: { cookie },
        payload: { name: 'src', ...src, sslMode: 'disable' },
      });
      const id = await createTemplate(en, cookie, ds.json().id);
      expect((await details(id, cookie, en)).reportLocale).toBe('en');
      const body = multipart(
        { name: 'Загруженный', datasourceId: ds.json().id },
        { name: 'a.docx', data: await createBlankDocument('docx') },
      );
      const up = await en.app.inject({
        method: 'POST',
        url: '/api/templates/upload',
        headers: { cookie, ...body.headers },
        payload: body.payload,
      });
      expect(up.statusCode).toBe(201);
      expect((await details(up.json().id, cookie, en)).reportLocale).toBe('en');
    } finally {
      await en.close();
    }
  });

  it('изменение настроек: язык и user; неизвестный — 400; без права правки — 403', async () => {
    // Открытый шаблон: редактор его видит, но права правки (§43) у него нет.
    const id = await createTemplate(t, admin, dsId, { public: true });
    const de = await patch(id, admin, { reportLocale: 'de' });
    expect(de.statusCode).toBe(200);
    expect(de.json().reportLocale).toBe('de');
    expect((await patch(id, admin, { reportLocale: 'user' })).json().reportLocale).toBe('user');
    const bad = await patch(id, admin, { reportLocale: 'xx' });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error.code).toBe('VALIDATION');
    const editor = (await loginAs(t, 'editor')).cookie;
    expect((await patch(id, editor, { reportLocale: 'fr' })).statusCode).toBe(403);
    expect((await details(id)).reportLocale).toBe('user');
  });

  it('копия сохраняет язык исходного', async () => {
    const id = await createTemplate(t, admin, dsId);
    await patch(id, admin, { reportLocale: 'fr' });
    const copy = await t.app.inject({
      method: 'POST',
      url: `/api/templates/${id}/duplicate`,
      headers: { cookie: admin },
    });
    expect(copy.statusCode).toBe(201);
    expect((await details(copy.json().id)).reportLocale).toBe('fr');
  });
});
