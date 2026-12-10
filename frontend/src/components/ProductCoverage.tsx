import { useCallback, useEffect, useState } from 'react';
import {
  Checkbox, DefaultButton, Dropdown, MessageBar, MessageBarType, PrimaryButton, Stack, Text, TextField,
} from '@fluentui/react';
import axios from 'axios';
import { api } from '../hooks/useApi';

interface Product {
  id: string; name: string; source: string; kind: string; instanceKey: string; version: string | null;
  resourceId: string; state: string; message: string | null; queriedAt: string; observedAt: string | null;
  inventorySignature: string; applicability: string; assessmentStatus: string; evaluator: string;
  assessmentReason: string; binding: { stigVersionId: string; reviewedBy: string; reviewedAt: string; scope: string } | null;
  freshness: { state: string; observedAt: string | null };
}
interface Release {
  benchmarkId: string; stigVersionId: string; title: string; version: string; platform: string; status: string;
  content: Array<{ configurationHash: string; profileId: string; kind: string }>;
  powerStigModuleVersion?: string | null;
}
interface Props { machineId?: string; canReview?: boolean }

function errorText(error: unknown): string {
  if (axios.isAxiosError<{ error?: string; message?: string }>(error)) {
    return error.response?.data?.message ?? error.response?.data?.error ?? error.message;
  }
  return error instanceof Error ? error.message : 'Product inventory request failed';
}

