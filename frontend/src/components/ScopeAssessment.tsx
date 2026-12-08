import { useEffect, useState } from 'react';
import {
  Checkbox, DefaultButton, DetailsList, Dropdown, Label, MessageBar, MessageBarType,
  PrimaryButton, SelectionMode, Stack, Text, TextField,
} from '@fluentui/react';
import { api, apiErrorMessage } from '../hooks/useApi';
import { usePermissions } from '../auth/AuthzProvider';

interface Control {
  id: string; vulnId: string; title: string; stigId: string;
  checkContent?: string; fixText?: string;
}
interface Answer {
  id: string; controlId: string; status: string; comments: string | null; findingDetails: string | null;
}
interface AssessmentValues {
  status: string; comments: string; findingDetails: string; scope: string | null; scopeId: string | null;
}
interface Target {
  machineId: string; machineName: string; findingId: string | null; outcome: string;
  before: AssessmentValues | null; after: AssessmentValues | null;
}
interface Preview {
  previewHash: string; control: Control; targets: Target[]; applies: number; preserved: number; missing: number;
}
const statuses = [
  { key: 'not_a_finding', text: 'Not a Finding (remediated / verified)' },
  { key: 'open', text: 'Open' },
  { key: 'not_applicable', text: 'Not Applicable' },
  { key: 'not_reviewed', text: 'Not Reviewed' },
];

