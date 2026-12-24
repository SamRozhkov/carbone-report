# Trino Datasource Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Добавить полноценный Trino datasource на Node 24 с отчётами, параметрами, multi-source, схемой и AI.

**Architecture:** Официальный `@trinodb/trino-js-client@1.0.0` с pinned pnpm patch предоставляет transport capabilities; Trino `SourceAdapter` владеет транзакциями, SQL compiler, protocol retries, timeout/cancel, values и introspection. Существующий общий executor и `datasourceId` workflow сохраняются.

**Tech Stack:** Node 24, TypeScript, Fastify, Drizzle, Zod, Trino 484 direct JSON protocol, Axios via official client, Vitest, Testcontainers, React, Docker.

**Spec:** `docs/superpowers/specs/2026-12-23-trino-datasource-design.md`

## Global Constraints

- Node 24 во всех workspace, CI, build и production runtime; `@types/node` 24.
- Официальный client точно `1.0.0` + явный pnpm patch; никаких private-field/global Axios monkey patches.
- Direct JSON protocol без spooling; один patched client на `withReadOnly`, никакого shared transaction state.
- `START TRANSACTION ISOLATION LEVEL READ COMMITTED, READ ONLY`; никогда не fallback в autocommit.
- Все POST/nextUri GET получают AbortSignal; timeout/truncation вызывают abort + DELETE latest nextUri.
- Параметры Trino 440+ через `EXECUTE IMMEDIATE … USING`, без сырой интерполяции; unsafe числа не проходят native JSON.parse.
- READ ONLY не обещает snapshot/native enforcement; read-only Trino user обязателен эксплуатационно.
- Манифест переноса остаётся v2; секреты не попадают в DTO/logs/errors.
- Каждая задача: RED → GREEN → commit → fresh review. Push/PR только по отдельной команде.
- После Task 1: `source "$HOME/.nvm/nvm.sh" && nvm use 24` перед командами.

## Review Focus

- Очистка transaction id после ROLLBACK/clear header: следующая session не должна наследовать состояние — Task 3/5.
- Abort до первого response/nextUri: HTTP/socket прекращаются, нет ложного обещания server-side cancel — Task 5/6.
- Unsafe BIGINT/Decimal через Axios до row normalization: exact source сохраняется — Task 3/6/9.
- SQL quote/comment/Unicode injection и empty arrays в EXECUTE IMMEDIATE — Task 4/9.
- Trino password keep/replace/clear при PATCH и test modified connection — Task 2/8.
- Connector без explicit transaction support: понятная ошибка, rollback cleanup, никакой autocommit retry — Task 5/9.

---

### Task 1: Node 24 runtime во всех окружениях

**Files:**
- Modify: `.nvmrc`, `package.json`, `*/package.json`, `apps/*/package.json`, `packages/*/package.json`, `e2e/package.json`, `pnpm-lock.yaml`
- Modify: `.github/workflows/{ci,pages}.yml`
- Modify: `docker/{api.Dockerfile,web.Dockerfile,backup/Dockerfile}`
- Modify: Node-22 workaround/docs files только после подтверждения актуальности

**Interfaces:**
- Produces: Node 24 runtime и types для всех последующих задач; Docker patch copying добавляется в Task 3.

- [ ] **Step 1: Write failing runtime assertions**

Добавить/обновить существующие script tests или одноразовые assertions: `.nvmrc=24`, root engines `>=24`, setup-node 24 во всех occurrences, API/web/backup build+production bases Node 24, backup Alpine предоставляет Node 24.

- [ ] **Step 2: Verify RED under current Node 22**

Run assertions и `node --version`.
Expected: FAIL по старым Node 22 declarations/images.

- [ ] **Step 3: Implement Node 24 upgrade**

Обновить manifests/types/CI/Docker pinned images и lockfile через pnpm. Не менять application behavior. Обновить только подтверждённо устаревшие workaround/comments.

- [ ] **Step 4: Verify GREEN on Node 24**

Run: `nvm install 24`, `nvm use 24`, clean `pnpm install --frozen-lockfile`, `pnpm test`, `pnpm typecheck`, runtime assertions.
Expected: все PASS на Node 24.

- [ ] **Step 5: Commit**

```bash
git add .nvmrc package.json pnpm-lock.yaml apps packages e2e .github docker
 git commit -m "build: переход на Node 24"
```

