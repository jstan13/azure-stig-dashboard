import { test, expect } from '@playwright/test';

const domainId = 'c491391a-a503-4fdc-b080-9f4bac05c901';
const controlId = 'Windows2022|V2R8|V-1';
const control = { id: controlId, vulnId: 'V-1', stigId: 'WN22-TEST', title: 'Test GPO setting' };
const rollup = { total: 3, open: 2, catIOpen: 0, catIIOpen: 2, catIIIOpen: 0, notAFinding: 1, notApplicable: 0, notReviewed: 0 };

// These are UI contract tests with synthetic API responses. The backend
// resolver/transaction workflow is exercised separately by the Jest tests.
test.beforeEach(async ({ page }) => {
  let answers: object[] = [];
  const domain = {
    id: domainId, name: 'corp.example.mil', parentId: null, path: 'Cloud > Azure > corp.example.mil',
    role: 'Active Directory Domain', selectionMode: 'explicit', status: 'active',
    memberCount: 3, explicitMemberCount: 3, answerCount: 0, avgScore: 33, rollup,
    members: ['member-01', 'member-02', 'exception-03'].map((name) => ({
      id: name, name, osType: 'Windows', osVersion: 'Server 2022',
      resourceGroupName: 'test-rg', complianceScore: 33, membership: 'explicit',
    })),
  };
  await page.route('**/runtime-config.js', (route) => route.fulfill({
    contentType: 'application/javascript',
    body: 'window.__APP_CONFIG__ = { MOCK_MODE: "true", API_URL: "" };',
  }));
  await page.route('**/api/**', async (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    const method = req.method();
    let response: unknown;
    if (path === '/api/me') response = {
      globalRoles: ['admin'], permissions: ['dashboard:read', 'collection:manage', 'findings:write'], collections: [],
    };
    else if (path === '/api/pools/platforms') response = { data: [] };
    else if (path === '/api/pools' && method === 'GET') response = { data: [{ ...domain, answerCount: answers.length }] };
    else if (path === '/api/pools' && method === 'POST') {
      const input = req.postDataJSON();
      expect(input.parentId).toBe(domainId);
      expect(input.tagRule).toEqual({ adDomain: 'corp.example.mil', role: 'member' });
      response = { ...input, id: 'new-scope' };
    }
    else if (path === `/api/pools/${domainId}`) response = { ...domain, answerCount: answers.length };
    else if (path === '/api/machines') response = { data: domain.members, total: domain.members.length };
    else if (path === `/api/pools/${domainId}/answers`) response = { data: answers };
    else if (path === '/api/controls') response = { data: [control], total: 1 };
    else if (path === `/api/pools/${domainId}/assessment-preview`) {
      const input = req.postDataJSON();
      response = {
        previewHash: 'a'.repeat(64), control, applies: 2, preserved: 1, missing: 0,
        targets: domain.members.map((m, i) => ({
          machineId: m.id, machineName: m.name, findingId: `finding-${i}`,
          outcome: i === 2 ? 'preserved' : 'apply',
          before: { status: 'open', comments: 'Per-host evidence', findingDetails: 'Original' },
          after: { ...input, status: i === 2 ? 'open' : input.status },
        })),
      };
    }
    else if (path === `/api/pools/${domainId}/assessments`) {
      const input = req.postDataJSON();
      expect(input.confirmed).toBe(true);
      expect(input.previewHash).toBe('a'.repeat(64));
      expect(input.controlId).toBe(controlId);
      answers = [{ ...input, id: 'answer-1' }];
      response = { applied: 2, preserved: 1, missing: 0 };
    }
    else {
      await route.fulfill({ status: 404, json: { message: `Unexpected synthetic API request: ${method} ${path}` } });
      return;
    }
    await route.fulfill({ json: response });
  });
});

test('domain assessment requires preview and confirmation and keeps exceptions visible', async ({ page }) => {
  await page.goto('/pools');
  await page.getByRole('link', { name: 'Cloud > Azure > corp.example.mil', exact: true }).click();
  await page.getByRole('combobox', { name: 'Rule and release', exact: true }).click();
  await page.getByRole('option', { name: /V-1.*Test GPO setting/ }).click();
  await page.getByRole('textbox', { name: /^Finding Details \/ GPO verification evidence/ }).fill('Verified GPO GUID, scope and gpresult evidence');
  await expect(page.getByRole('button', { name: 'Save and apply inherited assessment' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Preview descendant changes' }).click();
  await expect(page.getByText('2 target(s), 1 preserved exception(s), 0 without a matching result')).toBeVisible();
  const commit = page.getByRole('button', { name: 'Save and apply inherited assessment' });
  await expect(commit).toBeDisabled();
  await page.locator('label').filter({ hasText: 'I verified the GPO' }).click();
  await expect(page.getByRole('checkbox', { name: /I verified the GPO/ })).toBeChecked();
  await commit.click();
  await expect(page.getByText(/Saved ongoing inheritance. 2 finding/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Edit answer' })).toBeVisible();
});

test('allows nested domain membership configuration with an exact tag selector', async ({ page }) => {
  await page.goto('/pools');
  await page.getByRole('button', { name: 'New Scope', exact: true }).click();
  await page.getByRole('textbox', { name: /^Scope name/ }).fill('Server 2022 Member Servers');
  await page.getByRole('combobox', { name: /^Parent scope/ }).click();
  await page.getByRole('option', { name: 'Cloud > Azure > corp.example.mil' }).click();
  await page.getByRole('combobox', { name: /^Membership/ }).click();
  await page.getByRole('option', { name: 'Tag-matched machines plus explicit members and descendants' }).click();
  await page.getByRole('textbox', { name: 'Exact tag match (JSON object)', exact: true }).fill('{"adDomain":"corp.example.mil","role":"member"}');
  const saved = page.waitForResponse((response) =>
    response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/pools');
  await page.getByRole('button', { name: 'Save scope', exact: true }).click();
  expect((await saved).ok()).toBeTruthy();
  await expect(page.getByRole('textbox', { name: /^Scope name/ })).toHaveCount(0);
});

test('editing evidence invalidates a prior preview and confirmation', async ({ page }) => {
  await page.goto('/pools');
  await page.getByRole('link', { name: 'Cloud > Azure > corp.example.mil', exact: true }).click();
  await page.getByRole('combobox', { name: 'Rule and release', exact: true }).click();
  await page.getByRole('option', { name: /V-1.*Test GPO setting/ }).click();
  await page.getByRole('textbox', { name: /^Finding Details \/ GPO verification evidence/ }).fill('Initial verification evidence');
  await page.getByRole('button', { name: 'Preview descendant changes' }).click();
  await page.locator('label').filter({ hasText: 'I verified the GPO' }).click();
  await expect(page.getByRole('checkbox', { name: /I verified the GPO/ })).toBeChecked();
  await page.getByRole('textbox', { name: 'Comments (replaces inherited comments; empty explicitly clears)', exact: true }).fill('Changed after preview');
  await expect(page.getByRole('button', { name: 'Save and apply inherited assessment' })).toHaveCount(0);
});
