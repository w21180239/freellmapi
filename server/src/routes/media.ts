import { Router } from 'express';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { getDb } from '../db/index.js';
import { maskKey } from '../lib/crypto.js';
import { resolveCustomEndpointKey } from '../services/custom-endpoint.js';
import { registerCustomMediaModel } from '../services/custom-media-register.js';
import { listAllMediaModels } from '../services/media.js';
import { addMediaModel, blockMediaModel, MEDIA_ADD_MODALITIES, patchMediaModel } from '../services/model-ownership.js';
import { addOwnershipRoutes, issuesMessage, parseRowId, withOwnership } from './ownership-routes.js';
import { CUSTOM_DECISION_FORMATS, customDecisionFormatOf } from '../services/decision.js';

export const mediaRouter = Router();

// Generative-media models for the dashboard Image/Video/Audio tabs.
// Mirrors the embeddings tab: a flat list with an enable toggle per row. keyCount
// surfaces whether the row's platform has a usable key configured.
mediaRouter.get('/', (_req: Request, res: Response) => {
  const db = getDb();
  const keyCounts = new Map(
    (db.prepare(
      "SELECT platform, COUNT(*) AS n FROM api_keys WHERE enabled = 1 AND status IN ('healthy', 'unknown') GROUP BY platform",
    ).all() as { platform: string; n: number }[]).map(r => [r.platform, r.n]),
  );
  const customKeyIds = new Set(
    (db.prepare(
      "SELECT id FROM api_keys WHERE platform = 'custom' AND enabled = 1 AND status IN ('healthy', 'unknown')",
    ).all() as { id: number }[]).map(r => r.id),
  );

  res.json({
    models: listAllMediaModels().map(r => ({
      id: r.id,
      platform: r.platform,
      modelId: r.model_id,
      displayName: r.display_name,
      modality: r.modality,
      enabled: r.enabled === 1,
      quotaLabel: r.quota_label,
      keyCount: r.platform === 'custom' && r.key_id != null
        ? (customKeyIds.has(r.key_id) ? 1 : 0)
        : keyCounts.get(r.platform) ?? 0,
      isCustom: r.platform === 'custom',
      source: r.source,
    })),
  });
});

// Per-model usage for one modality: requests today and this calendar month,
// from the tagged request log. Image and audio calls are billed per image or
// per character, not per token, so `requests` is the honest unit here and no
// token counts are reported. As with embeddings there is no budget
// denominator — `media_models` only carries a free-text `quota_label`
// ("Shared 10k neurons/day", "MP3 output - multilingual", which is not even a
// quota) — so the summary shows spend and the label verbatim. Transcription
// rows are logged the same way (request_type='transcription', see
// logMedia), so the Audio tab's STT section can show the same per-model
// counts instead of dead-ending on a 400.
mediaRouter.get('/usage', (req: Request, res: Response) => {
  const parsed = z.enum(['image', 'video', 'audio', 'transcription']).safeParse(req.query.modality);
  if (!parsed.success) {
    res.status(400).json({ error: { message: 'modality must be image, video, audio or transcription' } });
    return;
  }
  const modality = parsed.data;
  const db = getDb();

  const rows = db.prepare(`
    SELECT mm.id, mm.platform, mm.model_id, mm.display_name, mm.quota_label,
           COALESCE(SUM(CASE WHEN r.created_at >= datetime('now', 'start of day') THEN 1 ELSE 0 END), 0) AS requests_today,
           COALESCE(SUM(CASE WHEN r.created_at >= datetime('now', 'start of month') THEN 1 ELSE 0 END), 0) AS requests_month
    FROM media_models mm
    LEFT JOIN requests r
      ON r.request_type = ?
     AND r.status = 'success'
     AND r.platform = mm.platform
     AND r.model_id = mm.model_id
     AND (r.media_model_db_id = mm.id OR (r.media_model_db_id IS NULL AND (
       mm.platform <> 'custom' OR mm.endpoint_scope = COALESCE((
         SELECT RTRIM(TRIM(k.base_url), '/') FROM api_keys k
         WHERE k.id = r.key_id AND k.platform = 'custom'
       ), '')
     )))
     AND r.created_at >= datetime('now', 'start of month')
    WHERE mm.modality = ? AND mm.enabled = 1
    GROUP BY mm.id
    ORDER BY mm.priority ASC
  `).all(modality, modality) as {
    id: number; platform: string; model_id: string; display_name: string;
    quota_label: string | null; requests_today: number; requests_month: number;
  }[];

  const models = rows.map(r => ({
    id: r.id,
    platform: r.platform,
    modelId: r.model_id,
    displayName: r.display_name,
    quotaLabel: r.quota_label,
    requestsToday: r.requests_today,
    requestsMonth: r.requests_month,
  }));

  res.json({
    modality,
    models,
    totalRequestsToday: models.reduce((s, m) => s + m.requestsToday, 0),
    totalRequestsMonth: models.reduce((s, m) => s + m.requestsMonth, 0),
  });
});

