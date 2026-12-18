# План: несколько подключений данных на шаблон

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Запросы шаблона и варианты параметров «SQL-список» могут выполняться в разных подключениях `datasources`; подключение шаблона становится умолчанием для новых запросов.

**Architecture:** В `template_queries` и `template_params` добавляется `datasource_id` (миграция `0018`). Исполнитель запросов группирует запросы по подключению (глобальная группировка: одна транзакция `REPEATABLE READ READ ONLY` на источник на запуск) и получает пулы через существующий `deps.sources`. Манифест переноса шаблонов переходит на версию 2 (имена подключений у запросов/параметров), импорт принимает v1 и v2. В UI редактора у каждого запроса и SQL-параметра появляется селект подключения.

**Tech Stack:** TypeScript 5.9 (ESM), Fastify 5 + zod, Drizzle ORM / PostgreSQL 17, vitest (юнит + testcontainers), React 19 + Gravity UI, i18next (7 каталогов в `packages/shared/src/i18n/*.json`).

**Spec:** `docs/superpowers/specs/2026-12-11-multi-datasource-design.md` — план реализует её дословно; при расхождении верен спек.

## Global Constraints

- Код и комментарии — на русском, в стиле соседних файлов; типы строгие, без `any`.
- Документация — парами RU/EN: `README.md` ↔ `README.en.md`; проверка `pnpm docs:check`.
- Каждая новая строка интерфейса/ошибки — во всех 7 каталогах `packages/shared/src/i18n/*.json` (`ru`, `en`, `es`, `pt-BR`, `fr`, `de`, `zh-CN`); проверка `pnpm i18n:check`. Не-русские переводы делаются по аналогии (как существующие ключи), вычитка носителями не требуется.
- Миграция БД — `apps/api/drizzle/0018_query_datasources.sql` (нумерация продолжает `0017_report_locale.sql`).
- Манифест переноса: `TRANSFER_FORMAT_VERSION` → `2`; импорт обязан принимать архивы версий 1 и 2.
- Общие лимиты не меняются: `QUERY_TIMEOUT_MS`, `QUERY_MAX_ROWS`, `REPORT_TIMEOUT_MS`, `MAX_PARAM_OPTIONS`.
- Проверки после каждой задачи: `pnpm typecheck`, `pnpm lint`, `pnpm test` (и `pnpm --filter @carbone-reports/api test:int` там, где указано; нужен Docker).
- Коммиты — после каждой задачи, сообщения в стиле репозитория (`feat(api): …`, `feat(web): …`, `docs: …`).

## Review Focus

1. **Чередование подключений у запросов (A, B, A)** — все запросы к одному источнику делят одну транзакцию `REPEATABLE READ` (снимок источника един на запуск), результат собирается по ключам независимо от порядка выполнения → тесты Task 3.
2. **SQL-список параметра со ссылкой `:parent`, чьи варианты считаются в другом подключении** — значение родителя передаётся bind-параметром, варианты ребёнка считаются в его собственном подключении → тест Task 11.
3. **Архив переноса v1 (без полей подключений у запросов)** — загружается; всем запросам и SQL-параметрам проставляется подключение шаблона → тест Task 7.
4. **Отсутствующее или неоднозначное имя подключения в архиве** — для каждого уникального имени отдельный выбор в диалоге загрузки; без выбора — `400 import.datasourceRequired` → тесты Task 7.
5. **Подключение, используемое только запросом или параметром (не шаблоном)** — удаление отклоняется `409 datasource.inUse` → тест Task 2.

---

### Task 1: Общие типы — `datasourceId` у запросов и параметров

**Files:**
- Modify: `packages/shared/src/index.ts`
- Test: `packages/shared/src/index.test.ts`

**Interfaces:**
- Produces: `TemplateQuery` = `{ key, sql, mode, datasourceId: string }` (`datasourceId: z.uuid()` обязателен); `TemplateParamFields` += опциональный `datasourceId: z.uuid()`; в `refineTemplateParam`: `type === 'query'` без `datasourceId` → issue `v:param.datasourceRequired`, при ином типе с заданным `datasourceId` → issue `v:param.datasourceForbidden`. `RunQueryBody` (где объявлен в этом файле) += `datasourceId: z.uuid().optional()`.

- [ ] **Step 1: Написать падающие тесты в `packages/shared/src/index.test.ts`**

