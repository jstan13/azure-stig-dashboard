import { useCallback, useEffect, useState } from 'react';
import {
  Checkbox, DefaultButton, Dropdown, MessageBar, MessageBarType, PrimaryButton,
  Stack, Text, TextField,
} from '@fluentui/react';
import axios from 'axios';
import { api } from '../hooks/useApi';

interface ControlIdentity { controlId: string; ruleId: string; stigId: string; vulnId: string }
interface ContentPack {
  id: string; kind: string; sourceUrl: string; sha256: string; configurationHash: string;
  profileId: string; dataStreamId: string; benchmarkId: string; status: string;
  approvedBy: string; approvedAt: string; reviewNotes: string; revocationReason: string | null;
  mappings: Array<ControlIdentity & { sourceRuleId: string }>;
  publisherProvenance?: { state: string; publisher: string; manifestSha256: string } | null;
}
interface ContentList {
  data: ContentPack[]; controls: ControlIdentity[]; releaseSourceHash: string;
  publisherTrust?: { configured: boolean; manifestConfigured?: boolean; reason?: string };
}
interface Preview {
  sha256: string; configurationHash: string; selectedRules: number; executableRules: number;
  coveredRules: number; totalRules: number; uncoveredControls: ControlIdentity[];
  mappings: Array<ControlIdentity & { sourceRuleId: string }>;
}
interface Props {
  benchmarkId: string;
  versions: Array<{ id: string; version: string }>;
  onChanged: () => void;
}

function errorText(error: unknown): string {
  if (axios.isAxiosError<{ error?: string; message?: string }>(error)) {
    return error.response?.data?.message ?? error.response?.data?.error ?? error.message;
  }
  return error instanceof Error ? error.message : 'SCAP operation failed';
}