export default function ProductCoverage({ machineId, canReview = false }: Props) {
  const [products, setProducts] = useState<Product[] | null>(null);
  const [evaluators, setEvaluators] = useState<string[]>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [selected, setSelected] = useState<Product | null>(null);
  const [releases, setReleases] = useState<Release[]>([]);
  const [releaseId, setReleaseId] = useState('');
  const [scope, setScope] = useState<'host' | 'instance'>('instance');
  const [contentHash, setContentHash] = useState('');
  const [powerStigModuleVersion, setPowerStigModuleVersion] = useState<string | null>(null);
  const [notes, setNotes] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const [page, setPage] = useState(1);
  const [total, setTotal] = useState(0);
  const load = useCallback(async (signal?: AbortSignal) => {
    try {
      setError('');
      const result = await api.get<{ data: Product[]; supportedEvaluators: string[]; total?: number }>(
        machineId ? `/api/products/machine/${encodeURIComponent(machineId)}`
          : `/api/products?page=${page}&pageSize=100`, { signal },
      );
      if (!signal?.aborted) {
        setProducts(result.data.data); setEvaluators(result.data.supportedEvaluators);
        setTotal(result.data.total ?? result.data.data.length);
      }
    } catch (e) { if (!axios.isCancel(e)) { setProducts(null); setError(errorText(e)); } }
  }, [machineId, page]);
  useEffect(() => {
    const controller = new AbortController();
    setProducts(null); setSelected(null); void load(controller.signal);
    return () => controller.abort();
  }, [load]);
  useEffect(() => { setConfirmed(false); }, [releaseId, scope, contentHash, powerStigModuleVersion, notes, selected]);
  const release = releases.find((r) => r.stigVersionId === releaseId);

  async function review(product: Product) {
    setSelected(product); setReleaseId(''); setContentHash(''); setNotes(''); setScope('instance');
    setPowerStigModuleVersion(null);
    setConfirmed(false); setError('');
    try {
      const result = await api.get<{ data: Release[] }>('/api/products/releases');
      setReleases(result.data.data);
    } catch (e) { setError(errorText(e)); }
  }
  async function save() {
    if (!selected || !release) return;
    setBusy(true); setError('');
    try {
      await api.put(`/api/products/${encodeURIComponent(selected.id)}/applicability`, {
        benchmarkId: release.benchmarkId, stigVersionId: release.stigVersionId,
        inventorySignature: selected.inventorySignature, notes, scope,
        scapConfigurationHash: contentHash || null, approvalConfirmed: confirmed,
        powerStigModuleVersion,
      });
      setSelected(null); await load();
    } catch (e) { setError(errorText(e)); }
    finally { setBusy(false); }
  }
  async function withdraw() {
    if (!selected) return;
    setBusy(true); setError('');
    try {
      await api.delete(`/api/products/${encodeURIComponent(selected.id)}/applicability`, { data: { reason: notes } });
      setSelected(null); await load();
    } catch (e) { setError(errorText(e)); }
    finally { setBusy(false); }
  }

  return <section aria-label="Product inventory and assessment coverage">
    <Stack tokens={{ childrenGap: 12 }}>
      <Text variant="xLarge" as="h2">Product inventory and assessment coverage</Text>
      <MessageBar>
        Discovery is not compliance evidence. Cloud resources, installed-product observations, and guest assessment are distinct.
        Unknown, missing, stale and unsupported coverage remains Not Reviewed; no software is installed or remediated by discovery.
      </MessageBar>
      {error && <MessageBar messageBarType={MessageBarType.error}>{error}</MessageBar>}
      <DefaultButton text="Refresh displayed inventory" onClick={() => void load()} />
      {products === null && !error && <Text role="status">Loading product inventory…</Text>}
      {products?.length === 0 && <MessageBar messageBarType={MessageBarType.warning}>
        No product inventory has been collected. Installed software and feed availability are unknown — Not Reviewed.
      </MessageBar>}
      {evaluators.length > 0 && <div><Text as="h3">Exact evaluator boundaries</Text>
        <ul>{evaluators.map((e) => <li key={e}>{e}</li>)}</ul>
      </div>}
      {products && products.length > 0 && <div style={{ overflowX: 'auto' }}>
        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
          <caption>Observed Azure / Arc products and explicit coverage gaps</caption>
          <thead><tr>{['Product / instance', 'Inventory source and observation', 'Applicability / coverage', 'Review'].map((h) => <th scope="col" key={h} style={{ textAlign: 'left', padding: 8 }}>{h}</th>)}</tr></thead>
          <tbody>{products.map((p) => <tr key={p.id}>
            <th scope="row" style={{ textAlign: 'left', padding: 8 }}>
              {p.name}<br /><Text>{p.version ?? 'Version unknown'} — {p.kind}</Text>
              <details><summary>Exact instance identity</summary><Text>{p.resourceId}</Text><br /><Text>{p.instanceKey}</Text></details>
            </th>
            <td style={{ padding: 8 }}>{p.source}<br />{p.state} / {p.freshness.state}<br />
              Observed: {p.observedAt ?? 'unknown'}<br />Queried: {p.queriedAt}
              {p.message && <p>{p.message}</p>}
            </td>
            <td style={{ padding: 8 }}>Not Reviewed — inventory is not a verdict<br />
              Applicability: {p.applicability}<br />{p.assessmentReason}
              {p.binding && <p>Reviewed by {p.binding.reviewedBy}; exact release {p.binding.stigVersionId}; scope {p.binding.scope}.
                {' '}Actual assessment verdicts, if any, appear in the findings table.</p>}
            </td>
            <td style={{ padding: 8 }}>{canReview && p.kind !== 'feed' && <DefaultButton
              text={`Review applicability: ${p.name}`} onClick={() => void review(p)} />}</td>
          </tr>)}</tbody>
        </table>
      </div>}
      {!machineId && products && <Stack horizontal tokens={{ childrenGap: 12 }} verticalAlign="center">
        <DefaultButton text="Previous product page" disabled={page <= 1} onClick={() => setPage((p) => p - 1)} />
        <Text>Page {page}; {total} inventory records (including feed availability)</Text>
        <DefaultButton text="Next product page" disabled={page * 100 >= total} onClick={() => setPage((p) => p + 1)} />
      </Stack>}
      {selected && canReview && <Stack tokens={{ childrenGap: 10 }} role="region" aria-label="Review exact product applicability">
        <Text as="h3">Review exact applicability: {selected.name}</Text>
        <MessageBar messageBarType={MessageBarType.warning}>
          Select an exact imported release only after verifying product identity/version. This review does not mark any control compliant.
          Instance-scoped products and unknown versions have no automatic evaluator.
          Host scope requires a single reconciled instance and an explicitly selected exact-release evaluator.
          Windows browser audits require preinstalled pinned PowerSTIG and current publisher proof; they do not install or update it.
          Firefox additionally requires a standard 64-bit Program Files installation and validated autoconfiguration; custom and per-user installations are not supported.
        </MessageBar>
        <Dropdown label="Exact non-OS STIG release" selectedKey={releaseId}
          options={releases.map((r) => ({ key: r.stigVersionId, text: `${r.title} ${r.version} (${r.platform || 'platform unknown'}; ${r.status})` }))}
          onChange={(_, option) => { setReleaseId(String(option?.key ?? '')); setContentHash(''); setPowerStigModuleVersion(null); }} />
        <Dropdown label="Assessment scope" selectedKey={scope}
          options={[{ key: 'instance', text: 'Instance — manual/external evidence only' }, { key: 'host', text: 'Host-wide — single-instance reviewed evaluator only' }]}
          onChange={(_, option) => { setScope(option?.key === 'host' ? 'host' : 'instance'); setContentHash(''); setPowerStigModuleVersion(null); }} />
        {release?.powerStigModuleVersion && <Checkbox
          label={`Select preinstalled PowerSTIG ${release.powerStigModuleVersion} for this exact Windows browser release`}
          disabled={scope !== 'host' || busy} checked={powerStigModuleVersion === release.powerStigModuleVersion}
          onChange={(_, checked) => { setPowerStigModuleVersion(checked ? release.powerStigModuleVersion ?? null : null); setContentHash(''); }} />}
        <Dropdown label="Exact approved executable SCAP configuration (optional)" selectedKey={contentHash}
          disabled={scope !== 'host' || !/\blinux\b/i.test(release?.platform ?? '')}
          options={[{ key: '', text: 'No automatic evaluator — retain Not Reviewed' },
            ...(release?.content.map((p) => ({ key: p.configurationHash, text: `${p.kind}: ${p.profileId} — ${p.configurationHash}` })) ?? [])]}
          onChange={(_, option) => setContentHash(String(option?.key ?? ''))} />
        <TextField label="Applicability review rationale" multiline rows={3} value={notes} onChange={(_, value) => setNotes(value ?? '')} />
        <Checkbox label="I verified this exact inventory identity and release; discovery alone is not compliance evidence"
          checked={confirmed} onChange={(_, value) => setConfirmed(!!value)} />
        <Stack horizontal tokens={{ childrenGap: 8 }}>
          <PrimaryButton text="Save reviewed applicability" disabled={busy || !release || notes.trim().length < 20 || !confirmed} onClick={() => void save()} />
          {selected.binding && <DefaultButton text="Withdraw applicability (preserve findings)" disabled={busy || notes.trim().length < 20 || !confirmed} onClick={() => void withdraw()} />}
          <DefaultButton text="Cancel applicability review" disabled={busy} onClick={() => setSelected(null)} />
        </Stack>
      </Stack>}
    </Stack>
  </section>;
}
