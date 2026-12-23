# Дизайн: подключение Trino

Дата: 2026-12-23
Статус: на утверждении
Ветка: `feat/trino-datasource` (база — `feat/mssql-datasource` до его merge в main)

## 1. Цель и зачем

Добавить Trino как полноценный источник данных: пользователь настраивает coordinator, catalog и
schema, затем выполняет отчёты и использует SQL в редакторе и AI наравне с PostgreSQL/MSSQL.

Пользователь выбрал обновление проекта до Node 24 и официальный `@trinodb/trino-js-client`, а не
полностью собственный REST client на Node 22. Дизайн учитывает ограничения официального клиента и
сохраняет существующие гарантии исполнения.

## 2. Цели

- Node 24 во всех workspace, CI, Docker build/runtime и документации разработки.
- Trino CRUD/test connection, отчёты, preview, SQL-списки, charts и multi-datasource.
- Скалярные, NULL и множественные `:имя` параметры; общие лимиты, deadline и cancel.
- Read-only SQL и явная транзакция на группу источника без скрытого fallback в autocommit.
- Introspection, check/probe, AI dialect и mixed PostgreSQL/MSSQL/Trino templates.
- Точные BIGINT/DECIMAL, стабильные date/time и рекурсивные ARRAY/MAP/ROW значения.
- Реальные тесты на pinned Trino 484 и protocol tests на mock HTTP/HTTPS server.
- Полный существующий suite, все Docker images и kind smoke на Node 24.

## 3. Не-цели

- Собственный полноценный REST client без официального пакета.
- Spooling protocol, OAuth/OIDC token flow, Kerberos, client certificates и proxy configuration.
- Изменение Trino catalog configuration из приложения; каталоги настраивает администратор Trino.
- Distributed transactions, сквозные JOIN через application adapter и snapshot guarantees.
- Запись, DDL/DML, пользовательские миграции и несколько операторов в одном SQL.
- Создание datasource из transfer archive или изменение strict manifest v2.

## 4. Анти-цели

- Не использовать приватные JS-поля/глобальные Axios interceptors как неявный monkey patch.
- Не терять transaction id, не выполнять запрос без него после START и не скрывать неподдерживаемые
  транзакции через autocommit retry.
- Не использовать обычный JSON.parse для небезопасных BIGINT и не интерполировать сырые значения.
- Не считать `READ ONLY` доказательством snapshot или native connector enforcement на всех каталогах.
- Не обновлять только build stage: production runtimes тоже должны быть Node 24.

## 5. Подходы

### A. Node 24 + официальный client + минимальный pinned patch (выбран)

Обновить runtime до Node 24, установить `@trinodb/trino-js-client` точно `1.0.0` и применить небольшой
pnpm patch к опубликованным `dist/index.js`/`dist/index.d.ts`. Patch добавляет только универсальные
transport capabilities: transaction headers, AbortSignal, JSON reviver, cancel by URI и close agent.

Плюсы: официальный transport остаётся основой, изменения явные и проверяемые, нет глобальных side
effects. Минусы: patch привязан к версии и должен пересматриваться при каждом upgrade.

### B. Собственный direct REST adapter на Node 22

Плюсы: нет runtime upgrade и patch. Минусы: пользователь выбрал официальный client; пришлось бы
самостоятельно поддерживать весь HTTP/Axios transport. Отклонён.

### C. Node 24 + официальный client без patch

Невозможно выполнить требования через public API: response transaction headers недоступны, сигнал не
пробрасывается в POST/nextUri GET, cancel принимает только query id, обычный JSON decoding теряет
unsafe integer. Отклонён.

## 6. Node 24 и поставка patched client

### 6.1 Runtime upgrade

- `.nvmrc` и root `engines.node`: Node 24; `@types/node` обновляется во всех workspace.
- `actions/setup-node` в CI и Pages использует Node 24.
- API/web/backup build stages и API/web production images используют `node:24-bookworm-slim` с
  обновлёнными pinned digests.
- Backup production base обновляется до `postgres:17-alpine3.23` или новее, чтобы Alpine предоставлял
  Node 24; одного build stage недостаточно.
- Node-22 workaround комментарии/код пересматриваются, но удаляются только при подтверждённой
  неактуальности. README RU/EN, CONTRIBUTING и активные fixture instructions обновляются.

