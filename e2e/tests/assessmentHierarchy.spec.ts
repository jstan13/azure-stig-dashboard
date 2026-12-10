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

test.describe('Evidence freshness', () => {
  test.beforeEach(async ({ page }) => {
    const findings = [
      { id: 'STALE-PASS', status: 'not_a_finding', sourceType: 'powerstig' },
      { id: 'STALE-NA', status: 'not_applicable', sourceType: 'openscap' },
      { id: 'HUMAN-PASS', status: 'not_a_finding', sourceType: 'manual' },
    ].map((finding, i) => ({
      ...finding, machineId: 'stale-machine', controlId: finding.id, severity: 'medium',
      effectiveStatus: i === 2 ? 'not_a_finding' : 'not_reviewed',
      control: { ...control, id: finding.id, stigId: finding.id },
      freshness: {
        state: i === 2 ? 'manual' : 'stale', ageDays: i === 2 ? 912 : 91,
        observedAt: '2026-01-01T00:00:00Z', expiresAt: i === 2 ? null : '2026-04-01T00:00:00Z',
      },
    }));
    const machine = {
      id: 'stale-machine', name: 'Freshness test host', osType: 'Windows', osVersion: 'Server 2022',
      resourceGroupName: 'test-rg', location: 'test-region', status: 'online', complianceScore: 33.3,
      complianceSummary: { basis: 'benchmark', expectedRules: 3, notEvaluated: 0, staleEvidence: 2 },
      findings,
      historicalFindings: [{ ...findings[0], id: 'RETIRED', controlId: 'Windows2022|V1R1|V-1' }],
      summary: {
        total: 3, open: 0, notAFinding: 1, notApplicable: 0, notReviewed: 2, notEvaluated: 0,
        staleEvidence: 2, undatedEvidence: 0, evidenceMaxAgeDays: 90, asOf: '2026-07-01T00:00:00Z',
        outOfScope: 1, expectedRules: 3, scoredRules: 3, scoreBasis: 'benchmark', complianceScore: 33.3,
        evidence: { inGuestScan: 2, manual: 1, azureControlPlane: 0, other: 0 }, bySource: {},
      },
    };
    await page.route('**/api/machines/stale-machine', (route) => route.fulfill({ json: machine }));
    await page.route('**/api/machines?*', (route) => route.fulfill({ json: { data: [machine], total: 1 } }));
  });

  test('shows stale positive verdicts as Not Reviewed, exposes age and keeps human decisions authoritative', async ({ page }) => {
    await page.goto('/machines/stale-machine');
    await expect(page.getByText(/Score: 33.3%/)).toBeVisible();
    const stalePass = page.getByRole('row').filter({ hasText: 'STALE-PASS' });
    const staleNa = page.getByRole('row').filter({ hasText: 'STALE-NA' });
    const human = page.getByRole('row').filter({ hasText: 'HUMAN-PASS' });
    await expect(stalePass.getByText('Not Reviewed', { exact: true })).toBeVisible();
    await expect(staleNa.getByText('Not Reviewed', { exact: true })).toBeVisible();
    await expect(stalePass.getByText('Last verdict: not a finding')).toBeVisible();
    await expect(staleNa.getByText('Last verdict: not applicable')).toBeVisible();
    await expect(human.getByText('Not a Finding', { exact: true })).toBeVisible();
    await expect(human.getByText(/Human decision - no automatic expiry \(912 days old\)/)).toBeVisible();
    await page.getByRole('button', { name: 'Show stale / undated evidence' }).click();
    await expect(human).toHaveCount(0);
    await expect(stalePass).toBeVisible();
    await expect(staleNa).toBeVisible();
    await page.getByRole('combobox', { name: /^Filter by status/ }).click();
    await page.getByRole('option', { name: 'Not a Finding', exact: true }).click();
    await expect(human).toBeVisible();
    await expect(stalePass).toHaveCount(0);
    await expect(staleNa).toHaveCount(0);
  });

  test('drills from inventory evidence counts directly into the stale result filter', async ({ page }) => {
    await page.goto('/inventory');
    await expect(page.getByRole('columnheader', { name: 'Stale / undated evidence' })).toBeVisible();
    await page.getByRole('link', { name: '2', exact: true }).click();
    await page.waitForURL(/\/machines\/stale-machine\?findingStatus=stale/);
    await expect(page.getByRole('row').filter({ hasText: 'STALE-PASS' })).toBeVisible();
    await expect(page.getByRole('row').filter({ hasText: 'HUMAN-PASS' })).toHaveCount(0);
  });

  test('lets read-only users inspect paginated exact-rule history and separates expiry from human decisions', async ({ page }) => {
    const asOf = '2026-12-09T12:00:00Z';
    const revision = {
      status: 'not_a_finding', effectiveStatus: 'not_a_finding', sourceType: 'powerstig',
      reviewedAt: '2026-01-01T00:00:00Z', comments: 'Retained original evidence',
      findingDetails: 'Synthetic audit', evidence: { artifactHash: 'synthetic-hash' }, mappingChain: null,
      manualAnswerScope: null,
    };
    const coverage = { startedAt: revision.reviewedAt, startsWithBaseline: false };
    await page.route('**/api/me', (route) => route.fulfill({
      json: { globalRoles: ['auditor'], permissions: ['dashboard:read'], collections: [] },
    }));
    await page.route('**/api/machines/stale-machine/findings/STALE-PASS/history*', async (route) => {
      const query = new URL(route.request().url()).searchParams;
      const older = query.has('beforeId');
      if (older) {
        expect(query.get('beforeId')).toBe('3');
        expect(query.get('asOf')).toBe(asOf);
      }
      await route.fulfill({ json: {
        asOf, coverage, nextCursor: older ? null : '3',
        data: [{
          id: older ? '1' : '3', findingId: 'STALE-PASS',
          kind: older ? 'initial_observation' : 'human_review',
          recordedAt: older ? revision.reviewedAt : '2026-05-01T00:00:00Z',
          control: { ...control, benchmarkId: 'Synthetic_Windows', version: 'V1R2' },
          before: older ? null : { ...revision, status: 'open', effectiveStatus: 'open' },
          after: older ? revision : { ...revision, sourceType: 'manual', reviewedAt: '2026-05-01T00:00:00Z' },
          expiry: older ? {
            kind: 'evidence_expired', at: '2026-04-01T00:00:00Z',
            fromStatus: 'not_a_finding', toStatus: 'not_reviewed',
          } : null,
        }],
      } });
    });
    await page.goto('/machines/stale-machine');
    await expect(page.getByRole('button', { name: 'Edit', exact: true })).toHaveCount(0);
    await page.getByRole('button', { name: 'History for STALE-PASS', exact: true }).click();
    await expect(page.getByText('Human assessment / inheritance change', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Load older history' }).click();
    await expect(page.getByText(/Automated evidence expired:/)).toBeVisible();
    await expect(page.getByText(/not an observed host change or necessarily a score change/)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Load older history' })).toHaveCount(0);
    await page.getByText('Evidence, comments and mapping provenance', { exact: true }).last().click();
    await expect(page.getByText(/"artifactHash": "synthetic-hash"/).last()).toBeVisible();
  });

  test('shows history loading failures and retries without inventing a timeline', async ({ page }) => {
    let attempts = 0;
    await page.route('**/api/machines/stale-machine/findings/STALE-PASS/history*', (route) => {
      if (++attempts === 1) return route.fulfill({
        status: 409, json: { error: 'HISTORY_UNAVAILABLE', message: 'History storage is unavailable' },
      });
      return route.fulfill({ json: {
        data: [], nextCursor: null, asOf: '2026-12-09T12:00:00Z',
        coverage: { startedAt: '2026-12-09T12:00:00Z', startsWithBaseline: true },
      } });
    });
    await page.goto('/machines/stale-machine');
    await page.getByRole('button', { name: 'History for STALE-PASS', exact: true }).click();
    await expect(page.getByText(/Could not load finding history: History storage is unavailable/)).toBeVisible();
    await page.getByRole('button', { name: 'Retry history' }).click();
    await expect(page.getByText(/Earlier observations were not reconstructed/)).toBeVisible();
    await expect(page.getByText('No journal entries at this reference time.')).toBeVisible();
  });

  test('keeps retired-release history accessible without adding it to current findings', async ({ page }) => {
    await page.route('**/api/machines/stale-machine/findings/RETIRED/history*', (route) => route.fulfill({ json: {
      data: [], nextCursor: null, asOf: '2026-12-09T12:00:00Z',
      coverage: { startedAt: '2026-01-01T00:00:00Z', startsWithBaseline: true },
    } }));
    await page.goto('/machines/stale-machine');
    await expect(page.getByText('Control Findings (3)', { exact: true })).toBeVisible();
    await page.getByText('Historical / out-of-scope rule history (1)', { exact: true }).click();
    await page.getByRole('button', { name: 'History: Windows2022|V1R1|V-1', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Rule evidence history', exact: true })).toBeVisible();
    await expect(page.getByText(/Earlier observations were not reconstructed/)).toBeVisible();
  });
});
