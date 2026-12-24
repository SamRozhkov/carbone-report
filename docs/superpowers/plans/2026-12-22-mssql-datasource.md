# Microsoft SQL Server Datasource Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Добавить полноценный MSSQL-источник данных с отчётами, параметрами, multi-datasource, схемой и AI, не меняя поведение PostgreSQL.

**Architecture:** Общий registry возвращает `SourceAdapter`; PostgreSQL и MSSQL инкапсулируют подключение, read-only session, execute/check/probe/introspection. Общий executor сохраняет группировку по `datasourceId`, порядок результатов, deadline и сбор данных.

**Tech Stack:** Node 22, TypeScript, Fastify, Drizzle, Zod, PostgreSQL/`pg`, MSSQL/`mssql` (Tedious), Vitest, Testcontainers, React.

**Spec:** `docs/superpowers/specs/2026-12-22-mssql-datasource-design.md`

## Global Constraints

- Trino, Node 24, Windows/Entra/Kerberos и native ODBC не входят в работу.
- Старые клиенты без `kind` создают PostgreSQL; существующие записи мигрируют с `kind='postgresql'`.
- Только один read-only оператор; значения параметров передаются bind/input, не интерполяцией.
- PostgreSQL сохраняет `REPEATABLE READ READ ONLY`, `$n`, pg-cursor, SQLSTATE и introspection.
- MSSQL использует Node 22-compatible `mssql`/Tedious, `REPEATABLE READ` + rollback, read-only DB login.
- Манифест переноса остаётся v2; секреты не попадают в DTO, логи и ошибки.
- Каждая задача: RED перед production-изменением, GREEN после, отдельный commit и review gate.
- Команды запускать с Node 22: `export PATH="/Users/sam/.nvm/versions/node/v22.17.0/bin:$PATH"`.

## Review Focus

- Старый клиент без `kind` и база на 0019: PostgreSQL остаётся default, 0020 не пропускается — Task 1.
- T-SQL с `[brackets]`, comments/Unicode и внешними функциями: guard различает безопасный и опасный код — Task 3.
- `NULL`, пустой/большой array, повторный `:param`: ни одно значение не интерполируется, пустой array не падает — Task 4.
- DATE/DATETIME/DATETIMEOFFSET и unsafe BIGINT/DECIMAL на хостах с разной timezone — Task 4.
- Timeout/truncation/обрыв соединения во время streaming: cancel, rollback и destroy без повторного использования — Task 4.

---

### Task 1: Тип источника и миграция 0020

**Files:**
- Modify: `packages/shared/src/index.ts:345-396`, `packages/shared/src/index.test.ts`
- Modify: `apps/api/src/db/schema.ts:100-111`, `apps/api/test/db.int.test.ts`
- Create: `apps/api/drizzle/0020_datasource_kind.sql`, `apps/api/drizzle/meta/0020_snapshot.json`
- Modify: `apps/api/drizzle/meta/_journal.json`

**Interfaces:**
- Produces: `DatasourceKind = z.enum(['postgresql', 'mssql'])`; `DatasourceBody` принимает `kind`, default `postgresql`; `DatasourceDto` и `DatasourceOption` содержат обязательный `kind`.
- Produces: `DatasourceRow.kind: DatasourceKind`; остальные datasource FK не меняются.

- [ ] **Step 1: Write failing shared tests**

Добавить cases: body без `kind` → `postgresql`; `kind:'mssql'` сохраняется; DTO/options отдают kind; неизвестный kind отклоняется. Добавить integration regression: БД на 0019 → текущие миграции создают `datasources.kind`, все существующие rows имеют `postgresql`.

- [ ] **Step 2: Verify RED**

Run: `pnpm --filter @carbone-reports/shared test && pnpm --filter @carbone-reports/api exec vitest run --config vitest.int.config.ts test/db.int.test.ts`
Expected: FAIL по отсутствию `kind` и колонки после upgrade.

- [ ] **Step 3: Implement schema and migration**

Обновить Zod/Drizzle. Сгенерировать `0020_datasource_kind` через `pnpm --filter @carbone-reports/api db:generate --name datasource_kind`; SQL добавляет `kind text NOT NULL DEFAULT 'postgresql'` и CHECK двух значений. Проверить `journal.when(0020) > journal.when(0019)`.

- [ ] **Step 4: Verify GREEN and compatibility**

