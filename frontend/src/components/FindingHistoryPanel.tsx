import { useEffect, useState } from 'react';
import { DefaultButton, MessageBar, MessageBarType, Panel, PanelType, Spinner, Stack, Text } from '@fluentui/react';
import { api, apiErrorMessage } from '../hooks/useApi';
import type { FindingHistoryEvent, FindingHistoryPage } from '../types';

const LABELS: Record<FindingHistoryEvent['kind'], string> = {
  history_started: 'History capture started',
  finding_removed: 'Stored finding removed',
  human_review: 'Human assessment / inheritance change',
  initial_observation: 'Initial stored observation',
  source_changed: 'Evidence source changed',
  automated_verdict_changed: 'Different automated verdict observed',
  observation: 'Evidence observation / annotation update',
};
const verdict = (status: string | undefined) => status?.replace(/_/g, ' ') ?? 'No stored result';

export default function FindingHistoryPanel({ machineId, findingId, onDismiss }: {
  machineId: string; findingId: string; onDismiss: () => void;
}) {
  const [events, setEvents] = useState<FindingHistoryEvent[]>([]);
  const [page, setPage] = useState<FindingHistoryPage | null>(null);
  const [query, setQuery] = useState<{ beforeId?: string; asOf?: string }>({});
  const [retry, setRetry] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    void api.get<FindingHistoryPage>(
      `/api/machines/${encodeURIComponent(machineId)}/findings/${encodeURIComponent(findingId)}/history`,
      { params: query, signal: controller.signal },
    ).then(({ data }) => {
      if (controller.signal.aborted) return;
      setEvents((previous) => query.beforeId ? [...previous, ...data.data] : data.data);
      setPage(data);
    }).catch((failure: unknown) => {
      if (!controller.signal.aborted) setError(apiErrorMessage(failure));
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [machineId, findingId, query, retry]);

  return (
    <Panel isOpen onDismiss={onDismiss} type={PanelType.large} headerText="Rule evidence history" closeButtonAriaLabel="Close rule history">
      <Stack tokens={{ childrenGap: 16 }} style={{ padding: '16px 0' }}>
        <Text>
          All recorded sources for this exact-release rule are shown. A different automated verdict is
          not proof of when a host changed; cloud-plane evidence is not an in-guest check.
          Human assessment changes and evidence expiry are separate from scanner observations.
        </Text>
        {page?.coverage && <Text>
          Capture started: {new Date(page.coverage.startedAt).toLocaleString()}.
          {page.coverage.startsWithBaseline && ' Earlier observations were not reconstructed; the initial snapshot is a baseline, not a new scan.'}
        </Text>}
        {page && <Text>Expiry evaluated as of {new Date(page.asOf).toLocaleString()}. Stored verdicts are never rewritten.</Text>}
        {error && <MessageBar messageBarType={MessageBarType.error}>
          Could not load finding history: {error}
          <DefaultButton text="Retry history" onClick={() => setRetry((value) => value + 1)} disabled={loading} />
        </MessageBar>}
        <ol style={{ listStyle: 'none', margin: 0, padding: 0 }}>
          {events.map((event) => (
            <li key={event.id} style={{ borderBottom: '1px solid #edebe9', padding: '16px 0' }}>
              {event.expiry && <MessageBar messageBarType={MessageBarType.warning}>
                Automated evidence expired: {new Date(event.expiry.at).toLocaleString()}.
                {' '}{verdict(event.expiry.fromStatus)} to {verdict(event.expiry.toStatus)}.
                This is evidence ageing, not an observed host change or necessarily a score change.
              </MessageBar>}
              <Text block variant="mediumPlus" style={{ fontWeight: 600 }}>{LABELS[event.kind]}</Text>
              <Text block>Recorded: {new Date(event.recordedAt).toLocaleString()}</Text>
              <Text block>
                {event.control?.vulnId} {event.control?.title}
                {' '}{event.control?.benchmarkId} {event.control?.version}
              </Text>
              <Text block>Recorded verdict: {verdict(event.before?.status)} to {verdict(event.after?.status)}</Text>
              <Text block>
                Freshness-adjusted verdict when recorded: {verdict(event.before?.effectiveStatus)} to {verdict(event.after?.effectiveStatus)}
              </Text>
              <Text block>Source: {event.before?.sourceType ?? '(none)'} to {event.after?.sourceType ?? '(none)'}</Text>
              <Text block>Observation / decision time: {event.after?.reviewedAt ?? event.before?.reviewedAt ?? 'Unknown'}</Text>
              <details style={{ marginTop: 8 }}>
                <summary>Evidence, comments and mapping provenance</summary>
                <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', fontSize: 12 }}>
                  {JSON.stringify({ before: event.before, after: event.after }, null, 2)}
                </pre>
              </details>
            </li>
          ))}
        </ol>
        {loading && <Spinner label="Loading rule history" />}
        {!loading && !error && !events.length && <Text>No journal entries at this reference time.</Text>}
        {page?.nextCursor && !error && <DefaultButton
          text="Load older history"
          disabled={loading}
          onClick={() => setQuery({ beforeId: page.nextCursor ?? undefined, asOf: page.asOf })}
        />}
      </Stack>
    </Panel>
  );
}
