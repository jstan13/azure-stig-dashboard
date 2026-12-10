import { test, expect } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { readFile } from 'fs/promises';

const releaseId = 'cfe28eb3-3fb9-4583-9bc5-5a9a0f8acbed';
const receiptId = '3b31e90e-992b-4745-a787-991e8c247c24';
const originalSource = '\ufeff{"synthetic":true}';
const preview = {
  previewHash: 'b'.repeat(64), sourceHash: 'a'.repeat(64), changes: 1,
  machine: { id: 'machine-1', name: 'Synthetic Host', resourceId: '/subscriptions/synthetic/resourceGroups/test/providers/Microsoft.Compute/virtualMachines/host' },
  benchmarkId: 'Windows_10_STIG', version: 'V1R2', reportedTarget: { hostname: 'file-name-is-only-a-hint' },
  precedence: 'Human decisions, newer observations and stronger evidence are preserved.',
  outcomes: [{ controlId: 'control-1', ruleId: 'SV-1r1_rule', incomingStatus: 'not_a_finding', outcome: 'apply' }],
  omittedRules: ['SV-2r1_rule'],
};

test.beforeEach(async ({ page }) => {
  await page.route('**/runtime-config.js', (route) => route.fulfill({
    contentType: 'application/javascript', body: 'window.__APP_CONFIG__ = { MOCK_MODE: "true", API_URL: "" };',
  }));
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/export/checklist') return route.fallback();
    if (path === '/api/stigs') return route.fulfill({ json: { data: [{ benchmarkId: 'Windows_10_STIG', title: 'Synthetic STIG' }] } });
    if (path === '/api/stigs/Windows_10_STIG') return route.fulfill({ json: { versions: [{ id: releaseId, version: 'V1R2', status: 'active' }] } });
    if (path === '/api/products/machine/machine-1') return route.fulfill({ json: { data: [], total: 0, supportedEvaluators: [] } });
    const body = path === '/api/me'
      ? { globalRoles: ['admin'], permissions: ['dashboard:read', 'export:generate', 'findings:write'], collections: [] }
      : {
        id: 'machine-1', name: 'Synthetic Host', resourceId: '/synthetic', findings: [],
        summary: {
          open: 0, notAFinding: 0, notApplicable: 0, notReviewed: 0, notEvaluated: 0,
          complianceScore: 0, scoredRules: 0, staleEvidence: 0, undatedEvidence: 0,
          evidenceMaxAgeDays: 90, scoreBasis: 'findings',
          evidence: { inGuestScan: 0, manual: 0, azureControlPlane: 0, other: 0 },
        },
      };
    return route.fulfill({ json: body });
  });
  await page.goto('/machines/machine-1');
  await expect(page.getByText('Synthetic Host', { exact: true })).toBeVisible();
});

async function openImport(page: import('@playwright/test').Page) {
  await page.getByText('Import external assessment', { exact: true }).click();
  await page.getByRole('combobox', { name: 'Installed benchmark', exact: true }).click();
  await page.getByRole('option', { name: 'Synthetic STIG', exact: true }).click();
  await page.getByRole('combobox', { name: 'Exact installed release', exact: true }).click();
  await page.getByRole('option', { name: 'V1R2 (active)', exact: true }).click();
  await page.getByLabel('Original assessment file (10 MiB maximum)').setInputFiles({
    name: 'original.cklb', mimeType: 'application/json', buffer: Buffer.from(originalSource),
  });
  await page.getByLabel('Observation time (ISO 8601 with timezone; optional)', { exact: true }).fill('2026-12-01T10:00:00Z');
  await page.getByLabel('Import rationale', { exact: true }).fill('Reviewed original external evidence for this exact linked host.');
}

test('previews exact original bytes, requires explicit confirmation, and downloads the retained receipt', async ({ page }) => {
  await page.route('**/api/export/assessments/import-preview', async (route) => {
    expect(route.request().postDataJSON()).toMatchObject({
      machineId: 'machine-1', stigVersionId: releaseId, content: originalSource, format: 'cklb',
      observedAt: '2026-12-01T10:00:00Z',
    });
    return route.fulfill({ json: preview });
  });
  await page.route('**/api/export/assessments/import', async (route) => {
    expect(route.request().postDataJSON()).toMatchObject({ content: originalSource, previewHash: preview.previewHash, confirmed: true });
    return route.fulfill({ json: { ...preview, receiptId, applied: 1 } });
  });
  await page.route(`**/api/export/assessments/machine-1/imports/${receiptId}`, (route) =>
    route.fulfill({ json: { id: receiptId, sourceText: originalSource, sourceHash: preview.sourceHash } }));
  await page.getByText('Installed products and coverage gaps', { exact: true }).click();
  await expect(page.getByText('No product inventory has been collected.', { exact: false })).toBeVisible();
  await openImport(page);
  await page.getByRole('button', { name: 'Preview external assessment', exact: true }).click();
  await expect(page.getByText('Preview: 1 applicable changes', { exact: true })).toBeVisible();
  const confirm = page.getByRole('button', { name: 'Confirm external assessment import', exact: true });
  await expect(confirm).toBeDisabled();
  const accessibility = await new AxeBuilder({ page }).include('[role="dialog"]')
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
  expect(accessibility.violations.filter((v) => ['serious', 'critical'].includes(v.impact ?? ''))).toEqual([]);
  await page.getByText('I verified the exact machine, release, observation dates and rule outcomes.', { exact: true }).click();
  await expect(page.getByRole('checkbox', { name: 'I verified the exact machine, release, observation dates and rule outcomes.' })).toBeChecked();
  await confirm.click();
  await expect(page.getByText(`Imported external assessment. Receipt: ${receiptId}`, { exact: false })).toBeVisible();
  const downloaded = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download import receipt', exact: true }).click();
  const download = await downloaded;
  expect(download.suggestedFilename()).toBe(`assessment-receipt-${receiptId}.json`);
  const path = await download.path();
  if (!path) throw new Error('Receipt download did not produce a file');
  expect(JSON.parse(await readFile(path, 'utf8')).sourceText).toBe(originalSource);
});

