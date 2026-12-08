import { useState } from 'react';
import { DefaultButton, Dropdown, PrimaryButton, Stack, Text, TextField, MessageBar, MessageBarType } from '@fluentui/react';
import { api, apiErrorMessage } from '../hooks/useApi';

export interface EditableScope {
  id: string; name: string; parentId?: string | null; path?: string;
  role?: string | null; description?: string | null; selectionMode?: 'tag' | 'explicit';
  tagRule?: Record<string, string> | null;
}

export default function AssessmentScopeEditor({ scope, pools, onSaved, onCancel }: {
  scope?: EditableScope; pools: EditableScope[]; onSaved: () => Promise<void>; onCancel: () => void;
}) {
  const [name, setName] = useState(scope?.name ?? '');
  const [parentId, setParentId] = useState(scope?.parentId ?? '');
  const [role, setRole] = useState(scope?.role ?? '');
  const [description, setDescription] = useState(scope?.description ?? '');
  const [mode, setMode] = useState(scope?.selectionMode ?? 'explicit');
  const [tags, setTags] = useState(JSON.stringify(scope?.tagRule ?? {}, null, 2));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function save() {
    setBusy(true); setError('');
    try {
      const tagRule: unknown = mode === 'tag' ? JSON.parse(tags) : null;
      const input = { name, parentId: parentId || null, role, description, selectionMode: mode, tagRule };
      if (scope) await api.patch(`/api/pools/${scope.id}`, input);
      else await api.post('/api/pools', input);
      await onSaved();
    } catch (err) { setError(apiErrorMessage(err)); }
    finally { setBusy(false); }
  }

  return (
    <Stack tokens={{ childrenGap: 12 }} style={{ padding: '16px 0' }}>
      {error && <MessageBar messageBarType={MessageBarType.error}>{error}</MessageBar>}
      <TextField label="Scope name" required value={name} disabled={busy}
        placeholder="e.g. corp.example.mil or Server 2022 Member Servers" onChange={(_e, v) => setName(v ?? '')} />
      <Dropdown label="Parent scope" selectedKey={parentId} disabled={busy}
        options={[{ key: '', text: '(Root)' }, ...pools.filter((p) => p.id !== scope?.id).map((p) => ({ key: p.id, text: p.path ?? p.name }))]}
        onChange={(_e, option) => setParentId(String(option?.key ?? ''))} />
      <TextField label="Scope type / role" value={role} disabled={busy} placeholder="Cloud, Active Directory Domain, OU, OS, Server Role..."
        onChange={(_e, v) => setRole(v ?? '')} />
      <TextField label="Description" multiline value={description} disabled={busy} onChange={(_e, v) => setDescription(v ?? '')} />
      <Dropdown label="Membership" selectedKey={mode} disabled={busy}
        options={[{ key: 'explicit', text: 'Explicit machines and descendant scopes' }, { key: 'tag', text: 'Tag-matched machines plus explicit members and descendants' }]}
        onChange={(_e, option) => setMode(option?.key === 'tag' ? 'tag' : 'explicit')} />
      {mode === 'tag' && <TextField label="Exact tag match (JSON object)" multiline rows={4} value={tags} disabled={busy}
        placeholder={'{"adDomain":"corp.example.mil"}'} onChange={(_e, v) => setTags(v ?? '')} />}
      <Text>
        A machine in any child scope also belongs to every ancestor. Tag rules match exact inventory tags;
        domain/GPO membership is not discovered or verified automatically. New matching machines inherit on scan.
        Explicit members remain included even when tag membership is enabled.
      </Text>
      <Stack horizontal tokens={{ childrenGap: 8 }}>
        <PrimaryButton text={busy ? 'Saving...' : 'Save scope'} disabled={busy || !name.trim()} onClick={save} />
        <DefaultButton text="Cancel" disabled={busy} onClick={onCancel} />
      </Stack>
    </Stack>
  );
}
