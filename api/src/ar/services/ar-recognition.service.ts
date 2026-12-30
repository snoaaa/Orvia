import { Inject, Injectable, Logger } from '@nestjs/common';
import type { AuthenticatedUser } from '../../auth/types/authenticated-user.js';
import { PrismaService } from '../../database/prisma.service.js';
import type { UploadedFile } from '../../documents/interfaces/index.js';
import { AntivirusService } from '../../documents/services/antivirus.service.js';
import { ImageConversionService } from '../../documents/services/image-conversion.service.js';
import {
  AR_RECOGNITION_MAX_CANDIDATES,
  AR_RECOGNIZER,
} from '../constants/ar.constants.js';
import { ArRecognitionEntity } from '../entities/ar.entities.js';
import { visiblePublishedArFicheWhere } from '../utils/ar-access.util.js';
import { prepareArImage } from '../utils/ar-image.util.js';

export interface ArRecognitionCandidate {
  id: string;
  title: string;
  description: string;
  spaceName: string;
}

export interface ArRecognizerResult {
  ficheId: string | null;
  reason?: string | null;
}

/** Markerless object recognition contract (camera frame + candidate fiches → one fiche or none). */
export interface ArRecognizer {
  identify(input: {
    image: Buffer;
    mimeType: string;
    candidates: ArRecognitionCandidate[];
  }): Promise<ArRecognizerResult>;
}

/**
 * Default recogniser: an OpenAI-compatible vision chat completion (`POST {AR_VISION_BASE_URL}/chat/completions`)
 * picks the matching fiche id among the candidates. Without `AR_VISION_API_KEY` the feature reports
 * `not_configured` instead of failing, so QR markers, image references and manual fiche selection keep working.
 * Environment: AR_VISION_BASE_URL (default https://api.openai.com/v1), AR_VISION_API_KEY, AR_VISION_MODEL.
 */
@Injectable()
export class VisionArRecognizer implements ArRecognizer {
  private readonly logger = new Logger(VisionArRecognizer.name);

  async identify(input: {
    image: Buffer;
    mimeType: string;
    candidates: ArRecognitionCandidate[];
  }): Promise<ArRecognizerResult> {
    const apiKey = process.env.AR_VISION_API_KEY?.trim();
    if (!apiKey) return { ficheId: null, reason: 'not_configured' };
    if (input.candidates.length === 0) return { ficheId: null, reason: 'no_fiches' };

    const baseUrl = (process.env.AR_VISION_BASE_URL?.trim() || 'https://api.openai.com/v1').replace(/\/+$/, '');
    const model = process.env.AR_VISION_MODEL?.trim() || 'gpt-4o-mini';
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20_000);
    try {
      const response = await fetch(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
        signal: controller.signal,
        body: JSON.stringify({
          model,
          temperature: 0,
          messages: [
            {
              role: 'system',
              content:
                'You identify field equipment or zones in photos for an AR maintenance assistant. ' +
                'Choose the matching candidate fiche id, or null when no candidate matches. ' +
                'Answer ONLY with JSON: {"ficheId":"<id>"} or {"ficheId":null}.',
            },
            {
              role: 'user',
              content: [
                {
                  type: 'text',
                  text: `Candidates: ${JSON.stringify(
                    input.candidates.map((candidate) => ({
                      ...candidate,
                      description: candidate.description ? candidate.description.slice(0, 400) : null,
                    })),
                  )}`,
                },
                {
                  type: 'image_url',
                  image_url: { url: `data:${input.mimeType};base64,${input.image.toString('base64')}` },
                },
              ],
            },
          ],
        }),
      });
      if (!response.ok) {
        this.logger.warn(`AR vision provider answered HTTP ${response.status}`);
        return { ficheId: null, reason: 'recognition_failed' };
      }
      const payload = (await response.json()) as {
        choices?: Array<{ message?: { content?: unknown } }>;
      };
      const ficheId = extractFicheId(payload.choices?.[0]?.message?.content);
      const allowed = new Set(input.candidates.map((candidate) => candidate.id));
      if (ficheId && allowed.has(ficheId)) return { ficheId, reason: null };
      return { ficheId: null, reason: 'no_match' };
    } catch (error) {
      this.logger.warn(`AR vision recognition failed: ${(error as Error).message}`);
      return { ficheId: null, reason: 'recognition_failed' };
    } finally {
      clearTimeout(timer);
    }
  }
}

