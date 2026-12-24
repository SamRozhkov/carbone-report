# App Forms and UX Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Улучшить каталог, форму запуска, навигацию и редактор шаблона без изменения backend contracts и существующих функций.

**Architecture:** Эволюция текущего React/Gravity UI: scoped CSS и существующие Field/ParamForm/PageHeader, без новой component library. Сохраняются API, RBAC, draft/edit-lock/AI/OnlyOffice workflows и две темы.

**Tech Stack:** React 19, TypeScript, Gravity UI, React Router, TanStack Query, Vitest, Playwright, Node 24.

**Spec:** `docs/superpowers/specs/2026-12-24-app-ux-design.md`

## Global Constraints

- Никаких новых UI-зависимостей, Tailwind, изменений API/RBAC или мобильного redesign.
- Сохранить Gravity UI, `cr-` CSS prefix, light/dark, семь языков и существующие маршруты.
- Required/dependency/loading/empty/error states должны быть видимы inline; ошибки не только в toast.
- Primary/disabled/destructive actions последовательны; keyboard/focus/semantic links обязательны.
- Старые editor tab links перенаправляются; draft/dirty/edit lock/version/AI/OnlyOffice не теряются.
- Node 24: `source "$HOME/.nvm/nvm.sh" && nvm use 24` перед командами.
- Каждая задача: RED → GREEN → commit → fresh review. Push/PR только по отдельной команде.

## Review Focus

- Обязательные или зависимые параметры не должны исчезать в advanced секции — Task 3 tests.
- Каталог доступен по клавиатуре и screen reader, поиск/фильтр не создаёт пустых секций — Task 2.
- Пустые navigation groups скрываются по ролям без изменения прав — Task 4.
- Старые tab query params и AI `openTab('data'|'params'|'document')` сохраняют правильный раздел — Task 5.
- Скрытие/показ OnlyOffice требует resize, а вкладки не сбрасывают draft/test params/preview — Task 5.

---

### Task 1: Scoped form/layout правила

**Files:**
- Modify: `apps/web/src/app/global.css`
- Modify: `apps/web/src/components/{Field,ParamForm,PageHeader}.tsx` только где не хватает shared semantics
- Test: `apps/web/src/components/{Field,ParamForm}.test.tsx`

**Interfaces:**
- Produces scoped CSS classes `cr-form-layout`, `cr-form-section`, `cr-form-actions`, `cr-inline-field` и neutral/catalog/page layout tokens для последующих задач.
- Field сохраняет существующий API; добавляет aria-describedby/inline hint/error только при отсутствии эквивалента.

- [ ] **Step 1: Write failing component tests**

Cases: label связан с control, hint/error имеет стабильный id и aria-describedby, required/loading/disabled не удаляют пояснение, action area сохраняет primary справа. Добавить light/dark class-level assertion без visual-only mock.

- [ ] **Step 2: Verify RED**

Run: `pnpm --filter @carbone-reports/web exec vitest run src/components/Field.test.tsx src/components/ParamForm.test.tsx`
Expected: FAIL только по отсутствующей semantics/styling hooks.

- [ ] **Step 3: Implement scoped CSS and component semantics**

Использовать Gravity tokens и `cr-` classes; не менять глобальные сторонние компоненты и не вводить inline-стили дубликатов. Сохранить существующий Field API.

- [ ] **Step 4: Verify GREEN**

Run команды Step 2, `pnpm --filter @carbone-reports/web typecheck` и Prettier changed files.
Expected: PASS без новых warnings.

- [ ] **Step 5: Commit**

```bash
git add apps/web/src/app/global.css apps/web/src/components
 git commit -m "feat(web): общие правила форм и рабочей области"
```

### Task 2: Каталог отчётов списком

**Files:**
- Modify: `apps/web/src/pages/ReportsPage.tsx`, `apps/web/src/pages/ReportsPage.test.tsx`
- Modify: `apps/web/src/app/global.css`
- Modify: `packages/shared/src/i18n/*/reports.json` только для новых filter/empty labels

**Interfaces:**
- Consumes: существующий `GET /api/templates`, `TemplateSummary`, shared layout rules.
- Produces: semantic React Router links на `/reports/:id`, поиск + category filter и существующая группировка `sectionsOf`.