test('invalidates edited previews and surfaces concurrent evidence changes without claiming an import', async ({ page }) => {
  await page.route('**/api/export/assessments/import-preview', (route) => route.fulfill({ json: preview }));
  await page.route('**/api/export/assessments/import', (route) =>
    route.fulfill({ status: 409, json: { error: 'STALE_PREVIEW', message: 'Evidence changed. Preview again.' } }));
  await openImport(page);
  await page.getByRole('button', { name: 'Preview external assessment', exact: true }).click();
  await expect(page.getByText('Preview: 1 applicable changes', { exact: true })).toBeVisible();
  await page.getByLabel('Import rationale', { exact: true }).fill('Changed explicit reviewer rationale.');
  await expect(page.getByRole('button', { name: 'Confirm external assessment import', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Preview external assessment', exact: true }).click();
  const confirmation = page.getByRole('checkbox', { name: 'I verified the exact machine, release, observation dates and rule outcomes.' });
  await confirmation.focus();
  await confirmation.press('Space');
  await page.getByRole('button', { name: 'Confirm external assessment import', exact: true }).click();
  await expect(page.getByText('Evidence changed. Preview again.', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Confirm external assessment import', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Download import receipt', exact: true })).toHaveCount(0);
});

test('does not expose external import writes to read-only viewers', async ({ page }) => {
  await page.route('**/api/me', (route) => route.fulfill({
    json: { globalRoles: ['reader'], permissions: ['dashboard:read'], collections: [] },
  }));
  await page.reload();
  await expect(page.getByText('Synthetic Host', { exact: true })).toBeVisible();
  await expect(page.getByText('Import external assessment', { exact: true })).toHaveCount(0);
});
test('exports CKLB and multi-release XCCDF downloads with the server filename and prompts for a real OSCAL plan', async ({ page }) => {
  for (const [format, label, filename, contentType] of [
    ['cklb', 'Export as .cklb (STIG Viewer)', 'host.cklb', 'application/json'],
    ['xccdf', 'Export as XCCDF 1.2 (ZIP for multiple releases)', 'two-releases.xccdf.zip', 'application/zip'],
    ['oscal', 'Export as OSCAL 1.1.3 assessment results', 'host.oscal.json', 'application/json'],
  ]) {
    await page.route('**/api/export/checklist', async (route) => {
      const body = route.request().postDataJSON();
      expect(body.machineId).toBe('machine-1');
      expect(body.format).toBe(format);
      if (format === 'oscal') expect(body.assessmentPlanHref).toBe('urn:example:assessment-plan:fixture');
      return route.fulfill({
        contentType, headers: { 'Content-Disposition': `attachment; filename="${filename}"` }, body: '{}',
      });
    });
    if (format === 'oscal') page.once('dialog', (dialog) => dialog.accept('urn:example:assessment-plan:fixture'));
    await page.getByText('Export', { exact: true }).click();
    const download = page.waitForEvent('download');
    await page.getByRole('menuitem', { name: label, exact: true }).click();
    expect((await download).suggestedFilename()).toBe(filename);
    await expect(page.getByText(`✓ Exported as ${format.toUpperCase()}`, { exact: true })).toBeVisible();
    await page.unroute('**/api/export/checklist');
  }
});

test('shows actionable API validation errors for blob exports rather than a success or opaque code', async ({ page }) => {
  await page.route('**/api/export/checklist', (route) => route.fulfill({
    status: 422, json: { error: 'EXACT_RELEASE_REQUIRED', message: 'Install the exact release before exporting.' },
  }));
  await page.getByText('Export', { exact: true }).click();
  await page.getByRole('menuitem', { name: 'Export as XCCDF 1.2 (ZIP for multiple releases)', exact: true }).click();
  await expect(page.getByText('✗ Export failed: Install the exact release before exporting.', { exact: true })).toBeVisible();
});