export default function ScopeAssessment({ poolId, onApplied }: { poolId: string; onApplied: () => Promise<void> }) {
  const { me } = usePermissions();
  const canWrite = !!me?.permissions.includes('findings:write');
  const [query, setQuery] = useState('');
  const [controls, setControls] = useState<Control[]>([]);
  const [total, setTotal] = useState(0);
  const [controlId, setControlId] = useState('');
  const [status, setStatus] = useState('not_a_finding');
  const [comments, setComments] = useState('');
  const [evidence, setEvidence] = useState('');
  const [answers, setAnswers] = useState<Answer[]>([]);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void api.get<{ data: Control[]; total: number }>('/api/controls', {
        params: { q: query, pageSize: 50 }, signal: controller.signal,
      }).then((res) => { setControls(res.data.data); setTotal(res.data.total); })
        .catch((err: unknown) => { if (!controller.signal.aborted) setError(apiErrorMessage(err)); });
    }, 250);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [query]);

  useEffect(() => {
    const controller = new AbortController();
    void api.get<{ data: Answer[] }>(`/api/pools/${poolId}/answers`, { signal: controller.signal })
      .then((res) => setAnswers(res.data.data))
      .catch((err: unknown) => { if (!controller.signal.aborted) setError(apiErrorMessage(err)); });
    return () => controller.abort();
  }, [poolId]);

  function invalidate() { setPreview(null); setConfirmed(false); setMessage(''); }
  const input = { controlId, status, comments, findingDetails: evidence };

  async function makePreview() {
    setBusy(true); setError(null);
    try {
      const result = await api.post<Preview>(`/api/pools/${poolId}/assessment-preview`, input);
      setPreview(result.data); setConfirmed(false);
    } catch (err) { setError(apiErrorMessage(err)); }
    finally { setBusy(false); }
  }

  async function apply() {
    if (!preview || !confirmed) return;
    setBusy(true); setError(null);
    try {
      const result = await api.post<{ applied: number; preserved: number; missing: number }>(
        `/api/pools/${poolId}/assessments`, { ...input, previewHash: preview.previewHash, confirmed: true },
      );
      setPreview(null); setConfirmed(false);
      setMessage(`Saved ongoing inheritance. ${result.data.applied} finding(s) changed; ${result.data.preserved} exception(s) preserved; ${result.data.missing} machine(s) have no matching result.`);
      const rows = await api.get<{ data: Answer[] }>(`/api/pools/${poolId}/answers`);
      setAnswers(rows.data.data);
      await onApplied();
    } catch (err) { setError(apiErrorMessage(err)); setPreview(null); setConfirmed(false); }
    finally { setBusy(false); }
  }

  async function remove(answer: Answer) {
    if (!window.confirm('Remove this shared answer? Descendants will fall back to their next applicable answer or their saved original result. Machine exceptions remain unchanged.')) return;
    setBusy(true); setError(null);
    try {
      await api.delete(`/api/pools/${poolId}/answers/${encodeURIComponent(answer.controlId)}`);
      setAnswers((rows) => rows.filter((a) => a.id !== answer.id));
      invalidate();
      await onApplied();
    } catch (err) { setError(apiErrorMessage(err)); }
    finally { setBusy(false); }
  }

  function editAnswer(answer: Answer) {
    setQuery(answer.controlId); setControlId(answer.controlId);
    setStatus(answer.status); setComments(answer.comments ?? ''); setEvidence(answer.findingDetails ?? '');
    invalidate();
  }

  return (
    <Stack tokens={{ childrenGap: 12 }}>
      <Text variant="large">Inherited assessments</Text>
      <Text>
        Author one assessment for this scope and all descendants, including future members.
        Child-scope and machine exceptions take precedence. Only the exact selected STIG rule/release is affected.
        This records your evidence; it does not deploy or verify a GPO.
      </Text>
      {error && <MessageBar messageBarType={MessageBarType.error}>{error}</MessageBar>}
      {message && <MessageBar messageBarType={MessageBarType.success}>{message}</MessageBar>}
      <Label>Answers authored at this scope ({answers.length})</Label>
      {answers.map((answer) => (
        <Stack key={answer.id} horizontal wrap tokens={{ childrenGap: 8 }} verticalAlign="center">
          <Text>{answer.controlId}: {answer.status}</Text>
          {canWrite && <>
            <DefaultButton text="Edit answer" disabled={busy} onClick={() => editAnswer(answer)} />
            <DefaultButton text="Remove answer" disabled={busy} onClick={() => remove(answer)} />
          </>}
        </Stack>
      ))}
      {canWrite && <>
        <TextField label="Find a rule (V-number, STIG ID, title or exact control ID)"
          value={query} disabled={busy} onChange={(_e, value) => {
            setQuery(value ?? ''); setControlId(''); invalidate();
          }} />
        <Dropdown label="Rule and release" selectedKey={controlId || undefined} disabled={busy}
          options={controls.map((c) => ({ key: c.id, text: `${c.vulnId} | ${c.stigId} | ${c.title} | ${c.id}` }))}
          onChange={(_e, option) => {
            setControlId(String(option?.key ?? '')); invalidate();
            const existing = answers.find((a) => a.controlId === option?.key);
            setStatus(existing?.status ?? 'not_a_finding');
            setComments(existing?.comments ?? ''); setEvidence(existing?.findingDetails ?? '');
          }} />
        <Text>{total} matching rules. Showing up to 50; refine the search to locate the exact release.</Text>
        <Dropdown label="Assessment status" options={statuses} selectedKey={status} disabled={busy}
          onChange={(_e, option) => { setStatus(String(option?.key)); invalidate(); }} />
        <TextField label="Finding Details / GPO verification evidence" required multiline rows={4} value={evidence} disabled={busy}
          placeholder="GPO name/GUID, verified settings, scope/security filtering, validation date and evidence reference"
          onChange={(_e, value) => { setEvidence(value ?? ''); invalidate(); }} />
        <TextField label="Comments (replaces inherited comments; empty explicitly clears)" multiline rows={2}
          value={comments} disabled={busy} onChange={(_e, value) => { setComments(value ?? ''); invalidate(); }} />
        <PrimaryButton text={busy ? 'Working...' : 'Preview descendant changes'} disabled={busy || !controlId || !evidence.trim()}
          onClick={makePreview} />
      </>}
      {preview && <>
        <Text variant="large">{preview.applies} target(s), {preview.preserved} preserved exception(s), {preview.missing} without a matching result</Text>
        <Text>Future descendants with this exact rule will inherit this answer. Missing results are not silently created or marked passing.</Text>
        <DetailsList items={preview.targets} selectionMode={SelectionMode.none} columns={[
          { key: 'host', name: 'Machine', fieldName: 'machineName', minWidth: 140 },
          { key: 'before', name: 'Current', minWidth: 110, onRender: (t: Target) => t.before?.status ?? 'No matching result' },
          { key: 'after', name: 'After', minWidth: 110, onRender: (t: Target) => t.after?.status ?? '-' },
          { key: 'outcome', name: 'Action', fieldName: 'outcome', minWidth: 90 },
          { key: 'evidence', name: 'Evidence / provenance', minWidth: 180, onRender: (t: Target) => (
            <details><summary>Compare evidence</summary>
              <pre style={{ whiteSpace: 'pre-wrap' }}>{JSON.stringify({ before: t.before, after: t.after }, null, 2)}</pre>
            </details>
          ) },
        ]} />
        <Checkbox label="I verified the GPO/control applies to this scope and authorize ongoing inheritance, preserving lower-level exceptions."
          checked={confirmed} disabled={busy} onChange={(_e, checked) => setConfirmed(!!checked)} />
        <PrimaryButton text="Save and apply inherited assessment" disabled={busy || !confirmed} onClick={apply} />
      </>}
    </Stack>
  );
}
