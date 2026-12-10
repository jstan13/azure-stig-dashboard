import { Router, json } from 'express';
import { z } from 'zod';
import { AppDataSource } from '../database/dataSource';
import { requirePermission } from '../middleware/authz';
import { ControlEntity } from '../models/Control';
import { StigVersionEntity } from '../models/StigVersion';
import { StigBenchmarkEntity } from '../models/StigBenchmark';
import { ScapContentEntity } from '../models/ScapContent';
import { AuditLogEntity } from '../models/AuditLog';
import { scapContentInput, validateScapContent } from '../scanning/scapContent';
import { answerTransaction } from '../services/assessmentHierarchy';
import { createError } from '../middleware/errorHandler';
import { persistPublisherManifest, provenanceSummary, publisherTrustStatus, verifyConfiguredPublisherArtifact } from '../stigs/publisherProvenance';

const router = Router({ mergeParams: true });

router.use((_req, res, next) => {
  if (process.env.MOCK_MODE === 'true') return res.status(409).json({ error: 'SCAP content review requires a persistent database; unavailable in mock mode' });
  next();
});

router.get('/:versionId', requirePermission('dashboard:read'), async (req, res, next) => {
  try {
    const versionId = z.string().uuid().parse(req.params.versionId);
    const version = await AppDataSource.getRepository(StigVersionEntity).findOne({
      where: { id: versionId }, relations: ['benchmark'],
    });
    if (!version || version.benchmark.benchmarkId !== req.params.benchmarkId) return res.status(404).json({ error: 'Imported release not found' });
    const [content, controls] = await Promise.all([
      AppDataSource.getRepository(ScapContentEntity).find({ where: { stigVersionId: versionId }, order: { approvedAt: 'DESC' } }),
      AppDataSource.getRepository(ControlEntity).find({ where: { stigVersionId: versionId } }),
    ]);
    return res.json({
      data: content, releaseSourceHash: version.sourceHash, publisherTrust: publisherTrustStatus(),
      controls: controls.map((c) => ({ controlId: c.id, ruleId: c.ruleId, stigId: c.stigId, vulnId: c.vulnId })),
    });
  } catch (error) {
    if (error instanceof z.ZodError) return res.status(400).json({ error: 'Invalid imported release ID' });
    next(error);
  }
});

