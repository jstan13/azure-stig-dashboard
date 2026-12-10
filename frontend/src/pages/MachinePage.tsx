/**
 * Machine Detail Page
 * Shows per-control findings, evidence, remediation steps, and an export button.
 */
import { useCallback, useEffect, useState } from 'react';
import { useParams, useNavigate, useSearchParams } from 'react-router-dom';
import {
  Stack, Text, Spinner, SpinnerSize, MessageBar, MessageBarType,
  DefaultButton, PrimaryButton, DetailsList, DetailsListLayoutMode,
  SelectionMode, IColumn, CommandBar, ICommandBarItemProps,
  Panel, PanelType, Label, Dropdown, IDropdownOption, TextField,
  ChoiceGroup, IChoiceGroupOption, SearchBox,
} from '@fluentui/react';
import { api, apiErrorMessage } from '../hooks/useApi';
import { usePermissions } from '../auth/AuthzProvider';
import ComplianceDonut from '../components/ComplianceDonut';
import FindingHistoryPanel from '../components/FindingHistoryPanel';
import ProductCoverage from '../components/ProductCoverage';
import ExternalAssessmentImport from '../components/ExternalAssessmentImport';
import { formatScore } from '../utils/score';
import type { MachineDetail, Finding } from '../types';

const FINDINGS_PAGE_SIZE = 50;

function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  URL.revokeObjectURL(url);
}

type FindingSortKey = 'vulnId' | 'stigId' | 'title' | 'severity' | 'status';

const SEVERITY_ORDER: Record<Finding['severity'], number> = {
  high: 0,
  medium: 1,
  low: 2,
  informational: 3,
};

const FILTER_STATUS_OPTIONS: IDropdownOption[] = [
  { key: '', text: 'All statuses' },
  { key: 'open', text: 'Open' },
  { key: 'not_a_finding', text: 'Not a Finding' },
  { key: 'not_applicable', text: 'Not Applicable' },
  { key: 'not_reviewed', text: 'Not Reviewed' },
  { key: 'stale', text: 'Stale / undated evidence' },
];

const SEVERITY_OPTIONS: IDropdownOption[] = [
  { key: '', text: 'All severities' },
  { key: 'high', text: 'High' },
  { key: 'medium', text: 'Medium' },
  { key: 'low', text: 'Low' },
  { key: 'informational', text: 'Informational' },
];

const STATUS_OPTIONS: IDropdownOption[] = [
  { key: 'open', text: 'Open' },
  { key: 'not_a_finding', text: 'Not a Finding' },
  { key: 'not_applicable', text: 'Not Applicable' },
  { key: 'not_reviewed', text: 'Not Reviewed' },
];

function statusBadge(status: string) {
  const map: Record<string, { bg: string; text: string; label: string }> = {
    open:           { bg: '#fde7e9', text: '#a4262c', label: 'Open' },
    not_a_finding:  { bg: '#dff6dd', text: '#107c10', label: 'Not a Finding' },
    not_applicable: { bg: '#f3f2f1', text: '#605e5c', label: 'N/A' },
    not_reviewed:   { bg: '#fff4ce', text: '#835b00', label: 'Not Reviewed' },
  };
  const { bg, text, label } = map[status] || { bg: '#f3f2f1', text: '#201f1e', label: status };
  return <span style={{ background: bg, color: text, padding: '2px 10px', borderRadius: 10, fontWeight: 600, fontSize: 12 }}>{label}</span>;
}

