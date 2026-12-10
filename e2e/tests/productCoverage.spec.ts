import { expect, test } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';

const releaseId = '00000000-0000-4000-8000-000000000003';
const product = {
  id: '00000000-0000-4000-8000-000000000002', name: 'Discovered package', source: 'change-tracking:existing-workspace',
  kind: 'software', instanceKey: 'package-instance-1', resourceId: '/subscriptions/sub/resourceGroups/rg/providers/Microsoft.HybridCompute/machines/arc',
  version: '2.4.62', state: 'observed', message: null, queriedAt: '2026-12-09T12:00:00Z',
  observedAt: '2026-12-08T12:00:00Z', inventorySignature: 'a'.repeat(64), applicability: 'unknown',
  assessmentStatus: 'not_reviewed', evaluator: 'unsupported', assessmentReason: 'No reviewed exact-release applicability',
  binding: null, freshness: { state: 'current', observedAt: '2026-12-08T12:00:00Z' },
};

test('shows feed failures, stale products, unknown versions and multiple instances without claiming compliance', async ({ page }) => {
  await page.route('**/api/products/machine/**', (route) => route.fulfill({ json: {
    supportedEvaluators: ['No built-in arbitrary-vendor evaluator'],
    data: [
      product,
      { ...product, id: 'second', instanceKey: 'package-instance-2', version: null,
        freshness: { state: 'stale' }, state: 'not-observed', assessmentReason: 'Multiple instances require review' },
      { ...product, id: 'feed', name: 'Machine Inventory unavailable', instanceKey: '__feed__', kind: 'feed', state: 'error',
        observedAt: null, freshness: { state: 'unknown' }, assessmentReason: 'Inventory query failed; previous observations retained' },
    ],
  } }));
  await page.goto('/tests/productCoverage.html');
  await expect(page.getByRole('heading', { name: 'Product inventory and assessment coverage' })).toBeVisible();
  await expect(page.getByText('Discovery is not compliance evidence.', { exact: false })).toBeVisible();
  await expect(page.getByText('Not Reviewed — inventory is not a verdict')).toHaveCount(3);
  await expect(page.getByText('Version unknown', { exact: false })).toBeVisible();
  await expect(page.getByText('not-observed / stale')).toBeVisible();
  await expect(page.getByText('error / unknown')).toBeVisible();
  await expect(page.getByRole('button', { name: /Review applicability: Machine Inventory unavailable/ })).toHaveCount(0);
  await page.getByText('Exact instance identity').first().click();
  await expect(page.getByText('package-instance-1')).toBeVisible();
});

test('requires explicit exact-release review and invalidates confirmation after edits without executing assessments', async ({ page }) => {
  let saved: Record<string, unknown> | null = null;
  await page.route('**/api/products/**', async (route) => {
    const request = route.request();
    if (request.method() === 'PUT') {
      saved = request.postDataJSON();
      await route.fulfill({ json: { ...product, applicability: 'reviewed' } });
    } else if (request.url().endsWith('/releases')) {
      await route.fulfill({ json: { data: [{
        benchmarkId: '00000000-0000-4000-8000-000000000004', stigVersionId: releaseId,
        title: 'Reviewed application STIG', version: 'V1R2', platform: 'Linux', status: 'active', content: [],
      }] } });
    } else await route.fulfill({ json: { data: [product], supportedEvaluators: [] } });
  });

  await page.goto('/tests/productCoverage.html');
  await page.getByRole('button', { name: 'Review applicability: Discovered package' }).click();
  await page.getByRole('combobox', { name: 'Exact non-OS STIG release' }).click();
  await page.getByRole('option', { name: /Reviewed application STIG V1R2/ }).click();
  const save = page.getByRole('button', { name: 'Save reviewed applicability' });
  await expect(save).toBeDisabled();
  await page.getByLabel('Applicability review rationale').fill('Verified exact product identity and release semantics');
  const confirm = page.getByRole('checkbox', { name: /I verified this exact inventory identity/ });
  await confirm.press('Space');
  await expect(save).toBeEnabled();
  await page.getByLabel('Applicability review rationale').fill('Revised exact product identity and release review notes');
  await expect(confirm).not.toBeChecked();
  await expect(save).toBeDisabled();
  await confirm.press('Space');
  await save.click();
  await expect(page.getByRole('region', { name: 'Review exact product applicability' })).toHaveCount(0);
  expect(saved).toMatchObject({
    stigVersionId: releaseId, inventorySignature: 'a'.repeat(64), scope: 'instance',
    scapConfigurationHash: null, approvalConfirmed: true,
  });
});