### 6.2 Official client patch

Файлы: `patches/@trinodb__trino-js-client@1.0.0.patch`, `pnpm-workspace.yaml`, lockfile. Все три
Docker build копируют `patches` до frozen install; API `pnpm deploy` должен сохранить patched package.

Добавляемые conceptual APIs:

```ts
ConnectionOptions.parseReviver?: AxiosRequestConfig['parseReviver'];
Query.signal?: AbortSignal;
Trino.cancelUri(nextUri: string, signal?: AbortSignal): Promise<void>;
Trino.close(): void;
```

Patch обязан:

- Сохранять `X-Trino-Started-Transaction-Id` как текущий `X-Trino-Transaction-Id` и удалять его на
  `X-Trino-Clear-Transaction-Id` после POST и каждого nextUri GET.
- Пробрасывать один statement AbortSignal в начальный POST и каждый nextUri GET.
- Выполнять DELETE текущего nextUri через `cancelUri`.
- Передавать `parseReviver` в Axios, который уже поддерживает JSON.parse reviver source.
- Закрывать/destroy используемый HTTP(S) agent.

Один patched `Trino` instance существует только внутри одной `withReadOnly`; transaction/session state
не разделяется между параллельными отчётами. Каждый upgrade клиента требует regenerate/review patch.

## 7. Подключение и схема БД

### 7.1 Миграция `0021_trino_datasource.sql`

- CHECK `datasources.kind` расширяется до `postgresql|mssql|trino` с drop/recreate старого constraint.
- Добавляются nullable `catalog text` и `schema text`.
- `database` и `password_enc` становятся nullable для Trino. CHECK гарантирует:
  - PostgreSQL/MSSQL: database и password_enc NOT NULL, catalog/schema NULL;
  - Trino: catalog NOT NULL; database/password_enc NULL.
- Существующие строки сохраняют свои значения. Журнал 0021 имеет timestamp новее 0020; добавляется
  regression upgrade 0020 → 0021 и fresh install.

### 7.2 Shared и API

`DatasourceBody`/patch становятся discriminated union по `kind`:

- PostgreSQL/MSSQL: прежние required database, username/password и TLS.
- Trino: host, port (UI default 8080), required catalog, optional schema, required username,
  optional password, sslMode/sslCa.
- DTO не содержит password; catalog/schema доступны административному API. `DatasourceOption.kind`
  поддерживает `trino`.
- Password отсутствует → нет Authorization header; задан → HTTP Basic username/password.
- Семантика PATCH/test: `password: undefined` — сохранить текущий, `password: null` — удалить и работать
  без Basic auth, непустая строка — заменить. Для PostgreSQL/MSSQL `null` запрещён. Пустая строка в UI
  не используется как скрытый clear signal. При редактировании Trino отдельный checkbox «удалить
  сохранённый пароль» отправляет null; test modified connection учитывает тот же выбор. Смена kind
  сохраняет уже заданный пароль, пока пользователь явно не очистит или не заменит его.
- `disable` → HTTP; `require` → HTTPS без проверки сертификата; `verify` → HTTPS с системным или
  переданным PEM CA. Host не содержит scheme; путь coordinator не поддерживается в первой версии.
- CRUD invalidation, delete/inUse и multi-datasource FK не меняются.

## 8. Trino SourceAdapter

Файлы `datasources/trino/{index,connection,protocol,sql-params,values,introspect,session}.ts`.
Официальный patched client является transport; адаптер владеет SQL semantics, retries, limits,
normalization и ошибками.

### 8.1 Protocol

Используется direct JSON protocol без `X-Trino-Query-Data-Encoding`: POST `/v1/statement`, далее
`nextUri`. Для каждого ответа проверяются `error`, columns/data/nextUri и transaction headers.

- 502/503/504: retry через 50–100 ms; 429: соблюдать `Retry-After`; остальные non-200 — ошибка.
- Retry ограничен текущим deadline и не выполняется после локального abort.
- `testConnection` делает `SELECT 1`; успех не обещает transaction support выбранного catalog.
- Ошибки сети/обрыва → `DATASOURCE_UNAVAILABLE`; SQL error → `SQL_ERROR`; пароль/Authorization не
  попадают в сообщения и логи.

