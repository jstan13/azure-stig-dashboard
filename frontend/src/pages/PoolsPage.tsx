/**
 * Asset Pools page.
 *
 * Pools are role-based groups of machines (Domain Controllers, Web Servers,
 * Build Servers…) that let a manual STIG answer be authored once and inherited
 * by every member. This page manages pools and their membership; pool answers
 * may form a hierarchy. Answers can be authored at any scope after preview.
 */
import { useEffect, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import {
  Stack, Text, Spinner, SpinnerSize, MessageBar, MessageBarType,
  DetailsList, DetailsListLayoutMode, SelectionMode, IColumn,
  PrimaryButton, DefaultButton, Panel, PanelType, Dropdown,
  IDropdownOption, Label,
} from '@fluentui/react';
import { api, apiErrorMessage } from '../hooks/useApi';
import { usePermissions } from '../auth/AuthzProvider';
import ComplianceBadge from '../components/ComplianceBadge';
import ScopeAssessment from '../components/ScopeAssessment';
import AssessmentScopeEditor from '../components/AssessmentScopeEditor';
import type { Machine, PaginatedResponse } from '../types';

interface PoolRollup {
  total: number; open: number;
  catIOpen: number; catIIOpen: number; catIIIOpen: number;
  notAFinding: number; notApplicable: number; notReviewed: number;
}

interface Pool {
  id: string;
  name: string;
  parentId?: string | null;
  path?: string;
  description?: string | null;
  role?: string | null;
  selectionMode: 'explicit' | 'tag';
  status: string;
  memberCount: number;
  explicitMemberCount: number;
  answerCount: number;
  avgScore: number;
  rollup: PoolRollup;
}

interface PoolMember {
  id: string;
  name: string;
  osType: string;
  osVersion?: string;
  resourceGroupName: string;
  isArcConnected: boolean;
  complianceScore: number;
  membership: 'explicit' | 'tag' | 'descendant';
}

function CatPills({ rollup }: { rollup: PoolRollup }) {
  const Pill = (label: string, count: number, color: string) =>
    count > 0 ? (
      <span key={label} title={`${label}: ${count} open`} style={{
        background: color, color: '#fff', borderRadius: 10,
        padding: '1px 8px', fontSize: 11, fontWeight: 600, marginRight: 4, whiteSpace: 'nowrap',
      }}>{label} {count}</span>
    ) : null;
  return (
    <span>
      {Pill('CAT I', rollup.catIOpen, '#a4262c')}
      {Pill('CAT II', rollup.catIIOpen, '#ca5010')}
      {Pill('CAT III', rollup.catIIIOpen, '#605e5c')}
      {rollup.catIOpen + rollup.catIIOpen + rollup.catIIIOpen === 0 && (
        <span style={{ color: '#107c10', fontSize: 12 }}>No open findings</span>
      )}
    </span>
  );
}

interface PoolDetail extends Pool {
  members: PoolMember[];
  tagRule?: Record<string, string> | null;
}

interface PlatformRow {
  key: string;
  label: string;
  machineCount: number;
  answerCount: number;
}

async function loadAllMachines(signal?: AbortSignal): Promise<Machine[]> {
  const machines: Machine[] = [];
  let total = 0;
  for (let page = 1; page === 1 || machines.length < total; page++) {
    const response = await api.get<PaginatedResponse<Machine>>('/api/machines', {
      params: { page, pageSize: 200 }, signal,
    });
    total = response.data.total;
    if (!response.data.data.length && machines.length < total) {
      throw new Error('Machine inventory changed while loading. Refresh and retry.');
    }
    machines.push(...response.data.data);
  }
  return machines;
}

export default function PoolsPage() {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const selectedPoolId = searchParams.get('poolId');
  const { has } = usePermissions();
  const canManage = has('collection:manage');
  const [pools, setPools] = useState<Pool[]>([]);
  const [platforms, setPlatforms] = useState<PlatformRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Create-pool panel
  const [creating, setCreating] = useState(false);
  const [editingScope, setEditingScope] = useState(false);

  // Detail panel
  const [detail, setDetail] = useState<PoolDetail | null>(null);
  const [allMachines, setAllMachines] = useState<Machine[]>([]);
  const [addMachineId, setAddMachineId] = useState('');

  async function load(refreshOnly = false) {
    if (!refreshOnly) setLoading(true);
    setError(null);
    try {
      const [poolsRes, platformsRes] = await Promise.all([
        api.get<{ data: Pool[] }>('/api/pools'),
        api.get<{ data: PlatformRow[] }>('/api/pools/platforms'),
      ]);
      setPools(poolsRes.data.data);
      setPlatforms(platformsRes.data.data);
    } catch (e: unknown) {
      setError(apiErrorMessage(e));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => { load(); }, []);

  useEffect(() => {
    if (!selectedPoolId) return;
    const controller = new AbortController();
    void Promise.all([
      api.get<PoolDetail>(`/api/pools/${encodeURIComponent(selectedPoolId)}`, { signal: controller.signal }),
      loadAllMachines(controller.signal),
    ])
      .then(([response, machines]) => {
        if (controller.signal.aborted) return;
        setDetail(response.data);
        setAllMachines(machines);
        setAddMachineId('');
      })
      .catch((err: unknown) => {
        if (!controller.signal.aborted) setError(err instanceof Error ? err.message : 'Unable to open selected pool');
      });
    return () => controller.abort();
  }, [selectedPoolId]);

  async function openDetail(poolId: string) {
    try {
      const [d, machinesRes] = await Promise.all([
        api.get<PoolDetail>(`/api/pools/${poolId}`),
        loadAllMachines(),
      ]);
      setAllMachines(machinesRes);
      setDetail(d.data);
      setAddMachineId('');
      setEditingScope(false);
    } catch (e: unknown) {
      alert(`Failed to load scope: ${apiErrorMessage(e)}`);
    }
  }

  async function addMember() {
    if (!detail || !addMachineId) return;
    try {
      await api.post(`/api/pools/${detail.id}/members`, { machineIds: [addMachineId] });
      await openDetail(detail.id);
      await load();
    } catch (e: unknown) {
      alert(`Add failed: ${apiErrorMessage(e)}`);
    }
  }

  async function removeMember(machineId: string) {
    if (!detail) return;
    try {
      await api.delete(`/api/pools/${detail.id}/members/${machineId}`);
      await openDetail(detail.id);
      await load();
    } catch (e: unknown) {
      alert(`Remove failed: ${apiErrorMessage(e)}`);
    }
  }

  async function archivePool(poolId: string) {
    if (!confirm('Archive this scope? Its shared answers stop applying. Descendants must be moved or archived first; machine exceptions are preserved.')) return;
    try {
      await api.delete(`/api/pools/${poolId}`);
      setDetail(null);
      await load();
    } catch (e: unknown) {
      alert(`Archive failed: ${apiErrorMessage(e)}`);
    }
  }

  const poolColumns: IColumn[] = [
    {
      key: 'name', name: 'Assessment hierarchy', minWidth: 280, isResizable: true,
      onRender: (p: Pool) => (
        <a href="#" style={{ color: '#0078d4' }} onClick={(e) => { e.preventDefault(); openDetail(p.id); }}>{p.path || p.name}</a>
      ),
    },
    { key: 'role', name: 'Role', minWidth: 140, onRender: (p: Pool) => p.role || '—' },
    { key: 'members', name: 'Machines', minWidth: 80, onRender: (p: Pool) => p.memberCount },
    {
      key: 'score', name: 'Avg Score', minWidth: 90,
      onRender: (p: Pool) => (p.memberCount ? <ComplianceBadge score={p.avgScore} size="small" /> : <span style={{ color: '#8a8886' }}>—</span>),
    },
    { key: 'findings', name: 'Open Findings', minWidth: 180, onRender: (p: Pool) => (p.memberCount ? <CatPills rollup={p.rollup} /> : <span style={{ color: '#8a8886' }}>—</span>) },
    { key: 'answers', name: 'Shared Answers', minWidth: 110, onRender: (p: Pool) => p.answerCount },
  ];

  const machineOptions: IDropdownOption[] = allMachines
    .filter((m) => !detail?.members.some((mem) => mem.id === m.id))
    .map((m) => ({ key: m.id, text: `${m.name} — ${m.resourceGroupName}` }));

  const memberColumns: IColumn[] = [
    {
      key: 'name', name: 'Machine', minWidth: 180, isResizable: true,
      onRender: (m: PoolMember) => (
        <a href="#" style={{ color: '#0078d4' }} onClick={(e) => { e.preventDefault(); navigate(`/machines/${m.id}`); }}>{m.name}</a>
      ),
    },
    {
      key: 'score', name: 'Score', minWidth: 80,
      onRender: (m: PoolMember) => <ComplianceBadge score={m.complianceScore ?? 0} size="small" />,
    },
    { key: 'os', name: 'OS', minWidth: 140, onRender: (m: PoolMember) => `${m.osType} — ${m.osVersion || ''}` },
    { key: 'rg', name: 'Resource Group', fieldName: 'resourceGroupName', minWidth: 140 },
    { key: 'arc', name: 'Platform', minWidth: 80, onRender: (m: PoolMember) => (m.isArcConnected ? 'Arc' : 'Azure') },
    { key: 'src', name: 'Via', minWidth: 70, onRender: (m: PoolMember) => m.membership },
    {
      key: 'remove', name: '', minWidth: 80,
      onRender: (m: PoolMember) => (
        canManage && m.membership === 'explicit'
          ? <DefaultButton text="Remove" styles={{ root: { height: 24, fontSize: 11 } }} onClick={() => removeMember(m.id)} />
          : null
      ),
    },
  ];

  if (loading) return <Spinner size={SpinnerSize.large} label="Loading pools…" style={{ marginTop: 80 }} />;

  return (
    <Stack tokens={{ childrenGap: 20 }}>
      <Stack horizontal horizontalAlign="space-between" verticalAlign="center">
        <Text variant="xxLarge" style={{ fontWeight: 700 }}>Assessment Hierarchy / Asset Pools</Text>
        {canManage && <PrimaryButton iconProps={{ iconName: 'Add' }} text="New Scope" onClick={() => setCreating(true)} />}
      </Stack>

      <Text style={{ color: '#605e5c' }}>
        Build scopes such as Cloud &gt; Azure &gt; Active Directory Domain &gt; Server 2022 &gt; Member Servers.
        Open a scope to assess a rule once for its descendants. Child and machine exceptions take precedence.
      </Text>

      {error && <MessageBar messageBarType={MessageBarType.error} onDismiss={() => setError(null)}>{error}</MessageBar>}

      <div style={{ background: '#fff', border: '1px solid #edebe9', borderRadius: 8 }}>
        <div style={{ padding: '16px 20px 0' }}>
          <Text variant="large" style={{ fontWeight: 600 }}>Pools ({pools.length})</Text>
        </div>
        {pools.length === 0
          ? <div style={{ padding: 20, color: '#605e5c' }}>No pools yet.{canManage ? ' Create one to get started.' : ''}</div>
          : <DetailsList items={[...pools].sort((a, b) => (a.path || a.name).localeCompare(b.path || b.name))}
              columns={poolColumns} layoutMode={DetailsListLayoutMode.justified} selectionMode={SelectionMode.none} />}
      </div>

      {/* Platforms summary */}
      <div style={{ background: '#fff', border: '1px solid #edebe9', borderRadius: 8, padding: '16px 20px' }}>
        <Text variant="large" style={{ fontWeight: 600 }}>Platforms</Text>
        <Text style={{ display: 'block', color: '#605e5c', margin: '4px 0 12px' }}>
          Platform-wide answers apply to every machine on a platform. Author them from a finding editor using
          “Apply to all machines on platform”.
        </Text>
        <Stack horizontal wrap tokens={{ childrenGap: 12 }}>
          {platforms.map((p) => (
            <div key={p.key} style={{ border: '1px solid #edebe9', borderRadius: 6, padding: '10px 16px', minWidth: 160 }}>
              <Text style={{ fontWeight: 600 }}>{p.label}</Text>
              <Text style={{ display: 'block', color: '#605e5c', fontSize: 12 }}>{p.machineCount} machines · {p.answerCount} shared answers</Text>
            </div>
          ))}
          {platforms.length === 0 && <Text style={{ color: '#605e5c' }}>No machines discovered yet.</Text>}
        </Stack>
      </div>

      {/* Create panel */}
      <Panel
        isOpen={creating}
        onDismiss={() => setCreating(false)}
        type={PanelType.medium}
        headerText="New Assessment Scope"
      >
        {creating && <AssessmentScopeEditor pools={pools} onCancel={() => setCreating(false)}
          onSaved={async () => { setCreating(false); await load(); }} />}
      </Panel>

      {/* Detail panel */}
      <Panel
        isOpen={!!detail}
        onDismiss={() => setDetail(null)}
        type={PanelType.large}
        headerText={detail?.name || 'Pool'}
      >
        {detail && (
          <Stack tokens={{ childrenGap: 16 }} style={{ padding: '16px 0' }}>
            <Stack horizontal horizontalAlign="space-between" verticalAlign="center">
              <Stack tokens={{ childrenGap: 2 }}>
                {detail.role && <Text style={{ color: '#605e5c' }}>Role: {detail.role}</Text>}
                <Text style={{ color: '#605e5c' }}>{detail.memberCount} machines · {detail.answerCount} shared answers · {detail.selectionMode} membership</Text>
              </Stack>
              {canManage && <Stack horizontal tokens={{ childrenGap: 8 }}>
                <DefaultButton text="Edit scope" onClick={() => setEditingScope(true)} />
                <DefaultButton text="Archive Scope" iconProps={{ iconName: 'Archive' }} onClick={() => archivePool(detail.id)} />
              </Stack>}
            </Stack>
            {detail.description && <Text>{detail.description}</Text>}
            <Text>{detail.path}</Text>
            {editingScope && <AssessmentScopeEditor key={detail.id} scope={detail} pools={pools}
              onCancel={() => setEditingScope(false)} onSaved={async () => { await openDetail(detail.id); await load(); }} />}

            <ScopeAssessment key={detail.id} poolId={detail.id}
              onApplied={async () => { await openDetail(detail.id); await load(true); }} />

            {detail.memberCount > 0 && (
              <Stack horizontal verticalAlign="center" tokens={{ childrenGap: 12 }} style={{
                background: '#faf9f8', border: '1px solid #edebe9', borderRadius: 6, padding: '10px 16px',
              }}>
                <Text style={{ fontWeight: 600 }}>Pool posture</Text>
                <ComplianceBadge score={detail.avgScore} size="medium" />
                <CatPills rollup={detail.rollup} />
              </Stack>
            )}

            {canManage && (
              <Stack horizontal tokens={{ childrenGap: 8 }} verticalAlign="end">
                <Dropdown
                  label="Add a machine"
                  styles={{ root: { minWidth: 320 } }}
                  selectedKey={addMachineId}
                  options={machineOptions}
                  onChange={(_e, o) => setAddMachineId(o?.key as string)}
                  placeholder="Select a machine"
                />
                <PrimaryButton text="Add" disabled={!addMachineId} onClick={addMember} />
              </Stack>
            )}

            <div>
              <Label>Members ({detail.members.length})</Label>
              <DetailsList items={detail.members} columns={memberColumns} layoutMode={DetailsListLayoutMode.justified} selectionMode={SelectionMode.none} />
            </div>
          </Stack>
        )}
      </Panel>
    </Stack>
  );
}
