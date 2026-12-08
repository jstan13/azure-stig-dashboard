import { test, expect } from '@playwright/test';
import { syntheticCklb } from '../../backend/tests/fixtures/syntheticCklb';

const benchmarkKey = 'a'.repeat(64);
const ruleKey = 'b'.repeat(64);
const uuid = (i: number) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;

test.beforeEach(async ({ page }, info) => {
  const count = info.title.includes('pages') ? 101 : 30;
  const benchmark = { key: benchmarkKey, id: 'Synthetic_Windows', title: 'Synthetic Windows STIG', version: '1', releaseInfo: 'Release: 1', rules: 2 };
  const docs = Array.from({ length: count }, (_, i) => ({
    id: uuid(i + 1), collectionId: null, hostName: `host-${String(i).padStart(3, '0')}`, sourceFilename: `source-${i}.cklb`,
    sourceId: uuid(i + 1001), importedAt: '2026-11-20T12:00:00Z', importedBy: 'synthetic-operator',
    revision: 0, ruleCount: 2, reviewedCount: 2, technologyArea: 'Synthetic Windows', benchmarks: [benchmark],
  }));
  const targets = docs.map((doc, i) => ({
    id: uuid(i + 2001), checklistId: doc.id, checklist: doc, benchmarkId: benchmark.id, version: '1', releaseInfo: 'Release: 1',
    status: 'open', comments: `Original comment ${i}`, findingDetails: `Original evidence ${i}`,
    assessedBy: null, assessedAt: null, lastBatchId: null, checkContent: 'Synthetic check instructions', fixText: 'Synthetic fix instructions',
  }));
  const batches: object[] = [];
  await page.route('**/runtime-config.js', (route) => route.fulfill({
    contentType: 'application/javascript',
    body: 'window.__APP_CONFIG__ = { MOCK_MODE: "true", API_URL: "", CKLB_WORKSPACE_ENABLED: "true" };',
  }));
  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    const method = request.method();
    const offset = Number(url.searchParams.get('offset') ?? 0);
    let response: unknown;
    if (path === '/api/me') response = {
      globalRoles: ['admin'], permissions: ['dashboard:read', 'findings:write', 'export:generate'], collections: [],
    };
    else if (path === '/api/checklists/config') response = {
      enabled: true, available: true, canImport: true, canImportGlobally: true, collections: [],
      limits: { files: 100, fileBytes: 10485760, totalBytes: 104857600, targets: 1000 },
    };
    else if (path === '/api/checklists' && method === 'GET') response = { data: docs.slice(offset, offset + 100), total: docs.length };
    else if (path === '/api/checklists/groups') response = { data: [benchmark] };
    else if (path === '/api/checklists/rules') response = {
      data: [{ key: ruleKey, vulnId: 'V-1', ruleId: 'SV-1r1', ruleVersion: 'SYNTHETIC-1', title: 'Synthetic requirement', instances: count }], hasMore: false,
    };
    else if (path === '/api/checklists/targets') response = { data: targets.slice(offset, offset + 100), total: count };
    else if (path === '/api/checklists/assessment-preview') {
      const input = request.postDataJSON();
      const selected = targets.filter((target) => input.ruleIds.includes(target.id));
      response = {
        previewHash: 'c'.repeat(64), selected: selected.length, changes: selected.length, reviewed: selected.length,
        targets: selected.map((target) => ({
          ruleId: target.id, checklistId: target.checklistId, hostName: target.checklist.hostName,
          filename: target.checklist.sourceFilename, revision: 0, changed: true,
          before: { status: target.status, findingDetails: target.findingDetails, comments: target.comments },
          after: {
            status: input.status,
            findingDetails: input.findingDetails.mode === 'keep' ? target.findingDetails : input.findingDetails.value,
            comments: input.comments.mode === 'keep' ? target.comments : input.comments.value,
          },
        })),
      };
    } else if (path === '/api/checklists/assessments') {
      const input = request.postDataJSON();
      expect(input.confirmed).toBe(true);
      expect(input.overwriteReviewed).toBe(true);
      expect(input.requestId).toMatch(/^[a-f0-9-]{36}$/);
      expect(input.comments).toEqual({ mode: 'keep' });
      const selected = targets.filter((target) => input.ruleIds.includes(target.id));
      for (const target of selected) {
        target.status = input.status;
        if (input.findingDetails.mode === 'replace') target.findingDetails = input.findingDetails.value;
      }
      batches.push({ id: uuid(5001), actor: 'synthetic-operator', rationale: input.rationale, createdAt: '2026-11-20T13:00:00Z', changes: [], canUndo: true, undoneAt: null });
      response = { applied: selected.length, idempotent: false };
    } else if (path === '/api/checklists/batches') response = { data: batches, hasMore: false };
    else if (path === '/api/checklists/import-preview') {
      const input = request.postDataJSON();
      expect(input.collectionId).toBeNull();
      expect(JSON.parse(input.files[0].content).cklb_version).toBe('1.0');
      response = {
        previewHash: 'd'.repeat(64), valid: true,
        files: input.files.map((file: { filename: string }, i: number) => ({ index: i, filename: file.filename, outcome: 'valid', hostName: 'synthetic-host', rules: 2, message: null })),
      };
    } else if (path === '/api/checklists/imports') {
      const input = request.postDataJSON();
      expect(input.confirmed).toBe(true);
      expect(input.previewHash).toBe('d'.repeat(64));
      response = { files: [{ outcome: 'imported', checklistId: uuid(9001), filename: input.files[0].filename }] };
    } else if (path === '/api/checklists/exports') {
      expect(request.postDataJSON().checklistIds).toEqual([uuid(1), uuid(101)]);
      await route.fulfill({
        contentType: 'application/zip', headers: { 'content-disposition': 'attachment; filename="individual-checklists.zip"' },
        body: Buffer.from('504b0506000000000000000000000000000000000000', 'hex'),
      });
      return;
    } else {
      await route.fulfill({ status: 404, json: { message: `Unexpected synthetic UI request: ${method} ${path}` } });
      return;
    }
    await route.fulfill({ json: response });
  });
});

