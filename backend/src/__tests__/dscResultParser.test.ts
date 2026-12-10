/**
 * Tests for DSC result parser — extractJson()
 *
 * extractJson() bounds the JSON block by the first '{' and last '}', so it
 * tolerates arbitrary PowerShell preamble/epilogue around the payload.
 */

import { extractJson, MAX_POWERSTIG_RESULT_BYTES, parseStigResults, RawAuditOutput } from '../scanning/dscResultParser';
import { gzipSync } from 'zlib';
import { DataSource } from 'typeorm';
import { PowerStigResultEntity } from '../models/PowerStigResult';
import { FindingEntity } from '../models/Finding';
import { ControlEntity } from '../models/Control';

const VALID_JSON_OUTPUT = `
Invoke-DscResource output:
some preamble text...
{
  "Machine": "WIN10-TEST-01",
  "StigId": "Windows_10_STIG",
  "Version": "V2R8",
  "CheckedAt": "2024-01-15T08:00:00Z",
  "Results": [
    {
      "RuleId": "V-220700",
      "CheckType": "RegistryCheck",
      "Result": "Pass",
      "Reason": "Registry key matches expected value.",
      "Properties": { "ValueName": "AutoShareWks" }
    },
    {
      "RuleId": "V-220701",
      "CheckType": "RegistryCheck",
      "Result": "Fail",
      "Reason": "Key value was 0, expected 1.",
      "Properties": { "ValueName": "EnableLUA" }
    },
    {
      "RuleId": "V-220705",
      "CheckType": "AuditPolicyCheck",
      "Result": "Pass",
      "Reason": "Audit policy configured correctly.",
      "Properties": {}
    }
  ]
}
Scan complete.`;

const NO_JSON_OUTPUT = `Just plain PowerShell output without any JSON at all.`;
const MALFORMED_JSON_OUTPUT = `preamble { "broken": true, `;

describe('extractJson', () => {
  test('extracts valid JSON block', () => {
    const result: RawAuditOutput | null = extractJson(VALID_JSON_OUTPUT);
    expect(result).not.toBeNull();
    expect(result!.Machine).toBe('WIN10-TEST-01');
  });

  test('returns correct number of results', () => {
    const result = extractJson(VALID_JSON_OUTPUT);
    expect(result!.Results).toHaveLength(3);
  });

  test('parses a passing rule result', () => {
    const result = extractJson(VALID_JSON_OUTPUT);
    const passing = result!.Results.find((r) => r.RuleId === 'V-220700');
    expect(passing?.Result).toBe('Pass');
  });

  test('parses a failing rule result', () => {
    const result = extractJson(VALID_JSON_OUTPUT);
    const failing = result!.Results.find((r) => r.RuleId === 'V-220701');
    expect(failing?.Result).toBe('Fail');
    expect(failing?.Reason).toContain('expected 1');
  });

  test('returns null when no JSON present', () => {
    const result = extractJson(NO_JSON_OUTPUT);
    expect(result).toBeNull();
  });

  test('returns null for malformed JSON', () => {
    const result = extractJson(MALFORMED_JSON_OUTPUT);
    expect(result).toBeNull();
  });

  test('returns null for empty string', () => {
    const result = extractJson('');
    expect(result).toBeNull();
  });

  test('handles Windows CRLF line endings', () => {
    const crlf = VALID_JSON_OUTPUT.replace(/\n/g, '\r\n');
    const result = extractJson(crlf);
    expect(result).not.toBeNull();
  });

  test('decodes a gzip Base64 payload from Azure Run Command output', () => {
    const payload = JSON.stringify({
      Machine: 'WIN10-TEST-01',
      StigId: 'Windows_10_STIG',
      Version: 'V2R8',
      CheckedAt: '2024-01-15T08:00:00Z',
      Results: Array.from({ length: 208 }, (_, index) => ({
        RuleId: `V-${220700 + index}`,
        CheckType: 'RegistryCheck',
        Result: index === 207 ? 'Fail' : 'Pass',
        Reason: 'Configuration state',
        Properties: {},
      })),
    });
    const output = `Enable succeeded: STIG_GZIP_BASE64:${gzipSync(payload).toString('base64')}`;

    const result = extractJson(output);

    expect(result?.Results).toHaveLength(208);
    expect(result?.Results[207].Result).toBe('Fail');
  });

  test('includes scan metadata', () => {
    const result = extractJson(VALID_JSON_OUTPUT);
    expect(result!.StigId).toBe('Windows_10_STIG');
    expect(result!.Version).toBe('V2R8');
    expect(result!.CheckedAt).toBe('2024-01-15T08:00:00Z');
  });

  test.each([
    { Results: {} },
    { CheckedAt: 'not-a-date' },
    { Results: [{ RuleId: 'V-1', CheckType: 'Registry', Result: 'Unexpected', Reason: '', Properties: {} }] },
    { Results: [{ RuleId: 'V-1', CheckType: 'Registry', Result: 'Pass', Reason: '', Properties: null }] },
  ])('rejects structurally invalid audit evidence before ingestion: %j', (overrides) => {
    const valid = extractJson(VALID_JSON_OUTPUT)!;
    expect(extractJson(JSON.stringify({ ...valid, ...overrides }))).toBeNull();
  });

  test('bounds both plain and decompressed legacy output', () => {
    expect(extractJson(' '.repeat(MAX_POWERSTIG_RESULT_BYTES + 1))).toBeNull();
    const payload = JSON.stringify({ ...extractJson(VALID_JSON_OUTPUT), padding: 'x'.repeat(MAX_POWERSTIG_RESULT_BYTES) });
    expect(extractJson(`STIG_GZIP_BASE64:${gzipSync(payload).toString('base64')}`)).toBeNull();
  });
});

