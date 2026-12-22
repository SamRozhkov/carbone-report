# Дизайн: подключение Microsoft SQL Server

Дата: 2026-12-22
Статус: утверждён
Ветка: `feat/mssql-datasource`

## 1. Цель и зачем

Добавить Microsoft SQL Server как полноценный источник данных отчётов. Пользователь создаёт
подключение MSSQL в административном интерфейсе и использует его в шаблонах наравне с PostgreSQL,
включая несколько разных источников в одном отчёте.

Trino намеренно переносится в следующий отдельный этап. Текущий runtime — Node 22; официальный
Trino JS client требует Node 24, поэтому выбор между обновлением runtime и REST-адаптером не входит
в эту работу.

## 2. Цели

- Создание, изменение, удаление и проверка MSSQL-подключения через существующий API и UI.
- Выполнение отчётов, SQL-превью, SQL-списков параметров и chart preview на MSSQL.
- Поддержка скалярных и множественных `:имя` параметров без текстовой интерполяции значений.
- Работа в multi-datasource отчётах вместе с PostgreSQL и другими MSSQL-подключениями.
- Общие `REPORT_TIMEOUT_MS`, `QUERY_TIMEOUT_MS`, `QUERY_MAX_ROWS`, отмена и лимит строк.
- Read-only SQL guard, изоляция одной группы запросов в транзакции с rollback и очисткой соединения.
- Интроспекция таблиц/столбцов, `check_sql`/probe и AI-инструменты с SQL-диалектом MSSQL.
- Сохранение поведения и API совместимости существующих PostgreSQL-подключений.
- Покрытие адаптера реальным SQL Server через Testcontainers и прохождение всех существующих тестов.

## 3. Не-цели

- Trino, другие СУБД и обновление Node runtime.
- Windows Integrated Authentication, Microsoft Entra ID и Kerberos; первая версия использует
  SQL Server authentication по логину/паролю.
- Запись данных, миграции пользовательской БД, вызов DDL/DML и выполнение нескольких операторов.
- Сквозные транзакции и JOIN между PostgreSQL/MSSQL.
- Изменение формата данных Carbone, прав доступа и модели `datasourceId` у шаблонов/запросов.
- Гарантия snapshot isolation на любом MSSQL без настройки `ALLOW_SNAPSHOT_ISOLATION`.

## 4. Анти-цели

- Не размазывать условные ветки MSSQL по PostgreSQL executor, pools и schema routes.
- Не считать `ApplicationIntent=ReadOnly` защитой от записи: это только routing hint для Always On.
- Не подставлять значения параметров в SQL строками и не полагаться только на статический guard
  как на замену минимальным правам учётной записи.
- Не менять существующие PostgreSQL-запросы, ошибки и манифест переноса ради нового драйвера.

## 5. Подходы

### A. Registry и отдельные адаптеры СУБД (выбран)

Вводится общий интерфейс источника. PostgreSQL переносится в свой адаптер с сохранением текущего
поведения, MSSQL реализуется отдельным модулем через `mssql`/Tedious. Оркестрация групп запросов,
лимиты и сбор результата остаются общими.

Плюсы: диалектные параметры, ошибки, транзакции и introspection не смешиваются; интерфейс пригоден
для последующего Trino. Минусы: необходим контролируемый рефакторинг PostgreSQL и его моков.

### B. Ветки `if kind === 'mssql'` в существующих модулях

Плюсы: меньше первоначальных файлов. Минусы: PostgreSQL `pg.Pool`, SQLSTATE, `$n`, `pg_type` и
`BEGIN ... READ ONLY` протекают в чужой диалект; Trino потребовал бы повторного рефакторинга.
Отклонён.

### C. MSSQL только через Trino catalog

Отклонён: требует отдельной эксплуатации Trino, не даёт самостоятельного MSSQL-подключения и меняет
модель хранения учётных данных.

## 6. Архитектура адаптеров

### 6.1 Общий контракт

В `apps/api/src/modules/datasources` появляется типизированный контракт, близкий к следующему:

