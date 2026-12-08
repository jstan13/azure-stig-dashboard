import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import {
  Stack, Text, MessageBar, MessageBarType, Spinner, Dropdown,
  DefaultButton, DetailsList, SelectionMode, IColumn,
} from '@fluentui/react';
import { api } from '../hooks/useApi';

interface UpdateHealth {
  checkCron: string;
  importCron: string;
  autoImport: boolean;
  reassessmentEnabled: boolean;
  mock: boolean;
  releases: Record<string, number>;
  assessments: Record<string, number>;
  lastCheck: {
    timestamp: string;
    result: string | null;
    details: { error?: string; errors?: string[]; completedAt?: string; applied?: number };
  } | null;
}

interface AssessmentJob {
  id: string;
  machineId: string;
  machineName: string;
  title: string;
  version: string;
  status: string;
  attempts: number;
  nextAttemptAt: string;
  errorMessage: string | null;
}

export default function StigUpdateHealth({ details = false }: { details?: boolean }) {
  const [params, setParams] = useSearchParams();
  const status = params.get('jobStatus') || '';
  const page = Math.max(1, Number.parseInt(params.get('jobPage') || '1', 10) || 1);
  const [health, setHealth] = useState<UpdateHealth | null>(null);
  const [jobs, setJobs] = useState<AssessmentJob[]>([]);
  const [total, setTotal] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const refreshing = useRef<{ signal: AbortSignal } | null>(null);

  const refresh = useCallback(async (signal: AbortSignal) => {
    if (refreshing.current && !refreshing.current.signal.aborted) return;
    const request = { signal };
    refreshing.current = request;
    try {
      const [healthResponse, jobsResponse] = await Promise.all([
        api.get<UpdateHealth>('/api/stigs/update-health', { signal }),
        details ? api.get<{ data: AssessmentJob[]; total: number }>('/api/stigs/assessment-jobs', {
          signal, params: { page, pageSize: 25, status: status || undefined },
        }) : Promise.resolve(null),
      ]);
      if (signal.aborted) return;
      setHealth(healthResponse.data);
      if (jobsResponse) {
        setJobs(jobsResponse.data.data);
        setTotal(jobsResponse.data.total);
      }
      setError(null);
    } catch (err) {
      if (!signal.aborted) setError(err instanceof Error ? err.message : 'Unable to read update and reassessment status');
    } finally {
      if (refreshing.current === request) refreshing.current = null;
    }
  }, [details, page, status]);

  useEffect(() => {
    const controller = new AbortController();
    void refresh(controller.signal);
    const timer = window.setInterval(() => void refresh(controller.signal), 30_000);
    return () => {
      controller.abort();
      window.clearInterval(timer);
    };
  }, [refresh]);

  const changeFilter = (newStatus: string, newPage = 1) => {
    const next = new URLSearchParams(params);
    if (newStatus) next.set('jobStatus', newStatus);
    else next.delete('jobStatus');
    next.set('jobPage', String(newPage));
    setParams(next);
  };
  const columns: IColumn[] = [
    { key: 'machine', name: 'Machine', minWidth: 130, onRender: (job: AssessmentJob) =>
      <Link to={`/machines/${job.machineId}?findingStatus=not_evaluated`}>{job.machineName}</Link> },
    { key: 'release', name: 'Required release', minWidth: 180, onRender: (job: AssessmentJob) => `${job.title} ${job.version}` },
    { key: 'status', name: 'Status', fieldName: 'status', minWidth: 75 },
    { key: 'reason', name: 'Reason / last error', fieldName: 'errorMessage', minWidth: 240, isMultiline: true },
    { key: 'retry', name: 'Next attempt', minWidth: 150, onRender: (job: AssessmentJob) =>
      job.status === 'running' ? 'Running (recoverable after timeout)' : new Date(job.nextAttemptAt).toLocaleString() },
  ];
  const checkErrors = health?.lastCheck?.details.error
    ? [health.lastCheck.details.error]
    : health?.lastCheck?.details.errors || [];

  return (
    <Stack tokens={{ childrenGap: 10 }} style={{ padding: 16, border: '1px solid #edebe9', borderRadius: 8 }}>
      <Text variant="large" style={{ fontWeight: 600 }}>
        <Link to="/stigs">STIG content updates and reassessments</Link>
      </Text>
      {error && <MessageBar messageBarType={MessageBarType.error}>
        Update status unavailable or outdated: {error}
      </MessageBar>}
      {!health && !error && <Spinner label="Loading update status" />}
      {health && <>
        {health.mock && <MessageBar>Mock mode: no release discovery or remote assessments run.</MessageBar>}
        <Text>
          Automatic content activation: <strong>{health.autoImport ? 'enabled' : 'disabled (manual approval)'}</strong>.
          {' '}Catalog check: {health.checkCron}; activation schedule: {health.importCron} (server time).
          {' '}Last check: {health.lastCheck
            ? `${new Date(health.lastCheck.timestamp).toLocaleString()} (${health.lastCheck.result || 'unknown'})`
            : 'not yet recorded'}.
        </Text>
        {!health.reassessmentEnabled && <MessageBar messageBarType={MessageBarType.warning}>
          Automatic baseline reassessment is disabled. Content activation does not mean machines have been scanned.
        </MessageBar>}
        {checkErrors.length > 0 && <MessageBar messageBarType={MessageBarType.error}>
          Last catalog/update cycle reported {checkErrors.length} error(s).
          {details ? checkErrors.map((message, index) => <div key={index}>{message}</div>)
            : <Link to="/stigs"> View affected releases and errors.</Link>}
        </MessageBar>}
        <Stack horizontal wrap tokens={{ childrenGap: 20 }}>
          <Link to="/stigs">Awaiting activation: {(health.releases.ready || 0) + (health.releases.approved || 0)}</Link>
          <Link to="/stigs">Release failures: {health.releases.failed || 0}</Link>
          <Link to="/stigs?jobStatus=pending">Queued assessments: {health.assessments.pending || 0}</Link>
          <Link to="/stigs?jobStatus=running">Running: {health.assessments.running || 0}</Link>
          <Link to="/stigs?jobStatus=blocked">Blocked: {health.assessments.blocked || 0}</Link>
          <Link to="/stigs?jobStatus=failed">Assessment failures: {health.assessments.failed || 0}</Link>
        </Stack>
      </>}
      {details && <>
        <Text variant="mediumPlus" style={{ fontWeight: 600 }}>Outstanding current-release assessments</Text>
        <Text>Scanner incompatibility and offline hosts remain blocked, not compliant. Retries use existing Azure/Arc Run Command; no monitoring agent or security remediation is deployed.</Text>
        <Dropdown label="Assessment status" selectedKey={status} options={[
          { key: '', text: 'All outstanding' }, { key: 'pending', text: 'Queued' },
          { key: 'running', text: 'Running' }, { key: 'blocked', text: 'Blocked' },
          { key: 'failed', text: 'Failed' },
        ]} onChange={(_event, option) => changeFilter(String(option?.key || ''))} />
        <DetailsList items={jobs} columns={columns} selectionMode={SelectionMode.none} />
        <Stack horizontal verticalAlign="center" tokens={{ childrenGap: 12 }}>
          <Text>{total} matching job(s); page {page} of {Math.max(1, Math.ceil(total / 25))}</Text>
          <DefaultButton text="Previous" disabled={page <= 1} onClick={() => changeFilter(status, page - 1)} />
          <DefaultButton text="Next" disabled={page * 25 >= total} onClick={() => changeFilter(status, page + 1)} />
        </Stack>
      </>}
    </Stack>
  );
}