```ts
it('TemplateQuery: datasourceId обязателен', () => {
  expect(TemplateQuery.safeParse({ key: 'q', sql: 'select 1', mode: 'list' }).success).toBe(false);
  expect(TemplateQuery.safeParse({ key: 'q', sql: 'select 1', mode: 'list', datasourceId: crypto.randomUUID() }).success).toBe(true);
});
it('параметр query: datasourceId обязателен; прочим типам запрещён', () => {
  expect(TemplateParam.safeParse({ name: 'p', label: 'P', type: 'query', required: true, sql: 'select 1' }).success).toBe(false);
  expect(TemplateParam.safeParse({ name: 'p', label: 'P', type: 'query', required: true, sql: 'select 1', datasourceId: crypto.randomUUID() }).success).toBe(true);
  expect(TemplateParam.safeParse({ name: 'p', label: 'P', type: 'string', required: true, datasourceId: crypto.randomUUID() }).success).toBe(false);
});
```

- [ ] **Step 2: Прогнать — убедиться, что падают**

Run: `pnpm --filter @carbone-reports/shared test`
Expected: FAIL (параметры без `datasourceId` парсятся)

- [ ] **Step 3: Реализовать изменения схем в `packages/shared/src/index.ts`**

- [ ] **Step 4: Прогнать — зелёно**

