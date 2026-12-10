/**
 * Tenant > Subscription > Resource Group > Machine hierarchy + KPI rollups.
 *
 * GET  /api/hierarchy            — full nested tree with rolled-up scores at every level
 * GET  /api/hierarchy/kpis       — global KPIs for executive overview
 * GET  /api/hierarchy/heatmap    — RG x severity counts for the heat-map
 */

import { Router } from 'express';
import { floorAverage } from '../services/complianceScore';
import { AppDataSource, mockStore } from '../database/dataSource';
import { MachineEntity } from '../models/Machine';
import { requirePermission } from '../middleware/authz';
import { loadMachineCompliance } from '../services/machineCompliance';
import { summariseCompliance } from '../services/complianceScore';
import { withEvidenceFreshness } from '../services/evidenceFreshness';

const router = Router();
const isMock = () => process.env.MOCK_MODE === 'true';

/** Load machines + findings in a normalised shape from either store. */
async function loadData(): Promise<{ machines: any[]; findings: any[] }> {
  const now = new Date();
  if (isMock()) {
    return {
      machines: mockStore.machines.map((machine) => {
        const summary = summariseCompliance(mockStore.findings
          .filter((finding) => finding.machineId === machine.id)
          .map((finding) => ({ ...finding, scopeKey: finding.controlId })), null, now);
        return { ...machine, complianceScore: summary.score, complianceSummary: summary };
      }),
      findings: mockStore.findings.map((finding) => {
        const current = withEvidenceFreshness(finding, now);
        return { ...current, status: current.effectiveStatus };
      }),
    };
  }
  const machines = await AppDataSource.getRepository(MachineEntity).find({ where: { isActive: true } });
  const details = await loadMachineCompliance(AppDataSource, machines);
  return {
    machines: machines.map((machine) => ({
      ...machine, complianceScore: details.get(machine.id)!.breakdown.score,
      complianceSummary: details.get(machine.id)!.breakdown,
    })),
    findings: machines.flatMap((machine) => {
      const detail = details.get(machine.id)!;
      return [
        ...detail.findings.map((finding) => ({ ...finding, status: finding.effectiveStatus })),
        ...detail.missingControls.map((control) => ({
          machineId: machine.id, controlId: control.id, severity: control.severity, status: 'not_evaluated',
        })),
      ];
    }),
  };
}

// ── shared helpers ────────────────────────────────────────────────────────────

interface RollupCounts {
  total: number;
  open: number;
  catIOpen: number;
  catIIOpen: number;
  catIIIOpen: number;
  notAFinding: number;
  notApplicable: number;
  notReviewed: number;
  notEvaluated: number;
  staleEvidence: number;
}

function emptyRollup(): RollupCounts {
  return {
    total: 0,
    open: 0,
    catIOpen: 0,
    catIIOpen: 0,
    catIIIOpen: 0,
    notAFinding: 0,
    notApplicable: 0,
    notReviewed: 0,
    notEvaluated: 0,
    staleEvidence: 0,
  };
}

function severityToCat(sev: string): 'I' | 'II' | 'III' {
  // STIG severity → CAT mapping (DISA convention)
  if (sev === 'high')   return 'I';
  if (sev === 'medium') return 'II';
  return 'III';
}

function tallyFindings(findings: any[]): RollupCounts {
  const r = emptyRollup();
  for (const f of findings) {
    if (f.freshness?.state === 'stale' || f.freshness?.state === 'unknown') r.staleEvidence++;
    r.total++;
    if (f.status === 'open') {
      r.open++;
      const cat = severityToCat(f.severity);
      if (cat === 'I')   r.catIOpen++;
      if (cat === 'II')  r.catIIOpen++;
      if (cat === 'III') r.catIIIOpen++;
    } else if (f.status === 'not_a_finding') {
      r.notAFinding++;
    } else if (f.status === 'not_applicable') {
      r.notApplicable++;
    } else if (f.status === 'not_evaluated') {
      r.notEvaluated++;
    } else {
      r.notReviewed++;
    }
  }
  return r;
}

function avgScore(machines: any[]): number {
  return floorAverage(machines.map((m) => m.complianceScore || 0));
}

