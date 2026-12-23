import { describe, expect, it } from 'vitest';
import { checkReadOnlySql, FORBIDDEN_SQL_FUNCTIONS } from './sql-readonly';

describe('checkReadOnlySql: разрешено', () => {
  it.each([
    'SELECT 1',
    'select 1',
    'with a as (select 1 as x) select x from a',
    'VALUES (1)',
    'table t',
    '(select 1) union (select 2)',
    'select 1; -- конец',
    'select 1;   /* хвост */  ',
    "select case when x > 0 then 'a' else 'b' end from t",
    'select start, "end", comment, set_name from t',
    "select 'update delete insert into drop pg_sleep(1)' as s",
    "select E'it\\'s update' as s",
    'select $$ delete from t $$ as s',
    'select $x$ insert into t $x$ as s',
    'select 1 -- update t set a = 1\n',
    'select 1 /* delete /* nested */ from t */',
    'select "update", "delete", "into" from t',
    'select updated_at, into_date, deleted from t',
    'select my_pg_sleep_report(1), lower(name), local_x from t',
    'select * from t where a = :update and b = :into',
    'select a[1:2] from t',
    'select x::text from t',
    'select substring(s for 3) from t',
    'select * from "pg_sleep"',
    'select U&"d\\0061ta" from t',
    'select a$b$c, $x$ pg_sleep(1) $x$ as s',
    "select 'a'--pg_sleep(1)\n, 'b'/* delete */",
    'select 1e5, 1.5e-3, 1_000 from t',
    "select ts_lexize('english_stem', 'stars')",
  ])('%s', (sql) => {
    expect(checkReadOnlySql(sql)).toEqual({ ok: true });
  });
});

describe('checkReadOnlySql: запрещено', () => {
  it.each<[string, string]>([
    ['ALTER TABLE t ADD c int', 'ALTER'],
    ['update t set a = 1', 'UPDATE'],
    ['create table x (a int)', 'CREATE'],
    ['drop table t', 'DROP'],
    ['insert into t values (1)', 'INSERT'],
    ['delete from t', 'DELETE'],
    ['truncate t', 'TRUNCATE'],
    ['grant select on t to u', 'GRANT'],
    ['copy t to stdout', 'COPY'],
    ['do $$ begin end $$', 'DO'],
    ['call p()', 'CALL'],
    ['set search_path = x', 'SET'],
    ['lock t', 'LOCK'],
    ['begin', 'BEGIN'],
    ['commit', 'COMMIT'],
    ['explain analyze delete from t', 'EXPLAIN'],
    ['"select" 1', '"select"'],
    ['select 1; select 2', ';'],
    ['select 1;;', ';'],
    ['select 1; drop table t', ';'],
    ['with d as (delete from t returning *) select * from d', 'DELETE'],
    ['with u as (update t set a = 1 returning *) select * from u', 'UPDATE'],
    ['with i as (insert into t values (1) returning *) select * from i', 'INSERT'],
    ['with m as (merge into t using s on true when matched then do nothing) select 1', 'MERGE'],
    ['select * into x from t', 'INTO'],
    ['select update from t', 'UPDATE'],
    ['select * from t for update', 'FOR UPDATE'],
    ['select * from t FOR no key UPDATE', 'FOR NO KEY UPDATE'],
    ['select * from t for share', 'FOR SHARE'],
    ['select * from t for key share', 'FOR KEY SHARE'],
    ['select pg_sleep(1)', 'pg_sleep'],
    ['select pg_catalog.pg_sleep(1)', 'pg_sleep'],
    ['select "pg_sleep"(1)', 'pg_sleep'],
    ['select PG_SLEEP (1)', 'pg_sleep'],
    ['select pg_sleep/**/(1)', 'pg_sleep'],
    ['select pg_sleep_for(1)', 'pg_sleep_for'],
    ['select "pg_catalog"."PG_SLEEP"(1)', 'pg_sleep'],
    ["select nextval('s')", 'nextval'],
    ["select query_to_xml('delete from t', true, true, '')", 'query_to_xml'],
    [';', ';'],
    ["select (a)[1 :nextval('s')]", 'nextval'],
    ['select (a)[:pg_sleep(1)]', 'pg_sleep'],
    ['select U&"pg_\\0073leep"(1)', 'pg_sleep'],
    ['select u&"pg_sl\\+000065ep"(1)', 'pg_sleep'],
    ['select U&"x!0061" UESCAPE \'!\' from t', 'UESCAPE'],
    ['SELECT 1 AS a$$x$, pg_sleep(0) AS y, $x$abc$x$ AS z', 'pg_sleep'],
    ['SELECT 1 AS ä$x$, pg_sleep(1) AS y, $x$abc$x$', 'pg_sleep'],
    ["SELECT $ä$'$ä$ AS a, pg_sleep(0) AS b, 'x' AS c", 'pg_sleep'],
    ["select äe'\\', pg_sleep(0) as s, 'x'", 'pg_sleep'],
    ['select 1 -- c\r, pg_sleep(0) as s', 'pg_sleep'],
    ['select 1into t', 'INTO'],
    ['select x\u00a0from t where 1=1or pg_sleep(1)', 'pg_sleep'],
    ['SELECT ts_stat($q$select to_tsvector(pg_sleep(0)::text)$q$)', 'ts_stat'],
    ["select ts_rewrite('a'::tsquery, 'select 1')", 'ts_rewrite'],
    ["select * from crosstab('select 1') as ct(a int)", 'crosstab'],
    ["select * from crosstab3('select 1')", 'crosstab3'],
    [`'${'x'.repeat(100)}'`, `'${'x'.repeat(39)}…`],
    ['', ''],
    ['   ', ''],
    ['-- только комментарий', ''],
  ])('%s → %s', (sql, found) => {
    expect(checkReadOnlySql(sql)).toEqual({ ok: false, found });
  });
});