### Task 2: Trino config и миграция 0021

**Files:**
- Modify: `packages/shared/src/index.ts`, `packages/shared/src/index.test.ts`
- Modify: `apps/api/src/db/schema.ts`, `apps/api/src/modules/datasources/routes.ts`
- Create: `apps/api/drizzle/0021_trino_datasource.sql`, `apps/api/drizzle/meta/0021_snapshot.json`
- Modify: `apps/api/drizzle/meta/_journal.json`
- Test: `apps/api/test/{db,datasources}.int.test.ts`

**Interfaces:**
- Produces: `DatasourceKind` включает `trino`; Trino body имеет required catalog, optional schema/password и required username.
- PATCH/test password: `undefined` keep, `null` clear, non-empty string replace; PG/MSSQL null invalid.
- Produces: Drizzle row с nullable database/passwordEnc и optional catalog/schema; DTO никогда не содержит password.

- [ ] **Step 1: Write failing shared/API/migration tests**

Cases: Trino create без password/database и с catalog/schema; Basic optional; null clears saved password, undefined keeps, string replaces; PG/MSSQL required fields не ослаблены. Upgrade 0020 → 0021 сохраняет существующие rows и создаёт catalog/schema/checks; fresh install.

- [ ] **Step 2: Verify RED**

Run: `pnpm --filter @carbone-reports/shared test && pnpm --filter @carbone-reports/api exec vitest run --config vitest.int.config.ts test/db.int.test.ts test/datasources.int.test.ts`
Expected: FAIL по trino kind/config/0021.

- [ ] **Step 3: Implement discriminated contracts and migration**

Обновить Zod/Drizzle/routes. Сгенерировать 0021; drop/recreate kind CHECK для трёх типов, добавить catalog/schema и conditional NOT NULL checks. `0021.when > 0020.when`.

- [ ] **Step 4: Verify GREEN**

Run команды Step 2 и `pnpm typecheck`.
Expected: PASS, включая keep/replace/clear и прежние PG/MSSQL cases.

- [ ] **Step 5: Commit**

```bash
git add packages/shared apps/api/src apps/api/test apps/api/drizzle
 git commit -m "feat: конфигурация Trino и миграция datasource"
```

### Task 3: Official Trino client и pinned transport patch

**Files:**
- Modify: `apps/api/package.json`, `pnpm-workspace.yaml`, `pnpm-lock.yaml`
- Create: `patches/@trinodb__trino-js-client@1.0.0.patch`
- Modify: `docker/{api.Dockerfile,web.Dockerfile,backup/Dockerfile}`
- Create: `apps/api/src/modules/datasources/trino/protocol.test.ts`

**Interfaces:**
- Produces patched public transport: `ConnectionOptions.parseReviver`, `Query.signal`, `Trino.cancelUri(nextUri, signal?)`, `Trino.close()`.
- Produces transaction set/clear headers на POST и каждом GET; patch не содержит report-specific semantics.

- [ ] **Step 1: Add exact dependency and failing mock protocol tests**

Установить точно `@trinodb/trino-js-client@1.0.0`. Mock HTTP server tests: signal identity на POST/nextUri GET; started transaction id отправляется далее; clear удаляет; cancelUri DELETE; parseReviver сохраняет unsafe integer source; close уничтожает agent; next session не наследует id.

- [ ] **Step 2: Verify RED**

Run: `pnpm --filter @carbone-reports/api exec vitest run src/modules/datasources/trino/protocol.test.ts`
Expected: FAIL — отсутствуют additive APIs/headers/signal propagation.

- [ ] **Step 3: Create minimal pnpm patch**

Использовать штатный `pnpm patch` для двух published dist files. Передавать signal/parseReviver через существующий Axios config; реализовать cancelUri/close и transaction state. Обновить `patchedDependencies`, lockfile и `COPY patches patches` во всех builds.

- [ ] **Step 4: Verify GREEN and packaged install**

Run protocol tests, clean frozen install, typecheck и production `pnpm deploy`/packaging assertion для patched client.
Expected: PASS; patch hash воспроизводим.

- [ ] **Step 5: Commit**

```bash
git add apps/api/package.json pnpm-workspace.yaml pnpm-lock.yaml patches docker apps/api/src/modules/datasources/trino
 git commit -m "feat(api): Trino client transport extensions"
```

