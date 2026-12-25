import { adminApi, demoTemplateId, expect, loginAdminUi, test, waitForStack } from '../fixtures';

test.beforeAll(waitForStack);

test('админ: запрос во вкладке «Данные», предпросмотр и дерево тегов', async ({ page }) => {
  const id = await demoTemplateId(await adminApi());
  await loginAdminUi(page);

  await page.goto(`/admin/templates/${id}?tab=data`);

  // Подсветка: токены SQL получают классы, отличные от mtk1 (обычный текст) — язык зарегистрирован.
  const sql = page.getByRole('group', { name: 'SQL', exact: true });
  await expect(sql.locator('.view-line span[class*="mtk"]:not(.mtk1)').first()).toBeVisible();
  await page.getByRole('button', { name: /^items/ }).click();
  await page.getByRole('radio', { name: 'Параметры' }).click();
  await expect(page.getByRole('textbox', { name: 'Подпись параметра 1' })).toHaveValue('Компания');
  await page.getByRole('radio', { name: 'Запросы' }).click();
  await page.getByRole('button', { name: 'Выполнить' }).click();
  await expect(page.getByText('Бумага А4', { exact: true })).toBeVisible();

  // Редактор принимает ввод, а «Сохранить запросы» отправляет изменённый SQL.
  await sql.locator('.view-lines').click();
  await page.keyboard.press('End');
  await page.keyboard.type(' ');
  await expect(page.getByText('Есть несохранённые изменения')).toBeVisible();
  const saved = page.waitForResponse(
    (response) => /\/api\/templates\/[^/]+\/queries$/.test(response.url()) && response.ok(),
  );
  await page.getByRole('button', { name: 'Сохранить запросы' }).click();
  await saved;
  await expect(page.getByText('Запросы сохранены')).toBeVisible();
  await expect(page.getByText('Есть несохранённые изменения')).toHaveCount(0);

  const company = page.getByRole('combobox', { name: 'Компания *' });
  const dependentOptions = page.waitForResponse(
    (response) =>
      /\/api\/templates\/[^/]+\/params\/invoiceId\/options$/.test(response.url()) &&
      response.request().postDataJSON().params.companyId === 2,
  );
  await company.click();
  await page.getByRole('option', { name: 'АО «Лютик»', exact: true }).click();
  await dependentOptions;
  await page.getByRole('radio', { name: 'Параметры' }).click();
  const checked = page.waitForRequest(
    (request) =>
      request.method() === 'POST' &&
      /\/api\/templates\/[^/]+\/params\/invoiceId\/options$/.test(request.url()),
  );
  await page.getByRole('button', { name: 'Проверить: параметр 2' }).click();
  expect((await checked).postDataJSON()).toEqual({ params: { companyId: 2, invoiceId: null } });
  await expect(page.getByText('СЧ-002 (2)', { exact: true })).toBeVisible();

  await page.getByRole('radio', { name: 'Запросы' }).click();
  const invoice = page.getByRole('combobox', { name: 'Счёт *' });
  await invoice.click();
  await page.getByRole('option', { name: 'СЧ-002', exact: true }).click();
  await expect(invoice).toContainText('СЧ-002');
  await page.getByRole('tab', { name: 'Результат' }).click();
  await page.getByRole('radio', { name: 'Предпросмотр' }).click();
  await page.getByRole('button', { name: 'Получить данные' }).click();
  const json = page.getByRole('group', { name: 'Данные отчёта' });
  await expect(json).toBeVisible();
  await expect(json.locator('.view-line span[class*="mtk"]:not(.mtk1)').first()).toBeVisible();

  await page.getByRole('tab', { name: 'Документ' }).click();
  await expect(page.getByText('{d.company.name}', { exact: true })).toBeVisible();
  await expect(page.getByText('{d.items[i+1]}', { exact: true })).toBeVisible();
});

test('старые ссылки редактора открывают Params и PDF в новых разделах', async ({ page }) => {
  const id = await demoTemplateId(await adminApi());
  await loginAdminUi(page);

  await page.goto(`/admin/templates/${id}?tab=params`);
  await expect(page.getByRole('tab', { name: 'Данные' })).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByRole('radio', { name: 'Параметры' })).toBeChecked();
  await expect(page.getByRole('textbox', { name: 'Подпись параметра 1' })).toBeVisible();
  await expect(page).toHaveURL(/\/admin\/templates\/[^/]+\?tab=data$/);

  await page.goto(`/admin/templates/${id}?tab=pdf`);
  await expect(page.getByRole('tab', { name: 'Результат' })).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await expect(page.getByRole('radio', { name: 'PDF' })).toBeChecked();
  await expect(page.getByRole('button', { name: 'Сохранить настройки PDF' })).toBeVisible();
  await expect(page).toHaveURL(/\/admin\/templates\/[^/]+\?tab=result$/);
});