Run команды Step 2 и `pnpm typecheck`.
Expected: PASS; старые fixtures без kind проходят как PostgreSQL.

- [ ] **Step 5: Commit**

```bash
git add packages/shared/src/index.ts packages/shared/src/index.test.ts apps/api/src/db/schema.ts apps/api/test/db.int.test.ts apps/api/drizzle
 git commit -m "feat: тип подключения и миграция datasource kind"
```

### Task 2: SourceAdapter и перенос PostgreSQL

**Files:**
- Create: `apps/api/src/modules/datasources/adapter.ts`
- Create: `apps/api/src/modules/datasources/postgresql/{index,connection,session,introspect}.ts`
- Modify: `apps/api/src/modules/datasources/pools.ts`, `apps/api/src/modules/datasources/routes.ts`
- Modify: `apps/api/src/modules/queries/executor.ts`, `apps/api/src/modules/schema/routes.ts`, `apps/api/src/deps.ts`
- Test: `apps/api/src/modules/datasources/pools.test.ts`, `apps/api/src/modules/queries/executor.test.ts`, `apps/api/test/{executor,multi-datasource,schema}.int.test.ts`

**Interfaces:**
- Produces `SourceAdapter`:

```ts
interface SourceAdapter {
  readonly kind: DatasourceKind;
  testConnection(locale?: Locale): Promise<{ ok: true } | { ok: false; message: string }>;
  withReadOnly<T>(sourceName: string, timeoutMs: number, fn: (session: SourceSession) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}
```

- Produces `SourceSession.execute({ what, sql, params, limit, deadline })`, `.check(input)`, `.probe(input)`, `.listTables(search?: string)`, `.describeTable(ref: string)`; execute возвращает `{ columns, rows, truncated }`.
- Produces внутренний `DatasourceConnection`: kind/host/port/database/username/password/sslMode/sslCa.
- `SourcePools.get(id): Promise<{ adapter: SourceAdapter; name: string }>`; executor и schema routes используют только этот контракт.

- [ ] **Step 1: Write failing adapter contract tests**

В pools/executor tests заменить ожидание raw `pg.Pool` на fake `SourceAdapter`; добавить test, что `runQueries` вызывает `withReadOnly` и `session.execute`, а schema routes — `session.introspect`. Сохранить assertions для grouping, errors и результатов.

- [ ] **Step 2: Verify RED**

Run: `pnpm --filter @carbone-reports/api exec vitest run src/modules/datasources/pools.test.ts src/modules/queries/executor.test.ts`
Expected: FAIL — registry/executor всё ещё возвращают и принимают raw pg pool.

- [ ] **Step 3: Extract PostgreSQL without behavior changes**

Перенести текущие poolConfig/TLS/test, withReadOnly/cursor/guard, check/probe и `schema/introspect.ts` в PostgreSQL-адаптер. `pools.ts` оставляет cache/invalidate/closeAll и выбирает PostgreSQL-адаптер. Удалить pg imports из общего executor/schema routes; не переписывать алгоритмы.

- [ ] **Step 4: Verify GREEN and PostgreSQL regression**

Run: `pnpm --filter @carbone-reports/api test && pnpm --filter @carbone-reports/api exec vitest run --config vitest.int.config.ts test/executor.int.test.ts test/multi-datasource.int.test.ts test/schema.int.test.ts`
Expected: все PASS, включая read-only, timeout и multi-source.

- [ ] **Step 5: Commit**

```bash
git add apps/api/src/modules/datasources apps/api/src/modules/queries apps/api/src/modules/schema apps/api/src/deps.ts apps/api/test
 git commit -m "refactor(api): PostgreSQL source adapter"
```

### Task 3: Dialect-neutral save validation и T-SQL compiler

**Files:**
- Modify: `packages/shared/src/sql-readonly.ts`, `packages/shared/src/sql-scan.ts`, `packages/shared/src/index.ts`
- Test: `packages/shared/src/sql-readonly.test.ts`, `packages/shared/src/index.test.ts`
- Create: `apps/api/src/modules/datasources/mssql/sql-params.ts`, `apps/api/src/modules/datasources/mssql/sql-params.test.ts`
- Modify: `apps/api/src/modules/templates/routes.ts`, `apps/api/src/modules/templates/service.ts`, `apps/api/src/modules/templates/transfer/import.ts`
- Test: `apps/api/src/modules/templates/routes.test.ts`, `apps/api/test/templates.int.test.ts`

