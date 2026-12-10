import { test, expect } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';

for (const width of [1280, 390]) {
  test(`product coverage has no serious or critical WCAG A/AA violations at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.route('**/runtime-config.js', (route) => route.fulfill({
      contentType: 'application/javascript', body: 'window.__APP_CONFIG__ = { MOCK_MODE: "true", API_URL: "" };',
    }));
    await page.route('**/api/**', (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path === '/api/me') return route.fulfill({ json: {
        globalRoles: ['admin'], permissions: ['dashboard:read', 'stig:import'], collections: [],
      } });
      if (path === '/api/products/releases') return route.fulfill({ json: { data: [] } });
      return route.fulfill({ json: {
        data: [{
          id: '00000000-0000-4000-8000-000000000001', name: 'Synthetic Azure database',
          source: 'azure-resources', kind: 'azure-resource', instanceKey: 'database',
          version: null, publisher: null, resourceId: '/subscriptions/synthetic/resourceGroups/test/providers/Microsoft.Sql/servers/test/databases/test',
          state: 'observed', message: null, queriedAt: '2026-12-09T10:00:00Z', observedAt: null,
          inventorySignature: 'a'.repeat(64), applicability: 'unknown', assessmentStatus: 'not_reviewed',
          evaluator: 'unsupported', assessmentReason: 'Cloud inventory is not guest compliance evidence.',
          binding: null, freshness: { state: 'unknown', observedAt: null },
        }],
        supportedEvaluators: ['No automatic Azure PaaS guest evaluator.'], total: 1, page: 1, pageSize: 100,
      } });
    });
    await page.goto('/products');
    await expect(page.getByRole('heading', { name: 'Product inventory and assessment coverage' })).toBeVisible();
    await expect(page.getByRole('rowheader', { name: /Synthetic Azure database/ })).toBeVisible();
    const result = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
    expect(result.violations.filter((violation) => ['serious', 'critical'].includes(violation.impact ?? ''))).toEqual([]);
  });
}