### 8.2 Транзакция и cleanup

На каждую группу источника:

```sql
START TRANSACTION ISOLATION LEVEL READ COMMITTED, READ ONLY
```

Затем все запросы несут transaction id; в `finally` выполняется bounded ROLLBACK и client.close.
Явный READ COMMITTED нужен JDBC catalogs; TPC-H/memory тоже принимают такой statement.

Никакого retry с другой isolation или без transaction id. Неподдерживаемый catalog возвращает понятную
SQL/configuration ошибку. START/ROLLBACK pages полностью drain через nextUri. `X-Trino-Clear-Transaction-Id`
обрабатывается после каждого ответа; следующая session не наследует старый id.

READ ONLY не обещает snapshot или одинаковую native семантику на всех connectors. Документация требует
least-privilege/read-only Trino user и предупреждает, что connector может игнорировать флаги.

### 8.3 Execute, deadline и cancel

- Каждый statement получает `effectiveMs = deadline.cap(timeoutMs)` и Trino session
  `query_max_run_time=<effectiveMs>ms`, включая analysis/planning/queueing/execution.
- Один AbortController связывает POST и все GET. Таймер/AbortSignal действует на HTTP и driver query.
- Адаптер читает positional rows страницами до `limit + 1`, возвращает ровно `limit` и `truncated`.
- На timeout/truncation: abort активного HTTP и DELETE последнего nextUri с независимым коротким
  cleanup timeout. Если первый POST ещё не вернул nextUri, немедленный server-side cancel невозможен;
  abort/close всё равно обязателен.
- `EXCEEDED_TIME_LIMIT` и локальный USER_CANCELED → `TIMEOUT` 504; неожиданная отмена и прочие ошибки
  не скрываются. Следующий запрос после timeout должен работать на новом чистом session.
- Запросы одной группы остаются последовательными; общий порядок результатов и stop-on-error общего
  executor не меняются.

## 9. SQL, параметры и значения

### 9.1 Read-only guard

`SqlDialect` получает `trino`. Scanner использует SQL-standard strings/double quotes, без PG dollar/E
strings и MSSQL brackets. Разрешены один SELECT/WITH/VALUES/TABLE; запрещены writes/DDL, multi-statement,
transaction/session control, CALL, пользовательский EXECUTE и `WITH SESSION`.

Запрещаются connector pass-through table functions `query` и `raw_query`, включая qualified names:
их native SQL обходит Trino parser. Catalog-qualified reads `catalog.schema.table` разрешены; это не
MSSQL external boundary. Статический guard дополняется серверным READ ONLY и минимальными правами.

Shared Zod использует generic guard; сохранение/import и исполнение применяют Trino guard по фактическому
kind. Существующие PG/MSSQL accepted/rejected cases не меняются.

### 9.2 `:имя` через EXECUTE IMMEDIATE

Trino 440+ поддерживает `EXECUTE IMMEDIATE … USING`. Compiler заменяет `:name` на `?` вне строк,
quoted identifiers и comments; embedded SQL кодируется удвоением `'`.

```sql
EXECUTE IMMEDIATE 'SELECT ... WHERE id = ?' USING 42
```

- string: SQL literal с удвоенной `'`; finite number: numeric literal; boolean: TRUE/FALSE; null: NULL.
- repeated name повторяет соответствующее USING expression; array в `IN (:ids)` раскрывается в `?,…`.
- empty array использует `SELECT NULL WHERE 1 = 0` для no-match без типовой ошибки.
- missing values, NaN/Infinity и objects отклоняются. Все значения проходят строгий SQL expression
  encoder; обычная текстовая подстановка недопустима. Injection, Unicode, NULL и arrays покрываются
  unit/real tests.
- Это безопасная кодировка SQL expressions, а не wire bind: ограничение явно документируется.

### 9.3 Check/probe

Draft очищается от trailing semicolon, оборачивается `SELECT * FROM (<draft>) q LIMIT 0|1`; draft
params заполняются NULL. Check возвращает только name/type; probe использует максимум одну строку
внутри и возвращает только nested shape, никогда sampled values.

### 9.4 Result values

Response columns + typeSignature преобразуют positional rows в объекты.