**Interfaces:**
- Produces: `checkReadOnlySql(sql, dialect: 'postgresql' | 'mssql' | 'generic' = 'postgresql')`.
- Shared Zod использует `generic`; API mutation/import после разрешения `datasourceId` вызывает guard конкретного kind.
- Produces: `compileMssqlParams(sql, values): { text: string; inputs: Array<{ name: string; value: MssqlInputValue }> }`.

- [ ] **Step 1: Write failing security/compiler tests**

Cases: MSSQL разрешает `SELECT [INSERT] FROM [table]` и `OPENJSON`, но отклоняет `OPENROWSET`, `OPENDATASOURCE`, `OPENQUERY`, `xp_cmdshell`, `sp_executesql`, `WAITFOR`, `EXEC`, `SET`, `DBCC`, `BACKUP`, `RESTORE`, `SHUTDOWN`, `RECONFIGURE`, DML и multi-statement даже в comments/Unicode. Compiler: повторный scalar, NULL, finite numbers, boolean, Date, array и `IN (:ids)`; empty array даёт отсутствие совпадений; NaN/Infinity/object отклоняются; значения не появляются в `text`.

- [ ] **Step 2: Verify RED**

Run: `pnpm --filter @carbone-reports/shared test && pnpm --filter @carbone-reports/api exec vitest run src/modules/datasources/mssql/sql-params.test.ts src/modules/templates/routes.test.ts`
Expected: FAIL по отсутствию MSSQL dialect/compiler и kind-aware save validation.

- [ ] **Step 3: Implement scanner, guards and input compiler**

Добавить bracket identifiers, dialect denylist и generic schema guard. На всех mutation/import путях разрешать kinds одним запросом к datasources и валидировать SQL по фактическому kind; при неизвестном id сохранить текущую validation/notFound семантику. Compiler использует scanner и создаёт уникальные `@pN`/`@pN_M` input bindings.

- [ ] **Step 4: Verify GREEN and PostgreSQL compatibility**

Run команды Step 2, затем `pnpm --filter @carbone-reports/api exec vitest run --config vitest.int.config.ts test/templates.int.test.ts test/sql-readonly.int.test.ts`.
Expected: PASS; прежние PG accepted/rejected cases не изменились.

- [ ] **Step 5: Commit**

```bash
git add packages/shared/src apps/api/src/modules/datasources/mssql apps/api/src/modules/templates apps/api/test/templates.int.test.ts
 git commit -m "feat: T-SQL read-only guard и параметры MSSQL"
```

### Task 4: MSSQL connection и streaming execution

**Files:**
- Modify: `apps/api/package.json`, `pnpm-lock.yaml`
- Create: `apps/api/src/modules/datasources/mssql/{index,connection,session,values}.ts`
- Test: `apps/api/src/modules/datasources/mssql/{connection,session,values}.test.ts`
- Modify: `apps/api/src/modules/datasources/pools.ts`, `apps/api/src/modules/datasources/pools.test.ts`

**Interfaces:**
- Consumes: `SourceAdapter`, `SourceSession`, `compileMssqlParams`.
- Produces: `createMssqlAdapter(config: DatasourceConnection): SourceAdapter` и registry selection для `kind='mssql'`.
- `DatasourceConnection` содержит kind/host/port/database/username/password/sslMode/sslCa.

- [ ] **Step 1: Add dependencies and failing unit tests**

Установить `mssql` и `@testcontainers/mssqlserver` через pnpm. Tests: TLS disable/require/verify + CA, SELECT 1, max=5; execute scalar/array/null; unsafe BIGINT/DECIMAL; DATE=`YYYY-MM-DD`, DATETIME wall-clock string без timezone, DATETIMEOFFSET ISO с offset; maxRows+1 → ровно maxRows/truncated; deadline → cancel/TIMEOUT; rollback/destroy; ошибки без секретов.

- [ ] **Step 2: Verify RED**

Run: `pnpm --filter @carbone-reports/api exec vitest run src/modules/datasources/mssql src/modules/datasources/pools.test.ts`
Expected: FAIL — MSSQL adapter отсутствует.

- [ ] **Step 3: Implement adapter and session**

Использовать Tedious pool, `REPEATABLE READ`, per-request timeout остатка deadline, `request.cancel()` и streaming rows. Реализовать явную нормализацию по Tedious column type, rollback/cleanup и destroy при broken session. Добавить registry branch и invalidation/close.