### Task 4: Trino read-only guard и EXECUTE IMMEDIATE compiler

**Files:**
- Modify: `packages/shared/src/{sql-scan,sql-readonly,index}.ts`
- Test: `packages/shared/src/{sql-scan,sql-readonly,index}.test.ts`
- Create: `apps/api/src/modules/datasources/trino/sql-params.ts`, `sql-params.test.ts`
- Modify: `apps/api/src/modules/templates` только для Trino-specific save/import validation

**Interfaces:**
- Produces: `SqlDialect`/`checkReadOnlySql` поддерживают `trino`; shared Zod остаётся generic, mutation/import/execution используют concrete kind.
- Produces: `compileTrinoParams(sql, values): { text: string }` с EXECUTE IMMEDIATE и encoded USING expressions.

- [ ] **Step 1: Write failing guard/compiler tests**

Разрешить SELECT/WITH/VALUES/TABLE и catalog-qualified reads; запретить DML/DDL/multi-statement, CALL, user EXECUTE, WITH SESSION и qualified query/raw_query. Compiler: scalar/string/Unicode/quote, finite number, boolean, null, repeated names, arrays/empty array, missing/NaN/Infinity/object; injection strings не меняют структуру.

- [ ] **Step 2: Verify RED**

Run: `pnpm --filter @carbone-reports/shared test && pnpm --filter @carbone-reports/api exec vitest run src/modules/datasources/trino/sql-params.test.ts`
Expected: FAIL по отсутствию Trino dialect/compiler.

- [ ] **Step 3: Implement scanner, guard and expression encoder**

Добавить Trino SQL-standard scanning, denylist и EXECUTE IMMEDIATE 440+ compiler. Empty array = no-match subquery; каждое значение кодируется строго по типу. Не ослаблять PG/MSSQL guards.

- [ ] **Step 4: Verify GREEN**

Run команды Step 2, существующие template/sql-readonly tests и typecheck.
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/shared/src apps/api/src/modules/datasources/trino apps/api/src/modules/templates
 git commit -m "feat: Trino SQL guard и параметры"
```

### Task 5: Trino connection, transactions и protocol lifecycle

**Files:**
- Create: `apps/api/src/modules/datasources/trino/{index,connection,protocol,session}.ts`
- Test: `apps/api/src/modules/datasources/trino/{connection,protocol,session}.test.ts`
- Modify: `apps/api/src/modules/datasources/pools.ts`, `pools.test.ts`

**Interfaces:**
- Consumes: patched client APIs Task 3 и `SourceAdapter`/`DatasourceConnection`.
- Produces: `createTrinoAdapter(config)`; `withReadOnly` создаёт isolated client, START READ COMMITTED READ ONLY, drain pages, bounded ROLLBACK/close.
- Produces: protocol retry 429/502/503/504 и consistent AppError mapping; session methods без реализации execute пока могут быть internal stubs только до Task 6.

- [ ] **Step 1: Write failing lifecycle tests**

Mock server: Basic absent/present, TLS modes/CA, SELECT 1, START/set id на grouped POST, clear после ROLLBACK, no stale id next session; retry/Retry-After/deadline; unsupported START/first catalog statement → clear error + bounded rollback, никогда autocommit retry; agent close и adapter invalidation.

- [ ] **Step 2: Verify RED**

Run: `pnpm --filter @carbone-reports/api exec vitest run src/modules/datasources/trino/{connection,protocol,session}.test.ts src/modules/datasources/pools.test.ts`
Expected: FAIL по отсутствию Trino adapter/lifecycle.

- [ ] **Step 3: Implement adapter and transaction lifecycle**

Использовать patched transport, direct JSON pages, isolated client и bounded cleanup. Реализовать registry kind branch и closeAll; никакого shared mutable transaction state.

- [ ] **Step 4: Verify GREEN**

Run команды Step 2, API unit и typecheck.
Expected: PASS; PostgreSQL/MSSQL registry regressions зелёные.

- [ ] **Step 5: Commit**

```bash
git add apps/api/src/modules/datasources
 git commit -m "feat(api): Trino connection и транзакции"