for (const [browser, version] of [['Microsoft Edge', 'V2R4'], ['Mozilla Firefox', 'V6R7']]) {
  test(`requires a separate ${browser} evaluator opt-in and clears it when the reviewed scope changes`, async ({ page }) => {
    let saved: Record<string, unknown> | null = null;
    await page.route('**/api/products/**', async (route) => {
      const request = route.request();
      if (request.method() === 'PUT') {
        saved = request.postDataJSON();
        return route.fulfill({ json: { ...product, applicability: 'reviewed' } });
      }
      if (request.url().endsWith('/releases')) return route.fulfill({ json: { data: [{
        benchmarkId: '00000000-0000-4000-8000-000000000004', stigVersionId: releaseId,
        title: `${browser} STIG`, version, platform: 'Windows', status: 'active',
        content: [], powerStigModuleVersion: '4.30.0',
      }] } });
      return route.fulfill({ json: { data: [{ ...product, name: browser, version: '131.0' }], supportedEvaluators: [] } });
    });
    await page.goto('/tests/productCoverage.html');
    await page.getByRole('button', { name: `Review applicability: ${browser}` }).click();
    await page.getByRole('combobox', { name: 'Exact non-OS STIG release' }).click();
    await page.getByRole('option', { name: new RegExp(`${browser} STIG ${version}`) }).click();
    if (browser === 'Mozilla Firefox') {
      await expect(page.getByText('Firefox additionally requires a standard 64-bit Program Files installation', { exact: false })).toBeVisible();
    }
    const evaluator = page.getByRole('checkbox', { name: 'Select preinstalled PowerSTIG 4.30.0 for this exact Windows browser release' });
    await expect(evaluator).toBeDisabled();
    await expect(evaluator).not.toBeChecked();
    await page.getByRole('combobox', { name: 'Assessment scope' }).click();
    await page.getByRole('option', { name: /Host-wide/ }).click();
    await evaluator.press('Space');
    await expect(evaluator).toBeChecked();
    const accessibility = await new AxeBuilder({ page }).include('[aria-label="Review exact product applicability"]')
      .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
    expect(accessibility.violations.filter((v) => ['serious', 'critical'].includes(v.impact ?? ''))).toEqual([]);
    await page.getByLabel('Applicability review rationale').fill('Verified the exact browser release and host-wide machine policy scope.');
    const confirm = page.getByRole('checkbox', { name: /I verified this exact inventory identity/ });
    await confirm.press('Space');
    await page.getByRole('combobox', { name: 'Assessment scope' }).click();
    await page.getByRole('option', { name: /Instance/ }).click();
    await expect(evaluator).not.toBeChecked();
    await expect(confirm).not.toBeChecked();
    await page.getByRole('combobox', { name: 'Assessment scope' }).click();
    await page.getByRole('option', { name: /Host-wide/ }).click();
    await evaluator.press('Space');
    await confirm.press('Space');
    await page.getByRole('button', { name: 'Save reviewed applicability' }).click();
    await expect(page.getByRole('region', { name: 'Review exact product applicability' })).toHaveCount(0);
    expect(saved).toMatchObject({
      stigVersionId: releaseId, scope: 'host', scapConfigurationHash: null,
      powerStigModuleVersion: '4.30.0', approvalConfirmed: true,
    });
  });
}
test('does not silently replace a failed inventory request with successful empty coverage', async ({ page }) => {
  await page.route('**/api/products/machine/**', (route) => route.fulfill({
    status: 503, json: { error: 'Product inventory is unavailable' },
  }));
  await page.goto('/tests/productCoverage.html');
  await expect(page.getByText('Product inventory is unavailable')).toBeVisible();
  await expect(page.getByText('No product inventory has been collected.', { exact: false })).toHaveCount(0);
});
