import { readFile } from 'node:fs/promises';
import type { Page } from '@playwright/test';
import { docxText, expect, loginAdminUi, test, waitForStack } from '../fixtures';

test.beforeAll(waitForStack);

async function pick(page: Page, field: string, option: string): Promise<void> {
  await page.getByRole('combobox', { name: field }).click();
  await page.getByRole('option', { name: option, exact: true }).click();
  await expect(page.getByRole('combobox', { name: field })).toContainText(option);
}

test('зависимые SQL-списки: изменение параметров над PDF и повторное формирование DOCX', async ({
  page,
}) => {
  await loginAdminUi(page);
  await page.goto('/reports');
  await page.getByText('Счёт (демо)', { exact: true }).click();

  const company = page.getByRole('combobox', { name: 'Компания *' });
  const invoice = page.getByRole('combobox', { name: 'Счёт *' });
  await expect(company).toContainText('ООО «Ромашка»');
  await expect(invoice).toContainText('СЧ-001');

  await pick(page, 'Компания *', 'АО «Лютик»');
  // Счёт 1 не принадлежит «Лютику» — значение сброшено, в списке только СЧ-002.
  await expect(invoice).not.toContainText('СЧ-001');
  await invoice.click();
  await expect(page.getByRole('option')).toHaveText(['СЧ-002']);
  await page.getByRole('option', { name: 'СЧ-002', exact: true }).click();
  await expect(invoice).toContainText('СЧ-002');

  await page.getByRole('button', { name: 'Сформировать' }).click();
  const preview = page.getByTitle('Предпросмотр отчёта');
  await expect(preview).toBeVisible();
  const firstPdfSrc = await preview.getAttribute('src');
  expect(firstPdfSrc).toBeTruthy();

  const params = page.getByRole('region', { name: 'Параметры отчёта' });
  const result = page.getByRole('region', { name: 'Отчёт готов' });
  await expect(params).toBeVisible();
  expect(
    await params.evaluate(
      (el, other) => el.compareDocumentPosition(other) === el.DOCUMENT_POSITION_FOLLOWING,
      await result.elementHandle(),
    ),
  ).toBe(true);

  const downloadPromise = page.waitForEvent('download');
  await page
    .getByRole('group', { name: 'Сохранить как' })
    .getByRole('button', { name: 'DOCX' })
    .click();
  const download = await downloadPromise;
  const text = await docxText(await readFile((await download.path())!));
  for (const s of ['СЧ-002', 'АО «Лютик»', 'Стол офисный']) expect(text).toContain(s);
  expect(text).not.toContain('СЧ-001');
  expect(text).not.toContain('{d.');

  // Обратно на «Ромашку»: СЧ-002 недоступен — сброшен (или заменён на СЧ-001), в списке только СЧ-001.
  await page.getByRole('button', { name: 'Изменить параметры' }).click();
  await expect(preview).toBeVisible();
  await pick(page, 'Компания *', 'ООО «Ромашка»');
  await expect(invoice).not.toContainText('СЧ-002');
  await invoice.click();
  await expect(page.getByRole('option')).toHaveText(['СЧ-001']);
  await page.getByRole('option', { name: 'СЧ-001', exact: true }).click();
  await expect(invoice).toContainText('СЧ-001');

  const dirtyWarning = params.getByText(
    'Параметры изменены — текущий отчёт сформирован с прежними значениями',
    { exact: true },
  );
  await expect(dirtyWarning).toBeVisible();
  await page.getByRole('button', { name: 'Сформировать' }).click();
  await expect(page.getByRole('button', { name: 'Изменить параметры' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Сформировать' })).toHaveCount(0);
  await expect(preview).toBeVisible();
  await expect(preview).not.toHaveAttribute('src', firstPdfSrc!);
  await expect(dirtyWarning).toHaveCount(0);
  await expect(params).toContainText('ООО «Ромашка»');
  await expect(params).toContainText('СЧ-001');

  const secondDownloadPromise = page.waitForEvent('download');
  await result
    .getByRole('group', { name: 'Сохранить как' })
    .getByRole('button', { name: 'DOCX' })
    .click();
  const secondDownload = await secondDownloadPromise;
  const secondText = await docxText(await readFile((await secondDownload.path())!));
  expect(secondText).toContain('СЧ-001');
  expect(secondText).toContain('ООО «Ромашка»');
  expect(secondText).not.toContain('СЧ-002');
  expect(secondText).not.toContain('АО «Лютик»');
  expect(secondText).not.toContain('{d.');
});
