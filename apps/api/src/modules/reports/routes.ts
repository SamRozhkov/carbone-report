import { randomUUID } from 'node:crypto';
import {
  IdParams,
  type OutputFormat,
  type ParamsInput,
  type ParamValue,
  PreviewBody,
  RenderBody,
  RunQueryBody,
  RUNS_PAGE_SIZE,
  RunsQuery,
  type RunDto,
  type RunsPage,
} from '@carbone-reports/shared';
import type { Locale } from '@carbone-reports/shared/i18n';
import { and, count, desc, eq, inArray, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import type { App } from '../../app';
import {
  reportRunFiles,
  reportRunSignatures,
  reportRuns,
  users,
  type RunSignatureRow,
} from '../../db/schema';
import type { AppDeps } from '../../deps';
import { Deadline } from '../../lib/deadline';
import { AppError, notFound, ruText } from '../../lib/errors';
import { contentDisposition, MIME, SIG_MIME } from '../../lib/http';
import { assertTemplateAccess } from '../access/access';
import { currentUser, type Guards } from '../auth/guards';
import { previewQuery } from '../queries/executor';
import { resolveParams } from '../queries/params';
import { loadTemplateFull, templateFileRef, type TemplateFull } from '../templates/service';
import { templatePdf } from '../pdf/finish';
import { resolveReportLocale } from './report-locale';
import { collectReportData, renderReport } from './service';
import {
  ensureRunFile,
  formatUnavailable,
  readSnapshotFile,
  renderFromSnapshot,
  resolveRunFormat,
  runFormats,
  snapshotGone,
  snapshotPaths,
  toRunSignature,
  writeSnapshot,
} from './snapshot';

const PREVIEW_ROWS = 50;

/** В запись об ошибке: разрешённые параметры, а если не получилось — только известные шаблону ключи. */
function paramsForErrorRun(full: TemplateFull, input: ParamsInput): Record<string, ParamValue> {
  try {
    return resolveParams(full.params, input);
  } catch {
    const out: Record<string, ParamValue> = {};
    for (const p of full.params) {
      if (Object.hasOwn(input, p.name)) out[p.name] = input[p.name]!;
    }
    return out;
  }
}

export function registerReportRoutes(app: App, deps: AppDeps, guards: Guards): void {
  const { db, storage } = deps;

  /** Язык отчёта шаблона для строящего (§45.2); язык профиля читается только для 'user'. */
  async function reportLocaleFor(full: TemplateFull, userId: string, reqLocale: Locale) {
    const setting = full.row.reportLocale;
    if (setting !== 'user') return resolveReportLocale(setting, null, reqLocale);
    const [me] = await db.select({ locale: users.locale }).from(users).where(eq(users.id, userId));
    return resolveReportLocale(setting, me?.locale ?? null, reqLocale);
  }

  app.post(
    '/api/reports/:id/render',
    { preHandler: guards.requireUser, schema: { params: IdParams, body: RenderBody } },
    async (req, reply) => {
      // Срок отсчитывается от начала обработки запроса.
      const deadline = new Deadline(deps.config.reportTimeoutMs);
      const user = currentUser(req);
      // До загрузки и до любой записи запуска: недоступный шаблон не оставляет следов в истории.
      await assertTemplateAccess(db, user, req.params.id);
      const full = await loadTemplateFull(db, req.params.id);
      // Язык отчёта — один раз на построение (§45.2); запуск запоминает его для подписи и сборки форматов.
      const locale = await reportLocaleFor(full, user.id, req.locale);
      const runId = randomUUID();
      const started = Date.now();
      const ext = full.row.fileExt;
      const snap = snapshotPaths(runId, ext);
      const base = {
        id: runId,
        templateId: full.row.id,
        templateName: full.row.name,
        templateVersion: full.row.version,
        userId: user.id,
        reportLocale: locale,
      };
      let snapshotStarted = false;
      try {
        const { data, params } = await collectReportData(deps, full, req.body.params, deadline);
        // Снимок (§24.2): данные и копия файла шаблона; любой формат запуска собирается только из него.
        snapshotStarted = true;
        await writeSnapshot(deps, runId, ext, data, await templateFileRef(deps, full.row).read());
        const pdf = templatePdf(full, deps.config.encryptionKey);
        await storage.write(
          snap.pdfOptions,
          Buffer.from(
            JSON.stringify({
              options: pdf.options,
              passwordSet: full.row.pdfPasswordEnc !== null,
              attachments: pdf.attachments.map(({ name, placement, sortOrder, pages, pdfa }) => ({
                name,
                placement,
                sortOrder,
                pages,
                pdfa,
              })),
            }),
          ),
        );
        const out = await renderFromSnapshot(
          deps,
          runId,
          ext,
          full.row.version,
          'pdf',
          locale,
          deadline,
          pdf,
        );
        await storage.write(snap.out('pdf'), out);
        await db.transaction(async (tx) => {
          await tx.insert(reportRuns).values({
            ...base,
            params,
            status: 'ok',
            snapshot: true,
            filePath: snap.template,
            // R16: положение штампа из тех же настроек, что записаны в pdf-options.json снимка.
            signaturePosition: pdf.options.signature?.position ?? null,
            // Способ подписи — из того же снимка (§42.1); нет поля — .p12.
            signMethod: pdf.options.signature ? (pdf.options.signature.method ?? 'p12') : null,
            durationMs: Date.now() - started,
          });
          await tx
            .insert(reportRunFiles)
            .values({ runId, format: 'pdf', filePath: snap.out('pdf') });
        });
        return reply.status(201).send({ runId });
      } catch (e) {
        // Незавершённый снимок не нужен. Удаление не ждём: во время бэкапа удаления стоят в очереди.
        if (snapshotStarted) {
          void storage
            .remove(snap.dir)
            .catch((err) => req.log.warn({ err, runId }, 'снимок запуска не удалён'));
        }
        // Ошибки ввода пользователя историю не засоряют.
        if (!(e instanceof AppError && e.code === 'VALIDATION')) {
          try {
            await db.insert(reportRuns).values({
              ...base,
              params: paramsForErrorRun(full, req.body.params),
              status: 'error',
              // В истории — по-русски (err.message), как журнал.
              error: e instanceof AppError ? e.message : ruText('internal'),
              durationMs: Date.now() - started,
            });
          } catch (insertErr) {
            req.log.error(insertErr);
          }
        }
        throw e;
      }
    },
  );

  app.get(
    '/api/runs',
    { preHandler: guards.requireUser, schema: { querystring: RunsQuery } },
    async (req): Promise<RunsPage> => {
      const me = currentUser(req);
      const q = req.query;
      const where: SQL[] = [];
      // Обычный пользователь всегда видит только свои запуски, фильтр userId игнорируется.
      if (me.role !== 'admin') where.push(eq(reportRuns.userId, me.id));
      else if (q.userId) where.push(eq(reportRuns.userId, q.userId));
      if (q.templateId) where.push(eq(reportRuns.templateId, q.templateId));
      if (q.status) where.push(eq(reportRuns.status, q.status));
      const cond = where.length ? and(...where) : undefined;

      const [rows, [totalRow]] = await Promise.all([
        db
          .select({ run: reportRuns, login: users.login })
          .from(reportRuns)
          .innerJoin(users, eq(users.id, reportRuns.userId))
          .where(cond)
          .orderBy(desc(reportRuns.createdAt), desc(reportRuns.id))
          .limit(RUNS_PAGE_SIZE)
          .offset((q.page - 1) * RUNS_PAGE_SIZE),
        db.select({ n: count() }).from(reportRuns).where(cond),
      ]);

      // Собранные форматы — только для запусков со снимком на этой странице.
      const snapIds = rows.filter(({ run }) => run.snapshot).map(({ run }) => run.id);
      const built = new Map<string, OutputFormat[]>();
      const signatures = new Map<string, RunSignatureRow>();
      if (snapIds.length > 0) {
        const [files, signed] = await Promise.all([
          db
            .select({ runId: reportRunFiles.runId, format: reportRunFiles.format })
            .from(reportRunFiles)
            .where(inArray(reportRunFiles.runId, snapIds)),
          db.select().from(reportRunSignatures).where(inArray(reportRunSignatures.runId, snapIds)),
        ]);
        for (const f of files) built.set(f.runId, [...(built.get(f.runId) ?? []), f.format]);
        for (const sig of signed) signatures.set(sig.runId, sig);
      }

      const items: RunDto[] = rows.map(({ run, login }) => ({
        id: run.id,
        templateId: run.templateId,
        templateName: run.templateName,
        templateVersion: run.templateVersion,
        userId: run.userId,
        userLogin: login,
        params: run.params,
        outputFormat: run.outputFormat,
        status: run.status,
        error: run.error,
        fileAvailable: run.status === 'ok' && !!run.filePath && !run.fileDeleted,
        ...runFormats(run, built.get(run.id) ?? []),
        signature: signatures.has(run.id) ? toRunSignature(signatures.get(run.id)!) : null,
        // Подписывает только владелец (§39.3): администратору чужой запуск подписать нельзя.
        signable:
          run.userId === me.id &&
          run.snapshot &&
          run.status === 'ok' &&
          !run.fileDeleted &&
          run.signaturePosition !== null &&
          !signatures.has(run.id),
        signMethod: run.signMethod,
        durationMs: run.durationMs,
        createdAt: run.createdAt.toISOString(),
      }));
      return { items, total: totalRow?.n ?? 0, page: q.page, pageSize: RUNS_PAGE_SIZE };
    },
  );

  app.get(
    '/api/runs/:id/file',
    {
      preHandler: guards.requireUser,
      schema: {
        params: IdParams,
        querystring: z.object({
          // Строка, а не enum: любой недоступный формат — одна ошибка «формат недоступен…» (§24.4).
          format: z.string().max(16).optional(),
          inline: z.enum(['0', '1']).optional(),
          /** Подписанный PDF (§39.3). */
          signed: z.enum(['0', '1']).optional(),
        }),
      },
    },
    async (req, reply) => {
      // Сборка из снимка — в общем сроке, отсчёт от начала запроса на скачивание (§24.2).
      const deadline = new Deadline(deps.config.reportTimeoutMs);
      const me = currentUser(req);
      const [run] = await db.select().from(reportRuns).where(eq(reportRuns.id, req.params.id));
      // Чужой запуск для пользователя неотличим от несуществующего.
      if (!run || (me.role !== 'admin' && run.userId !== me.id)) throw notFound('run');
      if (run.status !== 'ok' || !run.filePath) throw notFound('file');
      if (req.query.signed === '1') {
        // R10: подписанный файл есть только в PDF.
        if (req.query.format !== undefined && req.query.format !== 'pdf') throw formatUnavailable();
        if (run.fileDeleted) throw snapshotGone();
        const [sig] = await db
          .select()
          .from(reportRunSignatures)
          .where(eq(reportRunSignatures.runId, run.id));
        if (!sig) throw notFound('file');
        const date = run.createdAt.toISOString().slice(0, 10);
        return reply
          .header('content-type', MIME.pdf)
          .header(
            'content-disposition',
            contentDisposition(`${run.templateName} ${date}-signed.pdf`, req.query.inline === '1'),
          )
          .send(await readSnapshotFile(deps, sig.filePath));
      }
      if (req.query.format === 'sig') {
        // Открепленная подпись ГОСТ (§42.6): только скачивание, без signed и inline.
        if (req.query.signed !== undefined || req.query.inline !== undefined)
          throw formatUnavailable();
        if (run.fileDeleted) throw snapshotGone();
        const [sig] = await db
          .select()
          .from(reportRunSignatures)
          .where(eq(reportRunSignatures.runId, run.id));
        if (!sig || sig.method !== 'gost' || !sig.sigPath) throw notFound('file');
        const date = run.createdAt.toISOString().slice(0, 10);
        return reply
          .header('content-type', SIG_MIME)
          .header(
            'content-disposition',
            contentDisposition(`${run.templateName} ${date}-signed.pdf.sig`),
          )
          .send(await readSnapshotFile(deps, sig.sigPath));
      }
      const format = resolveRunFormat(run, req.query.format);
      let content: Buffer;
      if (run.snapshot) {
        if (run.fileDeleted) throw snapshotGone();
        // Ошибка сборки (в том числе CARBONE_COMMUNITY и CONVERT_ERROR) уходит как есть; статус запуска не меняется.
        content = await ensureRunFile(deps, run, format, deadline);
      } else {
        if (run.fileDeleted) throw new AppError('GONE', 410, { key: 'run.fileExpired' });
        try {
          content = await storage.read(run.filePath);
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code === 'ENOENT')
            throw new AppError('GONE', 410, { key: 'run.fileExpired' });
          throw e;
        }
      }
      const date = run.createdAt.toISOString().slice(0, 10);
      return reply
        .header('content-type', MIME[format])
        .header(
          'content-disposition',
          contentDisposition(`${run.templateName} ${date}.${format}`, req.query.inline === '1'),
        )
        .send(content);
    },
  );

  app.post(
    '/api/templates/:id/queries/run',
    { preHandler: guards.requireTemplateEdit, schema: { params: IdParams, body: RunQueryBody } },
    async (req) => {
      const full = await loadTemplateFull(db, req.params.id);
      const dsId = req.body.datasourceId ?? full.row.datasourceId;
      const { adapter, name } = await deps.sources.get(dsId);
      return previewQuery(adapter, name, req.body.sql, req.body.params, {
        timeoutMs: deps.config.queryTimeoutMs,
        maxRows: deps.config.queryMaxRows,
        previewRows: PREVIEW_ROWS,
      });
    },
  );

  app.post(
    '/api/templates/:id/preview',
    { preHandler: guards.requireTemplateEdit, schema: { params: IdParams, body: PreviewBody } },
    async (req, reply) => {
      const deadline = new Deadline(deps.config.reportTimeoutMs);
      const full = await loadTemplateFull(db, req.params.id);
      const { data } = await collectReportData(deps, full, req.body.params, deadline);
      if (req.body.mode === 'data') return data;
      // Превью — по тому же правилу, что построение (§45.2).
      const locale = await reportLocaleFor(full, currentUser(req).id, req.locale);
      const pdf = await renderReport(
        deps,
        templateFileRef(deps, full.row),
        data,
        'pdf',
        locale,
        deadline,
        templatePdf(full, null),
      );
      return reply
        .header('content-type', MIME.pdf)
        .header('content-disposition', contentDisposition(`${full.row.name}.pdf`, true))
        .send(pdf);
    },
  );
}
