import { useEffect, useMemo, useRef, useState } from 'react';
import axios from 'axios';
import {
  Checkbox, DefaultButton, Dropdown, MessageBar, MessageBarType, Pivot, PivotItem,
  PrimaryButton, Spinner, Stack, TextField,
} from '@fluentui/react';
import { api, apiErrorMessage } from '../hooks/useApi';
import { usePermissions } from '../auth/AuthzProvider';
import { RUNTIME_CONFIG } from '../runtime-config';

type Status = 'open' | 'not_a_finding' | 'not_applicable' | 'not_reviewed';
interface State { status: Status; comments: string | null; findingDetails: string | null }
interface Benchmark { key: string; id: string; title: string; version: string; releaseInfo: string; rules: number }
interface Checklist {
  id: string; collectionId: string | null; hostName: string; sourceFilename: string; sourceId: string;
  importedAt: string; importedBy: string; revision: number; ruleCount: number; reviewedCount: number;
  technologyArea: string; benchmarks: Benchmark[];
  machineId: string | null; archivedAt: string | null; legalHold: boolean; holdReason: string | null; lastActivityAt: string;
}
interface Rule { key: string; vulnId: string; ruleId: string; ruleVersion: string; title: string; instances: number }
interface Target extends State {
  id: string; checklistId: string; checklist: Checklist; benchmarkId: string; version: string; releaseInfo: string;
  assessedBy: string | null; assessedAt: string | null; lastBatchId: string | null; checkContent: string; fixText: string;
}
interface PreviewTarget {
  ruleId: string; checklistId: string; hostName: string; filename: string; revision: number;
  before: State; after: State; changed: boolean;
}
interface Preview { previewHash: string; requestId: string; targets: PreviewTarget[]; selected: number; changes: number; reviewed: number }
interface Batch {
  id: string; actor: string; createdAt: string; rationale: string; undoneAt: string | null; canUndo: boolean;
  changes: { ruleId: string; checklistId: string; before: State; after: State }[];
  purgedChecklistIds: string[];
}
interface InventoryMachine { id: string; name: string; resourceId: string; osType: string; osVersion: string | null }
interface Filters { machineId: string; poolId: string; os: string; application: string; linkState: string; lifecycle: string }
interface Retention { enabled: boolean; inactiveDays: number; graceDays: number; archiveCandidates: number; purgeCandidates: number; held: number }
interface Config {
  enabled: boolean; available: boolean; canImport: boolean; canImportGlobally: boolean;
  collections: { id: string; name: string }[];
  limits: { files: number; fileBytes: number; totalBytes: number; targets: number };
  canManageLifecycle: boolean; pools: { id: string; name: string }[]; retention: Omit<Retention, 'archiveCandidates' | 'purgeCandidates' | 'held'>;
}
interface SourceFile { filename: string; content: string }
interface ImportPreview {
  previewHash: string; valid: boolean;
  files: { index: number; filename: string; outcome: 'valid' | 'duplicate' | 'invalid'; hostName: string | null; rules: number; message: string | null }[];
}
const statuses: { key: Status; text: string }[] = [
  { key: 'not_a_finding', text: 'Not a Finding' }, { key: 'open', text: 'Open' },
  { key: 'not_applicable', text: 'Not Applicable' }, { key: 'not_reviewed', text: 'Not Reviewed' },
];
const statusName = (value: Status) => statuses.find((option) => option.key === value)!.text;
const cell = { border: '1px solid #e6e6e6', padding: 8, textAlign: 'left' as const, verticalAlign: 'top' as const };
const table = { borderCollapse: 'collapse' as const, width: '100%', fontSize: 13 };
const evidenceStyle = { whiteSpace: 'pre-wrap' as const, overflowWrap: 'anywhere' as const, maxWidth: 320 };