export default function MachinePage() {
  const { id } = useParams<{ id: string }>();
  const [searchParams] = useSearchParams();
  const rrNavigate = useNavigate();
  // React Router v7's navigate() returns `void | Promise<void>`; wrap it so the
  // Fluent UI command-bar handlers stay strictly void-returning.
  const navigate = (path: string): void => { void rrNavigate(path); };
  const { has, me } = usePermissions();
  const [machine, setMachine] = useState<MachineDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const [exportMsg, setExportMsg] = useState<string | null>(null);
  const [showImport, setShowImport] = useState(false);
  const [showProducts, setShowProducts] = useState(false);
  const [importReceiptId, setImportReceiptId] = useState<string | null>(null);
  const [receiptBusy, setReceiptBusy] = useState(false);
  const [selectedFinding, setSelectedFinding] = useState<Finding | null>(null);
  const [historyFinding, setHistoryFinding] = useState<Finding | null>(null);
  const [editStatus, setEditStatus] = useState('');
  const [editComments, setEditComments] = useState('');
  const [editDetails, setEditDetails] = useState('');
  const [applyScope, setApplyScope] = useState<'machine' | 'pool' | 'platform'>('machine');
  const [applyPoolId, setApplyPoolId] = useState<string>('');
  const [saving, setSaving] = useState(false);
  const [visibleFindingCount, setVisibleFindingCount] = useState(FINDINGS_PAGE_SIZE);
  const [visibleHistoricalCount, setVisibleHistoricalCount] = useState(FINDINGS_PAGE_SIZE);
  const [findingSearch, setFindingSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState(searchParams.get('findingStatus') === 'not_evaluated' ? '' : searchParams.get('findingStatus') || '');
  const [severityFilter, setSeverityFilter] = useState(searchParams.get('severity') || '');
  const [showMissing, setShowMissing] = useState(searchParams.get('findingStatus') === 'not_evaluated');
  const [sortKey, setSortKey] = useState<FindingSortKey | null>(null);
  const [sortDescending, setSortDescending] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.get<MachineDetail>(`/api/machines/${id}`);
      setMachine(res.data);
    } catch (e: any) {
      setError(e.message);
    } finally {
      setLoading(false);
    }
  }, [id]);

  useEffect(() => {
    setVisibleFindingCount(FINDINGS_PAGE_SIZE);
    setVisibleHistoricalCount(FINDINGS_PAGE_SIZE);
    setHistoryFinding(null);
    setShowImport(false);
    setShowProducts(false);
    setImportReceiptId(null);
    void load();
  }, [id, load]);

  useEffect(() => {
    const status = searchParams.get('findingStatus') || '';
    setStatusFilter(status === 'not_evaluated' ? '' : status);
    setShowMissing(status === 'not_evaluated');
    setSeverityFilter(searchParams.get('severity') || '');
  }, [searchParams]);

  useEffect(() => {
    setVisibleFindingCount(FINDINGS_PAGE_SIZE);
  }, [findingSearch, statusFilter, severityFilter, sortKey, sortDescending]);

  async function handleExport(format: 'ckl' | 'cklb' | 'json' | 'csv' | 'xccdf' | 'oscal') {
    const assessmentPlanHref = format === 'oscal'
      ? window.prompt('Absolute URI of the actual OSCAL assessment plan defining these STIG-native objectives (no automatic NIST crosswalk is asserted):')?.trim()
      : undefined;
    if (format === 'oscal' && !assessmentPlanHref) return;
    setExporting(true);
    setExportMsg(null);
    try {
      const res = await api.post(
        '/api/export/checklist',
        { machineId: id, format, ...(assessmentPlanHref ? { assessmentPlanHref } : {}) },
        { responseType: format === 'json' ? 'json' : 'blob' },
      );

      const mimeMap = { ckl: 'application/xml', cklb: 'application/json', json: 'application/json', csv: 'text/csv', xccdf: 'application/xml', oscal: 'application/json' };
      const extMap  = { ckl: '.ckl', cklb: '.cklb', json: '.json', csv: '.csv', xccdf: '.xccdf.xml', oscal: '.oscal.json' };
      const blob = format === 'json' ? new Blob([JSON.stringify(res.data, null, 2)], { type: mimeMap.json }) : res.data as Blob;
      const disposition = String(res.headers['content-disposition'] ?? '');
      const serverFilename = /filename="([^"]+)"/i.exec(disposition)?.[1];
      const extension = format === 'xccdf' && blob.type.includes('zip') ? '.xccdf.zip' : extMap[format];
      downloadBlob(blob, serverFilename?.replace(/[^A-Za-z0-9._-]/g, '_')
        || `${machine?.name}_${new Date().toISOString().slice(0, 10)}${extension}`);
      setExportMsg(`✓ Exported as ${format.toUpperCase()}`);
    } catch (e: any) {
      let detail = apiErrorMessage(e);
      if (e.response?.data instanceof Blob) {
        try {
          const error = JSON.parse(await e.response.data.text());
          detail = error.message || error.error || detail;
        } catch { /* Non-JSON gateway error. */ }
      }
      setExportMsg(`✗ Export failed: ${detail}`);
    } finally {
      setExporting(false);
    }
  }

  async function downloadImportReceipt() {
    if (!importReceiptId) return;
    setReceiptBusy(true);
    try {
      const { data } = await api.get<Record<string, unknown>>(`/api/export/assessments/${encodeURIComponent(id ?? '')}/imports/${encodeURIComponent(importReceiptId)}`);
      downloadBlob(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }), `assessment-receipt-${importReceiptId.replace(/[^A-Za-z0-9-]/g, '_')}.json`);
    } catch (e: unknown) {
      setExportMsg(`✗ Receipt download failed: ${apiErrorMessage(e)}`);
    } finally { setReceiptBusy(false); }
  }

  async function saveFinding() {
    if (!selectedFinding) return;
    if (applyScope === 'pool' && !applyPoolId) {
      alert('Select a pool to apply this answer to.');
      return;
    }
    setSaving(true);
    try {
      await api.patch(`/api/machines/${id}/findings/${selectedFinding.id}`, {
        status: editStatus,
        comments: editComments,
        findingDetails: editDetails,
        applyTo: applyScope,
        ...(applyScope === 'pool' ? { poolId: applyPoolId } : {}),
      });
      setSelectedFinding(null);
      await load();
    } catch (e: any) {
      alert(`Save failed: ${apiErrorMessage(e)}`);
    } finally {
      setSaving(false);
    }
  }

  async function resumeInheritance() {
    if (!selectedFinding || !window.confirm('Remove this machine exception and use the applicable shared answer? If none exists, the result becomes Not Reviewed.')) return;
    setSaving(true);
    try {
      await api.delete(`/api/machines/${id}/findings/${selectedFinding.id}/manual-answer`);
      setSelectedFinding(null);
      await load();
    } catch (err) { alert(`Unable to resume inheritance: ${apiErrorMessage(err)}`); }
    finally { setSaving(false); }
  }

  const commandItems: ICommandBarItemProps[] = [
    { key: 'back', text: 'Back', iconProps: { iconName: 'Back' }, onClick: () => navigate('/inventory') },
    {
      key: 'export',
      text: exporting ? 'Exporting…' : 'Export',
      disabled: exporting,
      iconProps: { iconName: 'Download' },
      subMenuProps: {
        items: [
          { key: 'ckl',  text: 'Export as .ckl (STIG Viewer)',  onClick: () => { void handleExport('ckl');  } },
          { key: 'cklb', text: 'Export as .cklb (STIG Viewer)', onClick: () => { void handleExport('cklb'); } },
          { key: 'json', text: 'Export as JSON',                onClick: () => { void handleExport('json'); } },
          { key: 'csv',  text: 'Export as CSV',                 onClick: () => { void handleExport('csv');  } },
          { key: 'xccdf', text: 'Export as XCCDF 1.2 (ZIP for multiple releases)', onClick: () => { void handleExport('xccdf'); } },
          { key: 'oscal', text: 'Export as OSCAL 1.1.3 assessment results', onClick: () => { void handleExport('oscal'); } },
        ],
      },
    },
    ...(has('scan:trigger')
      ? [{ key: 'scan', text: 'Assess Machine', iconProps: { iconName: 'PlaySolid' }, onClick: () => { void api.post('/api/scan/trigger', { resourceIds: [machine?.resourceId] }); } } as ICommandBarItemProps]
      : []),
    ...(has('findings:write')
      ? [{ key: 'import-assessment', text: 'Import external assessment', iconProps: { iconName: 'Upload' }, onClick: () => setShowImport(true) }]
      : []),
  ];

  const canEditFindings = has('findings:write');
  const canInherit = !!me?.permissions.includes('findings:write');

  function sortByColumn(column: IColumn): void {
    const nextKey = column.key as FindingSortKey;
    if (sortKey === nextKey) {
      setSortDescending((descending) => !descending);
    } else {
      setSortKey(nextKey);
      setSortDescending(false);
    }
  }

  function sortableColumn(key: FindingSortKey) {
    return {
      isSorted: sortKey === key,
      isSortedDescending: sortKey === key && sortDescending,
      onColumnClick: (_event: React.MouseEvent<HTMLElement>, column: IColumn) => sortByColumn(column),
    };
  }

  const columns: IColumn[] = [
    { key: 'vulnId', name: 'Vuln ID', minWidth: 80, ...sortableColumn('vulnId'), onRender: (f: Finding) => f.control?.id || f.controlId },
    { key: 'stigId', name: 'Rule', minWidth: 110, ...sortableColumn('stigId'), onRender: (f: Finding) => f.control?.stigId || '-' },
    { key: 'title', name: 'Title', minWidth: 260, isResizable: true, ...sortableColumn('title'), onRender: (f: Finding) => <span title={f.control?.title}>{f.control?.title?.slice(0, 70)}…</span> },
    { key: 'severity', name: 'Sev', minWidth: 60, ...sortableColumn('severity'), onRender: (f: Finding) => f.severity },
    { key: 'status', name: 'Current status', minWidth: 110, ...sortableColumn('status'), onRender: (f: Finding) => (
      <Stack horizontal verticalAlign="center" tokens={{ childrenGap: 6 }}>
        {statusBadge(f.effectiveStatus ?? f.status)}
        {(f.manualAnswerScope === 'pool' || f.manualAnswerScope === 'platform') && (
          <span
            title={`Inherited from ${f.manualAnswerScope === 'pool'
              ? machine?.pools?.find((p) => p.id === f.manualAnswerScopeId)?.name ?? f.manualAnswerScopeId
              : 'platform'} answer`}
            style={{ background: '#eff6fc', color: '#0078d4', padding: '1px 6px', borderRadius: 8, fontSize: 10, fontWeight: 600 }}
          >
            {f.manualAnswerScope === 'pool' ? 'Scope' : 'Platform'}
          </span>
        )}
      </Stack>
    ) },
    {
      key: 'freshness', name: 'Evidence age', minWidth: 190, onRender: (f: Finding) => {
        const freshness = f.freshness;
        if (!freshness) return 'Unavailable';
        const stale = freshness.state === 'stale' || freshness.state === 'unknown';
        return (
          <div title={freshness.observedAt ? `Observed ${freshness.observedAt}${freshness.expiresAt ? `; expires ${freshness.expiresAt}` : ''}` : 'No trustworthy observation date'}>
            <Text block style={{ color: stale ? '#835b00' : undefined }}>
              {freshness.state === 'manual' ? 'Human decision - no automatic expiry'
                : freshness.state === 'current' ? 'Current' : freshness.state === 'stale' ? 'Stale' : 'Undated'}
              {freshness.ageDays !== null && ` (${freshness.ageDays} days old)`}
            </Text>
            {stale && <Text block>Last verdict: {f.status.replace(/_/g, ' ')}</Text>}
          </div>
        );
      },
    },
    {
      key: 'history', name: 'History', minWidth: 90,
      onRender: (f: Finding) => (
        <DefaultButton text="History" ariaLabel={`History for ${f.control?.stigId ?? f.controlId}`}
          styles={{ root: { height: 24, fontSize: 11 } }} onClick={() => setHistoryFinding(f)} />
      ),
    },
    {
      key: 'edit', name: '', minWidth: 60,
      onRender: (f: Finding) => (
        canEditFindings
          ? <DefaultButton text="Edit" styles={{ root: { height: 24, fontSize: 11 } }} onClick={() => { setSelectedFinding(f); setEditStatus(f.status); setEditComments(f.comments || ''); setEditDetails(f.findingDetails || ''); setApplyScope('machine'); setApplyPoolId(machine?.pools?.[0]?.id || ''); }} />
          : null
      ),
    },
  ];

  if (loading) return <Spinner size={SpinnerSize.large} label="Loading…" style={{ marginTop: 80 }} />;
  if (error)   return <MessageBar messageBarType={MessageBarType.error}>{error}</MessageBar>;
  if (!machine) return null;

  const { summary } = machine;
  const normalizedSearch = findingSearch.trim().toLowerCase();
  const filteredFindings = machine.findings.filter((finding) => {
    const matchesSearch = !normalizedSearch || [
      finding.control?.id,
      finding.controlId,
      finding.control?.stigId,
      finding.control?.title,
    ].some((value) => value?.toLowerCase().includes(normalizedSearch));
    return matchesSearch
      && (!statusFilter || (statusFilter === 'stale'
        ? finding.freshness?.state === 'stale' || finding.freshness?.state === 'unknown'
        : (finding.effectiveStatus ?? finding.status) === statusFilter))
      && (!severityFilter || finding.severity === severityFilter);
  });
  const sortedFindings = [...filteredFindings].sort((left, right) => {
    if (!sortKey) return 0;
    const values: Record<FindingSortKey, [string | number, string | number]> = {
      vulnId: [left.control?.id || left.controlId, right.control?.id || right.controlId],
      stigId: [left.control?.stigId || '', right.control?.stigId || ''],
      title: [left.control?.title || '', right.control?.title || ''],
      severity: [SEVERITY_ORDER[left.severity], SEVERITY_ORDER[right.severity]],
      status: [left.effectiveStatus ?? left.status, right.effectiveStatus ?? right.status],
    };
    const [leftValue, rightValue] = values[sortKey];
    const comparison = typeof leftValue === 'number' && typeof rightValue === 'number'
      ? leftValue - rightValue
      : String(leftValue).localeCompare(String(rightValue), undefined, { numeric: true });
    return sortDescending ? -comparison : comparison;
  });
  const visibleFindings = sortedFindings.slice(0, visibleFindingCount);
  const remainingFindings = sortedFindings.length - visibleFindings.length;
  const missingControls = (machine.missingControls ?? []).filter((control) =>
    (!severityFilter || control.severity === severityFilter)
    && (!normalizedSearch || [control.id, control.vulnId, control.stigId, control.title]
      .some((value) => value?.toLowerCase().includes(normalizedSearch))));

  return (
    <Stack tokens={{ childrenGap: 20 }}>
      <CommandBar items={commandItems} />
      {importReceiptId && <MessageBar messageBarType={MessageBarType.success} onDismiss={() => setImportReceiptId(null)}>
        Imported external assessment. Receipt: {importReceiptId}
        <DefaultButton text="Download import receipt" disabled={receiptBusy} onClick={() => { void downloadImportReceipt(); }} />
      </MessageBar>}
      <Panel isOpen={showImport} onDismiss={() => setShowImport(false)} headerText="Import external assessment"
        type={PanelType.medium} closeButtonAriaLabel="Close assessment import" isBlocking>
        {showImport && <ExternalAssessmentImport key={machine.id} machineId={machine.id} onImported={(receiptId) => {
          setImportReceiptId(receiptId); setShowImport(false); void load();
        }} />}
      </Panel>

      {exportMsg && (
        <MessageBar messageBarType={exportMsg.startsWith('✓') ? MessageBarType.success : MessageBarType.error} onDismiss={() => setExportMsg(null)}>
          {exportMsg}
        </MessageBar>
      )}

      {/* Machine header */}
      <Stack horizontal tokens={{ childrenGap: 24 }} verticalAlign="start" wrap>
        <Stack tokens={{ childrenGap: 4 }}>
          <Text variant="xxLarge" style={{ fontWeight: 700 }}>{machine.name}</Text>
          <Text style={{ color: '#605e5c' }}>{machine.osType} — {machine.osVersion}</Text>
          <Text style={{ color: '#a19f9d', fontSize: 12 }}>{machine.resourceId}</Text>
          <Text style={{ color: '#605e5c' }}>RG: {machine.resourceGroupName} | Location: {machine.location}</Text>
          {machine.lastScanDate && <Text style={{ color: '#605e5c' }}>Last collection / scan attempt: {new Date(machine.lastScanDate).toLocaleString()}</Text>}
        </Stack>
        <div style={{ background: '#fff', border: '1px solid #edebe9', borderRadius: 8, padding: 16 }}>
          <ComplianceDonut
            open={summary.open}
            notAFinding={summary.notAFinding}
            notApplicable={summary.notApplicable}
            notReviewed={summary.notReviewed}
            notEvaluated={summary.notEvaluated}
            score={summary.complianceScore}
            size={220}
          />
        </div>

        {/* Summary chips */}
        <Stack tokens={{ childrenGap: 8 }} verticalAlign="center">
          {[
            { status: 'open', label: 'Open', value: summary.open, color: '#a4262c', bg: '#fde7e9' },
            { status: 'not_a_finding', label: 'Not a Finding', value: summary.notAFinding, color: '#107c10', bg: '#dff6dd' },
            { status: 'not_applicable', label: 'Not Applicable', value: summary.notApplicable, color: '#605e5c', bg: '#f3f2f1' },
            { status: 'not_reviewed', label: 'Not Reviewed', value: summary.notReviewed, color: '#835b00', bg: '#fff4ce' },
          ].map((s) => (
            <button
              key={s.label}
              type="button"
              aria-pressed={statusFilter === s.status}
              onClick={() => setStatusFilter((current) => current === s.status ? '' : s.status)}
              style={{
                background: s.bg,
                color: s.color,
                padding: '6px 16px',
                borderRadius: 6,
                border: statusFilter === s.status ? `2px solid ${s.color}` : '1px solid transparent',
                fontWeight: 600,
                cursor: 'pointer',
                textAlign: 'left',
              }}
            >
              {s.value} {s.label}
            </button>
          ))}
          <button type="button"
            aria-pressed={showMissing}
            onClick={() => setShowMissing((value) => !value)}
            title="Rules the applicable benchmark expects that have no result for this machine. They count against the score."
            style={{ background: '#fffbe6', color: '#835b00', padding: '6px 16px', borderRadius: 6, fontWeight: 600, border: '1px dashed #c7a200', cursor: 'pointer', textAlign: 'left' }}
          >
            {summary.notEvaluated} Not Evaluated (no result)
          </button>
        </Stack>

        {/* Score basis, so the percentage can be audited */}
        <Stack tokens={{ childrenGap: 6 }} styles={{ root: { maxWidth: 420 } }}>
          <Text style={{ fontWeight: 600 }}>
            Score: {formatScore(summary.complianceScore)}% = {summary.notAFinding} Not a Finding ÷ {summary.scoredRules} scored rules
          </Text>
          <Text style={{ color: '#605e5c', fontSize: 12 }}>
            Scored rules = Open + Not a Finding + Not Reviewed + Not Evaluated. Not Applicable is excluded. The percentage is truncated, so 100% means every scored rule passes.
          </Text>
          <Text style={{ color: '#605e5c', fontSize: 12 }}>
            Automated evidence expires after {summary.evidenceMaxAgeDays} days. Stale or undated automated passes and N/A results count as Not Reviewed. Human decisions do not automatically expire.
            {summary.asOf && ` Score as of ${new Date(summary.asOf).toLocaleString()}.`}
          </Text>
          {summary.staleEvidence > 0 && (
            <MessageBar messageBarType={MessageBarType.warning}>
              {summary.staleEvidence} automated result(s) require reassessment, including {summary.undatedEvidence} with no trustworthy observation date. Last verdicts are preserved.
              <DefaultButton text="Show stale / undated evidence" onClick={() => setStatusFilter('stale')} />
            </MessageBar>
          )}
          {summary.scoreBasis === 'benchmark' ? (
            <Text style={{ color: '#605e5c', fontSize: 12 }}>
              Benchmark has {summary.expectedRules} rules; {summary.expectedRules! - summary.notEvaluated} have a result.
            </Text>
          ) : (
            <MessageBar messageBarType={MessageBarType.warning} isMultiline>
              No active imported OS benchmark could be resolved for this host. Required-rule coverage is unknown; this percentage is not proof of STIG compliance.
            </MessageBar>
          )}
          <Text style={{ color: '#605e5c', fontSize: 12 }}>
            Evidence: {summary.evidence.inGuestScan} in-guest scan · {summary.evidence.manual} manual · {summary.evidence.azureControlPlane} Azure Policy/Defender only · {summary.evidence.other} other
          </Text>
          {summary.outOfScope > 0 && (
            <Text style={{ color: '#605e5c', fontSize: 12 }}>
              {summary.outOfScope} stored result(s) belong to rules outside the applicable benchmark version and are not scored.
            </Text>
          )}
          {(machine.benchmarks ?? []).map((benchmark) => (
            <Text key={benchmark.id} style={{ fontSize: 12 }}>
              Required baseline: {benchmark.title} {benchmark.version}
            </Text>
          ))}
        </Stack>
      </Stack>

      {showMissing && (
        <div style={{ background: '#fff', border: '1px solid #edebe9', borderRadius: 8, padding: 20 }}>
          <Text variant="large" style={{ fontWeight: 600 }}>Required rules without current-release results ({missingControls.length})</Text>
          <Text block style={{ margin: '8px 0', color: '#605e5c' }}>
            No pass or failure has been established. Scanner limitations and outdated-release evidence do not remove these rules from the score.
          </Text>
          <DetailsList items={missingControls.slice(0, visibleFindingCount)} selectionMode={SelectionMode.none}
            columns={[
              { key: 'vulnId', name: 'Vuln ID', fieldName: 'vulnId', minWidth: 80 },
              { key: 'stigId', name: 'Rule', fieldName: 'stigId', minWidth: 110 },
              { key: 'title', name: 'Title', fieldName: 'title', minWidth: 260, isResizable: true },
              { key: 'severity', name: 'Severity', fieldName: 'severity', minWidth: 80 },
              { key: 'check', name: 'Check procedure', minWidth: 220, isResizable: true,
                onRender: (control) => <details><summary>View check</summary><Text block>{control.checkContent || 'No check procedure imported'}</Text></details> },
            ]} />
          {missingControls.length > visibleFindingCount && (
            <DefaultButton text={`Show more (${missingControls.length - visibleFindingCount} remaining)`}
              onClick={() => setVisibleFindingCount((count) => count + FINDINGS_PAGE_SIZE)} />
          )}
        </div>
      )}

      <details open={showProducts} onToggle={(event) => setShowProducts(event.currentTarget.open)}>
        <summary>Installed products and coverage gaps</summary>
        {showProducts && <ProductCoverage machineId={machine.id} canReview={has('stig:import')} />}
      </details>

      {/* Findings table */}
      <div style={{ background: '#fff', border: '1px solid #edebe9', borderRadius: 8 }}>
        <div style={{ padding: '16px 20px 0', display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 16 }}>
          <Text variant="large" style={{ fontWeight: 600 }}>Control Findings ({machine.findings.length})</Text>
          <Text style={{ color: '#605e5c', fontSize: 12 }}>
            Showing {visibleFindings.length} of {sortedFindings.length}
          </Text>
        </div>
        <Stack horizontal wrap tokens={{ childrenGap: 12 }} styles={{ root: { padding: '12px 20px 8px' } }}>
          <SearchBox
            placeholder="Filter by control, rule, or title"
            value={findingSearch}
            onChange={(_event, value) => setFindingSearch(value || '')}
            onClear={() => setFindingSearch('')}
            styles={{ root: { width: 320, maxWidth: '100%' } }}
          />
          <Dropdown
            ariaLabel="Filter by status"
            selectedKey={statusFilter}
            options={FILTER_STATUS_OPTIONS}
            onChange={(_event, option) => setStatusFilter(String(option?.key ?? ''))}
            styles={{ root: { width: 180 } }}
          />
          <Dropdown
            ariaLabel="Filter by severity"
            selectedKey={severityFilter}
            options={SEVERITY_OPTIONS}
            onChange={(_event, option) => setSeverityFilter(String(option?.key ?? ''))}
            styles={{ root: { width: 160 } }}
          />
          {(findingSearch || statusFilter || severityFilter) && (
            <DefaultButton
              text="Clear filters"
              iconProps={{ iconName: 'ClearFilter' }}
              onClick={() => {
                setFindingSearch('');
                setStatusFilter('');
                setSeverityFilter('');
              }}
            />
          )}
        </Stack>
        <DetailsList
          items={visibleFindings}
          columns={columns}
          layoutMode={DetailsListLayoutMode.justified}
          selectionMode={SelectionMode.none}
          onShouldVirtualize={() => false}
        />
        {sortedFindings.length === 0 && (
          <div style={{ padding: '24px 20px', color: '#605e5c', textAlign: 'center' }}>
            No findings match the current filters.
          </div>
        )}
        {remainingFindings > 0 && (
          <div style={{ padding: '12px 20px 16px', borderTop: '1px solid #edebe9', textAlign: 'center' }}>
            <DefaultButton
              text={`Show more (${remainingFindings} remaining)`}
              iconProps={{ iconName: 'ChevronDown' }}
              onClick={() => setVisibleFindingCount((count) => count + FINDINGS_PAGE_SIZE)}
            />
          </div>
        )}
      </div>

      {!!machine.historicalFindings?.length && <details>
        <summary>Historical / out-of-scope rule history ({machine.historicalFindings.length})</summary>
        <Stack tokens={{ childrenGap: 8 }} style={{ padding: 12 }}>
          {machine.historicalFindings.slice(0, visibleHistoricalCount).map((finding) => <DefaultButton
            key={finding.id} text={`History: ${finding.controlId}`}
            onClick={() => setHistoryFinding(finding)}
          />)}
          {machine.historicalFindings.length > visibleHistoricalCount && <DefaultButton
            text="Show more historical rules"
            onClick={() => setVisibleHistoricalCount((count) => count + FINDINGS_PAGE_SIZE)}
          />}
        </Stack>
      </details>}
      {historyFinding && <FindingHistoryPanel key={`${machine.id}:${historyFinding.id}`}
        machineId={machine.id} findingId={historyFinding.id} onDismiss={() => setHistoryFinding(null)}
      />}

      {/* Edit finding panel */}
      <Panel
        isOpen={!!selectedFinding}
        onDismiss={() => setSelectedFinding(null)}
        type={PanelType.medium}
        headerText="Edit Finding"
        isFooterAtBottom
        onRenderFooterContent={() => (
          <Stack horizontal tokens={{ childrenGap: 8 }}>
            <PrimaryButton text={saving ? 'Saving…' : 'Save'} disabled={saving} onClick={saveFinding} />
            {selectedFinding?.manualAnswerScope === 'machine' &&
              <DefaultButton text="Use inherited answer" disabled={saving} onClick={resumeInheritance} />}
            <DefaultButton text="Cancel" onClick={() => setSelectedFinding(null)} />
          </Stack>
        )}
      >
        {selectedFinding && (
          <Stack tokens={{ childrenGap: 16 }} style={{ padding: '16px 0' }}>
            <Label>Control: {selectedFinding.control?.id} — {selectedFinding.control?.stigId}</Label>
            <Text style={{ color: '#605e5c' }}>{selectedFinding.control?.title}</Text>
            <Dropdown
              label="Status"
              selectedKey={editStatus}
              options={STATUS_OPTIONS}
              onChange={(_e, o) => setEditStatus(o?.key as string)}
            />
            <TextField
              label="Finding Details"
              multiline rows={4}
              value={editDetails}
              onChange={(_e, v) => setEditDetails(v || '')}
            />
            <TextField
              label="Comments"
              multiline rows={3}
              value={editComments}
              onChange={(_e, v) => setEditComments(v || '')}
            />

            {/* Apply scope: answer once for a whole pool or platform */}
            <div style={{ background: '#faf9f8', border: '1px solid #edebe9', borderRadius: 6, padding: 12 }}>
              <ChoiceGroup
                label="Apply this answer to"
                selectedKey={applyScope}
                options={[
                  { key: 'machine', text: 'This machine only' },
                  {
                    key: 'pool',
                    text: 'All machines in a scope and its descendants',
                    disabled: !machine?.pools?.length || !canInherit,
                  } as IChoiceGroupOption,
                  {
                    key: 'platform',
                    text: `All machines on platform${machine?.platform ? ` (${machine.platform.label})` : ''}`,
                    disabled: !canInherit,
                  },
                ]}
                onChange={(_e, o) => setApplyScope((o?.key as 'machine' | 'pool' | 'platform') || 'machine')}
              />
              {applyScope === 'pool' && (
                <Dropdown
                  label="Pool"
                  styles={{ root: { marginTop: 8 } }}
                  selectedKey={applyPoolId}
                  options={(machine?.pools || []).map((p) => ({ key: p.id, text: p.role ? `${p.name} (${p.role})` : p.name }))}
                  onChange={(_e, o) => setApplyPoolId(o?.key as string)}
                />
              )}
              {!machine?.pools?.length && (
                <Text style={{ display: 'block', marginTop: 6, color: '#605e5c', fontSize: 12 }}>
                  This machine is not in any pool. Create one under Asset Pools to answer once for a group of servers.
                </Text>
              )}
              <Text style={{ display: 'block', marginTop: 6, color: '#605e5c', fontSize: 12 }}>
                Scope/platform answers are authored once and inherited by current and future members.
                Child-scope and machine-specific answers take precedence, including an existing exception on this machine.
              </Text>
            </div>
            {selectedFinding.control?.checkContent && (
              <div style={{ background: '#f3f2f1', borderRadius: 6, padding: 12 }}>
                <Label>Check Content</Label>
                <Text style={{ fontSize: 12 }}>{selectedFinding.control.checkContent}</Text>
              </div>
            )}
            {selectedFinding.control?.fixText && (
              <div style={{ background: '#dff6dd', borderRadius: 6, padding: 12 }}>
                <Label>Fix Text</Label>
                <Text style={{ fontSize: 12 }}>{selectedFinding.control.fixText}</Text>
              </div>
            )}
          </Stack>
        )}
      </Panel>
    </Stack>
  );
}
