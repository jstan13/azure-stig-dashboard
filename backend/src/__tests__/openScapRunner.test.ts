import { buildScapScript } from '../scanning/openScapRunner';

const options = {
  benchmarkXccdfUrl: 'https://public.cyber.mil/content.zip',
  profileName: 'xccdf_org.example_profile_stig',
  stigVersionId: 'release-id',
};

describe('OpenSCAP execution safeguards', () => {
  it('requires the profile and only accepts compliant/noncompliant exit codes', () => {
    const script = buildScapScript(options);
    expect(script).toContain('oscap info "$XCCDF" | grep -F');
    expect(script).toContain('if [ "$EXIT" -ne 0 ] && [ "$EXIT" -ne 2 ]; then');
    expect(script).toContain('exit "$EXIT"');
    expect(script).toContain('curl -fsSL');
  });

  it('isolates artefacts and rejects ambiguous archive content', () => {
    const script = buildScapScript(options);
    expect(script).toContain('WORK_DIR=$(mktemp -d /tmp/stig-tracker-oscap.XXXXXXXX)');
    expect(script).toContain('if [ "${#CANDIDATES[@]}" -ne 1 ]; then');
    expect(script).toContain('--results-arf "${WORK_DIR}/stig_arf.xml"');
    expect(script).not.toContain('find /tmp/stig_content');
  });

  it('rejects unsafe content locations and profile values', () => {
    expect(() => buildScapScript({ ...options, benchmarkXccdfUrl: 'https://example.org/content.zip' })).toThrow('refusing benchmarkXccdfUrl');
    expect(() => buildScapScript({ ...options, profileName: 'stig; echo unsafe' })).toThrow('refusing profileName');
  });
});