async function compare(page: import('@playwright/test').Page) {
  await page.goto('/checklists');
  await page.getByRole('tab', { name: 'Compare and assess' }).click();
  await page.getByRole('combobox', { name: 'Exact STIG benchmark and release', exact: true }).click();
  await page.getByRole('option', { name: 'Synthetic Windows STIG / V1 / Release: 1' }).click();
  await page.getByRole('combobox', { name: 'Exact checklist rule', exact: true }).click();
  await page.getByRole('option', { name: /V-1 \/ SV-1r1/ }).click();
  await expect(page.getByRole('table', { name: 'Compare individual checklist-rule assessments' })).toBeVisible();
}
async function select(page: import('@playwright/test').Page, index: number) {
  const checkbox = page.getByRole('checkbox', { name: `Select host-${String(index).padStart(3, '0')} from source-${index}.cklb ${uuid(index + 1)}`, exact: true });
  await checkbox.locator('..').locator('label').click();
  await expect(checkbox).toBeChecked();
}

test('edits exactly 20 of 30 chosen CKLB instances with explicit reviewed-answer confirmation', async ({ page }) => {
  await compare(page);
  await expect(page.getByRole('button', { name: 'Preview exact checklist changes' })).toBeDisabled();
  await expect(page.getByRole('checkbox', { checked: true })).toHaveCount(0);
  for (let i = 0; i < 20; i++) await select(page, i);
  await page.locator('label').filter({ hasText: 'Replace Finding Details (unchecked' }).click();
  await page.getByRole('textbox', { name: 'Replacement Finding Details (empty explicitly clears)', exact: true }).fill('Synthetic GPO evidence \u03a9\nVerified affected hosts');
  await page.getByRole('textbox', { name: /^Assessment rationale/ }).fill('Artificial GPO verification reference');
  await page.getByRole('button', { name: 'Preview exact checklist changes' }).click();
  await expect(page.getByText('20 explicitly selected; 20 changed; 20 reviewed answer(s) would be replaced.', { exact: true })).toBeVisible();
  const apply = page.getByRole('button', { name: 'Apply to selected CKLBs only' });
  await expect(apply).toBeDisabled();
  await page.locator('label').filter({ hasText: 'I confirm only these listed' }).click();
  await expect(apply).toBeDisabled();
  await page.locator('label').filter({ hasText: 'I explicitly approve replacing' }).click();
  await apply.click();
  await expect(page.getByText(/Assessment saved: 20 checklist-rule instance/)).toBeVisible();
  const comparison = page.getByRole('table', { name: 'Compare individual checklist-rule assessments' });
  await expect(comparison.getByText('Not a Finding', { exact: true })).toHaveCount(20);
  await expect(comparison.getByText('Open', { exact: true })).toHaveCount(10);
});

