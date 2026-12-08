import { randomUUID } from 'crypto';
import type { ChecklistStatus } from '../../src/checklists/cklb';

export function syntheticCklb(options: {
  host?: string; version?: number | string; release?: string; benchmarkId?: string;
  rules?: number; multiStig?: boolean; legacy?: boolean; status?: ChecklistStatus;
} = {}) {
  const sourceId: string = randomUUID();
  const makeStig = (id: string) => {
    const stigUuid = randomUUID();
    return {
      uuid: stigUuid, stig_id: id, stig_name: `Synthetic ${id}`, display_name: `Synthetic ${id}`,
      version: options.version ?? 1, release_info: `Release: ${options.release ?? '1'} Benchmark Date: 01 Jan 2026`,
      size: options.rules ?? 2, reference_identifier: id, untouched_benchmark_data: { label: 'Preserve me', flags: [true, null, 3] },
      rules: Array.from({ length: options.rules ?? 2 }, (_, i) => ({
        uuid: randomUUID(), stig_uuid: stigUuid, group_id: `V-${i + 1}`,
        rule_id: `SV-${i + 1}r1`, rule_id_src: `SV-${i + 1}r1_rule`, rule_version: `SYNTHETIC-${i + 1}`,
        rule_title: `Synthetic requirement ${i + 1}`, severity: 'medium',
        check_content: 'Artificial verification instructions; not a real STIG.',
        fix_text: 'Artificial fix instructions; not a real STIG.', ccis: ['CCI-SYNTHETIC'],
        status: options.status ?? 'open', comments: `Per-host comment ${options.host ?? 'host-a'} rule ${i + 1}` as string | null,
        finding_details: `Original evidence ${options.host ?? 'host-a'} rule ${i + 1}` as string | null,
        overrides: { unknown_override: { accepted: false, text: 'Do not change this' } },
        result_engine: { version: 'synthetic', metadata: ['retained', { exact: 'yes' }] },
      })),
    };
  };
  return {
    title: 'Synthetic CKLB test document', id: sourceId, active: true, mode: 1, has_path: true,
    ...(options.legacy ? {} : { cklb_version: '1.0' }),
    target_data: {
      host_name: options.host ?? 'host-a', fqdn: `${options.host ?? 'host-a'}.example.invalid`,
      target_type: 'Computing', role: 'Member Server', ip_address: '192.0.2.1', mac_address: '',
      technology_area: 'Synthetic OS/application', comments: 'Original target comment',
      is_web_database: false, web_db_site: '', web_db_instance: '', extra_target: { keep: 'Unicode \u03a9' },
    },
    stigs: [
      makeStig(options.benchmarkId ?? 'Synthetic_Windows_2022'),
      ...(options.multiStig ? [makeStig('Synthetic_Application')] : []),
    ],
    unknown_root: { nested: [null, 'Preserve unknown fields', { number: 1.25 }] },
  };
}
