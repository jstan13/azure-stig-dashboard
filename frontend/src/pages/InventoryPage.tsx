import { useEffect, useState } from 'react';
import {
  Stack, Text, SearchBox, Spinner, SpinnerSize, MessageBar, MessageBarType,
  DetailsList, DetailsListLayoutMode, SelectionMode, IColumn, Toggle, DefaultButton,
} from '@fluentui/react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { api } from '../hooks/useApi';
import ComplianceBadge from '../components/ComplianceBadge';
import type { Machine, PaginatedResponse } from '../types';

const PAGE_SIZE = 50;

export default function InventoryPage() {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const query = searchParams.toString();
  const page = Math.max(1, Number(searchParams.get('page')) || 1);
  const [machines, setMachines] = useState<Machine[]>([]);
  const [total, setTotal] = useState(0);
  const [q, setQ] = useState(searchParams.get('q') || '');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  function updateFilter(key: string, value: string) {
    const next = new URLSearchParams(searchParams);
    if (value) next.set(key, value); else next.delete(key);
    next.delete('page');
    setSearchParams(next);
  }

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    setQ(new URLSearchParams(query).get('q') || '');
    const params = new URLSearchParams(query);
    params.set('pageSize', String(PAGE_SIZE));
    void api.get<PaginatedResponse<Machine>>(`/api/machines?${params}`, { signal: controller.signal })
      .then((res) => {
        if (controller.signal.aborted) return;
        setMachines(res.data.data);
        setTotal(res.data.total);
      })
      .catch((e: unknown) => {
        if (!controller.signal.aborted) setError(e instanceof Error ? e.message : 'Unable to load inventory');
      })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [query]);

  function machineLink(machine: Machine) {
    const filters = new URLSearchParams();
    for (const key of ['findingStatus', 'severity']) {
      const value = searchParams.get(key);
      if (value) filters.set(key, value);
    }
    return `/machines/${machine.id}${filters.size ? `?${filters}` : ''}`;
  }

  const columns: IColumn[] = [
    {
      key: 'name', name: 'Machine Name', fieldName: 'name', minWidth: 180, isResizable: true,
      onRender: (item: Machine) => (
        <a href={machineLink(item)} style={{ color: '#0078d4' }}
          onClick={(e) => { e.preventDefault(); void navigate(machineLink(item)); }}>
          {item.name}
        </a>
      ),
    },
    { key: 'rg', name: 'Resource Group', fieldName: 'resourceGroupName', minWidth: 120, isResizable: true },
    { key: 'location', name: 'Location', fieldName: 'location', minWidth: 80 },
    { key: 'os', name: 'OS', minWidth: 160, isResizable: true, onRender: (item: Machine) => `${item.osType} - ${item.osVersion || ''}` },
    { key: 'status', name: 'Status', fieldName: 'status', minWidth: 70 },
    { key: 'score', name: 'Compliance', minWidth: 100, onRender: (item: Machine) => <ComplianceBadge score={item.complianceScore} /> },
    { key: 'coverage', name: 'Missing results', minWidth: 110, onRender: (item: Machine) =>
      item.complianceSummary?.basis === 'findings' ? 'Unknown coverage' : item.complianceSummary?.notEvaluated ?? '-' },
    { key: 'stale', name: 'Stale / undated evidence', minWidth: 150, onRender: (item: Machine) =>
      (item.complianceSummary?.staleEvidence ?? 0) > 0
        ? <a href={`/machines/${item.id}?findingStatus=stale`}>{item.complianceSummary!.staleEvidence}</a>
        : item.complianceSummary?.staleEvidence ?? '-' },
    { key: 'scan', name: 'Last collection / scan attempt', minWidth: 180, onRender: (item: Machine) => item.lastScanDate ? new Date(item.lastScanDate).toLocaleString() : 'Never' },
  ];

  const activeFilters = ['findingStatus', 'severity', 'attention', 'tenantId', 'subscriptionId', 'resourceGroup']
    .flatMap((key) => searchParams.get(key) ? [`${key}: ${searchParams.get(key)}`] : []);
  return (
    <Stack tokens={{ childrenGap: 20 }}>
      <Text variant="xxLarge" style={{ fontWeight: 700 }}>Machine Inventory</Text>
      {activeFilters.length > 0 && (
        <MessageBar messageBarType={MessageBarType.info}>
          Filtered drilldown - {activeFilters.join('; ')}. Select a machine for matching rules.
          <DefaultButton text="Clear filters" onClick={() => setSearchParams({})} />
        </MessageBar>
      )}
      <Stack horizontal tokens={{ childrenGap: 16 }} verticalAlign="end" wrap>
        <SearchBox placeholder="Search name or resource group..." value={q}
          onChange={(_e, value) => setQ(value || '')}
          onSearch={(value) => updateFilter('q', value)}
          onClear={() => updateFilter('q', '')} styles={{ root: { width: 320 } }} />
        <Toggle label="Below 80%" checked={searchParams.get('belowScore') === '80'}
          onChange={(_e, value) => updateFilter('belowScore', value ? '80' : '')} inlineLabel />
        <Text style={{ color: '#605e5c' }}>{total} matching machines</Text>
      </Stack>
      {error && <MessageBar messageBarType={MessageBarType.error}>{error}</MessageBar>}
      {loading ? <Spinner size={SpinnerSize.large} label="Loading..." /> : !error && (
        <>
          <div style={{ background: '#fff', border: '1px solid #edebe9', borderRadius: 8 }}>
            <DetailsList items={machines} columns={columns}
              layoutMode={DetailsListLayoutMode.justified} selectionMode={SelectionMode.none} />
            {machines.length === 0 && <div style={{ padding: 32, textAlign: 'center' }}>No machines found.</div>}
          </div>
          <Stack horizontal tokens={{ childrenGap: 12 }} verticalAlign="center">
            <DefaultButton text="Previous" disabled={page <= 1}
              onClick={() => { const next = new URLSearchParams(searchParams); next.set('page', String(page - 1)); setSearchParams(next); }} />
            <Text>Page {page} of {Math.max(1, Math.ceil(total / PAGE_SIZE))}</Text>
            <DefaultButton text="Next" disabled={page * PAGE_SIZE >= total}
              onClick={() => { const next = new URLSearchParams(searchParams); next.set('page', String(page + 1)); setSearchParams(next); }} />
          </Stack>
        </>
      )}
    </Stack>
  );
}