```ts
interface SourceAdapter {
  readonly kind: 'postgresql' | 'mssql';
  testConnection(locale: Locale): Promise<{ ok: true } | { ok: false; message: string }>;
  withReadOnly<T>(
    sourceName: string,
    timeoutMs: number,
    fn: (session: SourceSession) => Promise<T>,
  ): Promise<T>;
  close(): Promise<void>;
}

interface SourceSession {
  execute(request: {
    what: Msg;
    sql: string;
    params: Record<string, ParamValue>;
    limit: number;
    deadline?: Deadline;
  }): Promise<{ columns: string[]; rows: Record<string, unknown>[]; truncated: boolean }>;
  check(request: QueryCheckRequest): Promise<QueryCheck>;
  probe(request: QueryProbeRequest): Promise<QueryProbe>;
  introspect(request: IntrospectRequest): Promise<IntrospectResult>;
}
```

Точные имена DTO могут следовать существующему коду. Контракт обязан сохранять `AppError` и
локализованные сообщения, не отдавать пароли/строки подключения и обеспечивать одинаковый результат
`execute` для всех адаптеров.

`SourcePools` становится registry: загружает строку `datasources`, расшифровывает пароль, выбирает
адаптер по `kind`, кэширует `Promise<SourceAdapter>`, инвалидирует при PATCH/DELETE и закрывает при
остановке API. Текущие правила кэша и обработки ошибок idle-соединений сохраняются.

### 6.2 PostgreSQL

Существующие `withReadOnly`, pg-cursor, `$n`, guard транзакции, `DISCARD ALL`, SQLSTATE mapping,
`pg_type` и introspection переносятся в PostgreSQL-адаптер без намеренных изменений поведения.
Общий executor больше не импортирует `pg` или `pg-cursor`.

### 6.3 MSSQL

Добавляется production dependency `mssql` (pure-JS Tedious, без ODBC/native `msnodesqlv8`) и
dev dependency `@testcontainers/mssqlserver`. Версии закрепляются через `pnpm-lock.yaml`.

Пул ограничен пятью соединениями, как PostgreSQL. `SELECT 1` используется для проверки подключения.
Настройки TLS:

- `disable`: без encryption;
- `require`: encryption без проверки сертификата;
- `verify`: encryption с проверкой; `sslCa` передаётся как дополнительный CA, если задан.

Ошибки сертификатов сохраняют существующее локализованное сообщение `datasource.certFailed`.

## 7. Схема БД и shared-контракты

### 7.1 Миграция `0020_datasource_kind.sql`

В `datasources` добавляется:

```sql
kind text NOT NULL DEFAULT 'postgresql'
```

и CHECK `kind IN ('postgresql', 'mssql')`. Существующие строки получают `postgresql`. Drizzle journal
и snapshot формируются штатно после `0019_assistant`; timestamp должен быть новее 0019, чтобы upgrade
существующих установок не пропустил миграцию. Добавляется regression-тест upgrade 0019 → 0020.

FK `templates`, `template_queries`, `template_params` не меняются.

### 7.2 Shared-типы

- `DatasourceKind = z.enum(['postgresql', 'mssql'])`.
- Вход создания принимает `kind`; отсутствие значения означает `postgresql` для совместимости со
  старыми клиентами. DTO ответов и `DatasourceOption` всегда содержат `kind`.
- Host, port, database, username, password, sslMode и sslCa используются обоими типами. Пароль по-
  прежнему не возвращается; при PATCH `undefined` означает «не менять».
- Значения по умолчанию UI: PostgreSQL `5432`, MSSQL `1433`. Сервер не подставляет порт молча при
  обновлении существующей записи.

Shared Zod не может выбирать guard по `datasourceId`: тип источника хранится в БД. Поэтому в
`TemplateQuery`/`TemplateParam` остаётся синхронная dialect-neutral проверка одного read-only
оператора и общих опасных конструкций. На API сохранения запросов/параметров и при импорте сервер
дополнительно разрешает `kind` каждого источника и вызывает PostgreSQL- или MSSQL-guard. Для
PostgreSQL итоговый набор принимаемых запросов не меняется; валидный T-SQL не отклоняется заранее
PostgreSQL-правилами. Исполнитель повторяет проверку конкретного диалекта непосредственно перед
запросом. `kind` не дублируется внутри `TemplateQuery`, чтобы клиент не мог расстроить его с БД.