```

### Task 6: Execute, cancel, check/probe и точные значения

**Files:**
- Modify: `apps/api/src/modules/datasources/trino/{protocol,session}.ts`
- Create: `apps/api/src/modules/datasources/trino/values.ts`
- Test: `apps/api/src/modules/datasources/trino/{protocol,session,values}.test.ts`

**Interfaces:**
- Consumes: Trino adapter Task 5, compiler Task 4, patched signal/reviver/cancelUri.
- Produces: полный `SourceSession.execute/check/probe`, positional columns/data → rows и recursive ARRAY/MAP/ROW normalization.

- [ ] **Step 1: Write failing execution/value tests**

Cases: query_max_run_time=deadline.cap(timeoutMs); paging/order/maxRows+1/truncated; abort+DELETE latest nextUri; abort до first response без ложного server-cancel; TIMEOUT и следующий successful session; real errors не скрыты; LIMIT 0/1 drafts с NULL params; probe не возвращает sampled values; unsafe BIGINT и high-precision DECIMAL, date/time strings, ARRAY/MAP/named/unnamed ROW/NULL.

- [ ] **Step 2: Verify RED**

Run: `pnpm --filter @carbone-reports/api exec vitest run src/modules/datasources/trino`
Expected: FAIL по execute/value/draft gaps.

- [ ] **Step 3: Implement execution and normalization**

Добавить AbortController на statement, page tracking, retries без duplicate rows, bounded cancel/cleanup, JSON source reviver и typeSignature decoder. Check возвращает name/type; probe максимум одну строку внутри и только shape.

- [ ] **Step 4: Verify GREEN**

Run команды Step 2, API unit и typecheck.
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/api/src/modules/datasources/trino
 git commit -m "feat(api): Trino execution и точные значения"
```

### Task 7: Introspection и Trino AI dialect

**Files:**
- Create: `apps/api/src/modules/datasources/trino/introspect.ts`, `apps/api/src/modules/datasources/trino/introspect.test.ts`
- Modify: `apps/api/src/modules/datasources/trino/session.ts`, `apps/api/src/modules/assistant/{prompt,routes,sheet-tools}.ts`
- Test: `apps/api/src/modules/assistant/{agent,sheet-tools}.test.ts`, `apps/api/test/schema.int.test.ts`

**Interfaces:**
- Produces: `listTables(search?)`, `describeTable(ref)` через information_schema с 100/300 limits и requestTimeout.
- AI использует `Trino SQL`, `IN (:param)`, `array_agg(CAST(ROW(...) AS ROW(named fields)))`; per-query kind сохраняется в mixed sources.

- [ ] **Step 1: Write failing schema/AI tests**

Tables/views/search/configured schema first, describe columns/comments/empty PK-FK и timeout; catalog/schema binds без interpolation. Mixed PG/MSSQL/Trino prompt и tool wording не противоречат выбранному query; Trino grouped sheet возвращает named objects.

- [ ] **Step 2: Verify RED**

Run focused introspection/agent/sheet-tools tests.
Expected: FAIL по Trino schema/dialect gaps.

- [ ] **Step 3: Implement information_schema and AI guidance**

Добавить catalog-aware queries, common error/timeout mapping и Trino-specific prompt/sheet SQL. Не менять PG/MSSQL wording на их queries.

- [ ] **Step 4: Verify GREEN**

Run focused tests, API unit, существующие schema/assistant integration и typecheck.
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/api/src/modules/datasources/trino apps/api/src/modules/assistant apps/api/test/schema.int.test.ts
 git commit -m "feat(api): Trino schema и AI dialect"
