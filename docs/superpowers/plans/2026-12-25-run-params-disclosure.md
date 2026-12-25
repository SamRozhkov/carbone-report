# Run Parameters Disclosure Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Перенести параметры сформированного отчёта в управляемую выпадающую панель над PDF с автоматическим сворачиванием после успешного повторного запуска.

**Architecture:** Сохранить `ReportRunPage` владельцем состояния и существующий `ParamForm`. Добавить снимок нормализованных параметров последнего успешного запуска, управляемый Gravity UI `Disclosure` и dirty-индикацию; API и серверная логика не меняются.

**Tech Stack:** React 19, TypeScript, Gravity UI `Disclosure`, TanStack Query, Vitest + Testing Library, Playwright, i18next.

**Spec:** `docs/superpowers/specs/2026-12-25-run-params-disclosure-design.md`

## Global Constraints

- До первого запуска форма остаётся открытой без внешней Disclosure-панели.
- После успешного запуска панель находится над PDF и свёрнута; после повторного успеха сворачивается снова.
- Сводка всегда описывает последний успешный запуск, а не несохранённый черновик.
- Черновик переживает сворачивание; ошибка запуска оставляет форму раскрытой.
- Сохранить `pickParams`, required/optional-группы, очистку старого результата, скачивание, подпись и API.
- Новых зависимостей нет; все новые строки добавляются во все семь локалей.
- Node 24; ресурсоёмкие Vitest-прогоны выполнять с `VITEST_MAX_WORKERS=1`.

## Review Focus

- Черновик отличается от последнего запуска: свёрнутая сводка должна показывать старые значения и dirty-предупреждение; это закрепляет Task 1, шаг 1.
- Зависимый query-параметр: labels в сводке должны запрашиваться из query cache по снимку родителей последнего запуска; это закрепляет Task 1, шаг 1.
- Повторная ошибка: старый PDF исчезает, панель остаётся раскрытой, снимок не подменяется; это закрепляет Task 1, шаг 1.
- Смена шаблона или новые параметры ассистента: снимок и dirty-состояние сбрасываются вместе с `runId`; это закрепляет Task 1, шаг 1.
- Реальный повторный запуск: новая панель не должна ломать зависимые SQL-списки и содержимое DOCX; это закрепляет Task 2, шаг 1.

---

### Task 1: Панель, снимок последнего запуска и unit-тесты

**Files:**
- Modify: `apps/web/src/pages/ReportRunPage.tsx`
- Modify: `apps/web/src/pages/ReportRunPage.test.tsx`
- Modify: `apps/web/src/app/global.css`
- Modify: `packages/shared/src/i18n/{ru,en,de,es,fr,pt-BR,zh-CN}/reports.json`

**Interfaces:**
- Consumes: существующие `ParamsInput`, `pickParams(params, values)`, `ParamForm`, `ParamOptionsResult`, `paramsEditing`, `values`, `runId`.
- Produces: `lastRunValues: ParamsInput | null`; render mutation принимает `submittedValues: ParamsInput`; управляемый `Disclosure` использует `expanded={paramsEditing}`, `onUpdate={setParamsEditing}`, `keepMounted={false}`.

- [ ] **Step 1: Сначала переписать и дополнить failing unit-тесты**

В `ReportRunPage.test.tsx` изменить тест `после запуска результат первый...` на проверку панели перед результатом:

```ts
expect(summary.compareDocumentPosition(result)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
expect(screen.queryByRole('textbox', { name: 'Компания *' })).not.toBeInTheDocument();
await userEvent.click(screen.getByRole('button', { name: 'Изменить параметры' }));
expect(screen.getByRole('textbox', { name: 'Компания *' })).toHaveValue('ООО Ромашка');
expect(screen.getByTitle('Предпросмотр отчёта')).toBeInTheDocument();
```

Добавить один сценарий черновика и автоматического сворачивания:

