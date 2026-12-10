import { useEffect, useState } from 'react';
import {
  Checkbox, Dropdown, MessageBar, MessageBarType, PrimaryButton,
  Spinner, Stack, Text, TextField,
} from '@fluentui/react';
import { api, apiErrorMessage } from '../hooks/useApi';

interface Benchmark { benchmarkId: string; title: string }
interface Release { id: string; version: string; status: string }
interface Preview {
  previewHash: string;
  machine: { id: string; name: string; resourceId: string };
  benchmarkId: string;
  version: string;
  sourceHash: string;
  changes: number;
  precedence: string;
  reportedTarget: unknown;
  outcomes: unknown[];
  omittedRules: string[];
}
interface Props { machineId: string; onImported: (receiptId: string) => void }
type Format = 'ckl' | 'cklb' | 'xccdf';

export default function ExternalAssessmentImport({ machineId, onImported }: Props) {
  const [benchmarks, setBenchmarks] = useState<Benchmark[]>([]);
  const [benchmarkId, setBenchmarkId] = useState('');
  const [releases, setReleases] = useState<Release[]>([]);
  const [releaseId, setReleaseId] = useState('');
  const [format, setFormat] = useState<Format>('cklb');
  const [content, setContent] = useState('');
  const [observedAt, setObservedAt] = useState('');
  const [rationale, setRationale] = useState('');
  const [preview, setPreview] = useState<Preview | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [loadingReleases, setLoadingReleases] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    void api.get<{ data: Benchmark[] }>('/api/stigs', { signal: controller.signal })
      .then(({ data }) => setBenchmarks(data.data))
      .catch((e: unknown) => { if (!controller.signal.aborted) setError(apiErrorMessage(e)); });
    return () => controller.abort();
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    if (!benchmarkId) return () => controller.abort();
    setLoadingReleases(true);
    void api.get<{ versions: Release[] }>(`/api/stigs/${encodeURIComponent(benchmarkId)}`, { signal: controller.signal })
      .then(({ data }) => setReleases(data.versions))
      .catch((e: unknown) => { if (!controller.signal.aborted) setError(apiErrorMessage(e)); })
      .finally(() => { if (!controller.signal.aborted) setLoadingReleases(false); });
    return () => controller.abort();
  }, [benchmarkId]);

  function invalidate() { setPreview(null); setConfirmed(false); }

  async function upload(file?: File) {
    invalidate(); setContent(''); setError('');
    if (!file) return;
    if (file.size > 10 * 1024 * 1024) { setError('Assessment files must not exceed 10 MiB.'); return; }
    setBusy(true);
    try {
      setContent(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await file.arrayBuffer()));
    } catch (e: unknown) {
      setError(`Could not read the original UTF-8 assessment: ${apiErrorMessage(e)}`);
    } finally { setBusy(false); }
  }

  async function submit(commit: boolean) {
    setBusy(true); setError('');
    const body = {
      machineId, stigVersionId: releaseId, format, content, rationale: rationale.trim(),
      ...(observedAt.trim() ? { observedAt: observedAt.trim() } : {}),
    };
    try {
      if (commit && preview && confirmed) {
        const { data } = await api.post<{ receiptId: string }>('/api/export/assessments/import', {
          ...body, previewHash: preview.previewHash, confirmed: true,
        });
        onImported(data.receiptId);
      } else {
        invalidate();
        const { data } = await api.post<Preview>('/api/export/assessments/import-preview', body);
        setPreview(data);
      }
    } catch (e: unknown) {
      invalidate(); setError(apiErrorMessage(e));
    } finally { setBusy(false); }
  }

  return <Stack tokens={{ childrenGap: 16 }}>
    <Text>
      Import observations for this existing Azure or Arc machine only. File hostnames never link assets.
      Select the exact installed release; uploaded files cannot install or activate benchmark content.
    </Text>
    <MessageBar>
      Human decisions and newer or stronger evidence are preserved. Missing rules are unchanged.
      Imported successes and exclusions still expire after 90 days. Uploading does not renew evidence or verify its publisher.
    </MessageBar>
    {error && <MessageBar messageBarType={MessageBarType.error}>{error}</MessageBar>}
    <Dropdown label="Installed benchmark" selectedKey={benchmarkId} disabled={busy}
      options={benchmarks.map((b) => ({ key: b.benchmarkId, text: b.title }))}
      onChange={(_, option) => {
        invalidate(); setBenchmarkId(String(option?.key ?? '')); setReleaseId(''); setReleases([]);
      }} />
    <Dropdown label="Exact installed release" selectedKey={releaseId} disabled={busy || loadingReleases || !benchmarkId}
      options={releases.map((r) => ({ key: r.id, text: `${r.version} (${r.status})` }))}
      onChange={(_, option) => { invalidate(); setReleaseId(String(option?.key ?? '')); }} />
    {loadingReleases && <Spinner label="Loading installed releases" />}
    <Dropdown label="External assessment format" selectedKey={format} disabled={busy}
      options={[{ key: 'cklb', text: 'CKLB' }, { key: 'ckl', text: 'CKL' }, { key: 'xccdf', text: 'XCCDF 1.2' }]}
      onChange={(_, option) => {
        if (option?.key === 'ckl' || option?.key === 'cklb' || option?.key === 'xccdf') {
          invalidate(); setFormat(option.key);
        }
      }} />
    <label>
      Original assessment file (10 MiB maximum)
      <input type="file" accept=".ckl,.cklb,.xml,.json" disabled={busy}
        onChange={(event) => { void upload(event.target.files?.[0]); }} />
    </label>
    <TextField label="Observation time (ISO 8601 with timezone; optional)"
      description="Required to apply ordinary CKL/CKLB rows unless they retain original observation dates. Do not enter the upload time. XCCDF uses its own report timestamps."
      placeholder="2026-12-01T10:00:00Z" value={observedAt} disabled={busy}
      onChange={(_, value) => { invalidate(); setObservedAt(value ?? ''); }} />
    <TextField label="Import rationale" required multiline maxLength={10000} value={rationale} disabled={busy}
      onChange={(_, value) => { invalidate(); setRationale(value ?? ''); }} />
    <PrimaryButton text={busy ? 'Processing assessment...' : 'Preview external assessment'}
      disabled={busy || !releaseId || !content || !rationale.trim()} onClick={() => { void submit(false); }} />
    {preview && <>
      <Text variant="large">Preview: {preview.changes} applicable changes</Text>
      <Text>Selected machine: {preview.machine.name} ({preview.machine.resourceId})</Text>
      <Text>Exact release: {preview.benchmarkId} {preview.version}</Text>
      <Text styles={{ root: { overflowWrap: 'anywhere' } }}>Original source SHA-256: {preview.sourceHash}</Text>
      <Text>{preview.precedence}</Text>
      <pre tabIndex={0} role="region" aria-label="Reported target, rule outcomes and omitted rules"
        style={{ maxHeight: 300, overflow: 'auto', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
        {JSON.stringify({ reportedTarget: preview.reportedTarget, outcomes: preview.outcomes, omittedRules: preview.omittedRules }, null, 2)}
      </pre>
      {!preview.changes && <MessageBar>No dated observations can replace current evidence under source precedence.</MessageBar>}
      <Checkbox label="I verified the exact machine, release, observation dates and rule outcomes."
        checked={confirmed} disabled={busy} onChange={(_, checked) => setConfirmed(checked === true)} />
      <PrimaryButton text="Confirm external assessment import" disabled={busy || !confirmed || !preview.changes}
        onClick={() => { void submit(true); }} />
    </>}
  </Stack>;
}