- [ ] **Step 1: Write failing catalog tests**

Cases: title/description/format/date в строке; link доступен по keyboard и ведёт на правильный id; search по name/description; category filter; отсутствие пустых секций; distinct empty catalog/no results/error/loading; права/emptyAuthor не меняются.

- [ ] **Step 2: Verify RED**

Run: `pnpm --filter @carbone-reports/web exec vitest run src/pages/ReportsPage.test.tsx`
Expected: FAIL по card-onClick/отсутствию category filter и новых states.

- [ ] **Step 3: Implement list catalog**

Заменить card grid на компактный list с semantic links. Сохранить `sectionsOf` сортировку и показывать заголовки по существующему правилу после фильтрации. Использовать текущий API без изменений.

- [ ] **Step 4: Verify GREEN**

Run ReportsPage test, `pnpm i18n:check`, web typecheck и Prettier.
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/web/src/pages/ReportsPage.tsx apps/web/src/pages/ReportsPage.test.tsx apps/web/src/app/global.css packages/shared/src/i18n
 git commit -m "feat(web): список и фильтры каталога отчётов"
```

### Task 3: Форма запуска и приоритет результата

**Files:**
- Modify: `apps/web/src/pages/ReportRunPage.tsx`, `ReportRunPage.test.tsx`
- Modify: `apps/web/src/components/{ParamForm,Field}.tsx` при необходимости
- Modify: `apps/web/src/app/global.css`
- Modify: `packages/shared/src/i18n/*/{reports,common}.json` для advanced/edit/result labels

**Interfaces:**
- Consumes: существующие params/options/render/save/sign/download flows и Task 1 semantics.
- Produces: required-first form, collapsed optional секция, result-first состояние и «Изменить параметры» без потери значений.

- [ ] **Step 1: Write failing run-form tests**

Cases: required params видимы; optional в collapsed секции со счётчиком; dependency waiting/loading/empty/error inline; смена родителя сохраняет прежний reset; submit disabled причина доступна; primary остаётся на месте; после успешного render результат главный, сводка параметров и возврат сохраняют все values; sign/save/download/history не ломаются.

- [ ] **Step 2: Verify RED**

Run: `pnpm --filter @carbone-reports/web exec vitest run src/pages/ReportRunPage.test.tsx src/components/ParamForm.test.tsx`
Expected: FAIL по новой структуре/result-first behavior.

- [ ] **Step 3: Implement form and result states**

Использовать существующий ParamForm и state; не менять API render или timing. Не скрывать required в advanced. Сохранить values в текущем state/storage и показывать результат без искусственного progress.

- [ ] **Step 4: Verify GREEN**

Run команды Step 2, полный web test, i18n/typecheck/Prettier.
Expected: PASS; нет новых React warnings.

- [ ] **Step 5: Commit**

```bash
git add apps/web/src/pages/ReportRunPage.tsx apps/web/src/pages/ReportRunPage.test.tsx apps/web/src/components apps/web/src/app/global.css packages/shared/src/i18n
 git commit -m "feat(web): удобная форма запуска отчёта"
```

### Task 4: Группировка навигации

**Files:**
- Modify: `apps/web/src/app/Layout.tsx`, `apps/web/src/app/global.css`
- Test: существующий `apps/web/src/app/Layout.test.tsx` или ближайший shell test
- Modify: `packages/shared/src/i18n/*/common.json`

**Interfaces:**
- Produces: группы Работа / Конструктор / Администрирование с прежними AsideHeader items и role-based visibility.
- Сохраняет footer Assistant/About/theme/locale/user/logout/logoutAll и active route.

- [ ] **Step 1: Write failing navigation tests**

Для admin: все группы и порядок; user без прав: только Работа и ни один пустой group heading; author видит Конструктор без admin-only items; active route и navigation вызовы прежние; compact/scroll/footer работают.

- [ ] **Step 2: Verify RED**

Run существующий Layout test.
Expected: FAIL по отсутствию group labels/структуры.

- [ ] **Step 3: Implement groups**

Добавить semantic group labels/разделители в текущий AsideHeader без изменения route IDs и прав. Пустые groups не рендерятся; основные Reports/History не требуют дополнительного клика. Добавить переводы групп.

- [ ] **Step 4: Verify GREEN**

Run Layout test, полный web test, i18n/typecheck/Prettier.
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/web/src/app packages/shared/src/i18n
 git commit -m "feat(web): группировка навигации по задачам"
```