/** Пример имени для шаблона: '*' → 'x'. */
const sample = (p: string) => p.replaceAll('*', 'x');

describe('checkReadOnlySql: MSSQL', () => {
  it.each([
    'SELECT [INSERT] FROM [table]',
    'SELECT [DELETE], [UPDATE] FROM [dbo].[таблица]',
    "SELECT value FROM OPENJSON(N'{\"a\":1}') WITH (a int '$.a')",
    'WITH [rows] AS (SELECT 1 AS value) SELECT value FROM [rows]',
    'SELECT * FROM items',
    'SELECT * FROM dbo.items',
    'SELECT * FROM [dbo].[items]',
    'SELECT * FROM "dbo"."items"',
    'SELECT * FROM (VALUES (1), (2)) AS v(n)',
    "SELECT 1 /* DELETE FROM t; */ -- WAITFOR DELAY '00:00:01'\n",
  ])('разрешает чтение T-SQL: %s', (sql) => {
    expect(checkReadOnlySql(sql, 'mssql')).toEqual({ ok: true });
  });

  it.each([
    "SELECT * FROM OPENROWSET('SQLNCLI', 'server', 'select 1')",
    "SELECT * FROM OPENDATASOURCE('SQLNCLI', 'server').db.dbo.t",
    "SELECT * FROM OPENQUERY(linked, 'select 1')",
    "SELECT * FROM OPEN/**/ROWSET('SQLNCLI', 'server', 'select 1')",
    "SELECT * FROM [OPENROWSET]('SQLNCLI', 'server', 'select 1')",
    "SELECT xp_cmdshell('dir')",
    "EXEC sp_executesql N'SELECT 1'",
    "WAITFOR DELAY '00:00:01'",
    'EXEC dbo.p',
    'EXECUTE dbo.p',
    'SET NOCOUNT ON',
    'DBCC CHECKDB',
    "BACKUP DATABASE db TO DISK = 'x'",
    "RESTORE DATABASE db FROM DISK = 'x'",
    'SHUTDOWN',
    'RECONFIGURE',
    'USE otherdb',
    "BULK INSERT t FROM 'x'",
    'WITH d AS (DELETE FROM t OUTPUT deleted.*) SELECT * FROM d',
    'UPDATE [t] SET [x] = 1',
    'SELECT 1; -- комментарий\nDELETE FROM [t]',
    'SELECT 1; /* многокомандный */ SELECT 2',
    'SELECT * FROM otherdb.dbo.items',
    'SELECT * FROM [otherdb].[dbo].[items]',
    'SELECT * FROM otherdb..items',
    'SELECT * FROM [otherdb]..[items]',
    'SELECT * FROM "otherdb"."dbo"."items"',
    'SELECT * FROM linked_server.database.dbo.items',
    'SELECT * FROM [linked_server].[database].[dbo].[items]',
    'SELECT * FROM linked_server.database..items',
    'SELECT * FROM [linked_server]...[items]',
    'SELECT * FROM [linked/**/_server].[database] /* bypass */ . [dbo] . [items]',
    'SELECT * FROM items WITH (UPDLOCK)',
    'SELECT * FROM items WITH (XLOCK)',
    'SELECT * FROM items WITH (HOLDLOCK)',
    'SELECT * FROM items WITH (NOLOCK)',
    'SELECT * FROM items WITH (READUNCOMMITTED)',
    'SELECT * FROM items WITH (READPAST)',
    'SELECT * FROM items WITH (NOLOCK, UPDLOCK, READPAST)',
    'SELECT * FROM items WITH /* comment */ ([NOLOCK], /* comment */ [HOLDLOCK])',
  ])('отклоняет опасный T-SQL: %s', (sql) => {
    expect(checkReadOnlySql(sql, 'mssql').ok).toBe(false);
  });
});

