import { ControlEntity } from '../../models/Control';
import { StigVersionEntity } from '../../models/StigVersion';
import { StigBenchmarkEntity } from '../../models/StigBenchmark';
import { ScapContentEntity } from '../../models/ScapContent';
import { ScapContentInput, validateScapContent } from '../../scanning/scapContent';
import { publisherFixture } from './publisher';
import { provenanceSummary } from '../../stigs/publisherProvenance';

export const version = Object.assign(new StigVersionEntity(), {
  id: 'release-id', benchmarkId: 'benchmark-db-id', version: 'V1R2', sourceHash: 'a'.repeat(64),
  benchmark: Object.assign(new StigBenchmarkEntity(), { benchmarkId: 'RHEL_9_STIG' }),
});
export const controls = [Object.assign(new ControlEntity(), {
  id: 'benchmark|V1R2|V-123', stigVersionId: version.id, ruleId: 'SV-123r2_rule',
  stigId: 'RHEL-09-000001', vulnId: 'V-123', severity: 'high',
}), Object.assign(new ControlEntity(), {
  id: 'benchmark|V1R2|V-456', stigVersionId: version.id, ruleId: 'SV-456r2_rule',
  stigId: 'RHEL-09-000002', vulnId: 'V-456', severity: 'medium',
})];
export const ruleId = 'xccdf_mil.disa.stig_rule_SV-123r2_rule';
export const source = `<ds:data-stream-collection xmlns:ds="http://scap.nist.gov/schema/scap/source/1.2" xmlns:xlink="http://www.w3.org/1999/xlink">
<ds:data-stream id="stream"><ds:checklists><ds:component-ref id="ref-xccdf" xlink:href="#xccdf">
<catalog><uri name="oval.xml" uri="#ref-oval"/></catalog></ds:component-ref></ds:checklists>
<ds:checks><ds:component-ref id="ref-oval" xlink:href="#oval"/></ds:checks></ds:data-stream>
<ds:component id="xccdf"><Benchmark xmlns="http://checklists.nist.gov/xccdf/1.2" id="benchmark"><version>1</version><plain-text id="release-info">Release: 2</plain-text>
<Profile id="profile"><select idref="${ruleId}" selected="true"/></Profile>
<Group id="group"><Rule id="${ruleId}" selected="true"><version>RHEL-09-000001</version>
<check system="http://oval.mitre.org/XMLSchema/oval-definitions-5"><check-content-ref href="oval.xml" name="oval:example:def:1"/></check>
</Rule></Group></Benchmark></ds:component>
<ds:component id="oval"><oval_definitions xmlns="http://oval.mitre.org/XMLSchema/oval-definitions-5"><definitions><definition id="oval:example:def:1"/></definitions></oval_definitions></ds:component>
</ds:data-stream-collection>`;
export function contentInput(overrides: Partial<ScapContentInput> = {}): ScapContentInput {
  return {
    xml: source, sourceUrl: 'https://dl.dod.cyber.mil/reviewed-content.xml',
    kind: 'official-disa', dataStreamId: 'stream', benchmarkId: 'benchmark', profileId: 'profile',
    releaseSourceHash: version.sourceHash, reviewNotes: 'Verified exact release and rule semantics against source.', mappings: [],
    ...overrides,
  };
}
export function contentPack(overrides: Partial<ScapContentEntity> = {}): ScapContentEntity {
  const input = contentInput();
  const valid = validateScapContent(input, version, controls);
  return Object.assign(new ScapContentEntity(), {
    ...input, id: 'content-id', stigVersionId: version.id, mappings: valid.mappings,
    sha256: valid.sha256, configurationHash: valid.configurationHash,
    publisherProvenance: provenanceSummary(publisherFixture({
      sourceUrl: input.sourceUrl, sha256: valid.sha256, kind: 'scap-content',
      benchmarkId: version.benchmark.benchmarkId, version: version.version,
    })),
    approvedBy: 'reviewer@example.org', approvedAt: new Date('2026-12-01T10:00:00Z'), status: 'approved',
    ...overrides,
  });
}
export function report(ruleResults = `<rule-result idref="${ruleId}"><result>fail</result><message>Audit failure detail</message></rule-result>`): string {
  return `<arf:asset-report-collection xmlns:arf="http://scap.nist.gov/schema/asset-reporting-format/1.1"><arf:reports><arf:report id="report">
<arf:content><xccdf:TestResult xmlns:xccdf="http://checklists.nist.gov/xccdf/1.2" xmlns="http://checklists.nist.gov/xccdf/1.2" start-time="2026-12-09T10:00:01Z" end-time="2026-12-09T10:01:00Z">
<benchmark id="benchmark" href="content.xml"/><profile idref="profile"/><target>linux-host</target>${ruleResults}
</xccdf:TestResult></arf:content></arf:report></arf:reports></arf:asset-report-collection>`;
}
