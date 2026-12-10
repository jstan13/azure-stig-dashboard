import { test, expect } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';

const releaseId = 'cfe28eb3-3fb9-4583-9bc5-5a9a0f8acbed';
const contentId = 'ea47736d-2f19-467c-8e8d-81dfabf6fb78';
const mapping = {
  sourceRuleId: 'xccdf_mil.disa.stig_rule_SV-123r2_rule', controlId: 'RHEL_9_STIG|V1R2|V-123',
  ruleId: 'SV-123r2_rule', stigId: 'RHEL-09-000001', vulnId: 'V-123',
};
const xml = `<data-stream-collection><data-stream id="stream"/><component><Benchmark id="benchmark"><Profile id="profile"/></Benchmark></component></data-stream-collection>`;

test.beforeEach(async ({ page }) => {
  const packs: Array<Record<string, unknown>> = [];
  await page.route('**/runtime-config.js', (route) => route.fulfill({
    contentType: 'application/javascript', body: 'window.__APP_CONFIG__ = { MOCK_MODE: "true", API_URL: "" };',
  }));
  await page.route('**/api/**', async (route) => {
    const request = route.request(), path = new URL(request.url()).pathname;
    let response: unknown;
    if (path === '/api/me') response = { globalRoles: ['admin'], permissions: ['dashboard:read', 'stig:import', 'scan:trigger'], collections: [] };
    else if (path.endsWith('/controls')) response = { data: [], total: 0, page: 1, pageSize: 100 };
    else if (path === '/api/stigs/RHEL_9_STIG') response = {
      benchmarkId: 'RHEL_9_STIG', title: 'Red Hat Enterprise Linux 9 STIG', category: 'Operating System', platform: 'Linux',
      latestInstalledVersion: 'V1R2', latestAvailableVersion: 'V1R2', lastContentUpdate: null,
      automaticAssessmentSupported: packs.some((p) => p.status === 'approved'),
      assessmentUnsupportedReason: 'An approved executable SCAP data stream/profile is required',
      versions: [{ id: releaseId, version: 'V1R2', ruleCount: 2, catICount: 1, catIICount: 1, catIIICount: 0, status: 'active' }],
    };
    else if (path.endsWith(`/scap-content/${releaseId}`)) response = {
      data: packs, releaseSourceHash: 'a'.repeat(64), controls: [{ ...mapping, sourceRuleId: undefined }],
      publisherTrust: { configured: true, manifestConfigured: true },
    };
    else if (path.endsWith('/preview')) {
      const input = request.postDataJSON();
      expect(input.xml).toBe(xml);
      expect(input.releaseSourceHash).toBe('a'.repeat(64));
      expect(input.profileId).toBe('profile');
      response = {
        sha256: 'b'.repeat(64), configurationHash: 'c'.repeat(64),
        selectedRules: 1, executableRules: 1, coveredRules: 1, totalRules: 2, mappings: [mapping],
        uncoveredControls: [{ controlId: 'RHEL_9_STIG|V1R2|V-456', ruleId: 'SV-456r2_rule', stigId: 'RHEL-09-000002', vulnId: 'V-456' }],
      };
    }
    else if (path.endsWith('/approve')) {
      const input = request.postDataJSON();
      expect(input.approvalConfirmed).toBe(true);
      expect(input.previewHash).toBe('c'.repeat(64));
      expect(input.releaseSourceHash).toBe('a'.repeat(64));
      packs.push({
        ...input, xml: undefined, id: contentId, kind: 'official-disa', sha256: 'b'.repeat(64), configurationHash: 'c'.repeat(64),
        mappings: [mapping], status: 'approved', approvedBy: 'reviewer@example.invalid', approvedAt: '2026-12-09T10:00:00Z',
        publisherProvenance: { state: 'verified', publisher: 'Synthetic test publisher', manifestSha256: 'd'.repeat(64) },
      });
      response = packs[0];
    }
    else if (path.endsWith('/revoke')) {
      expect(request.postDataJSON().reason).toBe('Mapping review withdrawn for synthetic test');
      packs[0].status = 'revoked'; packs[0].revocationReason = request.postDataJSON().reason;
      response = { status: 'revoked' };
    }
    else response = {};
    await route.fulfill({ json: response });
  });
  await page.goto('/stigs/RHEL_9_STIG');
  await expect(page.getByText('Linux executable SCAP content', { exact: true })).toBeVisible();
});

async function preview(page: import('@playwright/test').Page) {
  await page.getByLabel('Executable data stream XML (16 MiB maximum)').setInputFiles({ name: 'reviewed.xml', mimeType: 'application/xml', buffer: Buffer.from(xml) });
  await page.getByLabel('Original HTTPS source URL').fill('https://dl.dod.cyber.mil/reviewed.xml');
  await page.getByLabel('Review rationale / source').fill('Verified exact release and rule semantics against source.');
  await page.getByRole('button', { name: 'Validate and preview coverage' }).click();
  await expect(page.getByText('Coverage: 1/2 imported controls; 1/1 selected rules executable.')).toBeVisible();
}