- Axios patch получает JSON reviver с `context.source`: unsafe integer tokens остаются строками, safe
  integers — numbers. Trino DECIMAL приходит строкой и проходит существующую lossless safe-number policy.
- DATE/TIME/TIMESTAMP сохраняются как Trino strings без timezone сдвига хоста.
- ARRAY рекурсивно декодируется, MAP сохраняет ключи, named ROW превращается в object по field names;
  unnamed ROW сохраняет positional shape. Это обязательно для nested probe/grouped sheets.
- NULL, вложенные структуры, unsafe BIGINT и high-precision DECIMAL проверяются на реальном Trino.

## 10. Schema, AI и UI

- Introspection использует `<catalog>.information_schema.tables/columns`, configured schema сначала,
  search и лимиты 100 tables/300 columns. `BASE TABLE` → table, `VIEW` → view; comments при наличии.
- Primary/foreign keys возвращаются пустыми, если portable metadata недоступна; отсутствие PK/FK не
  ломает describe. Schema routes сохраняют per-query datasource/default и catalog request timeouts.
- AI prompt получает `Trino SQL` и per-query kind. Multi-value hint — `IN (:param)`. Grouped sheets для
  Trino используют `array_agg(CAST(ROW(...) AS ROW(named fields)))`; decoder возвращает named objects.
  PG `json_agg` и MSSQL `FOR JSON PATH` не применяются к Trino. Mixed-source tool wording остаётся
  query-specific или явно перечисляет диалекты.
- DatasourceDialog получает Trino, порт 8080, catalog/schema и optional password; смена типа сохраняет
  остальные поля. Список показывает тип; editor/options и AI несут kind.
- Переводы admin/editor/errors/validation и встроенная помощь обновляются на семи языках.
- Transfer v2 не меняется: сопоставление по имени с существующим локальным Trino datasource, round-trip
  v1/v2 и смешанный import проверяются.

## 11. Тестирование и приёмка

### Mock protocol/unit

- Node 24 clean frozen install и patched package в deploy.
- START/set transaction header на всех grouped POST, clear после ROLLBACK, no stale id next session.
- POST/nextUri AbortSignal, DELETE latest nextUri, retry 429/502/503/504 и deadline exhaustion.
- Basic auth absent/present, HTTP/HTTPS verify/CA, agent close, redaction.
- Compiler/encoder/injection/arrays/empty arrays; exact JSON reviver and nested type decoding.
- read-only pass-through/EXECUTE/WITH SESSION rejection; PG/MSSQL guard regressions.
- limits/truncated/check/probe no data leakage/introspection/AI dialect/UI.

### Real Trino

Pinned `trinodb/trino:484` (version + digest), official image `tpch.tiny`:

- CRUD/SELECT 1, `tpch.tiny.nation`, report/preview/SQL-list/chart, scalar/array/null/injection.
- Две и более queries в одном withReadOnly, result order и middle-group failure.
- maxRows+1/cancel, timeout и следующий successful session; ROLLBACK.
- Schema/check/probe, named ARRAY<ROW>, grouped sheets и mixed-source AI.
- PostgreSQL + MSSQL + Trino в одном отчёте; v1/v2 transfer с последующим выполнением.
- Fresh/0020→0021 migration.

TPC-H принимает READ COMMITTED READ ONLY, но не доказывает snapshot/rollback writes; таких assertions
нет. Mock protocol tests доказывают headers, которые нельзя надёжно вывести из одного успешного SELECT.

### Финальная проверка

Полные unit/integration/scripts/typecheck/lint/i18n/docs/Prettier, CI, все Docker images и kind smoke.
Локальный Docker rebuild и health/ready/SPA/0021 обязательны. Ни один Trino integration не пропускается
молча в CI. Push/PR — только по отдельной команде пользователя.

## 12. Решения исполнителя

- Точные внутренние helper types для pages/typeSignature и разбиение protocol/session helpers.
- Способ retry итератора без повторной обработки уже полученных rows, сохраняя nextUri semantics.
- Конкретный pinned digest Trino 484 и Node 24 images; обновление patch hash по штатному pnpm workflow.
- Если official client 1.0.0/Axios отличается от исследованного опубликованного артефакта, остановить
  соответствующую задачу и обновить patch только после подтверждённого diff, не использовать private
  runtime monkey patch.