## 8. Исполнение запросов и параметры

### 8.1 Общая оркестрация

`groupBySource`, последовательный порядок групп, исходный порядок результатов, общий `deadline`,
остановка после отказа промежуточной группы и сбор `RunQueryResult` остаются общими. Каждая группа
исполняется в одной MSSQL-транзакции на одном соединении.

PostgreSQL сохраняет `REPEATABLE READ READ ONLY`. MSSQL использует транзакцию `REPEATABLE READ` и
rollback в `finally`. Это сохраняет повторяемость чтений, но не обещает snapshot и может удерживать
блокировки до конца группы. Документация рекомендует отдельную учётную запись только с правами чтения.

### 8.2 Read-only и лимиты

- Общий вход по-прежнему допускает один оператор чтения; статический scanner учитывает комментарии,
  строки и кавычки. MSSQL-вариант дополнительно распознаёт идентификаторы `[name]`, разрешает только
  синтаксис чтения MSSQL и отклоняет DDL/DML, LOCK, EXECUTE и запрещённые функции.
- MSSQL denylist явно включает внешний доступ `OPENROWSET`, `OPENDATASOURCE`, `OPENQUERY`, BULK/
  загрузку файлов, расширенные процедуры `xp_*` (включая `xp_cmdshell`), динамический SQL через
  `EXEC`/`EXECUTE`/`sp_executesql`, `WAITFOR`, `USE`, `SET`, `DBCC`, `BACKUP`, `RESTORE`, `SHUTDOWN`,
  `RECONFIGURE` и управление транзакцией/сессией. Отклоняются трёхкомпонентные ссылки на другую базу
  и четырёхкомпонентные ссылки через linked server, включая bracket/quoted forms; разрешены только
  однокомпонентные имена и `schema.table` текущей базы. Table hints `UPDLOCK`, `XLOCK`, `HOLDLOCK`,
  `NOLOCK`/`READUNCOMMITTED` и `READPAST` запрещены, поскольку меняют блокировки или изоляцию.
  `OPENJSON` и обычные read-only встроенные функции разрешены. Положительные и обходные cases с
  комментариями, Unicode и bracket identifiers входят в
  тесты; список не заменяет минимальные права MSSQL login.
- Наличие транзакции без READ ONLY не считается доказательством безопасности: guard выполняется до
  обращения к серверу, а права учётной записи являются обязательной эксплуатационной защитой.
- Каждый запрос получает `requestTimeout`, урезанный до остатка общего `deadline`; при истечении
  срока вызывается `request.cancel()`. Ошибка отмены по сроку преобразуется в существующий `TIMEOUT`.
- Чтение идёт потоково через Tedious row events. После `maxRows + 1` запрос отменяется, результат
  содержит ровно `maxRows` и `truncated: true`. Ошибка ожидаемой отмены не маскирует другие ошибки.
- После rollback соединение возвращается в пул только при успешной очистке. При обрыве, изменении
  состояния или ошибке очистки оно уничтожается. MSSQL не использует PostgreSQL `DISCARD ALL`.

### 8.3 `:имя` параметры

Общий parser продолжает находить именованные параметры вне строк/комментариев. PostgreSQL сохраняет
`$n`; MSSQL компилирует их в уникальные `@p1…@pN` и передаёт значения через `request.input`.

- Скаляры: string, finite number, boolean, Date/дата, null — с типизацией Tedious; NaN/Infinity и
  объекты отклоняются до запроса.
- Множественный параметр в MSSQL записывается как `IN (:param)` и разворачивается в
  `IN (@p1_1, …, @p1_N)`. Пустой список даёт отсутствие совпадений без обращения к неинициализированным
  bind-параметрам. Каждое значение остаётся отдельным bind.
- UI и AI показывают подсказку `IN (:param)` для MSSQL и прежнюю `= any(:param)` для PostgreSQL.
- Большие BIGINT/DECIMAL возвращаются числом только при безопасном целом, иначе строкой. DATE
  возвращается как `YYYY-MM-DD`; DATETIME/DATETIME2/SMALLDATETIME — как строка с wall-clock полями
  `YYYY-MM-DDTHH:mm:ss[.fraction]` без добавления timezone; DATETIMEOFFSET — строка ISO с исходным
  смещением. Tedious не преобразует эти значения через timezone хоста. Такой выбор делает отчёты
  воспроизводимыми независимо от зоны API и SQL Server; правила DATE/DATETIME/DECIMAL покрываются unit
  и integration тестами.