test('requires explicit preview approval and supports audited revocation without hiding historical identity', async ({ page }) => {
  await preview(page);
  const approve = page.getByRole('button', { name: 'Approve and register pinned content' });
  await expect(approve).toBeDisabled();
  await page.getByRole('checkbox', { name: /I verified the source/ }).press('Space');
  await expect(page.getByRole('checkbox', { name: /I verified the source/ })).toBeChecked();
  await approve.click();
  await expect(page.getByText('official-disa — approved', { exact: false })).toBeVisible();
  const revoke = page.getByRole('button', { name: 'Revoke approval' });
  await expect(revoke).toBeDisabled();
  await page.getByLabel('Revocation reason').fill('Mapping review withdrawn for synthetic test');
  await revoke.click();
  await expect(page.getByText('official-disa — revoked', { exact: false })).toBeVisible();
  await expect(page.getByText(`Content: ${'b'.repeat(64)}`, { exact: true })).toBeVisible();
});

test('invalidates approval when reviewed inputs change and labels alternative exact-release mappings', async ({ page }) => {
  await preview(page);
  await page.getByRole('checkbox', { name: /I verified the source/ }).press('Space');
  await page.getByLabel('Exact profile ID').fill('other-profile');
  await expect(page.getByRole('button', { name: 'Approve and register pinned content' })).toHaveCount(0);
  await page.getByRole('combobox', { name: 'Content provenance' }).click();
  await page.getByRole('option', { name: /Alternative SCAP/ }).click();
  await expect(page.getByText(/A reused V\/SV number alone is not proof of equivalence/)).toBeVisible();
  await page.getByRole('button', { name: 'Prepare exact imported-control mapping template' }).click();
  await expect(page.getByLabel('Reviewed rule mappings (JSON)')).toHaveValue(/"sourceRuleId": ""/);
});

test('does not silently reuse prior content after an invalid replacement upload', async ({ page }) => {
  await preview(page);
  await page.getByLabel('Executable data stream XML (16 MiB maximum)').setInputFiles({
    name: 'invalid.xml', mimeType: 'application/xml', buffer: Buffer.from('<broken'),
  });
  await expect(page.getByText('Malformed XML', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Validate and preview coverage' })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Approve and register pinned content' })).toHaveCount(0);
});

test('blocks activation without genuine publisher trust even after a reviewer confirms the preview', async ({ page }) => {
  await page.route(`**/scap-content/${releaseId}`, (route) => route.fulfill({ json: {
    data: [], releaseSourceHash: 'a'.repeat(64), controls: [mapping],
    publisherTrust: { configured: false, reason: 'No trusted publisher keys are configured.' },
  } }));
  await page.reload();
  await preview(page);
  await page.getByRole('checkbox', { name: /I verified the source/ }).press('Space');
  await expect(page.getByText('No trusted publisher keys are configured.', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Approve and register pinned content' })).toBeDisabled();
});

test('preserves the UTF-8 byte order mark for exact publisher content hashing', async ({ page }) => {
  let uploadedXml = '';
  await page.route('**/preview', async (route) => {
    uploadedXml = route.request().postDataJSON().xml;
    await route.fulfill({ json: {
      sha256: 'b'.repeat(64), configurationHash: 'c'.repeat(64), selectedRules: 1, executableRules: 1,
      coveredRules: 1, totalRules: 2, mappings: [mapping], uncoveredControls: [],
    } });
  });
  await page.getByLabel('Executable data stream XML (16 MiB maximum)').setInputFiles({
    name: 'reviewed.xml', mimeType: 'application/xml', buffer: Buffer.from(`\uFEFF${xml}`),
  });
  await page.getByLabel('Original HTTPS source URL').fill('https://dl.dod.cyber.mil/reviewed.xml');
  await page.getByLabel('Review rationale / source').fill('Verified exact release and rule semantics against source.');
  await page.getByRole('button', { name: 'Validate and preview coverage' }).click();
  await expect(page.getByText('Coverage: 1/2 imported controls; 1/1 selected rules executable.')).toBeVisible();
  expect(Buffer.from(uploadedXml).equals(Buffer.from(`\uFEFF${xml}`))).toBe(true);
});

test('has no serious or critical WCAG A/AA violations in the content review workflow', async ({ page }) => {
  await preview(page);
  const result = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
  expect(result.violations.filter((violation) => ['serious', 'critical'].includes(violation.impact ?? ''))).toEqual([]);
});