export default function ChecklistWorkspacePage() {
  const { me } = usePermissions();
  const [config, setConfig] = useState<Config | null>(null);
  const [tab, setTab] = useState('library');
  const [reload, setReload] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [docs, setDocs] = useState<Checklist[]>([]);
  const [librarySearch, setLibrarySearch] = useState('');
  const [libraryOffset, setLibraryOffset] = useState(0);
  const [libraryTotal, setLibraryTotal] = useState(0);
  const [exportDocs, setExportDocs] = useState<Checklist[]>([]);
  const exportIds = exportDocs.map((doc) => doc.id);
  const [files, setFiles] = useState<File[]>([]);
  const fileInput = useRef<HTMLInputElement>(null);
  const [sources, setSources] = useState<SourceFile[]>([]);
  const [importScope, setImportScope] = useState('');
  const [importPreview, setImportPreview] = useState<ImportPreview | null>(null);
  const [importConfirmed, setImportConfirmed] = useState(false);
  const [groups, setGroups] = useState<Benchmark[]>([]);
  const [benchmarkKey, setBenchmarkKey] = useState('');
  const [rules, setRules] = useState<Rule[]>([]);
  const [ruleSearch, setRuleSearch] = useState('');
  const [ruleOffset, setRuleOffset] = useState(0);
  const [moreRules, setMoreRules] = useState(false);
  const [ruleKey, setRuleKey] = useState('');
  const [targets, setTargets] = useState<Target[]>([]);
  const [targetTotal, setTargetTotal] = useState(0);
  const [targetSearch, setTargetSearch] = useState('');
  const [targetOffset, setTargetOffset] = useState(0);
  const [selectedTargets, setSelectedTargets] = useState<Target[]>([]);
  const selected = selectedTargets.map((target) => target.id);
  const [status, setStatus] = useState<Status>('not_a_finding');
  const [replaceComments, setReplaceComments] = useState(false);
  const [comments, setComments] = useState('');
  const [replaceDetails, setReplaceDetails] = useState(false);
  const [details, setDetails] = useState('');
  const [rationale, setRationale] = useState('');
  const [preview, setPreview] = useState<Preview | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [overwriteReviewed, setOverwriteReviewed] = useState(false);
  const [batches, setBatches] = useState<Batch[]>([]);
  const [batchOffset, setBatchOffset] = useState(0);
  const [moreBatches, setMoreBatches] = useState(false);
  const [filters, setFilters] = useState<Filters>({ machineId: '', poolId: '', os: '', application: '', linkState: 'all', lifecycle: 'active' });
  const [inventorySearch, setInventorySearch] = useState('');
  const [inventory, setInventory] = useState<InventoryMachine[]>([]);
  const [inventoryMore, setInventoryMore] = useState(false);
  const [linkDoc, setLinkDoc] = useState<Checklist | null>(null);
  const [linkSearch, setLinkSearch] = useState('');
  const [candidates, setCandidates] = useState<InventoryMachine[]>([]);
  const [candidatesMore, setCandidatesMore] = useState(false);
  const [linkMachine, setLinkMachine] = useState('');
  const [linkConfirmed, setLinkConfirmed] = useState(false);
  const [retention, setRetention] = useState<Retention | null>(null);
  const filterParams = useMemo(() => ({
    ...filters, machineId: filters.machineId || undefined, poolId: filters.poolId || undefined, os: filters.os || undefined,
  }), [filters]);

  const allowed = (permission: 'findings:write' | 'export:generate', doc: Checklist) =>
    !!me && (me.permissions.includes(permission) || (!!doc.collectionId && me.collections.some((collection) =>
      collection.id === doc.collectionId && collection.permissions.includes(permission))));
  function invalidate() { setPreview(null); setConfirmed(false); setOverwriteReviewed(false); }
  function clearSelection() { setSelectedTargets([]); invalidate(); }
  function invalidateImport() { setImportPreview(null); setImportConfirmed(false); setSources([]); }
  function changeFilter(field: keyof Filters, value: string) {
    setFilters((current) => ({ ...current, [field]: value }));
    setDocs([]); setLibraryOffset(0); setBenchmarkKey(''); setRuleKey(''); setGroups([]); setRules([]); setTargets([]);
    setRuleOffset(0); setTargetOffset(0); clearSelection(); setExportDocs([]); setLinkDoc(null);
  }

  useEffect(() => {
    if (!RUNTIME_CONFIG.CKLB_WORKSPACE_ENABLED) return;
    const controller = new AbortController();
    void api.get<Config>('/api/checklists/config', { signal: controller.signal })
      .then((response) => setConfig(response.data))
      .catch((err: unknown) => { if (!controller.signal.aborted) setError(apiErrorMessage(err)); });
    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (!config?.available || tab !== 'library') return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void api.get<{ data: Checklist[]; total: number }>('/api/checklists', {
        params: { ...filterParams, search: librarySearch, offset: libraryOffset }, signal: controller.signal,
      }).then((response) => { setDocs(response.data.data); setLibraryTotal(response.data.total); })
        .catch((err: unknown) => { if (!controller.signal.aborted) { setDocs([]); setError(`Library: ${apiErrorMessage(err)}`); } });
    }, 200);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [config?.available, tab, librarySearch, libraryOffset, reload, filterParams]);

  useEffect(() => {
    if (!config?.available || tab !== 'assessment') return;
    const controller = new AbortController();
    void api.get<{ data: Benchmark[] }>('/api/checklists/groups', { params: filterParams, signal: controller.signal })
      .then((response) => setGroups(response.data.data))
      .catch((err: unknown) => { if (!controller.signal.aborted) { setGroups([]); setError(`Benchmarks: ${apiErrorMessage(err)}`); } });
    return () => controller.abort();
  }, [config?.available, tab, reload, filterParams]);

  useEffect(() => {
    if (!config?.available || tab !== 'assessment' || !benchmarkKey) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void api.get<{ data: Rule[]; hasMore: boolean }>('/api/checklists/rules', {
        params: { ...filterParams, benchmarkKey, search: ruleSearch, offset: ruleOffset }, signal: controller.signal,
      }).then((response) => { setRules(response.data.data); setMoreRules(response.data.hasMore); })
        .catch((err: unknown) => { if (!controller.signal.aborted) { setRules([]); setError(`Rules: ${apiErrorMessage(err)}`); } });
    }, 200);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [config?.available, tab, benchmarkKey, ruleSearch, ruleOffset, reload, filterParams]);

  useEffect(() => {
    if (!config?.available || tab !== 'assessment' || !ruleKey) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void api.get<{ data: Target[]; total: number }>('/api/checklists/targets', {
        params: { ...filterParams, ruleKey, search: targetSearch, offset: targetOffset }, signal: controller.signal,
      }).then((response) => { setTargets(response.data.data); setTargetTotal(response.data.total); })
        .catch((err: unknown) => { if (!controller.signal.aborted) { setTargets([]); setError(`Comparison: ${apiErrorMessage(err)}`); } });
    }, 200);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [config?.available, tab, ruleKey, targetSearch, targetOffset, reload, filterParams]);

  useEffect(() => {
    if (!config?.available) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void api.get<{ data: InventoryMachine[]; hasMore: boolean }>('/api/checklists/inventory', {
        params: { search: inventorySearch }, signal: controller.signal,
      }).then((response) => { setInventory(response.data.data); setInventoryMore(response.data.hasMore); })
        .catch((err: unknown) => { if (!controller.signal.aborted) { setInventory([]); setError(`Inventory: ${apiErrorMessage(err)}`); } });
    }, 200);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [config?.available, inventorySearch, reload]);

  useEffect(() => {
    if (!linkDoc) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void api.get<{ data: InventoryMachine[]; hasMore: boolean }>('/api/checklists/inventory', {
        params: { checklistId: linkDoc.id, search: linkSearch }, signal: controller.signal,
      }).then((response) => { setCandidates(response.data.data); setCandidatesMore(response.data.hasMore); })
        .catch((err: unknown) => { if (!controller.signal.aborted) { setCandidates([]); setError(`Inventory suggestions: ${apiErrorMessage(err)}`); } });
    }, 200);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [linkDoc, linkSearch]);

  useEffect(() => {
    if (!config?.available || !config.canManageLifecycle) return;
    const controller = new AbortController();
    void api.get<Retention>('/api/checklists/retention', { signal: controller.signal })
      .then((response) => setRetention(response.data))
      .catch((err: unknown) => { if (!controller.signal.aborted) setError(`Retention preview: ${apiErrorMessage(err)}`); });
    return () => controller.abort();
  }, [config?.available, config?.canManageLifecycle, reload]);

  useEffect(() => {
    if (!config?.available || tab !== 'history') return;
    const controller = new AbortController();
    void api.get<{ data: Batch[]; hasMore: boolean }>('/api/checklists/batches', {
      params: { offset: batchOffset, limit: 25 }, signal: controller.signal,
    }).then((response) => { setBatches(response.data.data); setMoreBatches(response.data.hasMore); })
      .catch((err: unknown) => { if (!controller.signal.aborted) { setBatches([]); setError(`History: ${apiErrorMessage(err)}`); } });
    return () => controller.abort();
  }, [config?.available, tab, batchOffset, reload]);

  async function perform(label: string, work: () => Promise<void>) {
    setBusy(true); setError(''); setMessage('');
    try { await work(); }
    catch (err) { setError(`${label}: ${apiErrorMessage(err)}`); }
    finally { setBusy(false); }
  }

  async function makeImportPreview() {
    if (!config || !importScope) return;
    invalidateImport();
    await perform('Import preview', async () => {
      if (!files.length || files.length > config.limits.files) throw new Error(`Choose 1-${config.limits.files} CKLB files`);
      if (files.reduce((sum, file) => sum + file.size, 0) > config.limits.totalBytes) throw new Error('Selected files exceed the 100 MiB total limit');
      const upload: SourceFile[] = [];
      for (const file of files) {
        if (file.size > config.limits.fileBytes) throw new Error(`${file.name} exceeds the 10 MiB file limit`);
        let content: string;
        try { content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await file.arrayBuffer()); }
        catch (err) {
          if (err instanceof Error) err.message = `${file.name}: cannot read lossless UTF-8 (${err.message})`;
          throw err;
        }
        upload.push({ filename: file.name, content });
      }
      const response = await api.post<ImportPreview>('/api/checklists/import-preview', {
        collectionId: importScope === 'global' ? null : importScope, files: upload,
      });
      setSources(upload); setImportPreview(response.data); setImportConfirmed(false);
    });
  }

  async function commitImport() {
    if (!importPreview || !importConfirmed) return;
    await perform('Import', async () => {
      const response = await api.post<{ files: { outcome: string }[] }>('/api/checklists/imports', {
        collectionId: importScope === 'global' ? null : importScope, files: sources,
        previewHash: importPreview.previewHash, confirmed: true,
      });
      setMessage(`Imported ${response.data.files.filter((file) => file.outcome === 'imported').length} checklist(s); ${response.data.files.filter((file) => file.outcome === 'duplicate').length} duplicate(s) reused. Originals are retained separately from scanner findings.`);
      invalidateImport(); setFiles([]); if (fileInput.current) fileInput.current.value = '';
      setExportDocs([]); setLibraryOffset(0); setReload((value) => value + 1);
    });
  }

  const input = {
    ruleIds: selected, status, rationale,
    comments: replaceComments ? { mode: 'replace', value: comments } : { mode: 'keep' },
    findingDetails: replaceDetails ? { mode: 'replace', value: details } : { mode: 'keep' },
  };
  async function makePreview() {
    invalidate();
    await perform('Assessment preview', async () => {
      const response = await api.post<Omit<Preview, 'requestId'>>('/api/checklists/assessment-preview', input);
      setPreview({ ...response.data, requestId: crypto.randomUUID() }); setConfirmed(false); setOverwriteReviewed(false);
    });
  }
  async function apply() {
    if (!preview || !confirmed) return;
    await perform('Apply assessment', async () => {
      try {
        const response = await api.post<{ applied: number; idempotent: boolean }>('/api/checklists/assessments', {
          ...input, previewHash: preview.previewHash, requestId: preview.requestId, confirmed: true, overwriteReviewed,
        });
        setMessage(`${response.data.idempotent ? 'Previously processed request' : 'Assessment saved'}: ${response.data.applied} checklist-rule instance(s). No other or future checklist inherits this batch.`);
        clearSelection(); setTargets([]); setReload((value) => value + 1);
      } catch (err) {
        if (axios.isAxiosError(err) && err.response?.status === 409) invalidate();
        throw err;
      }
    });
  }
  async function download(ids: string[], archive: boolean) {
    await perform('Export', async () => {
      let response;
      try {
        response = archive
          ? await api.post<Blob>('/api/checklists/exports', { checklistIds: ids }, { responseType: 'blob' })
          : await api.get<Blob>(`/api/checklists/${ids[0]}/download`, { responseType: 'blob' });
      } catch (err) {
        if (axios.isAxiosError<Blob>(err) && err.response?.data instanceof Blob && err.response.data.type.includes('application/json')) {
          const body: unknown = JSON.parse(await err.response.data.text());
          if (body && typeof body === 'object' && 'message' in body && typeof body.message === 'string') err.message = body.message;
        }
        throw err;
      }
      const disposition: unknown = response.headers['content-disposition'];
      if (typeof disposition !== 'string') throw new Error('The export response has no download filename');
      const filename = /filename="([^"]+)"/.exec(disposition)?.[1];
      if (!filename) throw new Error('The export response has an invalid download filename');
      const url = URL.createObjectURL(response.data);
      const link = document.createElement('a');
      link.href = url; link.download = filename;
      document.body.appendChild(link); link.click(); link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setMessage(`Generated ${ids.length} separate CKLB(s)${archive ? ' in a ZIP with a provenance manifest' : ''}. Review in STIG Viewer 3 before submission.`);
    });
  }
  async function undo(batch: Batch) {
    if (!window.confirm(`Undo batch ${batch.id}? All affected fields must still match this batch. Later assessments will cause an explicit conflict.`)) return;
    await perform('Undo', async () => {
      await api.post(`/api/checklists/batches/${batch.id}/undo`, { confirmed: true });
      setMessage(`Batch ${batch.id} undone. Source documents and history remain retained.`);
      clearSelection(); setReload((value) => value + 1);
    });
  }
  async function saveLink() {
    if (!linkDoc || !linkConfirmed || !linkMachine) return;
    await perform('Inventory link', async () => {
      await api.patch(`/api/checklists/${linkDoc.id}/inventory-link`, {
        machineId: linkMachine === 'unlinked' ? null : linkMachine, revision: linkDoc.revision, confirmed: true,
      });
      setLinkDoc(null); clearSelection(); setExportDocs([]); setReload((value) => value + 1);
      setMessage('Confirmed inventory link saved. No inventory records, scan findings, or inherited answers were changed.');
    });
  }
  async function lifecycle(doc: Checklist, action: 'archive' | 'restore' | 'hold') {
    const description = action === 'archive' ? 'Archive this checklist? When retention is enabled, its source and rules become eligible for deletion after 30 days.'
      : action === 'restore' ? 'Restore this checklist and restart its 365-day inactivity window?'
      : doc.legalHold ? 'Release this legal hold? An expired archive may be purged on the next enabled retention pass.' : 'Place this checklist on legal hold to prevent automated archiving and deletion?';
    const reason = window.prompt(`${description}\nEnter a reason to confirm (Cancel makes no change):`);
    if (reason === null) return;
    if (!reason.trim()) { setError('A reason is required for lifecycle changes'); return; }
    await perform('Checklist lifecycle', async () => {
      await api.post(`/api/checklists/${doc.id}/lifecycle`, {
        action, reason, revision: doc.revision, confirmed: true, ...(action === 'hold' ? { enabled: !doc.legalHold } : {}),
      });
      clearSelection(); setExportDocs([]); setLinkDoc(null); setReload((value) => value + 1);
      setMessage('Checklist lifecycle updated; immutable originals and audit history were not rewritten.');
    });
  }

  if (!RUNTIME_CONFIG.CKLB_WORKSPACE_ENABLED) return <MessageBar>The experimental CKLB workspace is disabled. Enable CKLB_WORKSPACE_ENABLED on the backend and frontend (VITE_CKLB_WORKSPACE_ENABLED for local builds).</MessageBar>;
  return <Stack tokens={{ childrenGap: 16 }} styles={{ root: { padding: 24 } }}>
    <h1>Cross-checklist Assessment</h1>
    <MessageBar messageBarType={MessageBarType.warning}>
      Experimental: public CKLB 1.0 / legacy unversioned format references and synthetic fixtures only. Actual SCC / STIG Viewer 3 acceptance is not yet verified.
      Imports retain original documents; scans and hierarchy answers do not modify them. Use only approved data within your authorized storage boundary.
    </MessageBar>
    {error && <MessageBar messageBarType={MessageBarType.error}>{error}</MessageBar>}
    {message && <MessageBar messageBarType={MessageBarType.success}>{message}</MessageBar>}
    {!config && !error && <Spinner label="Loading checklist workspace configuration" />}
    {config && !config.available && <MessageBar messageBarType={MessageBarType.error}>{!config.enabled ? 'The backend feature flag is disabled.' : 'This workspace needs a real PostgreSQL-backed application. Demo mode cannot persist assessment files.'}</MessageBar>}
    {busy && <Spinner label="Processing explicit checklist selection" />}
    {config?.available && tab !== 'history' && <fieldset disabled={busy}>
      <legend>Checklist scope filters</legend>
      <p>Inventory filters use confirmed Azure/Arc links only. Application/technology searches checklist-declared metadata, not installed software. Changing these scope filters clears selections.</p>
      <Stack horizontal wrap tokens={{ childrenGap: 12 }}>
        <TextField label="Find inventory machine" value={inventorySearch} onChange={(_, value) => {
          setInventorySearch(value ?? ''); setInventory([]); setInventoryMore(false);
          if (filters.machineId) changeFilter('machineId', '');
        }} />
        <Dropdown label="Linked inventory machine" selectedKey={filters.machineId} styles={{ root: { minWidth: 240 } }}
          options={[{ key: '', text: 'Any machine' }, ...inventory.map((machine) => ({ key: machine.id, text: `${machine.name} (${machine.osType}) / ${machine.id}` }))]}
          onChange={(_, option) => changeFilter('machineId', String(option!.key))} />
        <Dropdown label="Inventory pool (including descendants)" selectedKey={filters.poolId} styles={{ root: { minWidth: 240 } }}
          options={[{ key: '', text: 'Any pool' }, ...config.pools.map((pool) => ({ key: pool.id, text: pool.name }))]}
          onChange={(_, option) => changeFilter('poolId', String(option!.key))} />
        <Dropdown label="Linked inventory OS" selectedKey={filters.os}
          options={[{ key: '', text: 'Any OS' }, { key: 'windows', text: 'Windows' }, { key: 'linux', text: 'Linux' }]}
          onChange={(_, option) => changeFilter('os', String(option!.key))} />
        <TextField label="Declared application / technology" value={filters.application} onChange={(_, value) => changeFilter('application', value ?? '')} />
        <Dropdown label="Inventory link state" selectedKey={filters.linkState}
          options={[{ key: 'all', text: 'Linked and unlinked' }, { key: 'linked', text: 'Linked only' }, { key: 'unlinked', text: 'Unlinked only' }]}
          onChange={(_, option) => changeFilter('linkState', String(option!.key))} />
        <Dropdown label="Checklist lifecycle" selectedKey={filters.lifecycle}
          options={[{ key: 'active', text: 'Active' }, { key: 'archived', text: 'Archived' }, { key: 'all', text: 'Active and archived' }]}
          onChange={(_, option) => changeFilter('lifecycle', String(option!.key))} />
      </Stack>
      {inventoryMore && <p>Showing the first 100 authorized inventory matches; refine the machine search.</p>}
    </fieldset>}
    {config?.available && <Pivot selectedKey={tab} onLinkClick={(item) => {
      if (item && !busy) { setTab(item.props.itemKey!); clearSelection(); setExportDocs([]); }
    }}>
      <PivotItem headerText="Import and library" itemKey="library">
        <Stack tokens={{ childrenGap: 12 }}>
          {config.canImport && <fieldset disabled={busy}>
            <legend>Import original CKLB documents</legend>
            <p>Up to 100 files, 10 MiB each, 100 MiB total. Changed source files become separate documents, not replacements. All uploads start unlinked; inventory links never change the chosen authorization boundary.</p>
            <Dropdown label="Import authorization boundary" placeholder="Choose a collection or deliberate global-only storage" disabled={busy}
              selectedKey={importScope || undefined} options={[
                ...(config.canImportGlobally ? [{ key: 'global', text: 'Global-only authorization (no collection boundary)' }] : []),
                ...config.collections.map((collection) => ({ key: collection.id, text: collection.name })),
              ]} onChange={(_, option) => { setImportScope(String(option!.key)); invalidateImport(); }} />
            <label htmlFor="cklb-files">CKLB files</label>
            <input ref={fileInput} id="cklb-files" type="file" accept=".cklb" multiple onChange={(event) => {
              setFiles(Array.from(event.target.files ?? [])); invalidateImport();
            }} />
            <p>{files.length} file(s) selected</p>
            <PrimaryButton text="Preview import" disabled={!files.length || !importScope || busy} onClick={() => void makeImportPreview()} />
            {importPreview && <>
              <table style={table}><caption>Per-file import diagnostics</caption>
                <thead><tr>{['Filename', 'Host', 'Rules', 'Outcome', 'Diagnostic'].map((value) => <th key={value} style={cell}>{value}</th>)}</tr></thead>
                <tbody>{importPreview.files.map((file) => <tr key={file.index}>
                  <td style={cell}>{file.filename}</td><td style={cell}>{file.hostName ?? 'Invalid source'}</td><td style={cell}>{file.rules}</td>
                  <td style={cell}>{file.outcome}</td><td style={cell}>{file.message ?? 'Validated for experimental import'}</td>
                </tr>)}</tbody>
              </table>
              <Checkbox label="I approve retaining these immutable originals and their assessment history in the selected boundary" checked={importConfirmed} onChange={(_, value) => setImportConfirmed(!!value)} />
              <PrimaryButton text="Confirm import" disabled={!importPreview.valid || !importConfirmed || busy} onClick={() => void commitImport()} />
            </>}
          </fieldset>}
          <h2>Individual checklist library</h2>
          <MessageBar>
            Automatic retention is {config.retention.enabled ? 'enabled' : 'disabled'}: archive after {config.retention.inactiveDays} days without assessment activity,
            then delete source documents and rules after {config.retention.graceDays} archived days. Legal holds and audit records are preserved.
            {retention && <p>Read-only preview: {retention.archiveCandidates} archive candidate(s), {retention.purgeCandidates} purge candidate(s), {retention.held} on legal hold. The enabled worker checks hourly.</p>}
          </MessageBar>
          {linkDoc && <fieldset disabled={busy}>
            <legend>Confirm inventory link for {linkDoc.hostName} / {linkDoc.sourceFilename}</legend>
            <p>Checklist: {linkDoc.id}. Current inventory ID: {linkDoc.machineId ?? 'Unlinked'}. Name matches are suggestions only; confirm the full Azure resource ID.</p>
            <TextField label="Search inventory for this checklist" value={linkSearch} onChange={(_, value) => {
              setLinkSearch(value ?? ''); setLinkMachine(''); setLinkConfirmed(false); setCandidates([]); setCandidatesMore(false);
            }} />
            {candidatesMore && <p>Showing the first 100 suggestions; refine the search before choosing an exact resource.</p>}
            <Dropdown label="Inventory link candidate" placeholder="Choose a verified resource or deliberate unlink" selectedKey={linkMachine || null} options={[
              { key: 'unlinked', text: 'Unlinked (no inventory association)' },
              ...candidates.map((machine) => ({ key: machine.id, text: `${machine.name} / ${machine.resourceId}` })),
            ]} onChange={(_, option) => { setLinkMachine(String(option!.key)); setLinkConfirmed(false); }} />
            <Checkbox label="I verified this exact inventory resource (or deliberate unlink); do not change assessments or authorization boundaries"
              disabled={!linkMachine || busy} checked={linkConfirmed} onChange={(_, value) => setLinkConfirmed(!!value)} />
            <PrimaryButton text="Confirm inventory link" disabled={!linkMachine || !linkConfirmed || busy} onClick={() => void saveLink()} />
            <DefaultButton text="Cancel inventory link" disabled={busy} onClick={() => setLinkDoc(null)} />
          </fieldset>}
          <TextField label="Filter host, source filename or technology area" value={librarySearch} disabled={busy}
            onChange={(_, value) => { setLibrarySearch(value ?? ''); setLibraryOffset(0); setDocs([]); }} />
          <p>{libraryTotal} document(s). {exportIds.length} explicitly selected for ZIP export. Selections persist across pages and filters; every selected source is listed below.</p>
          <DefaultButton text="Download selected CKLBs as ZIP" disabled={!exportIds.length || busy || exportDocs.some((doc) => !allowed('export:generate', doc))} onClick={() => void download(exportIds, true)} />
          {exportDocs.length > 0 && <details open><summary>Every explicitly selected export checklist ({exportDocs.length}/100)</summary>
            <p>Export reloads the current revision of each listed document and includes its revision/hash in the manifest.</p>
            <table style={table}><caption>Explicit export selection across all pages</caption><thead><tr>{['Host / source', 'Checklist identity', 'Remove'].map((value) => <th style={cell} key={value}>{value}</th>)}</tr></thead>
              <tbody>{exportDocs.map((doc) => <tr key={doc.id}><td style={cell}>{doc.hostName}<br />{doc.sourceFilename}</td><td style={cell}>{doc.id}</td>
                <td style={cell}><DefaultButton text={`Remove export ${doc.hostName} ${doc.id}`} disabled={busy} onClick={() => setExportDocs((items) => items.filter((item) => item.id !== doc.id))} /></td></tr>)}</tbody>
            </table>
            <DefaultButton text="Clear export selection" disabled={busy} onClick={() => setExportDocs([])} />
          </details>}
          <div style={{ overflowX: 'auto' }}><table style={table}><caption>Imported source documents and current revisions</caption>
            <thead><tr>{['Select', 'Host / checklist identity', 'STIG / release', 'Reviews', 'Source / provenance', 'Inventory / lifecycle', 'Export'].map((value) => <th style={cell} key={value}>{value}</th>)}</tr></thead>
            <tbody>{docs.map((doc) => <tr key={doc.id}>
              <td style={cell}><Checkbox ariaLabel={`Export ${doc.hostName} ${doc.id}`} checked={exportIds.includes(doc.id)}
                disabled={busy || !allowed('export:generate', doc) || (exportDocs.length >= 100 && !exportIds.includes(doc.id))}
                onChange={(_, value) => setExportDocs((items) => value ? [...items.filter((item) => item.id !== doc.id), doc] : items.filter((item) => item.id !== doc.id))} /></td>
              <td style={cell}>{doc.hostName}<br /><code>{doc.id}</code><br />{doc.technologyArea}</td>
              <td style={cell}>{doc.benchmarks.map((benchmark, index) => <p key={index}>{benchmark.title} / V{benchmark.version}<br />{benchmark.releaseInfo}</p>)}</td>
              <td style={cell}>{doc.reviewedCount}/{doc.ruleCount}<br />Revision {doc.revision}</td>
              <td style={cell}>{doc.sourceFilename}<br />{doc.importedBy}<br />{doc.importedAt}<br />Boundary: {doc.collectionId ?? 'global-only'}</td>
              <td style={cell}>
                {doc.machineId ?? 'Unlinked'}<br />{doc.archivedAt ? `Archived ${doc.archivedAt}` : 'Active'}<br />
                Last activity: {doc.lastActivityAt}<br />{doc.legalHold && <>Legal hold: {doc.holdReason}<br /></>}
                {!doc.archivedAt && allowed('findings:write', doc) && <DefaultButton text="Manage inventory link" disabled={busy} onClick={() => {
                  setLinkDoc(doc); setLinkSearch(''); setCandidates([]); setCandidatesMore(false); setLinkMachine(''); setLinkConfirmed(false);
                }} />}
                {config.canManageLifecycle && <>
                  <DefaultButton text={doc.archivedAt ? 'Restore' : 'Archive'} disabled={busy || (!doc.archivedAt && doc.legalHold)}
                    onClick={() => void lifecycle(doc, doc.archivedAt ? 'restore' : 'archive')} />
                  <DefaultButton text={doc.legalHold ? 'Release legal hold' : 'Place legal hold'} disabled={busy} onClick={() => void lifecycle(doc, 'hold')} />
                </>}
              </td>
              <td style={cell}><DefaultButton text="Download CKLB" disabled={busy || !allowed('export:generate', doc)} onClick={() => void download([doc.id], false)} /></td>
            </tr>)}</tbody>
          </table></div>
          <Stack horizontal tokens={{ childrenGap: 8 }}>
            <DefaultButton text="Previous library page" disabled={!libraryOffset || busy} onClick={() => { setLibraryOffset((value) => value - 100); setDocs([]); }} />
            <DefaultButton text="Next library page" disabled={libraryOffset + 100 >= libraryTotal || busy} onClick={() => { setLibraryOffset((value) => value + 100); setDocs([]); }} />
          </Stack>
        </Stack>
      </PivotItem>
      <PivotItem headerText="Compare and assess" itemKey="assessment">
        <Stack tokens={{ childrenGap: 12 }}>
          <Dropdown label="Exact STIG benchmark and release" selectedKey={benchmarkKey || undefined} disabled={busy}
            options={groups.map((group) => ({ key: group.key, text: `${group.title} / V${group.version} / ${group.releaseInfo}` }))}
            onChange={(_, option) => { setBenchmarkKey(String(option!.key)); setRuleKey(''); setRules([]); setTargets([]); setRuleOffset(0); clearSelection(); }} />
          <TextField label="Rule search: V-number, full rule ID, STIG ID or title" value={ruleSearch} disabled={!benchmarkKey || busy}
            onChange={(_, value) => { setRuleSearch(value ?? ''); setRuleOffset(0); setRuleKey(''); setRules([]); setTargets([]); clearSelection(); }} />
          <Dropdown label="Exact checklist rule" selectedKey={ruleKey || undefined} disabled={!benchmarkKey || busy}
            options={rules.map((rule) => ({ key: rule.key, text: `${rule.vulnId} / ${rule.ruleId} / ${rule.ruleVersion} / ${rule.title} (${rule.instances} instances)` }))}
            onChange={(_, option) => { setRuleKey(String(option!.key)); setTargetOffset(0); setTargets([]); clearSelection(); }} />
          <Stack horizontal tokens={{ childrenGap: 8 }}>
            <DefaultButton text="Previous rules" disabled={!ruleOffset || busy} onClick={() => { setRuleOffset((value) => value - 100); setRuleKey(''); setRules([]); setTargets([]); clearSelection(); }} />
            <DefaultButton text="Next rules" disabled={!moreRules || busy} onClick={() => { setRuleOffset((value) => value + 100); setRuleKey(''); setRules([]); setTargets([]); clearSelection(); }} />
          </Stack>
          {ruleKey && <>
            <TextField label="Filter comparison hosts or source filenames" value={targetSearch} disabled={busy}
              onChange={(_, value) => { setTargetSearch(value ?? ''); setTargetOffset(0); setTargets([]); invalidate(); }} />
            <p>{targetTotal} actual rule instance(s); {selected.length} selected. Missing rules are not passing results and are never added. Selection starts empty and persists across pages/filters, never across different rules.</p>
            {targets[0] && <details><summary>Original check and fix text</summary><p style={evidenceStyle}>{targets[0].checkContent}</p><p style={evidenceStyle}>{targets[0].fixText}</p></details>}
            <div style={{ overflowX: 'auto' }}><table style={table}><caption>Compare individual checklist-rule assessments</caption>
              <thead><tr>{['Select', 'Host / source', 'Current status', 'Finding Details', 'Comments', 'Last assessment'].map((value) => <th style={cell} key={value}>{value}</th>)}</tr></thead>
              <tbody>{targets.map((target) => <tr key={target.id}>
                <td style={cell}><Checkbox ariaLabel={`Select ${target.checklist.hostName} from ${target.checklist.sourceFilename} ${target.checklistId}`}
                  disabled={busy || !!target.checklist.archivedAt || !allowed('findings:write', target.checklist) || (selected.length >= config.limits.targets && !selected.includes(target.id))} checked={selected.includes(target.id)}
                  onChange={(_, value) => {
                    setSelectedTargets((items) => value ? [...items.filter((item) => item.id !== target.id), target] : items.filter((item) => item.id !== target.id));
                    invalidate();
                  }} /></td>
                <td style={cell}>{target.checklist.hostName}<br />{target.checklist.sourceFilename}<br /><code>{target.checklistId}</code><br />Revision {target.checklist.revision}</td>
                <td style={cell}>{statusName(target.status)}</td><td style={{ ...cell, ...evidenceStyle }}>{target.findingDetails}</td>
                <td style={{ ...cell, ...evidenceStyle }}>{target.comments}</td>
                <td style={cell}>{target.assessedBy ?? `Imported by ${target.checklist.importedBy}`}<br />{target.assessedAt ?? target.checklist.importedAt}<br />{target.lastBatchId}</td>
              </tr>)}</tbody>
            </table></div>
            <Stack horizontal tokens={{ childrenGap: 8 }}>
              <DefaultButton text="Previous comparison page" disabled={!targetOffset || busy} onClick={() => { setTargetOffset((value) => value - 100); setTargets([]); invalidate(); }} />
              <DefaultButton text="Next comparison page" disabled={targetOffset + 100 >= targetTotal || busy} onClick={() => { setTargetOffset((value) => value + 100); setTargets([]); invalidate(); }} />
              <DefaultButton text="Clear target selection" disabled={!selected.length || busy} onClick={clearSelection} />
            </Stack>
            {selectedTargets.length > 0 && <details open><summary>Every explicitly selected assessment target ({selectedTargets.length})</summary>
              <p>These are selection snapshots. Preview rechecks every listed target's current assessment and revision, including targets on other pages.</p>
              <table style={table}><caption>Explicit assessment selection across all pages</caption><thead><tr>{['Host / source / identity', 'Selected assessment snapshot', 'Remove'].map((value) => <th style={cell} key={value}>{value}</th>)}</tr></thead>
                <tbody>{selectedTargets.map((target) => <tr key={target.id}>
                  <td style={cell}>{target.checklist.hostName}<br />{target.checklist.sourceFilename}<br />{target.checklistId}</td>
                  <td style={{ ...cell, ...evidenceStyle }}>{statusName(target.status)}<br />{target.findingDetails}<br />{target.comments}</td>
                  <td style={cell}><DefaultButton text={`Remove target ${target.checklist.hostName} ${target.checklistId}`} disabled={busy}
                    onClick={() => { setSelectedTargets((items) => items.filter((item) => item.id !== target.id)); invalidate(); }} /></td>
                </tr>)}</tbody>
              </table>
            </details>}
            <fieldset disabled={busy}>
              <legend>One assessment for the explicitly selected instances</legend>
              <Dropdown label="Assessment status" options={statuses} selectedKey={status} disabled={busy} onChange={(_, option) => {
                const value = statuses.find((candidate) => candidate.key === option?.key);
                if (value) { setStatus(value.key); invalidate(); }
              }} />
              <Checkbox label="Replace Finding Details (unchecked leaves each host unchanged)" checked={replaceDetails}
                onChange={(_, value) => { setReplaceDetails(!!value); invalidate(); }} />
              <TextField label="Replacement Finding Details (empty explicitly clears)" multiline rows={4} value={details} disabled={!replaceDetails}
                onChange={(_, value) => { setDetails(value ?? ''); invalidate(); }} />
              <Checkbox label="Replace Comments (unchecked leaves each host unchanged)" checked={replaceComments}
                onChange={(_, value) => { setReplaceComments(!!value); invalidate(); }} />
              <TextField label="Replacement Comments (empty explicitly clears)" multiline value={comments} disabled={!replaceComments}
                onChange={(_, value) => { setComments(value ?? ''); invalidate(); }} />
              <TextField label="Assessment rationale / GPO verification reference" required multiline value={rationale}
                onChange={(_, value) => { setRationale(value ?? ''); invalidate(); }} />
              <PrimaryButton text="Preview exact checklist changes" disabled={!selected.length || !rationale.trim() || busy} onClick={() => void makePreview()} />
            </fieldset>
            {preview && <>
              <p>{preview.selected} explicitly selected; {preview.changes} changed; {preview.reviewed} reviewed answer(s) would be replaced.</p>
              <table style={table}><caption>Exact per-target assessment preview</caption>
                <thead><tr>{['Host / source', 'Before', 'After'].map((value) => <th style={cell} key={value}>{value}</th>)}</tr></thead>
                <tbody>{preview.targets.map((target) => <tr key={target.ruleId}>
                  <td style={cell}>{target.hostName}<br />{target.filename}<br /><code>{target.checklistId}</code><br />Revision {target.revision}</td>
                  <td style={{ ...cell, ...evidenceStyle }}>{statusName(target.before.status)}<br />Finding Details: {target.before.findingDetails}<br />Comments: {target.before.comments}</td>
                  <td style={{ ...cell, ...evidenceStyle }}>{statusName(target.after.status)}<br />Finding Details: {target.after.findingDetails}<br />Comments: {target.after.comments}{!target.changed && <p>Unchanged</p>}</td>
                </tr>)}</tbody>
              </table>
              <Checkbox label="I confirm only these listed checklist instances and this assessment evidence" checked={confirmed} disabled={busy} onChange={(_, value) => setConfirmed(!!value)} />
              {preview.reviewed > 0 && <Checkbox label="I explicitly approve replacing the listed reviewed answers" checked={overwriteReviewed} disabled={busy} onChange={(_, value) => setOverwriteReviewed(!!value)} />}
              <PrimaryButton text="Apply to selected CKLBs only" disabled={busy || !confirmed || !preview.changes || (preview.reviewed > 0 && !overwriteReviewed)} onClick={() => void apply()} />
            </>}
          </>}
        </Stack>
      </PivotItem>
      <PivotItem headerText="Batch history and undo" itemKey="history">
        <Stack tokens={{ childrenGap: 12 }}>
          <p>History is visible only when you can read every affected checklist. Undo is all-or-nothing and refuses later edits.</p>
          {batches.map((batch) => <details key={batch.id}>
            <summary>{batch.createdAt} / {batch.actor} / {batch.changes.length} changed instance(s) / {batch.undoneAt ? 'Undone' : 'Applied'} / {batch.id}</summary>
            <p style={evidenceStyle}>{batch.rationale}</p>
            {batch.purgedChecklistIds.length > 0 && <p>Sources purged by retention (audit evidence remains; undo unavailable): {batch.purgedChecklistIds.join(', ')}</p>}
            <table style={table}><caption>Batch before and after evidence</caption><thead><tr>{['Checklist / rule instance', 'Before', 'After'].map((value) => <th style={cell} key={value}>{value}</th>)}</tr></thead>
              <tbody>{batch.changes.map((change) => <tr key={change.ruleId}>
                <td style={cell}>{change.checklistId}<br />{change.ruleId}</td>
                <td style={{ ...cell, ...evidenceStyle }}>{statusName(change.before.status)}<br />{change.before.findingDetails}<br />{change.before.comments}</td>
                <td style={{ ...cell, ...evidenceStyle }}>{statusName(change.after.status)}<br />{change.after.findingDetails}<br />{change.after.comments}</td>
              </tr>)}</tbody>
            </table>
            <DefaultButton text="Undo this batch" disabled={busy || !!batch.undoneAt || !batch.canUndo} onClick={() => void undo(batch)} />
          </details>)}
          <Stack horizontal tokens={{ childrenGap: 8 }}>
            <DefaultButton text="Previous history page" disabled={!batchOffset || busy} onClick={() => setBatchOffset((value) => value - 25)} />
            <DefaultButton text="Next history page" disabled={!moreBatches || busy} onClick={() => setBatchOffset((value) => value + 25)} />
          </Stack>
        </Stack>
      </PivotItem>
    </Pivot>}
  </Stack>;
}