export default function ScapContentManager({ benchmarkId, versions, onChanged }: Props) {
  const [versionId, setVersionId] = useState(versions[0]?.id ?? '');
  const [list, setList] = useState<ContentList | null>(null);
  const [xml, setXml] = useState('');
  const [kind, setKind] = useState('official-disa');
  const [sourceUrl, setSourceUrl] = useState('');
  const [dataStreamId, setStream] = useState('');
  const [benchmark, setBenchmark] = useState('');
  const [profileId, setProfile] = useState('');
  const [notes, setNotes] = useState('');
  const [mappingText, setMappingText] = useState('[]');
  const [preview, setPreview] = useState<Preview | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [isError, setIsError] = useState(false);
  const base = `/api/stigs/${encodeURIComponent(benchmarkId)}/scap-content/${encodeURIComponent(versionId)}`;

  const load = useCallback(async (signal?: AbortSignal) => {
    try {
      const response = await api.get<ContentList>(base, { signal });
      if (!signal?.aborted) setList(response.data);
    }
    catch (error) { if (!axios.isCancel(error)) { setMessage(errorText(error)); setIsError(true); } }
  }, [base]);
  useEffect(() => {
    const controller = new AbortController();
    setList(null); void load(controller.signal);
    return () => controller.abort();
  }, [load]);
  useEffect(() => {
    setPreview(null); setConfirmed(false);
  }, [versionId, xml, kind, sourceUrl, dataStreamId, benchmark, profileId, notes, mappingText]);

  async function upload(file?: File) {
    setPreview(null); setXml('');
    if (!file) return;
    if (file.size > 16 * 1024 * 1024) { setMessage('XML limit is 16 MiB. Extract a self-contained SCAP data stream from the reviewed distribution.'); setIsError(true); return; }
    try {
      const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await file.arrayBuffer());
      const doc = new DOMParser().parseFromString(text, 'application/xml');
      if (doc.getElementsByTagName('parsererror').length) throw new Error('Malformed XML');
      const elements = Array.from(doc.getElementsByTagName('*'));
      const firstId = (name: string) => elements.find((e) => e.localName === name)?.getAttribute('id') ?? '';
      setXml(text); setStream(firstId('data-stream')); setBenchmark(firstId('Benchmark')); setProfile(firstId('Profile'));
      setMessage(`Loaded ${file.name}. Review exact data stream, benchmark and profile IDs; no source URL is fetched by the application.`);
      setIsError(false);
    } catch (error) { setMessage(errorText(error)); setIsError(true); }
  }
  async function review(approve: boolean) {
    setBusy(true); setMessage('');
    try {
      const mappings: unknown = JSON.parse(mappingText);
      const body = {
        xml, kind, sourceUrl, dataStreamId, benchmarkId: benchmark, profileId,
        releaseSourceHash: list?.releaseSourceHash, reviewNotes: notes,
        mappings,
        ...(approve ? { approvalConfirmed: confirmed, previewHash: preview?.configurationHash } : {}),
      };
      if (approve) {
        await api.post(`${base}/approve`, body);
        setPreview(null); setConfirmed(false); await load(); onChanged();
        setMessage('Hash-pinned executable content approved. Applicable release jobs are queued for reassessment.');
      } else {
        setPreview((await api.post<Preview>(`${base}/preview`, body)).data);
        setConfirmed(false); setMessage('Preview validated. Review coverage and exact mappings before explicit approval.');
      }
      setIsError(false);
    } catch (error) { setMessage(errorText(error)); setIsError(true); }
    finally { setBusy(false); }
  }
  async function revoke(id: string) {
    setBusy(true);
    try {
      await api.post(`${base}/${id}/revoke`, { reason });
      await load(); onChanged(); setMessage('Approval revoked. Historical findings and artifacts are retained; future runs cannot use this pack.'); setIsError(false);
    } catch (error) { setMessage(errorText(error)); setIsError(true); }
    finally { setBusy(false); }
  }

  return <Stack tokens={{ childrenGap: 12 }}>
    <Text variant="xLarge">Linux executable SCAP content</Text>
    <Text>Manual STIG XCCDF is not executable. Prefer official DISA SCAP; alternatives require a deliberately reviewed mapping to this exact imported release. Self-contained data streams require bundled OVAL checks; any bundled OCIL manual rules remain uncovered. Evaluation is audit-only; software is never installed or remediated.</Text>
    <Text>Activation additionally requires a verified signature from the actual publisher over this exact content hash and release. A source URL, checksum or reviewer approval is not publisher verification.</Text>
    {list && (!list.publisherTrust?.configured || !list.publisherTrust.manifestConfigured) && <MessageBar messageBarType={MessageBarType.blocked}>
      {list.publisherTrust?.reason ?? 'Publisher verification is not fully configured. Approval is blocked until trusted publisher keys and a genuine publisher-signed manifest are available.'}
    </MessageBar>}
    <Dropdown label="Imported release to review" selectedKey={versionId}
      options={versions.map((v) => ({ key: v.id, text: v.version }))}
      onChange={(_, option) => { setVersionId(String(option?.key ?? '')); }} disabled={busy} />
    <Text>Imported release SHA-256: {list?.releaseSourceHash || 'Unavailable — re-import a hash-verified release before approving content'}</Text>
    {message && <MessageBar messageBarType={isError ? MessageBarType.error : MessageBarType.info}>{message}</MessageBar>}
    <label>Executable data stream XML (16 MiB maximum)
      <input type="file" accept=".xml,application/xml,text/xml" disabled={busy}
        onChange={(event) => { void upload(event.target.files?.[0]); }} />
    </label>
    <Dropdown label="Content provenance" selectedKey={kind} disabled={busy}
      options={[{ key: 'official-disa', text: 'Official DISA executable SCAP' }, { key: 'alternative', text: 'Alternative SCAP — explicit exact-release mapping review required' }]}
      onChange={(_, option) => setKind(String(option?.key ?? 'official-disa'))} />
    {kind === 'alternative' && <MessageBar messageBarType={MessageBarType.warning}>
      Alternative content is not DISA content. A reused V/SV number alone is not proof of equivalence: verify the source rule semantics against each exact control ID, full Rule_ID revision, STIG ID and imported release hash.
    </MessageBar>}
    <TextField label="Original HTTPS source URL (provenance only; no query strings or credentials)" value={sourceUrl} disabled={busy} onChange={(_, v) => setSourceUrl(v ?? '')} />
    <TextField label="Exact data stream ID" value={dataStreamId} disabled={busy} onChange={(_, v) => setStream(v ?? '')} />
    <TextField label="Exact executable benchmark ID" value={benchmark} disabled={busy} onChange={(_, v) => setBenchmark(v ?? '')} />
    <TextField label="Exact profile ID" value={profileId} disabled={busy} onChange={(_, v) => setProfile(v ?? '')} />
    <TextField label="Review rationale / source and rule equivalence verification (minimum 20 characters)" multiline value={notes} disabled={busy} onChange={(_, v) => setNotes(v ?? '')} />
    <Text>Official content may use [] for exact full-rule/STIG-ID matching. Alternatives must supply JSON mappings; remove controls not actually covered and fill each sourceRuleId. Uncovered rules remain unevaluated.</Text>
    <DefaultButton text="Prepare exact imported-control mapping template" disabled={!list || busy}
      onClick={() => setMappingText(JSON.stringify(list?.controls.map((c) => ({ sourceRuleId: '', ...c })), null, 2))} />
    <TextField label="Reviewed rule mappings (JSON)" multiline rows={7} value={mappingText} disabled={busy} onChange={(_, v) => setMappingText(v ?? '[]')} />
    <DefaultButton text="Validate and preview coverage" disabled={busy || !xml || !list?.releaseSourceHash} onClick={() => { void review(false); }} />
    {preview && <Stack tokens={{ childrenGap: 8 }}>
      <Text>Coverage: {preview.coveredRules}/{preview.totalRules} imported controls; {preview.executableRules}/{preview.selectedRules} selected rules executable.</Text>
      <Text block>Content SHA-256: {preview.sha256}</Text>
      <Text block>Approval configuration SHA-256: {preview.configurationHash}</Text>
      <details><summary>Exact approved mappings ({preview.mappings.length})</summary><pre style={{ whiteSpace: 'pre-wrap' }}>{JSON.stringify(preview.mappings, null, 2)}</pre></details>
      <details><summary>Uncovered controls ({preview.uncoveredControls.length}) — never treated as passed</summary><pre style={{ whiteSpace: 'pre-wrap' }}>{JSON.stringify(preview.uncoveredControls, null, 2)}</pre></details>
      <Checkbox label="I verified the source, content hash, profile, exact release and every mapped rule; approve this unchanged configuration for audit-only execution."
        checked={confirmed} disabled={busy} onChange={(_, checked) => setConfirmed(!!checked)} />
      <PrimaryButton text="Approve and register pinned content" disabled={busy || !confirmed || !list?.publisherTrust?.configured || !list.publisherTrust.manifestConfigured} onClick={() => { void review(true); }} />
    </Stack>}
    <Text variant="large">Registered content and approval history</Text>
    <Text>Approved official DISA content is preferred over alternatives. Within each kind the most recently approved pack is used. Revocation does not delete prior evidence.</Text>
    <TextField label="Revocation reason (minimum 10 characters)" value={reason} disabled={busy} onChange={(_, v) => setReason(v ?? '')} />
    {list?.data.map((pack) => <Stack key={pack.id} tokens={{ childrenGap: 4 }} style={{ border: '1px solid #ddd', padding: 12 }}>
      <Text><strong>{pack.kind} — {pack.status}</strong> · {pack.mappings.length} mapped controls</Text>
      <Text>{pack.profileId} · {pack.benchmarkId} · {pack.dataStreamId}</Text>
      <Text block>Content: {pack.sha256}</Text><Text block>Configuration: {pack.configurationHash}</Text>
      <Text>Source: {pack.sourceUrl}</Text><Text>Approved by {pack.approvedBy} at {pack.approvedAt}</Text>
      <Text>Publisher: {pack.publisherProvenance?.state === 'verified'
        ? `${pack.publisherProvenance.publisher} (verified at approval; proof ${pack.publisherProvenance.manifestSha256})`
        : 'Unverified legacy approval - not eligible for execution'}</Text>
      <Text>Review: {pack.reviewNotes}</Text>
      {pack.revocationReason && <Text>Revocation: {pack.revocationReason}</Text>}
      {pack.status === 'approved' && <DefaultButton text="Revoke approval" disabled={busy || reason.trim().length < 10} onClick={() => { void revoke(pack.id); }} />}
    </Stack>)}
    {list && !list.data.length && <Text>No content registered for this release. Assessment remains blocked.</Text>}
  </Stack>;
}