### Task 5: Четыре раздела редактора

**Files:**
- Modify: `apps/web/src/pages/admin/template-editor/TemplateEditorPage.tsx`
- Create: `apps/web/src/pages/admin/template-editor/DataWorkspace.tsx` для локального Queries/Params представления
- Modify: `apps/web/src/pages/admin/template-editor/{DataTab,ParamsTab,ChartsTab,PdfTab,PreviewTab,DocumentTab}.tsx` только для layout integration
- Modify: `apps/web/src/pages/admin/template-editor/*.test.tsx`, `apps/web/src/app/global.css`
- Modify: `packages/shared/src/i18n/*/editor.json`

**Interfaces:**
- Produces global tabs `document|data|result|settings`; DataWorkspace local `queries|params` без нового route.
- Legacy `charts|pdf|preview` → result; `params` → data с локальным params; `data` сохраняет текущий local selection.
- AI `openTab` использует тот же redirect и вызывает local params для `params`.

- [ ] **Step 1: Write failing editor tests**

Cases: четыре global tabs; все legacy redirects; local queries/params; selected query/test params/preview сохраняются; AI openTab; dirty/save/version conflict/edit lock; OnlyOffice resize при возврате Document; Export/download и все tabs props не теряются.

- [ ] **Step 2: Verify RED**

Run: `pnpm --filter @carbone-reports/web exec vitest run src/pages/admin/template-editor`
Expected: FAIL по старым семи tabs/отсутствию DataWorkspace mapping.

- [ ] **Step 3: Implement grouped editor**

Обновить TABS и query params; создать DataWorkspace только для локального представления. Result включает Charts/Pdf/Preview с доступным внутренним представлением без дублирования глобального tab bar. Не переписывать tab business logic.

- [ ] **Step 4: Verify GREEN**

Run template-editor tests, полный web test, i18n/typecheck/Prettier.
Expected: PASS без роста warnings.

- [ ] **Step 5: Commit**

```bash
git add apps/web/src/pages/admin/template-editor apps/web/src/app/global.css packages/shared/src/i18n
 git commit -m "feat(web): четыре раздела редактора шаблона"
```

### Task 6: Документация, visual/E2E и полная проверка

**Files:**
- Modify: `CHANGELOG.md`, активные README/help sections при необходимости
- Modify: `e2e/shots/site.shots.ts`, существующие E2E specs при изменении selectors/flow
- Update: `site/shots/ru/*.png`, `site/shots/en/*.png` через штатный generator

**Interfaces:**
- Consumes: готовый UI Tasks 1–5.
- Produces: актуальные screenshots и проверенный основной пользовательский путь.

- [ ] **Step 1: Add/verify E2E scenarios**

Сохранить/обновить login → catalog → run → PDF и editor query → params → execute → save. Добавить keyboard catalog и old-editor-link smoke. Не добавлять отдельный mobile suite.

- [ ] **Step 2: Update visual artifacts**

Запустить штатный `pnpm site:shots` против обновлённого стека; прочитать полученные RU/EN catalog/run/editor screenshots и проверить layout, overflow, dark theme где существует. Обновить CHANGELOG.

- [ ] **Step 3: Run complete verification**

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

Expected: все exit 0. Сохранить полный набор тестов; ресурсные flakes диагностировать без удаления assertions.

- [ ] **Step 4: Rebuild Docker and exercise flows**

`docker compose up -d --build` на текущем OrbStack; health/ready/SPA и реальный основной путь + OnlyOffice editor. Не выполнять destructive cleanup без разрешения.

- [ ] **Step 5: Commit and whole-branch review**

```bash
git add CHANGELOG.md README.md README.en.md e2e site/shots apps/web packages/shared/src/i18n
 git commit -m "docs: обновлённые UX и экраны приложения"
```

Fresh whole-branch review от `a0789dd`; Critical/Important исправить до завершения. Push/PR только по отдельной команде пользователя.