/** Reads `ficheId` from a chat completion content (string or content-part array). Exported for unit tests. */
export function extractFicheId(content: unknown): string | null {
  let text: string | null = null;
  if (typeof content === 'string') {
    text = content;
  } else if (Array.isArray(content)) {
    text = content
      .map((part) =>
        part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string'
          ? (part as { text: string }).text
          : '',
      )
      .join(' ');
  }
  const trimmed = text?.trim();
  if (!trimmed) return null;

  const tryParse = (candidate: string): string | null | undefined => {
    try {
      const parsed = JSON.parse(candidate) as Record<string, unknown>;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !('ficheId' in parsed)) {
        return undefined;
      }
      const raw = parsed.ficheId;
      return typeof raw === 'string' && raw.trim() ? raw.trim() : null;
    } catch {
      return undefined;
    }
  };

  const direct = tryParse(trimmed);
  if (direct !== undefined) return direct;

  const flatMatches = trimmed.match(/\{[^{}]*\}/g);
  if (flatMatches) {
    for (let i = flatMatches.length - 1; i >= 0; i--) {
      const parsed = tryParse(flatMatches[i]);
      if (parsed !== undefined) return parsed;
    }
  }

  const greedyMatch = trimmed.match(/\{[\s\S]*\}/);
  if (!greedyMatch) return null;
  const fallback = tryParse(greedyMatch[0]);
  return fallback ?? null;
}

/** Markerless AR recognition over the published fiches the user may see (#291+ AR). */
@Injectable()
export class ArRecognitionService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly antivirus: AntivirusService,
    private readonly imageConversion: ImageConversionService,
    @Inject(AR_RECOGNIZER) private readonly recognizer: ArRecognizer,
  ) {}

  async recognize(
    actor: AuthenticatedUser,
    file: UploadedFile | undefined,
    spaceId?: string,
  ): Promise<ArRecognitionEntity> {
    const image = await prepareArImage(file, this.antivirus, this.imageConversion);
    const base = visiblePublishedArFicheWhere(actor);
    const where = spaceId ? { AND: [base, { spaceId }] } : base;
    const rows = await this.prisma.arFiche.findMany({
      where,
      select: {
        id: true,
        title: true,
        description: true,
        spaceId: true,
        space: { select: { name: true } },
      },
      orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }],
      take: AR_RECOGNITION_MAX_CANDIDATES,
    });
    if (rows.length === 0) {
      return new ArRecognitionEntity({
        matched: false,
        reason: 'no_fiches',
        ficheId: null,
        ficheTitle: null,
        spaceId: null,
      });
    }
    const result = await this.recognizer.identify({
      image: image.buffer,
      mimeType: image.mimeType,
      candidates: rows.map((row) => ({
        id: row.id,
        title: row.title,
        description: row.description,
        spaceName: row.space.name,
      })),
    });
    const matched = result.ficheId ? rows.find((row) => row.id === result.ficheId) : undefined;
    if (!matched) {
      return new ArRecognitionEntity({
        matched: false,
        reason: result.reason ?? 'no_match',
        ficheId: null,
        ficheTitle: null,
        spaceId: null,
      });
    }
    return new ArRecognitionEntity({
      matched: true,
      reason: null,
      ficheId: matched.id,
      ficheTitle: matched.title,
      spaceId: matched.spaceId,
    });
  }
}
