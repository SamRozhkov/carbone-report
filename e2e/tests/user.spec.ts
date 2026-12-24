import { readFile } from 'node:fs/promises';
import {
  adminApi,
  docxText,
  expect,
  loginAdminUi,
  loginUi,
  logoutUi,
  test,
  waitForStack,
} from '../fixtures';

const login = `e2e_${Date.now().toString(36)}`;
const password = 'password123';

test.beforeAll(waitForStack);

test.afterAll(async () => {
  const api = await adminApi();
  const users = await api.get<{ id: string; login: string }[]>('/api/users');
  const u = users.find((x) => x.login === login);
  if (u) await api.del(`/api/users/${u.id}`);
});

test('пользователь: создание админом, просмотр PDF, «Сохранить как» DOCX, история', async ({
  page,
}) => {
  await loginAdminUi(page);
  await page.goto('/admin/users');
  await page.getByRole('button', { name: 'Добавить пользователя' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Логин').fill(login);
  await dialog.getByLabel('Пароль').fill(password);
  await dialog.getByRole('button', { name: 'Создать' }).click();
  await expect(page.getByText(login, { exact: true })).toBeVisible();
  await logoutUi(page);

  await loginUi(page, login, password);
  // Сначала меню отрисовано (пункты для всех пользователей видны), потом проверяем отсутствие админских.
  await expect(page.getByText('Отчёты', { exact: true }).first()).toBeVisible();
  await expect(page.getByText('Выйти', { exact: true })).toBeVisible();
  await expect(page.getByText('Пользователи', { exact: true })).toHaveCount(0);
  await page.goto('/reports');
  await page.getByText('Счёт (демо)', { exact: true }).click();
  // Значения по умолчанию: «Компания» = 1, «Счёт» = 1 (зависимые SQL-списки).
  await expect(page.getByRole('combobox', { name: 'Компания *' })).toContainText('ООО «Ромашка»');
  await expect(page.getByRole('combobox', { name: 'Счёт *' })).toContainText('СЧ-001');

  await page.getByRole('button', { name: 'Сформировать' }).click();
  const frame = page.getByTitle('Предпросмотр отчёта');
  await expect(frame).toBeVisible();
  const pdfUrl = await frame.getAttribute('src');
  expect(pdfUrl).toMatch(/^\/api\/runs\/[0-9a-f-]{36}\/file\?format=pdf&inline=1$/);
  const pdf = await page.request.get(pdfUrl!);
  expect(pdf.headers()['content-type']).toContain('application/pdf');
  expect((await pdf.body()).subarray(0, 4).toString()).toBe('%PDF');

  // Выбора формата на форме нет; под просмотром — «Сохранить как» с форматами Word-шаблона.
  await expect(page.getByRole('radio')).toHaveCount(0);
  const saveAs = page.getByRole('group', { name: 'Сохранить как' });
  await expect(saveAs.getByRole('button')).toHaveText(['PDF', 'DOCX', 'ODT']);
  const downloadPromise = page.waitForEvent('download');
  await saveAs.getByRole('button', { name: 'DOCX' }).click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toMatch(/^Счёт \(демо\) \d{4}-\d{2}-\d{2}\.docx$/);
  const text = await docxText(await readFile((await download.path())!));
  for (const s of ['СЧ-001', 'ООО «Ромашка»', 'Бумага А4', 'Картридж', 'Ручки шариковые'])
    expect(text).toContain(s);
  expect(text).not.toContain('{d.');

  // История: запуск со снимком — собраны PDF и DOCX, меню «Скачать» со всеми форматами.
  await page.goto('/history');
  await expect(page.getByText('Счёт (демо)').first()).toBeVisible();
  await expect(page.getByText('PDF, DOCX').first()).toBeVisible();
  await page.getByRole('button', { name: 'Скачать' }).first().click();
  await expect(page.getByRole('menuitem')).toHaveText(['PDF', 'DOCX', 'ODT']);
});

test('каталог: клавиатура и длинное описание без горизонтального переполнения', async ({
  page,
}) => {
  const api = await adminApi();
  const templates =
    await api.get<{ id: string; name: string; description: string }[]>('/api/templates');
  const description = `Длинное описание ${'без-разрыва-'.repeat(30)}конец`;
  await page.route('**/api/templates', (route) =>
    route.fulfill({
      json: templates.map((template) =>
        template.name === 'Счёт (демо)' ? { ...template, description } : template,
      ),
    }),
  );
  await loginAdminUi(page);

  const link = page.getByRole('link', { name: 'Счёт (демо)', exact: true });
  await expect(link).toBeVisible();
  const main = page.locator('.cr-catalog-row-main').filter({ has: link });
  const descriptionNode = main.getByText(description, { exact: true });
  await expect(descriptionNode).toBeVisible();
  for (const element of [main, descriptionNode]) {
    await expect
      .poll(() => element.evaluate((node) => getComputedStyle(node).overflowWrap))
      .toBe('anywhere');
  }

  await page.setViewportSize({ width: 760, height: 900 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
  expect(await descriptionNode.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);

  const search = page.getByLabel('Поиск отчётов');
  await search.focus();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('combobox', { name: 'Категория' })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(link).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/\/reports\/[0-9a-f-]{36}$/);
});

test('compact: группа, popup и footer имеют реальную видимую геометрию', async ({ page }) => {
  await loginAdminUi(page);
  await page.getByTitle('Свернуть').click();
  await expect(page.getByTitle('Развернуть')).toBeVisible();

  const aside = page.locator('[data-gn-aside-panel]');
  const asideBox = await aside.boundingBox();
  expect(asideBox?.width ?? 0).toBeGreaterThan(0);
  expect(asideBox?.width ?? Infinity).toBeLessThan(120);

  const group = page.getByRole('button', { name: 'Администрирование', exact: true });
  await group.click();
  const users = page.getByRole('button', { name: 'Пользователи', exact: true }).last();
  await expect(users).toBeVisible();
  const groupBox = await group.boundingBox();
  const usersBox = await users.boundingBox();
  expect(usersBox?.width ?? 0).toBeGreaterThan(100);
  expect(usersBox?.height ?? 0).toBeGreaterThan(20);
  expect(usersBox?.x ?? 0).toBeGreaterThanOrEqual((groupBox?.x ?? 0) + (groupBox?.width ?? 0) - 8);

  const footer = page.locator('[class*="gn-aside-header__footer"]:not([class*="footer-divider"])');
  await expect(footer).toBeVisible();
  await expect(footer.getByRole('button', { name: 'Выйти везде' })).toBeVisible();
  const footerBox = await footer.boundingBox();
  expect(footerBox?.width ?? 0).toBeGreaterThan(0);
  expect(footerBox?.y ?? 0).toBeGreaterThan(0);
  expect((footerBox?.y ?? 0) + (footerBox?.height ?? 0)).toBeLessThanOrEqual(900);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );

  await users.click();
  await expect(page).toHaveURL(/\/admin\/users$/);
});