- [ ] **Step 4: Verify GREEN**

Run команды Step 2 и `pnpm typecheck`.
Expected: PASS; PostgreSQL pool tests остаются GREEN.

- [ ] **Step 5: Commit**

```bash
git add apps/api/package.json pnpm-lock.yaml apps/api/src/modules/datasources
 git commit -m "feat(api): MSSQL connection и streaming executor"
```

### Task 5: MSSQL introspection, check/probe и AI dialect

**Files:**
- Create: `apps/api/src/modules/datasources/mssql/introspect.ts`
- Test: `apps/api/src/modules/datasources/mssql/introspect.test.ts`
- Modify: `apps/api/src/modules/datasources/mssql/session.ts`, `apps/api/src/modules/schema/routes.ts`
- Modify: `apps/api/src/modules/assistant/{prompt,routes,author-tools,tag-paths}.ts`
- Test: `apps/api/src/modules/assistant/{author-tools,tag-paths}.test.ts`, `apps/api/test/schema.int.test.ts`

**Interfaces:**
- `SourceSession.introspect` поддерживает `listTables(search?)` и `describeTable(ref)` в существующих shared DTO.
- `check/probe` MSSQL использует `SELECT TOP (N) * FROM (<checked SQL>) AS q`; prompt получает фактический `DatasourceKind`.

- [ ] **Step 1: Write failing tests**

Tests: list/search/limit 100 tables, describe columns/limit 300/PK/FK/comments и нет доступа → пустые optional metadata; TOP(0)/TOP(N) с trailing semicolon; prompt содержит Transact-SQL для MSSQL и PostgreSQL для PG; source selection остаётся per-query.

- [ ] **Step 2: Verify RED**

Run: `pnpm --filter @carbone-reports/api exec vitest run src/modules/datasources/mssql/introspect.test.ts src/modules/assistant/author-tools.test.ts src/modules/assistant/tag-paths.test.ts`
Expected: FAIL по отсутствию MSSQL introspection/dialect prompt.

- [ ] **Step 3: Implement catalog queries and AI dialect**

Добавить запросы `sys.tables/sys.schemas/sys.columns/sys.types/sys.indexes/sys.foreign_keys` и extended properties. Не допускать интерполяцию table ref; bind schema/name. Передать kind в prompt и сохранить cache key SQL+datasourceId.

- [ ] **Step 4: Verify GREEN**

Run команды Step 2, `pnpm --filter @carbone-reports/api test` и typecheck.
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/api/src/modules/datasources/mssql apps/api/src/modules/schema apps/api/src/modules/assistant apps/api/test/schema.int.test.ts
 git commit -m "feat(api): MSSQL schema и AI dialect"