describe('extractJson — CheckType variety', () => {
  test('parses audit policy check type', () => {
    const result = extractJson(VALID_JSON_OUTPUT);
    const auditRule = result!.Results.find((r) => r.CheckType === 'AuditPolicyCheck');
    expect(auditRule).toBeDefined();
    expect(auditRule!.Result).toBe('Pass');
  });

  test('preserves per-rule properties', () => {
    const result = extractJson(VALID_JSON_OUTPUT);
    const registryRule = result!.Results.find((r) => r.RuleId === 'V-220700');
    expect(registryRule!.Properties).toEqual({ ValueName: 'AutoShareWks' });
  });
});

describe('PowerSTIG observation freshness', () => {
  afterEach(() => { jest.restoreAllMocks(); });

  test.each(['new', 'powerstig', 'manual'])('uses observation time without replacing human decisions (%s finding)', async (source) => {
    const ds = new DataSource({ type: 'postgres' });
    const observations = ds.getRepository(PowerStigResultEntity);
    const findings = ds.getRepository(FindingEntity);
    const controls = ds.getRepository(ControlEntity);
    const audit = extractJson(VALID_JSON_OUTPUT)!;
    audit.Results = [audit.Results[0]];
    jest.spyOn(observations, 'findOne').mockResolvedValue(null);
    jest.spyOn(observations, 'create').mockReturnValue(new PowerStigResultEntity());
    jest.spyOn(observations, 'save').mockImplementation(async (row) => row as PowerStigResultEntity);
    jest.spyOn(controls, 'findOne').mockResolvedValue(Object.assign(new ControlEntity(), { id: 'control', severity: 'high' }));
    jest.spyOn(findings, 'findOne').mockResolvedValue(source === 'new' ? null : Object.assign(new FindingEntity(), {
      id: 'existing', sourceType: source, status: 'open', reviewedAt: new Date('2023-01-01T00:00:00Z'),
    }));
    const save = jest.spyOn(findings, 'save').mockImplementation(async (row) => row as FindingEntity);
    jest.spyOn(findings, 'create').mockImplementation((input) => Object.assign(new FindingEntity(), input));
    await parseStigResults({
      rawOutput: JSON.stringify(audit), machineId: 'host', stigVersionId: 'version', runCommandJobId: 'run',
    }, ds);
    if (source === 'manual') {
      expect(save).not.toHaveBeenCalled();
    } else {
      expect(save).toHaveBeenCalledWith(expect.objectContaining({
        sourceType: 'powerstig', status: 'not_a_finding', reviewedAt: new Date(audit.CheckedAt),
      }));
    }
  });
});