Run: `pnpm --filter @carbone-reports/shared test && pnpm --filter @carbone-reports/shared typecheck`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add packages/shared/src/index.ts packages/shared/src/index.test.ts
git commit -m "feat(shared): datasourceId в запросах и параметрах шаблона"
```

---

### Task 2: Схема БД, миграция 0018, запрет удаления используемого подключения

**Files:**
- Modify: `apps/api/src/db/schema.ts` (`templateQueries` ~строка 247, `templateParams` ~строка 262)
- Create: `apps/api/drizzle/0018_query_datasources.sql` (+ запись в `apps/api/drizzle/meta/_journal.json`)
- Modify: `apps/api/src/modules/datasources/routes.ts:77-91` (DELETE `/api/datasources/:id`)
- Modify: фикстуры/хелперы создания запросов и параметров в `apps/api/test/` (поиск: `insert(templateQueries)` / `templateQueries)` в тестах), `scripts/demo-seed.ts` (создаёт запросы демо-шаблона)

**Interfaces:**
- Produces: колонки `template_queries.datasource_id` (NOT NULL, FK → datasources, `ON DELETE RESTRICT`) и `template_params.datasource_id (NULL для типов без SQL, NOT NULL-инвариант для type='query' через CHECK `type <> 'query' OR datasource_id IS NOT NULL`)`; удаление подключения бросает `409 datasource.inUse`, если подключение используется шаблоном, запросом или параметром.

- [ ] **Step 1: Добавить колонки в drizzle-схему (`schema.ts`)**

`templateQueries`: `datasourceId: uuid('datasource_id').notNull().references(() => datasources.id, { onDelete: 'restrict' })`. `templateParams`: `datasourceId: uuid('datasource_id').references(() => datasources.id, { onDelete: 'restrict' })`.

- [ ] **Step 2: Сгенерировать миграцию и привести к принятому виду**

Run: `pnpm --filter @carbone-reports/api db:generate`
Сгенерированный файл переименовать в `0018_query_datasource.sql` (ожидаемое содержимое: `ADD COLUMN`, `UPDATE … FROM templates`, `SET NOT NULL` у `template_queries`, оба FK, CHECK у `template_params`); синхронно поправить `tag`/`name` записи в `meta/_journal.json`. Сгенерированный SQL сверить с намерением и при необходимости поправить вручную (drizzle не генерирует UPDATE данных).

- [ ] **Step 3: Написать падающий тест на удаление используемого только запросом подключения**

В существующий файл тестов маршрутов подключений или datasources-части интеграционных тестов (`apps/api/test/`): создать datasource, шаблон с запросом на нём, шаблону сменить `datasource_id` на другое подключение, затем `DELETE /api/datasources/:id` первого → ожидание `409` с кодом `datasource.inUse`.

- [ ] **Step 4: Расширить проверку в `datasources/routes.ts`**

В DELETE-обработчик добавить два запроса: `.select({ id: templateQueries.id }).from(templateQueries).where(eq(templateQueries.datasourceId, req.params.id)).limit(1)` и аналог по `templateParams` (только строки с `datasourceId != null`), каждый → `throw conflict('datasource.inUse')`.

- [ ] **Step 5: Обновить фикстуры и хелперы тестов API + `scripts/demo-seed.ts`**

Всем создаваемым запросам добавить `datasourceId` (шаблона), параметрам типа `query` — тоже. Без этого `pnpm typecheck` и тесты не соберутся.

- [ ] **Step 6: Прогнать проверки**

Run: `pnpm typecheck && pnpm lint && pnpm test`
Expected: PASS (юнит; интеграционные поднимут миграцию на свежей БД — Task 11 окончательно проверит `test:int`)

- [ ] **Step 7: Commit**

```bash
git add apps/api/src/db/schema.ts apps/api/drizzle apps/api/src/modules/datasources/routes.ts apps/api/test scripts/demo-seed.ts
git commit -m "feat(api): datasource_id у запросов и параметров, миграция 0018"
```

---

### Task 3: Исполнитель — резолвер подключений и глобальная группировка

**Files:**
- Modify: `apps/api/src/modules/queries/executor.ts`
- Test: `apps/api/src/modules/queries/executor.test.ts`

**Interfaces:**
- Consumes: `AppDeps['sources']` (`{ get(id): Promise<{ pool, name }> }`).
- Produces:
  - `export interface SourceResolver { get(id: string): Promise<{ pool: pg.Pool; name: string }> }`
  - `export function groupBySource<T extends { datasourceId: string }>(items: T[]): Array<{ datasourceId: string; items: T[] }>` — стабильная глобальная группировка, порядок групп — по первому появлению, порядок внутри группы исходный.
  - `runQueries(sources: SourceResolver, queries: TemplateQuery[], params, limits): Promise<QueryResult[]>` — результат в исходном порядке `queries` (собирать через индекс/ключ, порядок выполнения между группами может отличаться).
  - `loadParamOptions(sources: SourceResolver, items: { def: TemplateParam; params: Record<string, ParamValue>; datasourceId: string }[], limits, stop?)` — последовательное выполнение групп по первому появлению; `stop` проверяется после каждого пункта, при срабатывании оставшиеся группы не выполняются.
  - `previewQuery(pool, sourceName, sql, params, limits)` — без изменений.

- [ ] **Step 1: Переписать существующие тесты `executor.test.ts` на резолвер и добавить новые**

Новые тесты (фейковые пулы — по образцу существующего `fakePool()`):
```ts
it('runQueries: глобальная группировка — одна транзакция на источник при чередовании A,B,A', …)
// запросы [a1, b1, a2] (datasourceId: a, b, a): пул a получает ровно один BEGIN … ROLLBACK на оба запроса, пул b — один; результаты — в исходном порядке [a1, b1, a2]
it('runQueries: резолвер запрашивается один раз на уникальный источник', …)
it('loadParamOptions: стоп после битого предка останавливает поздние группы', …)
// items [A(предок, значение битое), B(ребёнок)]: stop вернул true после первого пункта → у пула B connect не вызывался
```
Существующие тесты `runQueries`/`loadParamOptions` перевести с `(pool, 'src', …)` на резолвер, возвращающий фейковый пул для любого id (семантика не меняется).

- [ ] **Step 2: Прогнать — падают**

Run: `pnpm --filter @carbone-reports/api test -- executor`
Expected: FAIL (сигнатуры не существуют)

- [ ] **Step 3: Реализовать в `executor.ts`**

План тела: `assertReadOnly` для всех пунктов до первого подключения (как сейчас); `groupBySource`; для каждой группы `const { pool, name } = await sources.get(group.datasourceId)` и существующее тело `withReadOnly`; `runQueries` собирает `QueryResult[]` и возвращает в исходном порядке; `loadParamOptions` выполняет группы последовательно, накапливает `out`, после каждого пункта — `stop?.(...)`, при `true` — выход без выполнения оставшихся групп. Проверки срока (`deadline.check`, `beforeQuery`) — без изменений.

- [ ] **Step 4: Прогнать — зелёно**

Run: `pnpm --filter @carbone-reports/api test -- executor && pnpm --filter @carbone-reports/api typecheck`
Expected: тесты — PASS; typecheck **падает** в `param-options.ts` и `reports/service.ts` (вызовы изменились) — это Task 4 и Task 5, там он станет зелёным

- [ ] **Step 5: Commit**

```bash
git add apps/api/src/modules/queries/executor.ts apps/api/src/modules/queries/executor.test.ts
git commit -m "feat(api): группировка запросов по подключениям в исполнителе"
```

---

### Task 4: Варианты параметров по подключениям

**Files:**
- Modify: `apps/api/src/modules/queries/param-options.ts:38,124` (`validateQueryParams`, `optionsForParam`)
- Test: тесты `param-options` в `apps/api/src/modules/queries/` (существующие файлы `*.test.ts` рядом; при отсутствии — создать `param-options.test.ts`)

**Interfaces:**
- Consumes: `loadParamOptions(sources, items, limits, stop?)` и `SourceResolver` из Task 3; `deps.sources` реализует `SourceResolver`.
- Produces: `validateQueryParams` и `optionsForParam` больше не обращаются к `full.row.datasourceId`; пункты передаются с `datasourceId: def.datasourceId!`.

- [ ] **Step 1: Обновить/написать тесты**

```ts
it('validateQueryParams: каждый список считается в своём подключении', …)
// два параметра query с разным datasourceId → резолвер получил оба id, пулы вызваны каждый со своим SQL
it('optionsForParam: варианты ребёнка считаются в его подключении при родителе на другом', …)
```

- [ ] **Step 2: Прогнать — падают**

Run: `pnpm --filter @carbone-reports/api test -- param-options`
Expected: FAIL

- [ ] **Step 3: Реализовать в `param-options.ts`**

Убрать `deps.sources.get(full.row.datasourceId)`; в `loadParamOptions` передавать `deps.sources` и `items.map((def) => ({ def, params: resolved, datasourceId: def.datasourceId! }))` (в `optionsForParam` — `params` вместо `resolved`). Логика `waitingFor`/`bad` без изменений.

- [ ] **Step 4: Прогнать — зелёно**

Run: `pnpm --filter @carbone-reports/api test -- param-options && pnpm --filter @carbone-reports/api typecheck`
Expected: PASS, кроме известного падения `reports/service.ts` (Task 5)

- [ ] **Step 5: Commit**

```bash
git add apps/api/src/modules/queries/param-options.ts apps/api/src/modules/queries/*.test.ts
git commit -m "feat(api): варианты параметров по подключениям"
```

---

### Task 5: Сбор отчёта, превью SQL, сохранение запросов/параметров

**Files:**
- Modify: `apps/api/src/modules/reports/service.ts:41-47` (`collect`)
- Modify: `apps/api/src/modules/reports/routes.ts:339-351` (превью SQL) и импорт `RunQueryBody`
- Modify: `apps/api/src/modules/templates/routes.ts:599-628,630-658` (PUT queries/params), `insertTemplate` (~строка 155, проброс полей при вставке запросов/параметров)
- Modify: DTO пользователя в `apps/api/src/modules/templates/service.ts` (~строка 232 и далее; где параметрам обнуляется `sql` — обнулить `datasourceId`)
- Test: `apps/api/src/modules/reports/routes.test.ts` (или соседний существующий), `apps/api/src/modules/templates/routes.test.ts` (или соседний)

**Interfaces:**
- Produces: `POST /api/templates/:id/queries/run` принимает `{ sql, params, datasourceId? }` — превью в указанном подключении (по умолчанию — `full.row.datasourceId`); PUT queries/params отклоняют несуществующий `datasourceId` (`400 notFound.datasource` через `ensureDatasource`); пользовательский DTO параметров не содержит `datasourceId`.

- [ ] **Step 1: Написать падающие тесты**

```ts
it('превью SQL: datasourceId из тела выбирает подключение', …)   // резолвер/sources.get вызван с переданным id
it('превью SQL: без datasourceId — подключение шаблона', …)
it('PUT queries: несуществующий datasourceId → 400 notFound.datasource', …)
it('PUT params: параметру query с несуществующим datasourceId → 400', …)
it('DTO пользователя: у параметров нет datasourceId', …)
```

- [ ] **Step 2: Прогнать — падают**

Run: `pnpm --filter @carbone-reports/api test -- routes`
Expected: FAIL

- [ ] **Step 3: Реализовать**

- `collect`: `runQueries(deps.sources, full.queries, params, limits)` вместо разрешения одного пула (строка 41 — удалить `deps.sources.get(full.row.datasourceId)`).
- Превью: `const dsId = req.body.datasourceId ?? full.row.datasourceId; const { pool, name } = await deps.sources.get(dsId);` — `ensureDatasource`-проверка не нужна: `sources.get` сам бросает понятную ошибку для неизвестного id (поведение совпадает с текущим).
- PUT queries: перед транзакцией `for (const q of req.body) await ensureDatasource(q.datasourceId);` PUT params: то же для `p.type === 'query'` с `p.datasourceId!`.
- DTO пользователя: где `sql: null` — добавить `datasourceId: null`.

- [ ] **Step 4: Прогнать — зелёно**

Run: `pnpm typecheck && pnpm lint && pnpm test`
Expected: PASS (весь монорепозиторий)

- [ ] **Step 5: Commit**

```bash
git add apps/api/src/modules/reports apps/api/src/modules/templates
git commit -m "feat(api): сбор отчёта по подключениям, превью и сохранение с datasourceId"
```

---

### Task 6: Экспорт — манифест версии 2

**Files:**
- Modify: `packages/shared/src/template-transfer.ts` (`TRANSFER_FORMAT_VERSION`, `TransferQuery`, `TransferParam`, `TransferTemplate`, `TransferExtraDatasource`)
- Modify: `apps/api/src/modules/templates/transfer/export.ts`
- Test: `apps/api/src/modules/templates/transfer/export.test.ts`

**Interfaces:**
- Produces:
  - `TRANSFER_FORMAT_VERSION = 2`; `TransferQuery` += `datasource: z.string().min(1).max(200).nullable()` (имя подключения; `null` = подключение шаблона); `TransferParam` = `TemplateParamFields.omit({ datasourceId: true }).extend({ sortOrder: SortOrder, datasource: z.string().min(1).max(200).nullable() }).strict().superRefine(refineTemplateParam)`; `TransferExtraDatasource = z.strictObject({ name, host?, port?, database?, username?, sslMode? })`; `TransferTemplate` += `extraDatasources: z.array(TransferExtraDatasource).optional()`.
  - Экспорт: у запроса/параметра `datasource` = имя, если отличается от подключения шаблона, иначе `null`; `extraDatasources` — уникальные прочие задействованные подключения (admin — с настройками, editor — только `name`).

- [ ] **Step 1: Написать падающие тесты в `export.test.ts`**

```ts
it('манифест v2: имя подключения у запроса с нешаблонным источником', …)
// шаблон на dsA, запрос на dsB → queries[0].datasource === 'B', extraDatasources содержит B (у admin — с host/port/database/username/sslMode)
it('манифест v2: запрос на подключении шаблона → datasource null и без extraDatasources', …)
it('манифест v2: SQL-параметр на другом подключении переносит имя', …)
it('архив редактора: extraDatasources без настроек подключения (только name)', …)
```

- [ ] **Step 2: Прогнать — падают**

Run: `pnpm --filter @carbone-reports/api test -- export`
Expected: FAIL (поля отсутствуют / версия 1)

- [ ] **Step 3: Реализовать**

- Схемы в `template-transfer.ts` — по Interfaces; `TransferManifest` остаётся строгим v2 (экспорт и нормализованный импорт пользуются им).
- `runExport`: после загрузки `qs`/`ps` собрать `Set` задействованных id (`row.datasourceId` + `q.datasourceId` + `p.datasourceId` для `type === 'query'`), одним `inArray` выбрать `datasources`, построить мапу `id → row`; имя через мапу; `extraDatasources` — все задействованные, кроме подключения шаблона, в порядке первого появления; блоки подключений для `withConnection` — как у текущего `datasource` (host, port, database, username, sslMode).

- [ ] **Step 4: Прогнать — зелёно**

Run: `pnpm --filter @carbone-reports/api test -- export && pnpm --filter @carbone-reports/shared test`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add packages/shared/src/template-transfer.ts apps/api/src/modules/templates/transfer/export.ts apps/api/src/modules/templates/transfer/export.test.ts
git commit -m "feat(api): манифест переноса шаблонов v2 с подключениями запросов"
```

---

### Task 7: Импорт — архивы v1 и v2, сопоставление подключений

**Files:**
- Modify: `packages/shared/src/template-transfer.ts` (`ImportDecision`, `ImportPreviewItem`/`ImportPreview`, ленивая схема парсинга + `normalizeTransferManifest`)
- Modify: `apps/api/src/modules/templates/transfer/archive.ts:168-205` (`parseManifest`)
- Modify: `apps/api/src/modules/templates/transfer/import.ts` (превью, `resolveDecisions`, применение)
- Test: `apps/api/src/modules/templates/transfer/import.test.ts`

**Interfaces:**
- Consumes: v2-структуры из Task 6.
- Produces:
  - `TransferManifestLoose` — схема парсинга: `formatVersion: z.union([z.literal(1), z.literal(2)])`, новые поля (`queries[].datasource`, `params[].datasource`, `extraDatasources`) опциональны; `normalizeTransferManifest(loose): TransferManifest` — заполняет `datasource: null`, где отсутствует.
  - `ImportPreviewItem`: вместо `datasource`/`datasourceMatch` — `datasources: Array<{ name: string; match: string | null; connection: TransferExtraDatasource | null }>` (уникальные имена: подключение шаблона + имена из запросов/параметров; `match` — единственный локальный источник с таким именем или `null`; `connection` — из блока настроек архива, для editor-архивов `null`).
  - `ImportDecision`: вместо `datasourceId` — `datasourceMap: z.record(z.string().min(1).max(200), z.uuid('v:invalidDatasourceId').transform((id) => id.toLowerCase())).optional()`.
  - `ResolvedDecision.datasourceMap: Record<string, string>` (имя архива → локальный id); `resolveDecisions` требует записи для каждого имени шаблона (`400 import.datasourceRequired` с параметром `name` — имени подключения) и валидирует значения по `ctx.datasourceIds` (`409 import.datasourceGone`).

- [ ] **Step 1: Написать падающие тесты в `import.test.ts`**

```ts
it('архив v1 загружается: запросам и SQL-параметрам проставляется подключение шаблона', …)
it('архив v2: сопоставление по имени для каждого подключения отдельно', …)      // dsB → выбранный id попадает в template_queries
it('preview: уникальные имена подключений с match при единственном совпадении', …)
it('decision без записи для имени → 400 import.datasourceRequired', …)
it('decision со ссылкой на удалённый источник → 409 import.datasourceGone', …)
```
(Адаптировать под существующие хелперы файла: `manifestFor`, `invalid`, `manifestEntry`.)

- [ ] **Step 2: Прогнать — падают**

Run: `pnpm --filter @carbone-reports/api test -- import`
Expected: FAIL

- [ ] **Step 3: Реализовать**

- `archive.ts`: `parseManifest` парсит `TransferManifestLoose`; при прочих `formatVersion` — существующая ошибка `import.formatVersion`; после валидации — `normalizeTransferManifest`.
- `import.ts` превью: собрать имена шаблона (дефолт + непустые `datasource` запросов и параметров, порядок первого появления); `match` через `lookup.datasourcesByName`; `connection` — из `t.datasource`/соответствующего `extraDatasources` (только если там есть настройки).
- `resolveDecisions`: проверка карты (см. Interfaces).
- Применение (`runImport`/создание и обновление): для каждой строки запроса `datasourceId = map[q.datasource ?? defaultName]`; аналогично для параметров `type === 'query'`; значения `map` уже провалидированы — вставка без дополнительных проверок.

- [ ] **Step 4: Прогнать — зелёно**

Run: `pnpm --filter @carbone-reports/api test -- import && pnpm typecheck`
Expected: PASS (веб пока не обновлён — typecheck веба упадёт на ImportDialog/decision-типах; это Task 9, зафиксировать в нём)

- [ ] **Step 5: Commit**

```bash
git add packages/shared/src/template-transfer.ts apps/api/src/modules/templates/transfer
git commit -m "feat(api): импорт архивов v1 и v2, сопоставление подключений по именам"
```

---

### Task 8: Веб-редактор — селекты подключений

**Files:**
- Modify: `apps/web/src/api/endpoints.ts` (тип тела `runQuery`)
- Modify: `apps/web/src/pages/admin/template-editor/editorState.ts` (фабрики новых запросов/параметров)
- Modify: `apps/web/src/pages/admin/template-editor/DataTab.tsx`
- Modify: `apps/web/src/pages/admin/template-editor/ChartsTab.tsx` (~строка 194, вызов `runQuery`)
- Modify: `apps/web/src/pages/admin/template-editor/ParamsTab.tsx`
- Modify: `apps/web/src/pages/admin/template-editor/SettingsTab.tsx` (подпись + пояснение)
- Test: `DataTab.test.tsx`, `ParamsTab.test.tsx`, `SettingsTab.test.tsx`, `TemplateEditorPage.test.tsx` (существующие файлы рядом)

**Interfaces:**
- Consumes: `GET /api/datasources/options` → `api.datasources.options(): Promise<DatasourceOption[]>` ({ id, name }); типы `TemplateQuery`/`TemplateParam` из shared (Task 1).
- Produces: новый запрос создаётся с `datasourceId = template.datasourceId`; новый параметр `query` — тоже; `runQuery` отправляет `datasourceId` выбранного запроса; смена селекта правит локальное состояние вкладки (сохранение — существующими PUT).

- [ ] **Step 1: Написать падающие тесты**

```ts
// DataTab: у запроса селект с опциями подключений, изменение меняет datasourceId в сохраняемом массиве
it('DataTab: у запроса выбор подключения', …)
it('DataTab: новый запрос — с подключением шаблона', …)
it('ParamsTab: у параметра query селект подключения', …)
it('ChartsTab: превью запускает SQL в подключении запроса', …) // тело запроса к /queries/run содержит datasourceId запроса
it('SettingsTab: подпись «подключение по умолчанию» с пояснением', …)
```

- [ ] **Step 2: Прогнать — падают**

Run: `pnpm --filter @carbone-reports/web test -- DataTab`
Expected: FAIL

- [ ] **Step 3: Реализовать**

- Список подключений загрузить один раз на страницу редактора (React Query, как соседние данные; источник — `api.datasources.options()`), прокинуть во вкладки через props/контекст по образцу существующего.
- `DataTab`: `Select` из uikit рядом с ключом/режимом; опции — имена подключений; значение — `query.datasourceId`.
- `ParamsTab`: селект показывается при `type === 'query'`.
- `ChartsTab`: найти запрос по ключу и передать его `datasourceId` в `api.templates.runQuery`.
- `SettingsTab`: i18n-ключи `editor.settings.datasourceDefault` («Подключение по умолчанию») и `editor.settings.datasourceDefaultHint` (пояснение, что существующие запросы не меняются) — добавить во все 7 каталогов (Task 10 проверит).
- `editorState.ts`: фабрики новых запроса/параметра ставят `datasourceId` шаблона.

- [ ] **Step 4: Прогнать — зелёно**

Run: `pnpm --filter @carbone-reports/web test && pnpm --filter @carbone-reports/web typecheck`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add apps/web/src
git commit -m "feat(web): выбор подключения у запросов и параметров шаблона"
```

---

### Task 9: Веб-диалог загрузки — сопоставление нескольких подключений

**Files:**
- Modify: `apps/web/src/pages/admin/ImportDialog.tsx` (+ `ImportDialog.test.tsx`)

**Interfaces:**
- Consumes: `ImportPreviewItem.datasources[]` и `ImportDecision.datasourceMap` из Task 7; `api.datasources.options()`.
- Produces: для каждого уникального имени подключения архива — `Select` локального подключения; начальное значение — `match`; в решение уходит `datasourceMap: { [имя]: id }` для всех имён (без пропусков, иначе сервер ответит `400`).

- [ ] **Step 1: Написать падающие тесты в `ImportDialog.test.tsx`**

```ts
it('архив с двумя подключениями: для каждого имени свой выбор', …)
it('решение содержит datasourceMap по всем именам', …)
it('единственный локальный источник с таким именем подставлен автоматически', …)
```

- [ ] **Step 2: Прогнать — падают**

Run: `pnpm --filter @carbone-reports/web test -- ImportDialog`
Expected: FAIL

- [ ] **Step 3: Реализовать в `ImportDialog.tsx`**

Заменить единственный селект источника на блок «подключения»: для каждого элемента `item.datasources` — строка с именем из архива (для admin — реквизиты из `connection`) и `Select` локальных подключений; состояние — `Record<имя, id>` внутри решения по шаблону; загрузка решения блокируется, пока не выбраны все имена (как сейчас блокируется отсутствие выбора источника).

- [ ] **Step 4: Прогнать — зелёно**

Run: `pnpm --filter @carbone-reports/web test && pnpm typecheck && pnpm lint`
Expected: PASS (весь монорепозиторий)

- [ ] **Step 5: Commit**

```bash
git add apps/web/src/pages/admin/ImportDialog.tsx apps/web/src/pages/admin/ImportDialog.test.tsx
git commit -m "feat(web): сопоставление нескольких подключений при загрузке шаблонов"
```

---

### Task 10: i18n и документация

**Files:**
- Modify: `packages/shared/src/i18n/*.json` (7 каталогов; если ключи ещё не добавлены в Task 8/9 — здесь)
- Modify: `README.md`, `README.en.md` (разделы «Редактор шаблона», «Параметр "SQL-список"», «Перенос шаблонов между средами»), `CHANGELOG.md` (`[Unreleased]`)

**Interfaces:**
- Produces: все новые ключи интерфейса и ошибок (`v:param.datasourceRequired`, `v:param.datasourceForbidden` и UI-ключи из Task 8/9) присутствуют в 7 каталогах; документация описывает выбор подключения у запроса/параметра, формат архива v2 и совместимость v1.

- [ ] **Step 1: Добавить ключи и документацию**

- Ключи: метка селекта «Подключение» (data/params), «Подключение по умолчанию» и пояснение в настройках, подписи блока подключений в диалоге загрузки; сообщения валидации `v:param.datasourceRequired` («у параметра со списком из запроса задайте подключение») и `v:param.datasourceForbidden`. Английский — как у соседних ключей; остальные языки — по аналогии (проектная практика: переводы не вычитаны носителями).
- README (RU и EN зеркально): в описании вкладки «Данные» — выбор подключения у каждого запроса; в «SQL-список» — выбор подключения у параметра и возможность ссылаться на параметры других подключений; в «Перенос шаблонов» — v2, имена подключений у запросов/параметров, `extraDatasources`, загрузка архивов v1.
- CHANGELOG: `[Unreleased]` → «Добавлено»: несколько подключений данных у одного шаблона (выбор подключения у каждого запроса и SQL-списка параметра), формат переноса шаблонов v2 с обратной совместимостью загрузки v1.

- [ ] **Step 2: Прогнать проверки локализации и документов**

Run: `pnpm i18n:check && pnpm docs:check && pnpm exec prettier --write README.md README.en.md CHANGELOG.md packages/shared/src/i18n`
Expected: PASS (исправить расхождения пар RU/EN по подсказкам скриптов)

- [ ] **Step 3: Полный прогон**

Run: `pnpm typecheck && pnpm lint && pnpm test`
Expected: PASS

- [ ] **Step 4: Commit**

```bash
git add packages/shared/src/i18n README.md README.en.md CHANGELOG.md
git commit -m "docs: несколько подключений на шаблон — i18n, README, CHANGELOG"
```

---

### Task 11: Интеграционные тесты с двумя PostgreSQL

**Files:**
- Create: `apps/api/test/multi-datasource.int.test.ts`
- Modify: `apps/api/package.json` (скрипт `test:int:s3` — добавить файл в перечень, строка 13)

**Interfaces:**
- Consumes: хелперы интеграционных тестов из соседних файлов `apps/api/test/*.int.test.ts` (поднятие приложения, контейнеры).
- Produces: `multi-datasource.int.test.ts` — сценарии ниже проходят на local- и s3-бэкендах хранилища.

- [ ] **Step 1: Написать тесты (TDD против Task 2–7; ожидается PASS — это регресс-прогон нового поведения целиком)**

```ts
it('отчёт с запросами к двум подключениям собирает данные обоих источников', …)
// контейнеры pg1, pg2 (образ postgres:17-alpine, как в существующих тестах); источники ds1→pg1, ds2→pg2;
// шаблон: q1 (ds1) читает таблицу в pg1, q2 (ds2) — в pg2; рендер PDF завершается, текст обоих значений находится в PDF
it('SQL-список параметра на другом подключении со ссылкой на родителя', …)
// parent (ds1), child (ds2, sql '… where id = :parent'): варианты child при заданном parent берутся из pg2
it('смена подключения шаблона не меняет подключения существующих запросов', …)
// PATCH meta с новым datasourceId → template_queries.datasource_id прежние
```

- [ ] **Step 2: Прогнать**

Run: `pnpm --filter @carbone-reports/api test:int`
Expected: PASS (поднимает PostgreSQL/Redis/S3 в testcontainers; нужен Docker)

- [ ] **Step 3: Добавить файл в `test:int:s3` и прогнать**

Run: `TEST_STORAGE_BACKEND=s3 pnpm --filter @carbone-reports/api run test:int:s3`
Expected: PASS

- [ ] **Step 4: Commit**

```bash
git add apps/api/test/multi-datasource.int.test.ts apps/api/package.json
git commit -m "test(api): интеграционные тесты нескольких подключений"
```

---

### Task 12 (опционально): E2E-сценарий

**Files:**
- Modify: `e2e/tests/admin-data.spec.ts` (или новый `e2e/tests/multi-datasource.spec.ts`)

- [ ] **Step 1: Проверить доступность demo-БД в e2e-стеке** (`demo-db` в `docker-compose.yml` доступен API; учётные данные — `demo/initdb` и `DEMO_DB_PASSWORD`). Если подключение невозможно без изменения стека — задачу пропустить, отметив в коммите Task 11 достаточным покрытием.

- [ ] **Step 2: Сценарий**: второй источник данных указывает на demo-БД; шаблон с запросами к двум источникам; формирование отчёта через UI завершается просмотром PDF.

- [ ] **Step 3: Прогнать**: `pnpm stack:demo && pnpm e2e`
Expected: PASS

- [ ] **Step 4: Commit** (если реализовано)

```bash
git add e2e/tests
git commit -m "test(e2e): отчёт с запросами к двум подключениям"
```