```

### Task 6: UI типа подключения и диалектные подсказки

**Files:**
- Modify: `apps/web/src/pages/admin/DatasourceDialog.tsx`, `DatasourcesPage.tsx`
- Modify: `apps/web/src/pages/admin/template-editor/{DataTab,ParamsTab,ChartsTab,SettingsTab}.tsx`
- Modify: `apps/web/src/features/assistant/bridge.tsx` только если kind теряется в editor payload
- Modify: `packages/shared/src/i18n/*/{admin,editor,errors,validation}.json`
- Modify: `apps/web/src/pages/admin/help/content/*.ts`
- Test: `apps/web/src/pages/admin/DatasourceDialog.test.tsx`, `DatasourcesPage.test.tsx`, соответствующие editor/assistant tests

**Interfaces:**
- Consumes: shared DTO/options с `kind`; API CRUD/test и adapter behavior из Tasks 1–5.
- Produces: пользователь выбирает PostgreSQL/Microsoft SQL Server; options в editor/AI несут kind.

- [ ] **Step 1: Write failing UI tests**

Cases: создание MSSQL с портом 1433 и полями auth/TLS; PostgreSQL default 5432; смена типа сохраняет введённые значения; edit не показывает пароль; список показывает тип; SQL multi hint `IN (:param)` для MSSQL и `= any(:param)` для PG.

- [ ] **Step 2: Verify RED**

Run: `pnpm --filter @carbone-reports/web exec vitest run src/pages/admin/DatasourceDialog.test.tsx src/pages/admin/DatasourcesPage.test.tsx src/pages/admin/template-editor`
Expected: FAIL по отсутствию kind selector/подсказок.

- [ ] **Step 3: Implement UI and translations**

Использовать существующие controlled form/api endpoints; не менять datasourceId workflow. Добавить переводы всех 7 языков и типозависимую помощь.

- [ ] **Step 4: Verify GREEN**

Run команды Step 2, `pnpm --filter @carbone-reports/web test`, `pnpm i18n:check` и `pnpm typecheck`.
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/web packages/shared/src/i18n
 git commit -m "feat(web): настройка MSSQL и диалектные подсказки"
```

### Task 7: Реальный SQL Server и сквозные сценарии

**Files:**
- Create: `apps/api/test/mssql-datasource.int.test.ts`
- Modify: `apps/api/test/helpers.ts` только для переиспользуемого MSSQL container fixture
- Modify: `apps/api/test/multi-datasource.int.test.ts`, `apps/api/test/schema.int.test.ts`, `apps/api/test/template-transfer.int.test.ts`
- Modify: `apps/api/package.json` только если требуется включить новый файл в существующий test:int

**Interfaces:**
- Consumes: полный registry/executor/UI contracts из Tasks 1–6.
- Produces: pinned SQL Server 2022 Testcontainers с `acceptLicense()`; MSSQL обязателен в CI.

- [ ] **Step 1: Write failing end-to-end integration tests**

Через API создать MSSQL datasource и шаблон: CRUD/SELECT 1, scalar/array/null params, отчёт/preview/SQL-list/chart, maxRows/truncated, DATE/DATETIME/DECIMAL, read-only rejection, timeout/cancel, introspection/check/probe/AI. Добавить один отчёт PostgreSQL+MSSQL и ошибку промежуточной группы; v1/v2 transfer со смешанными источниками.

- [ ] **Step 2: Verify RED on real MSSQL**

Run: `pnpm --filter @carbone-reports/api exec vitest run --config vitest.int.config.ts test/mssql-datasource.int.test.ts`
Expected: FAIL по непокрытому integration дефекту; container не пропускается молча.

- [ ] **Step 3: Apply minimal fixes**

Исправлять только подтверждённые логами причины в существующих адаптерах/routes; каждый fix повторяет failing test до GREEN. Не ослаблять read-only или timeout assertions.

- [ ] **Step 4: Verify complete integration and migration paths**

Run: `pnpm --filter @carbone-reports/api exec vitest run --config vitest.int.config.ts test/mssql-datasource.int.test.ts test/db.int.test.ts test/multi-datasource.int.test.ts test/schema.int.test.ts test/template-transfer.int.test.ts`
Expected: все PASS на fresh и upgraded БД.

- [ ] **Step 5: Commit**

```bash
git add apps/api/test apps/api/package.json apps/api/src
 git commit -m "test(api): сквозные сценарии MSSQL"
```

### Task 8: Документация, полный CI и локальный Docker

**Files:**
- Modify: `README.md`, `README.en.md`, `CHANGELOG.md`
- Modify: `.env.example` только если появилась реально новая переменная
- Verify: все изменённые файлы

**Interfaces:**
- Consumes: готовая реализация Tasks 1–7.
- Produces: документированные SQL authentication, TLS, права read-only, `IN (:param)`, ограничения isolation и миграция 0020.

- [ ] **Step 1: Add documentation tests/checks**

Проверить существующие docs/site checks и ссылки на новые разделы; README RU/EN и CHANGELOG описывают MSSQL без обещания Trino/Windows auth/snapshot.

- [ ] **Step 2: Run full standard verification**

```bash
pnpm test
pnpm test:int
pnpm test:scripts
pnpm typecheck
pnpm lint
pnpm i18n:check
pnpm docs:check
pnpm exec prettier --check .
```

Expected: все команды exit 0. Любой failure диагностируется и исправляется до завершения; unrelated pre-existing failures явно сообщаются.

- [ ] **Step 3: Rebuild and exercise local Docker**

Run: `docker compose up -d --build`; дождаться healthy, проверить `/api/health`, `/api/ready`, SPA и применение 0020. Если daemon не запускается, сначала восстановить Docker Desktop и сообщить фактический статус.

- [ ] **Step 4: Commit and whole-branch review**

```bash
git add README.md README.en.md CHANGELOG.md .env.example
 git commit -m "docs: подключение Microsoft SQL Server"
```

Выполнить fresh whole-branch review от `origin/main`; Critical/Important исправить до push. Push/PR выполнять только после отдельной команды пользователя.