```ts
// После r1 открыть панель, заменить company на «Черновик» и свернуть.
expect(within(summary).getByText('ООО Ромашка')).toBeInTheDocument();
expect(within(summary).queryByText('Черновик')).not.toBeInTheDocument();
expect(screen.getByText('Параметры изменены — текущий отчёт сформирован с прежними значениями')).toBeVisible();
// Повторно открыть: «Черновик» сохранился; отправить и получить r2.
expect(screen.queryByRole('textbox', { name: 'Компания *' })).not.toBeInTheDocument();
expect(within(summary).getByText('Черновик')).toBeInTheDocument();
expect(screen.queryByText(/текущий отчёт сформирован с прежними значениями/)).not.toBeInTheDocument();
```

Расширить тест повторной ошибки: после failed r2 форма и `ошибка генерации: boom` видимы, PDF отсутствует; после возврата к первому шаблону/при новых `assistantParams` снимок сбрасывается вместе с результатом.

Добавить query-параметр с `dependsOn`: после успешного запуска открыть форму, изменить родителя и свернуть. Проверить, что сводка использует cache key с родителем из `lastRunValues` и показывает label последнего запуска, а не raw value или label для чернового родителя.

- [ ] **Step 2: Запустить тесты и подтвердить RED**

Run:

```bash
source "$HOME/.nvm/nvm.sh" && nvm use 24 && pnpm --filter @carbone-reports/web exec vitest run src/pages/ReportRunPage.test.tsx
```

Expected: FAIL на старом порядке сводки после PDF, отсутствии кнопки сворачивания, dirty-сообщения и снимка значений. Ошибки должны относиться к новым требованиям, а не к опечаткам в harness.

- [ ] **Step 3: Реализовать снимок и разместить панель над результатом**

В `ReportRunPage.tsx` добавить `lastRunValues`, сбрасываемый в существующем effect вместе с `runId`. Изменить mutation на передачу нормализованного снимка:

```ts
const submittedValues = pickParams(t.params, values);
render.mutate(submittedValues);
// mutationFn: (submittedValues: ParamsInput) => api.reports.render(id, { params: submittedValues })
// onSuccess: ({ runId }, submittedValues) => { setLastRunValues(submittedValues); ... }
```

При `lastRunValues !== null` рендерить `<section className="cr-run-params">` перед `cr-run-result`. Внутри использовать `Disclosure`; collapsed summary сохраняет доступное имя `reports:run.editParams`, expanded summary получает `reports:run.hideParams`. При `lastRunValues === null` рендерить существующую форму без Disclosure. Именно снимок, а не `runId`, определяет наличие панели: после неудачного повторного запуска PDF исчезает, а панель остаётся раскрытой.

В раскрытом содержимом использовать существующую форму, в свёрнутом — `<dl>`. Все обращения сводки к значениям и `dependsOn` перевести с `values` на `lastRunValues`. Dirty вычислять по `JSON.stringify(pickParams(t.params, values)) !== JSON.stringify(lastRunValues)`: `pickParams` фиксирует порядок ключей порядком `t.params`.

Добавить warning `Alert` с `reports:run.paramsDraftChanged` при dirty; он остаётся видимым и в свёрнутом состоянии. Не менять существующий сброс `runId`, подписи и download при submit.

- [ ] **Step 4: Добавить переводы и минимальные стили**

Во все семь `reports.json` добавить `run.hideParams` и `run.paramsDraftChanged`; RU dirty-текст должен точно совпасть с шагом 1. Обновить `.cr-run-params`: панель занимает ширину результата, имеет границу/отступы панели вместо прежнего `border-top`; внутренняя форма сохраняет `--cr-form-max-width`. Не менять размеры PDF и остальные страницы.

- [ ] **Step 5: Подтвердить GREEN и регрессии web**

Run:

```bash
source "$HOME/.nvm/nvm.sh" && nvm use 24 && pnpm --filter @carbone-reports/web exec vitest run src/pages/ReportRunPage.test.tsx
source "$HOME/.nvm/nvm.sh" && nvm use 24 && VITEST_MAX_WORKERS=1 pnpm --filter @carbone-reports/web test
source "$HOME/.nvm/nvm.sh" && nvm use 24 && pnpm i18n:check && pnpm typecheck && pnpm lint
```

Expected: целевой файл и полный web suite PASS, все проверки exit 0. Зафиксировать фактические counts и любые предупреждения.

- [ ] **Step 6: Commit**

```bash
git add apps/web/src/pages/ReportRunPage.tsx apps/web/src/pages/ReportRunPage.test.tsx apps/web/src/app/global.css packages/shared/src/i18n docs/superpowers/specs/2026-12-25-run-params-disclosure-design.md docs/superpowers/plans/2026-12-25-run-params-disclosure.md
git commit -m "feat(web): перенести параметры над результатом"
```

### Task 2: E2E повторного формирования и финальная проверка

**Files:**
- Modify: `e2e/tests/sql-params.spec.ts`
- Modify: `README.md`, `README.en.md` только если текущее описание расположения параметров устарело

**Interfaces:**
- Consumes: панель и доступные имена кнопок из Task 1; существующие `loginAdminUi`, `pick`, `docxText`.
- Produces: проверенный пользовательский сценарий изменения параметров над PDF и повторного запуска.

- [ ] **Step 1: Добавить E2E assertions до изменения production-кода ради теста**

В существующем сценарии после первого PDF проверить:

```ts
const params = page.getByRole('region', { name: 'Параметры отчёта' });
const result = page.getByRole('region', { name: 'Отчёт готов' });
await expect(params).toBeVisible();
expect(await params.evaluate((el, other) => el.compareDocumentPosition(other), await result.elementHandle())).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
await page.getByRole('button', { name: 'Изменить параметры' }).click();
await expect(page.getByTitle('Предпросмотр отчёта')).toBeVisible();
```

После обратного выбора «Ромашки» и `СЧ-001` повторно сформировать отчёт. Проверить автоматическое сворачивание, новый PDF и итоговый DOCX с `СЧ-001`/`ООО «Ромашка»`; dirty-предупреждение исчезает. При необходимости переписать assertion порядка идиоматичным Playwright `expect` без browser-global `Node`, но сохранить проверку реального DOM order.

- [ ] **Step 2: Запустить целевой E2E на обновлённом OrbStack**

Сначала пересобрать web текущей веткой, затем запустить только `sql-params.spec.ts` штатной командой проекта с нужным base URL. При worktree использовать `--project-directory /Users/sam/carbone-reports` и `--env-file /Users/sam/carbone-reports/.env`, чтобы nginx получил существующие сертификаты; не читать и не копировать секреты.

Expected: сценарий PASS, включая оба DOCX и расположение панели над PDF. При RED сначала определить причину по фактическому trace, не ослаблять assertions.

- [ ] **Step 3: Проверить документацию и финальный набор**

Обновить только фактически устаревшие описания. Запустить:

```bash
source "$HOME/.nvm/nvm.sh" && nvm use 24 && pnpm docs:check && pnpm site:check && pnpm exec prettier --check .
source "$HOME/.nvm/nvm.sh" && nvm use 24 && VITEST_MAX_WORKERS=1 pnpm test
source "$HOME/.nvm/nvm.sh" && nvm use 24 && pnpm test:scripts
source "$HOME/.nvm/nvm.sh" && nvm use 24 && pnpm e2e
```

Expected: все команды exit 0; полный E2E PASS. Проверить `git status`, удалить только созданные проверками временные файлы и получить scoped code review.

- [ ] **Step 4: Commit и push**

```bash
git add e2e/tests/sql-params.spec.ts README.md README.en.md
git commit -m "test(e2e): проверить панель параметров над отчётом"
git push origin feat/app-ux-design
```

Если README не менялся, не добавлять его в commit. После push дождаться CI PR #47; merge выполнять только по отдельной команде пользователя.