## 9. Check/probe, схема и AI

- MSSQL `check`/`probe` оборачивают проверенный SQL как производную таблицу с `SELECT TOP (N)` и
  корректным alias; PostgreSQL `LIMIT` и его типы из `pg_type` остаются в PostgreSQL-адаптере.
- Introspection MSSQL читает текущую database через `sys.tables`, `sys.schemas`, `sys.columns`,
  `sys.types`, `sys.indexes`/constraints и при наличии прав — extended properties. Общий DTO содержит
  schema/table/column/nullability/PK/FK/comment; недоступные comments и FK возвращаются пустыми, а не
  ломают всю схему.
- Schema routes вызывают методы текущего адаптера и сохраняют выбор явного `datasourceId` запроса с
  fallback на default шаблона. Кэши check/probe включают SQL и `datasourceId`.
- Prompt AI получает `kind` источника и явно указывает Transact-SQL для MSSQL. Карточки продолжают
  нести `datasourceId`; никакого скрытого переключения источника нет.

## 10. API, UI и перенос шаблонов

- CRUD/test routes выбирают адаптер по `kind`; удаление и `datasource.inUse` не меняются.
- `DatasourceDialog`: выбор «PostgreSQL»/«Microsoft SQL Server», типозависимый порт, прежние host,
  database, login/password и TLS. Смена типа не затирает остальные введённые поля.
- Список подключений показывает тип. Селекты запросов/параметров/charts и AI editor сохраняют `kind`
  в options для диалектных подсказок.
- Добавляются переводы во всех семи языках: admin, validation, errors, editor и встроенная помощь.
- Манифест переноса остаётся v2: архив ссылается на имя источника, а импорт сопоставляет его с уже
  существующим локальным подключением. Тип не добавляется в strict v2; создание подключений из архива
  не поддерживается. Round-trip v1/v2 и смешанный PostgreSQL/MSSQL импорт проверяются тестами.

## 11. Тестирование и приёмка

### Unit/contract

- Общий adapter contract: одинаковые execute/check/probe результаты и ошибки для PG/MSSQL mocks.
- MSSQL TLS config, пулы/invalidate/close, mapping timeout/connection/certificate errors.
- SQL scanner `[brackets]`, запрет записи и multi-statement; компилятор скалярных, array и empty-array
  параметров; отсутствие секретов в argv/ошибках/логах.
- Нормализация BIGINT/DECIMAL/DATE, maxRows/truncated, deadline/cancel и cleanup.
- Shared validation/default kind; UI тип/порт/TLS/options; диалектные подсказки и AI payload.

### Integration

Pinned SQL Server 2022 Testcontainers с `acceptLicense()`:

- CRUD и `SELECT 1`; scalar/array/null params; отчёт, preview, SQL-список и chart preview.
- Один отчёт с PostgreSQL + MSSQL, порядок результатов и остановка после ошибки.
- Запрет INSERT/DDL/multi-statement; timeout/cancel; rollback и отсутствие повреждённых соединений.
- maxRows/truncated и безопасные числа/даты.
- Introspection, check/probe, AI author tools на MSSQL.
- Upgrade 0019 → 0020 и fresh install; v1/v2 transfer со смешанными источниками.

Полный `pnpm test`, `pnpm test:int`, typecheck, lint, i18n/docs/prettier и CI должны быть зелёными.
Docker production stack не получает новых обязательных сервисов; локальный стек пересобирается и
проверяется после реализации.

## 12. Решения, оставленные исполнителю

- Точное разбиение файлов внутри `datasources/adapters` и имена внутренних DTO.
- Конкретные Tedious type constants и детали потоковой отмены, если интерфейс `mssql` требует иной
  реализации при сохранении описанного поведения.
- Пин конкретного patch-образа SQL Server 2022 и распределение тестов по существующим configs, если
  это нужно для времени CI. Пропуск MSSQL integration в обычном CI не допускается.