test('invalidates a preview when assessment text changes', async ({ page }) => {
  await compare(page);
  await select(page, 0);
  await page.getByRole('textbox', { name: /^Assessment rationale/ }).fill('First reference');
  await page.getByRole('button', { name: 'Preview exact checklist changes' }).click();
  await expect(page.getByRole('button', { name: 'Apply to selected CKLBs only' })).toBeVisible();
  await page.getByRole('textbox', { name: /^Assessment rationale/ }).fill('Changed reference');
  await expect(page.getByRole('button', { name: 'Apply to selected CKLBs only' })).toHaveCount(0);
});

test('retains only explicit assessment selections across pages and lists every selected target', async ({ page }) => {
  await compare(page);
  await select(page, 0);
  await page.getByRole('button', { name: 'Next comparison page' }).click();
  await select(page, 100);
  const tray = page.getByRole('table', { name: 'Explicit assessment selection across all pages' });
  await expect(tray.getByRole('cell', { name: /^host-000 source-0\.cklb/ })).toBeVisible();
  await expect(tray.getByRole('cell', { name: /^host-100 source-100\.cklb/ })).toBeVisible();
  await page.getByRole('textbox', { name: /^Assessment rationale/ }).fill('Two explicitly selected pages');
  await page.getByRole('button', { name: 'Preview exact checklist changes' }).click();
  await expect(page.getByText('2 explicitly selected; 2 changed; 2 reviewed answer(s) would be replaced.', { exact: true })).toBeVisible();
});

test('retains exact ZIP export selections across pages without selecting other checklists', async ({ page }) => {
  await page.goto('/checklists');
  const first = page.getByRole('checkbox', { name: `Export host-000 ${uuid(1)}`, exact: true });
  await first.locator('..').locator('label').click();
  await page.getByRole('button', { name: 'Next library page' }).click();
  const last = page.getByRole('checkbox', { name: `Export host-100 ${uuid(101)}`, exact: true });
  await last.locator('..').locator('label').click();
  const tray = page.getByRole('table', { name: 'Explicit export selection across all pages' });
  await expect(tray.getByRole('cell', { name: /^host-000 source-0\.cklb/ })).toBeVisible();
  await expect(tray.getByRole('cell', { name: /^host-100 source-100\.cklb/ })).toBeVisible();
  const downloaded = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download selected CKLBs as ZIP' }).click();
  expect((await downloaded).suggestedFilename()).toBe('individual-checklists.zip');
});

test('requires a per-file preview and explicit source-retention approval before importing', async ({ page }) => {
  await page.goto('/checklists');
  await page.getByRole('combobox', { name: /^Import authorization boundary/ }).click();
  await page.getByRole('option', { name: 'Unlinked: global permissions only' }).click();
  await page.getByLabel('CKLB files', { exact: true }).setInputFiles({
    name: 'synthetic.cklb', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(syntheticCklb())),
  });
  await page.getByRole('button', { name: 'Preview import', exact: true }).click();
  await expect(page.getByRole('table', { name: 'Per-file import diagnostics' }).getByText('synthetic.cklb', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Confirm import', exact: true })).toBeDisabled();
  await page.locator('label').filter({ hasText: 'I approve retaining these immutable originals' }).click();
  await page.getByRole('button', { name: 'Confirm import', exact: true }).click();
  await expect(page.getByText(/Imported 1 checklist\(s\)/)).toBeVisible();
});

test('shows an explicit unavailable state rather than a simulated checklist store in demo mode', async ({ page }) => {
  await page.route('**/api/checklists/config', (route) => route.fulfill({
    json: {
      enabled: true, available: false, canImport: true, canImportGlobally: true, collections: [],
      limits: { files: 100, fileBytes: 10485760, totalBytes: 104857600, targets: 1000 },
    },
  }));
  await page.goto('/checklists');
  await expect(page.getByText('This workspace needs a real PostgreSQL-backed application. Demo mode cannot persist assessment files.', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Preview import', exact: true })).toHaveCount(0);
});