describe('checkReadOnlySql: generic', () => {
  it.each([
    'SELECT [INSERT] FROM [table]',
    "SELECT * FROM OPENJSON(N'[]')",
    'select nextval(1)',
    "SELECT * FROM OPENROWSET('SQLNCLI', 'server', 'select 1')",
    'SELECT xp_cmdshell(1)',
  ])('не применяет правила конкретной СУБД раньше разрешения kind: %s', (sql) =>
    expect(checkReadOnlySql(sql, 'generic')).toEqual({ ok: true }),
  );

  it.each(['DELETE FROM t', 'SELECT 1; SELECT 2', 'WITH d AS (DELETE FROM t) SELECT 1'])(
    'сохраняет общие ограничения: %s',
    (sql) => {
      expect(checkReadOnlySql(sql, 'generic').ok).toBe(false);
    },
  );

  it('по умолчанию сохраняет PostgreSQL-правила для bracket identifiers', () => {
    expect(checkReadOnlySql('SELECT [INSERT] FROM [table]')).toEqual({
      ok: false,
      found: 'INSERT',
    });
    expect(checkReadOnlySql("SELECT * FROM OPENROWSET('x')")).toEqual({ ok: true });
  });
});

describe('checkReadOnlySql: Trino', () => {
  it.each([
    'SELECT 1',
    'WITH rows AS (SELECT 1 AS id) SELECT id FROM rows',
    'VALUES (1), (2)',
    'TABLE tpch.tiny.nation',
    'SELECT * FROM tpch.tiny.nation',
    'SELECT * FROM "tpch"."tiny"."nation"',
    '(SELECT 1) UNION ALL (SELECT 2)',
    "SELECT 'CALL EXECUTE DELETE WITH SESSION' AS value",
    'SELECT session, query, raw_query FROM tpch.tiny.nation',
    'SELECT nation.comment, nation.regionkey FROM tpch.tiny.nation AS nation',
    'SELECT * FROM TABLE(lower_case(1))',
    "SELECT * FROM TABLE(tpch.system.`quer``y`('SELECT 1'))",
  ])('разрешает чтение Trino: %s', (sql) => {
    expect(checkReadOnlySql(sql, 'trino')).toEqual({ ok: true });
  });

  it.each([
    'INSERT INTO t VALUES (1)',
    'UPDATE t SET value = 1',
    'DELETE FROM t',
    'MERGE INTO t USING s ON true WHEN MATCHED THEN UPDATE SET value = 1',
    'CREATE TABLE t (id int)',
    'ALTER TABLE t ADD COLUMN value int',
    'DROP TABLE t',
    'TRUNCATE TABLE t',
    'WITH x AS (CREATE TABLE t (id int)) SELECT 1',
    'SELECT 1; SELECT 2',
    "CALL system.runtime.kill_query('x')",
    'WITH x AS (CALL p()) SELECT 1',
    "EXECUTE IMMEDIATE 'SELECT 1'",
    "SELECT * FROM (EXECUTE IMMEDIATE 'SELECT 1')",
    'PREPARE q FROM SELECT 1',
    'DEALLOCATE PREPARE q',
    'START TRANSACTION READ ONLY',
    'COMMIT',
    'ROLLBACK',
    "SET SESSION query_max_run_time = '1h'",
    'RESET SESSION query_max_run_time',
    'USE catalog.schema',
    'GRANT SELECT ON TABLE t TO role',
    'REVOKE SELECT ON TABLE t FROM role',
    "WITH SESSION foo = 'bar' SELECT 1",
    "WITH /* comment */ SESSION foo = 'bar' SELECT 1",
    "WITH /* outer /* inner */ SESSION foo = 'bar' SELECT 1 /* tail */",
    'SELECT 1 /* outer /* inner */; DELETE FROM t /* tail */',
    "SELECT * FROM TABLE(query('SELECT 1'))",
    "SELECT * FROM TABLE(raw_query('SELECT 1'))",
    "SELECT * FROM TABLE(tpch.system.query('SELECT 1'))",
    "SELECT * FROM TABLE(tpch.system.raw_query('SELECT 1'))",
    'SELECT * FROM TABLE("tpch"."system"."QUERY"(\'SELECT 1\'))',
    "SELECT * FROM TABLE(tpch.system.`query`('SELECT 1'))",
    "SELECT * FROM TABLE(tpch.system.`raw_query`('SELECT 1'))",
  ])('отклоняет запись, control и native pass-through Trino: %s', (sql) => {
    expect(checkReadOnlySql(sql, 'trino').ok).toBe(false);
  });

  it('сообщает имя pass-through function без учёта квалификации и регистра', () => {
    expect(checkReadOnlySql("SELECT * FROM TABLE(catalog.system.RAW_QUERY('x'))", 'trino')).toEqual(
      {
        ok: false,
        found: 'raw_query',
      },
    );
    expect(
      checkReadOnlySql("SELECT * FROM TABLE(catalog.system.`RAW_QUERY`('x'))", 'trino'),
    ).toEqual({ ok: false, found: 'raw_query' });
  });

  it('не переносит Trino restrictions на generic и сохраняет запрет cross-database в MSSQL', () => {
    const passThrough = "SELECT * FROM TABLE(tpch.system.query('SELECT 1'))";
    expect(checkReadOnlySql(passThrough, 'generic')).toEqual({ ok: true });
    expect(checkReadOnlySql('SELECT * FROM otherdb.dbo.items', 'mssql').ok).toBe(false);
    expect(checkReadOnlySql('SELECT * FROM tpch.tiny.nation', 'trino')).toEqual({ ok: true });
  });
});