// ── GET /api/hierarchy ────────────────────────────────────────────────────────
// Returns:
//   {
//     tenants: [{ id, name, subscriptionCount, machineCount, avgScore, rollup,
//       subscriptions: [{ id, name, machineCount, avgScore, rollup,
//         resourceGroups: [{ name, machineCount, avgScore, rollup,
//           machines: [{ id, name, osType, location, complianceScore, status, rollup }]
//         }]
//       }]
//     }]
//   }
router.get('/', requirePermission('dashboard:read'), async (_req, res, next) => {
  try {
    const { machines, findings } = await loadData();
    const findingsByMachine: Record<string, any[]> = {};
    for (const f of findings) {
      (findingsByMachine[f.machineId] ||= []).push(f);
    }

  // Group by tenant -> subscription -> resourceGroup -> machine
  const tenantMap = new Map<string, any>();

  for (const m of machines) {
    const tenantId = m.tenantId || 'unknown';
    const tenantName = m.tenantName || 'Unknown Tenant';
    let tenant = tenantMap.get(tenantId);
    if (!tenant) {
      tenant = { id: tenantId, name: tenantName, subscriptionMap: new Map<string, any>() };
      tenantMap.set(tenantId, tenant);
    }

    let sub = tenant.subscriptionMap.get(m.subscriptionId);
    if (!sub) {
      sub = {
        id: m.subscriptionId,
        name: m.subscriptionName || m.subscriptionId,
        rgMap: new Map<string, any>(),
      };
      tenant.subscriptionMap.set(m.subscriptionId, sub);
    }

    let rg = sub.rgMap.get(m.resourceGroupName);
    if (!rg) {
      rg = { name: m.resourceGroupName, machines: [] };
      sub.rgMap.set(m.resourceGroupName, rg);
    }

    rg.machines.push({
      ...m,
      rollup: tallyFindings(findingsByMachine[m.id] || []),
    });
  }

  // Materialize + roll up
  const tenants = Array.from(tenantMap.values()).map((t) => {
    const subscriptions = Array.from(t.subscriptionMap.values()).map((s: any) => {
      const resourceGroups = Array.from(s.rgMap.values()).map((rg: any) => {
        const findings = rg.machines.flatMap((m: any) =>
          (findingsByMachine[m.id] || []),
        );
        return {
          name: rg.name,
          machineCount: rg.machines.length,
          avgScore: avgScore(rg.machines),
          rollup: tallyFindings(findings),
          machines: rg.machines.map((m: any) => ({
            id: m.id,
            name: m.name,
            osType: m.osType,
            osVersion: m.osVersion,
            location: m.location,
            status: m.status,
            complianceScore: m.complianceScore,
            lastScanDate: m.lastScanDate,
            resourceId: m.resourceId,
            rollup: m.rollup,
          })),
        };
      });
      const subMachines = resourceGroups.flatMap((rg: any) => rg.machines);
      const subFindings = subMachines.flatMap((m: any) => findingsByMachine[m.id] || []);
      return {
        id: s.id,
        name: s.name,
        machineCount: subMachines.length,
        avgScore: avgScore(subMachines),
        rollup: tallyFindings(subFindings),
        resourceGroups,
      };
    });

    const tMachines = subscriptions.flatMap((s: any) =>
      s.resourceGroups.flatMap((rg: any) => rg.machines),
    );
    const tFindings = tMachines.flatMap((m: any) => findingsByMachine[m.id] || []);
    return {
      id: t.id,
      name: t.name,
      subscriptionCount: subscriptions.length,
      machineCount: tMachines.length,
      avgScore: avgScore(tMachines),
      rollup: tallyFindings(tFindings),
      subscriptions,
    };
  });

    res.json({ tenants });
  } catch (err) {
    next(err);
  }
});

// ── GET /api/hierarchy/kpis ───────────────────────────────────────────────────
router.get('/kpis', requirePermission('dashboard:read'), async (_req, res, next) => {
  try {
    const { machines, findings } = await loadData();
    const tenants  = new Set(machines.map((m: any) => m.tenantId).filter(Boolean));
    const subs     = new Set(machines.map((m: any) => m.subscriptionId));
    const rgs      = new Set(machines.map((m: any) => `${m.subscriptionId}/${m.resourceGroupName}`));
    const lastScan = machines
      .map((m: any) => m.lastScanDate)
      .filter(Boolean)
      .map((d: any) => (d instanceof Date ? d.toISOString() : d))
      .sort()
      .reverse()[0];

    res.json({
      tenantCount: tenants.size,
      subscriptionCount: subs.size,
      resourceGroupCount: rgs.size,
      machineCount: machines.length,
      avgComplianceScore: avgScore(machines),
      machinesBelow80: machines.filter((m: any) => (m.complianceScore || 0) < 80).length,
      machinesNotEvaluated: machines.filter((m: any) => m.complianceSummary.notEvaluated > 0).length,
      machinesStaleEvidence: machines.filter((m: any) => m.complianceSummary.staleEvidence > 0).length,
      machinesUnknownCoverage: machines.filter((m: any) => m.complianceSummary.basis === 'findings').length,
      machinesOffline: machines.filter((m: any) => m.status !== 'online').length,
      rollup: tallyFindings(findings),
      lastScanAt: lastScan || null,
    });
  } catch (err) {
    next(err);
  }
});

// ── GET /api/hierarchy/heatmap ────────────────────────────────────────────────
// Returns a grid of [{ scope: "<sub>/<rg>", subscriptionName, resourceGroup, catI, catII, catIII, machines }]
router.get('/heatmap', requirePermission('dashboard:read'), async (_req, res, next) => {
  try {
    const { machines, findings } = await loadData();
    const findingsByMachine: Record<string, any[]> = {};
    for (const f of findings) {
      (findingsByMachine[f.machineId] ||= []).push(f);
    }
    const cellMap = new Map<string, any>();
    for (const m of machines) {
      const key = `${m.subscriptionId}/${m.resourceGroupName}`;
      let cell = cellMap.get(key);
      if (!cell) {
        cell = {
          scope: key,
          tenantName: m.tenantName,
          subscriptionId: m.subscriptionId,
          subscriptionName: m.subscriptionName,
          resourceGroup: m.resourceGroupName,
          machines: 0,
          catI: 0, catII: 0, catIII: 0,
        };
        cellMap.set(key, cell);
      }
      cell.machines++;
      const r = tallyFindings(findingsByMachine[m.id] || []);
      cell.catI  += r.catIOpen;
      cell.catII += r.catIIOpen;
      cell.catIII += r.catIIIOpen;
    }
    res.json({ cells: Array.from(cellMap.values()) });
  } catch (err) {
    next(err);
  }
});

export default router;