```

### Task 8: UI, CRUD и переводы Trino

**Files:**
- Modify: `apps/web/src/pages/admin/{DatasourceDialog,DatasourcesPage}.tsx`
- Modify: `apps/web/src/pages/admin/template-editor/{DataTab,ParamsTab,ChartsTab,SettingsTab}.tsx`
- Modify: `packages/shared/src/i18n/*/{admin,editor,errors,validation}.json`
- Modify: `apps/web/src/pages/admin/help/content/*.ts`
- Test: `apps/web/src/pages/admin/DatasourceDialog.test.tsx`, `DatasourcesPage.test.tsx`, editor tests

**Interfaces:**
- Consumes: Trino DTO/API, SourceAdapter registry и AI contracts.
- Produces: Trino selector, port 8080, catalog/schema, optional password и explicit clear-password checkbox.

- [ ] **Step 1: Write failing UI/API tests**

Trino create/test без password; edit blank=keep, clear checkbox=null, replacement string; type switching сохраняет fields/password до явного clear; список показывает тип; hint `IN (:param)`; mixed-source options сохраняют kind/datasourceId.

- [ ] **Step 2: Verify RED**

Run focused DatasourceDialog/DatasourcesPage/editor tests.
Expected: FAIL по Trino UI fields/clear semantics.

- [ ] **Step 3: Implement UI and seven locales**

Использовать existing controlled form/API. Пустая строка не служит clear signal. Обновить built-in help и все семь языков без unrelated warning fixes.

- [ ] **Step 4: Verify GREEN**

Run focused tests, full web, `pnpm i18n:check`, typecheck и affected datasource integration.
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/web packages/shared/src/i18n apps/api/test
 git commit -m "feat(web): настройка Trino и переводы"
```

### Task 9: Реальный Trino 484 и смешанные отчёты

**Files:**
- Modify: `apps/api/test/{global-setup,helpers,images}.ts`
- Create: `apps/api/test/trino-datasource.int.test.ts`
- Modify: `apps/api/test/{multi-datasource,template-transfer}.int.test.ts`
- Modify: `apps/api/package.json` только если test inclusion требует

**Interfaces:**
- Consumes: полный Trino adapter/UI/API Tasks 1–8.
- Produces: pinned `trinodb/trino:484` version+digest, `tpch.tiny`, обязательный real Trino suite в CI.

- [ ] **Step 1: Write failing real-server tests**

CRUD/SELECT 1/nation, report/preview/options/charts, scalar/array/null/injection, grouped transaction, result order/middle failure, maxRows+1/cancel, timeout+success, schema/check/probe, named ARRAY<ROW>/grouped sheets, mixed AI, PG+MSSQL+Trino, v1/v2 transfer и fresh/0020→0021.

- [ ] **Step 2: Verify RED on real Trino**

Run: `pnpm --filter @carbone-reports/api exec vitest run --config vitest.int.config.ts test/trino-datasource.int.test.ts`
Expected: FAIL по реальным integration gaps; container setup failure не считается skip.

- [ ] **Step 3: Apply minimal confirmed fixes**

Использовать exact logs; каждый fix повторяет failing real test. Не ослаблять security/timeout/value assertions и не переключаться на autocommit.

- [ ] **Step 4: Verify affected integration GREEN**

Run real Trino, db, multi-datasource, schema, assistant-chat и template-transfer files.
Expected: все PASS; exact direct values и protocol lifecycle покрыты.

- [ ] **Step 5: Commit**

```bash
git add apps/api/test apps/api/src apps/api/package.json
 git commit -m "test(api): сквозные сценарии Trino"
```

### Task 10: Документация, полный CI и Docker

**Files:**
- Modify: `README.md`, `README.en.md`, `CHANGELOG.md`, `CONTRIBUTING.md`
- Modify: активные Node/runtime fixture instructions при необходимости
- Verify: все изменённые файлы

**Interfaces:**
- Produces: документированные Node 24, Trino 440+, catalog/schema/auth/TLS, read-only privileges, EXECUTE IMMEDIATE, transaction/isolation limitations и 0021.

- [ ] **Step 1: Verify documentation requirements**

README RU/EN и CHANGELOG не обещают spooling/OAuth/Kerberos/snapshot; описывают official client patch и обновление Node 24. Docs/site checks PASS.

- [ ] **Step 2: Run complete verification**

```bash
pnpm test
pnpm test:int
pnpm test:scripts
pnpm typecheck
pnpm lint
pnpm i18n:check
pnpm docs:check
pnpm site:check
pnpm exec prettier --check .
```

Expected: все exit 0. Ресурсные failures диагностировать, не удалять тесты; constrained workers допустимы с полным набором.

- [ ] **Step 3: Rebuild Docker and verify production runtime**

Run `docker compose up -d --build`; все сервисы healthy, health/ready/SPA OK, API/backup runtime Node 24, patched Trino client в API image, миграция 0021 применена. Не выполнять destructive cleanup без отдельного разрешения.

- [ ] **Step 4: Commit and whole-branch review**

```bash
git add README.md README.en.md CHANGELOG.md CONTRIBUTING.md
 git commit -m "docs: подключение Trino и Node 24"
```

Fresh whole-branch review от базы ветки; Critical/Important исправить до завершения. Push/PR только по отдельной команде пользователя.