describe('FORBIDDEN_SQL_FUNCTIONS', () => {
  it.each(FORBIDDEN_SQL_FUNCTIONS.map((p) => [p, sample(p)]))(
    '%s: вызов %s запрещён',
    (_p, name) => {
      expect(checkReadOnlySql(`select ${name}(1)`)).toEqual({ ok: false, found: name });
    },
  );

  it('содержит все группы §47.1', () => {
    for (const name of [
      'dblink',
      'dblink_exec',
      'pg_terminate_backend',
      'pg_cancel_backend',
      'pg_reload_conf',
      'pg_rotate_logfile',
      'pg_promote',
      'pg_log_backend_memory_contexts',
      'pg_advisory_lock',
      'pg_advisory_xact_lock_shared',
      'pg_try_advisory_lock',
      'set_config',
      'pg_read_file',
      'pg_read_binary_file',
      'pg_ls_dir',
      'pg_ls_waldir',
      'pg_stat_file',
      'lo_import',
      'lo_export',
      'loread',
      'lowrite',
      'pg_sleep',
      'pg_sleep_until',
      'nextval',
      'setval',
      'pg_notify',
      'txid_current',
      'pg_current_xact_id',
      'pg_current_xact_id_if_assigned',
      'query_to_xml',
      'query_to_xmlschema',
      'query_to_xml_and_xmlschema',
      'cursor_to_xml',
      'table_to_xml',
      'database_to_xml',
      'schema_to_xml',
      'pg_create_restore_point',
      'pg_switch_wal',
      'pg_start_backup',
      'pg_backup_start',
      'pg_stop_backup',
      'pg_backup_stop',
      'pg_create_logical_replication_slot',
      'pg_drop_replication_slot',
      'pg_replication_origin_create',
      'pg_import_system_collations',
      'ts_stat',
      'ts_rewrite',
      'crosstab',
      'crosstab2',
      'crosstab_hash',
    ]) {
      expect(checkReadOnlySql(`select ${name}(1)`), name).toEqual({ ok: false, found: name });
    }
  });

  it('похожие безопасные имена не задеты', () => {
    for (const name of [
      'lower',
      'local_fn',
      'my_pg_sleep_report',
      'set_name',
      'txid',
      'pg_size_pretty',
    ])
      expect(checkReadOnlySql(`select ${name}(1)`), name).toEqual({ ok: true });
  });
});