const customMediaSchema = z.object({
  baseUrl: z.string().url('baseUrl must be a valid URL'),
  model: z.string().min(1),
  displayName: z.string().optional(),
  // 'transcription' registers a custom OpenAI-compatible STT endpoint. The
  // media_models table, GET /api/media/usage, the /v1/audio/transcriptions
  // handler and the media service's 'custom' adapter all accept it.
  // 'search' registers a custom web search relay (Tavily wire shape at
  // POST {base_url}/search), listed on the Search page and tried first by
  // POST /v1/search (#1174).
  // 'decision' registers a custom decision endpoint (proposed generic
  // contract at POST {base_url}/decide — see services/decision.ts), listed
  // on the Decision page and runnable by POST /v1/decisions (#1777).
  modality: z.enum(['image', 'audio', 'transcription', 'search', 'decision']),
  // Decision only (#2148): the wire format of the endpoint. Omitted keeps the
  // stored format of a known model; a new model defaults to 'decide'.
  decisionFormat: z.enum(CUSTOM_DECISION_FORMATS).optional(),
  apiKey: z.string().optional(),
  label: z.string().optional(),
  quotaLabel: z.string().optional(),
});

mediaRouter.post('/custom', (req: Request, res: Response) => {
  const parsed = customMediaSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: { message: parsed.error.issues.map(e => e.message).join(', ') } });
    return;
  }

  if (parsed.data.decisionFormat !== undefined && parsed.data.modality !== 'decision') {
    res.status(400).json({ error: { message: 'decisionFormat applies to decision endpoints only' } });
    return;
  }

  const db = getDb();
  const baseUrl = parsed.data.baseUrl.trim().replace(/\/+$/, '');
  const modelId = parsed.data.model.trim();
  if (!modelId) {
    res.status(400).json({ error: { message: 'model is required' } });
    return;
  }
  // Optional: NULL means "no opinion". A new model takes its id, and a model
  // already on record keeps the name it has instead of being reset by a submit
  // that simply left the field blank (#704).
  const submittedName = parsed.data.displayName?.trim() || null;
  const label = parsed.data.label?.trim() || undefined;
  const providedKey = parsed.data.apiKey?.trim() || undefined;
  const quotaLabel = parsed.data.quotaLabel?.trim() || 'custom endpoint';

  const upsert = db.transaction(() => {
    // A new secret for a known endpoint is an ADDITIONAL credential, never a
    // replacement for the stored one (#619). The upsert itself is shared with
    // the classified branch of POST /api/keys/custom (#1051).
    const { keyId, storedKey: storedKeyForMask } = resolveCustomEndpointKey(db, baseUrl, providedKey, label);
    const { modelDbId } = registerCustomMediaModel(db, keyId, {
      modelId,
      displayName: submittedName,
      modality: parsed.data.modality,
      quotaLabel,
      decisionFormat: parsed.data.decisionFormat,
    });
    return { modelDbId, keyId, storedKeyForMask };
  });

  const result = upsert();
  const stored = db.prepare('SELECT display_name, decision_format FROM media_models WHERE id = ?')
    .get(result.modelDbId) as { display_name: string; decision_format: string | null };
  res.status(201).json({
    success: true,
    keyId: result.keyId,
    modelDbId: result.modelDbId,
    platform: 'custom',
    baseUrl,
    model: modelId,
    displayName: stored.display_name,
    modality: parsed.data.modality,
    ...(parsed.data.modality === 'decision' ? { decisionFormat: customDecisionFormatOf(stored.decision_format) } : {}),
    maskedKey: maskKey(result.storedKeyForMask),
  });
});

const metaSchema = z.record(z.string(), z.unknown()).nullable();

const addSchema = z.object({
  platform: z.string().trim().min(1),
  modelId: z.string().trim().min(1).max(200),
  modality: z.enum(MEDIA_ADD_MODALITIES),
  displayName: z.string().trim().min(1).max(200).optional(),
  priority: z.number().int().min(0).optional(),
  quotaLabel: z.string().trim().max(200).optional(),
  meta: metaSchema.optional(),
}).strict();

// Add a model of any media modality on a built-in platform. The row is the
// owner's (source='user'): catalog sync never updates or prunes it.
mediaRouter.post('/', (req: Request, res: Response) => {
  const parsed = addSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: { message: issuesMessage(parsed.error) } });
    return;
  }
  let id = 0;
  if (!withOwnership(res, () => { id = addMediaModel(getDb(), parsed.data); })) return;
  res.status(201).json({ success: true, id, platform: parsed.data.platform, modelId: parsed.data.modelId, modality: parsed.data.modality, source: 'user' });
});

const patchSchema = z.object({
  enabled: z.boolean().optional(),
  priority: z.number().int().min(0).optional(),
  displayName: z.string().trim().min(1).max(200).optional(),
  quotaLabel: z.string().trim().max(200).optional(),
  meta: metaSchema.optional(),
}).strict().refine(p => Object.keys(p).length > 0, { message: 'No fields provided' });

// Content edits (anything but enabled) claim a catalog row.
mediaRouter.patch('/:id', (req: Request, res: Response) => {
  const id = parseRowId(req, res);
  if (id == null) return;
  const parsed = patchSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: { message: issuesMessage(parsed.error) } });
    return;
  }
  if (withOwnership(res, () => patchMediaModel(getDb(), id, parsed.data))) res.json({ success: true, id });
});

// Block: built-in rows get a user tombstone, custom rows release their key.
mediaRouter.delete('/:id', (req: Request, res: Response) => {
  const id = parseRowId(req, res);
  if (id == null) return;
  let result = { tombstoned: false };
  if (withOwnership(res, () => { result = blockMediaModel(getDb(), id); })) res.json({ success: true, ...result });
});

addOwnershipRoutes(mediaRouter, 'media');