for (const action of ['preview', 'approve'] as const) {
  router.post(
    `/:versionId/${action}`, requirePermission('stig:import'), json({ limit: '34mb' }),
    async (req, res, next) => {
      try {
        const versionId = z.string().uuid().parse(req.params.versionId);
        const schema = scapContentInput.extend({
          previewHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
          approvalConfirmed: z.boolean().optional(),
        });
        const { previewHash, approvalConfirmed, ...input } = schema.parse(req.body);
        const actor = req.principal?.upn || req.principal?.objectId;
        if (!actor) return res.status(403).json({ error: 'Authenticated reviewer identity required' });
        const result = await answerTransaction(AppDataSource, async (db) => {
          const version = await db.getRepository(StigVersionEntity).findOne({
            where: { id: versionId }, relations: ['benchmark'],
          });
          if (!version || version.benchmark.benchmarkId !== req.params.benchmarkId) throw createError('Imported release not found', 404, 'NOT_FOUND');
          const benchmark: StigBenchmarkEntity = version.benchmark;
          if (/windows/i.test(`${benchmark.title} ${benchmark.benchmarkId}`)
            || !/linux|red.?hat|rhel|ubuntu|suse|oracle/i.test(`${benchmark.title} ${benchmark.platform} ${benchmark.benchmarkId}`)) {
            throw createError('Executable SCAP registration requires an imported Linux-platform release; products also require a reviewed host inventory binding', 400, 'VALIDATION_ERROR');
          }
          const controls = await db.getRepository(ControlEntity).find({ where: { stigVersionId: version.id } });
          let validation: ReturnType<typeof validateScapContent>;
          try { validation = validateScapContent(input, version, controls); }
          catch (error) {
            throw createError(error instanceof Error ? error.message : 'Invalid executable SCAP content', 400, 'SCAP_CONTENT_INVALID');
          }
          if (action === 'preview') return validation;
          if (approvalConfirmed !== true || previewHash !== validation.configurationHash) {
            throw createError('Explicit approval of the unchanged preview hash and exact-release mapping is required', 409, 'SCAP_APPROVAL_REQUIRED');
          }
          const proof = await verifyConfiguredPublisherArtifact({
            sourceUrl: input.sourceUrl, sha256: validation.sha256, kind: 'scap-content',
            benchmarkId: version.benchmark.benchmarkId, version: version.version,
          });
          await persistPublisherManifest(db, proof);
          const repo = db.getRepository(ScapContentEntity);
          const content = await repo.save(repo.create({
            ...input, mappings: validation.mappings, sha256: validation.sha256,
            publisherProvenance: provenanceSummary(proof),
            configurationHash: validation.configurationHash, stigVersionId: version.id,
            approvedBy: actor, approvedAt: new Date(), status: 'approved',
          }));
          const { xml: _xml, ...summary } = content;
          await db.getRepository(AuditLogEntity).save(db.getRepository(AuditLogEntity).create({
            action: 'scap.content_approved', actor, targetId: content.id, targetType: 'scap_content',
            result: 'Success', after: summary,
          }));
          await db.query(`UPDATE "stig_assessment_jobs" SET "status" = 'pending', "nextAttemptAt" = now(), "updatedAt" = now()
            WHERE "stigVersionId" = $1 AND "status" IN ('completed','blocked','failed')`, [version.id]);
          return { ...summary, coverage: validation };
        });
        return res.status(action === 'approve' ? 201 : 200).json(result);
      } catch (error) {
        if (error instanceof z.ZodError) return res.status(400).json({ error: 'Invalid SCAP review input', details: error.issues });
        return next(error);
      }
    },
  );
}

router.post('/:versionId/:contentId/revoke', requirePermission('stig:import'), json({ limit: '8kb' }), async (req, res, next) => {
  try {
    const versionId = z.string().uuid().parse(req.params.versionId);
    const contentId = z.string().uuid().parse(req.params.contentId);
    const { reason } = z.object({ reason: z.string().trim().min(10).max(4000) }).strict().parse(req.body);
    const actor = req.principal?.upn || req.principal?.objectId;
    if (!actor) return res.status(403).json({ error: 'Authenticated reviewer identity required' });
    await answerTransaction(AppDataSource, async (db) => {
      const version = await db.getRepository(StigVersionEntity).findOne({ where: { id: versionId }, relations: ['benchmark'] });
      if (!version || version.benchmark.benchmarkId !== req.params.benchmarkId) throw createError('Imported release not found', 404, 'NOT_FOUND');
      const repo = db.getRepository(ScapContentEntity);
      const content = await repo.findOne({ where: { id: contentId, stigVersionId: versionId }, lock: { mode: 'pessimistic_write' } });
      if (!content) throw createError('SCAP content not found', 404, 'NOT_FOUND');
      if (content.status === 'revoked') return;
      content.status = 'revoked';
      content.revocationReason = reason;
      content.revokedAt = new Date();
      await repo.save(content);
      await db.getRepository(AuditLogEntity).save(db.getRepository(AuditLogEntity).create({
        action: 'scap.content_revoked', actor, targetId: contentId, targetType: 'scap_content',
        result: 'Success', before: { status: 'approved' }, after: {
          status: 'revoked', reason, sha256: content.sha256, configurationHash: content.configurationHash,
        },
      }));
    });
    return res.json({ status: 'revoked' });
  } catch (error) {
    if (error instanceof z.ZodError) return res.status(400).json({ error: 'Invalid content ID/revocation reason' });
    next(error);
  }
});

export default router;
