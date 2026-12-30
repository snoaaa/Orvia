import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthenticatedUser } from '../../auth/types/authenticated-user.js';
import type { PrismaService } from '../../database/prisma.service.js';
import type { UploadedFile } from '../../documents/interfaces/index.js';
import type { AntivirusService } from '../../documents/services/antivirus.service.js';
import type { ImageConversionService } from '../../documents/services/image-conversion.service.js';
import {
  ArRecognitionService,
  VisionArRecognizer,
  extractFicheId,
  type ArRecognizer,
} from './ar-recognition.service.js';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const file = (buffer: Buffer): UploadedFile => ({
  fieldname: 'file',
  originalname: 'frame.png',
  encoding: '7bit',
  mimetype: 'image/png',
  size: buffer.length,
  buffer,
});

const actor = {
  id: 'user-1',
  email: 'user@demo-a.edu',
  fullName: 'User',
  status: 'ACTIVE',
  roles: ['STUDENT'],
  role: 'STUDENT',
  schoolId: 'school-1',
  schoolIds: ['school-1'],
  isPlatformAdmin: false,
  sessionId: 'sess-1',
  permissions: ['spaces:read', 'documents:read', 'ar:use'],
  assignments: [
    {
      role: 'STUDENT',
      scope: 'group',
      schoolId: 'school-1',
      groupId: null,
      permissions: ['spaces:read', 'documents:read', 'ar:use'],
    },
  ],
} satisfies AuthenticatedUser;

describe('extractFicheId', () => {
  it('reads a fiche id from JSON text and content-part arrays', () => {
    expect(extractFicheId('{"ficheId":"fiche-1"}')).toBe('fiche-1');
    expect(extractFicheId('```json\n{"ficheId":"fiche-2"}\n```')).toBe('fiche-2');
    expect(extractFicheId([{ text: '{"ficheId":"fiche-3"}' }])).toBe('fiche-3');
    expect(extractFicheId('Checking {equipment} -> {"ficheId":"fiche-4"}')).toBe('fiche-4');
  });

  it('returns null for null answers and invalid payloads', () => {
    expect(extractFicheId('{"ficheId":null}')).toBeNull();
    expect(extractFicheId('{"ficheId":""}')).toBeNull();
    expect(extractFicheId('no json here')).toBeNull();
    expect(extractFicheId('{broken')).toBeNull();
    expect(extractFicheId(null)).toBeNull();
  });
});

describe('VisionArRecognizer', () => {
  const candidates = [{ id: 'fiche-1', title: 'Pump', description: 'Water pump', spaceName: 'Maintenance' }];
  const originalKey = process.env.AR_VISION_API_KEY;
  const originalBase = process.env.AR_VISION_BASE_URL;
  const originalModel = process.env.AR_VISION_MODEL;

  beforeEach(() => {
    delete process.env.AR_VISION_API_KEY;
    delete process.env.AR_VISION_BASE_URL;
    delete process.env.AR_VISION_MODEL;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (originalKey === undefined) delete process.env.AR_VISION_API_KEY;
    else process.env.AR_VISION_API_KEY = originalKey;
    if (originalBase === undefined) delete process.env.AR_VISION_BASE_URL;
    else process.env.AR_VISION_BASE_URL = originalBase;
    if (originalModel === undefined) delete process.env.AR_VISION_MODEL;
    else process.env.AR_VISION_MODEL = originalModel;
  });

  it('reports not_configured when no vision API key is set', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const result = await new VisionArRecognizer().identify({ image: PNG, mimeType: 'image/png', candidates });
    expect(result).toEqual({ ficheId: null, reason: 'not_configured' });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('calls the OpenAI-compatible vision endpoint and returns the chosen candidate', async () => {
    process.env.AR_VISION_API_KEY = 'test-key';
    process.env.AR_VISION_BASE_URL = 'https://vision.example/v1/';
    process.env.AR_VISION_MODEL = 'vision-model';
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ choices: [{ message: { content: '{"ficheId":"fiche-1"}' } }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    const result = await new VisionArRecognizer().identify({ image: PNG, mimeType: 'image/png', candidates });
    expect(result).toEqual({ ficheId: 'fiche-1', reason: null });
    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe('https://vision.example/v1/chat/completions');
    expect(init?.method).toBe('POST');
    const headers = init?.headers;
    expect(headers).toBeDefined();
    expect(headers && !Array.isArray(headers) && !(headers instanceof Headers) ? headers.authorization : undefined).toBe(
      'Bearer test-key',
    );
    if (typeof init?.body !== 'string') {
      throw new Error('Expected string body');
    }
    const body = JSON.parse(init.body) as {
      model: string;
      messages: Array<{ role: string; content: unknown }>;
    };
    expect(body.model).toBe('vision-model');
    expect(JSON.stringify(body.messages)).toContain('data:image/png;base64,');
    expect(JSON.stringify(body.messages)).toContain('fiche-1');
  });

  it('never returns an id outside the candidates', async () => {
    process.env.AR_VISION_API_KEY = 'test-key';
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ choices: [{ message: { content: '{"ficheId":"other-fiche"}' } }] }), {
        status: 200,
      }),
    );
    const result = await new VisionArRecognizer().identify({ image: PNG, mimeType: 'image/png', candidates });
    expect(result).toEqual({ ficheId: null, reason: 'no_match' });
  });

  it('reports recognition_failed when the provider errors or is unreachable', async () => {
    process.env.AR_VISION_API_KEY = 'test-key';
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('nope', { status: 500 }));
    expect(await new VisionArRecognizer().identify({ image: PNG, mimeType: 'image/png', candidates })).toEqual({
      ficheId: null,
      reason: 'recognition_failed',
    });

    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network down'));
    expect(await new VisionArRecognizer().identify({ image: PNG, mimeType: 'image/png', candidates })).toEqual({
      ficheId: null,
      reason: 'recognition_failed',
    });
  });

  it('truncates oversized candidate descriptions in the vision prompt', async () => {
    process.env.AR_VISION_API_KEY = 'test-key';
    const longDesc = 'x'.repeat(800);
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ choices: [{ message: { content: '{"ficheId":"fiche-1"}' } }] }), {
        status: 200,
      }),
    );
    await new VisionArRecognizer().identify({
      image: PNG,
      mimeType: 'image/png',
      candidates: [{ id: 'fiche-1', title: 'Pump', description: longDesc, spaceName: 'M' }],
    });
    const [, init] = fetchSpy.mock.calls[0];
    expect(init?.body).not.toContain('x'.repeat(401));
    expect(init?.body).toContain('x'.repeat(400));
  });
});

describe('ArRecognitionService', () => {
  const makeService = (rows: unknown[], recognizer: ArRecognizer) => {
    const prisma = {
      arFiche: { findMany: vi.fn().mockResolvedValue(rows) },
    } as unknown as PrismaService;
    const antivirus = { scanBuffer: vi.fn().mockResolvedValue({ isInfected: false }) } as unknown as AntivirusService;
    const conversion = { prepareImageForOcr: vi.fn() } as unknown as ImageConversionService;
    return { service: new ArRecognitionService(prisma, antivirus, conversion, recognizer), prisma };
  };

  it('returns no_fiches without calling the recogniser when nothing is visible', async () => {
    const identify = vi.fn();
    const { service, prisma } = makeService([], { identify });
    const result = await service.recognize(actor, file(PNG));
    expect(result).toMatchObject({ matched: false, reason: 'no_fiches', ficheId: null });
    expect(identify).not.toHaveBeenCalled();
    const where = prisma.arFiche.findMany.mock.calls[0][0].where as { deletedAt?: unknown; status?: string };
    expect(where.status).toBe('published');
    expect(where.deletedAt).toBeNull();
  });

  it('only sends safe candidates and returns the matched fiche', async () => {
    const rows = [
      { id: 'fiche-1', title: 'Pump', description: 'Water pump', spaceId: 'space-1', space: { name: 'Maintenance' } },
      { id: 'fiche-2', title: 'Boiler', description: 'Boiler', spaceId: 'space-1', space: { name: 'Maintenance' } },
    ];
    const identify = vi.fn().mockResolvedValue({ ficheId: 'fiche-2', reason: null });
    const { service, prisma } = makeService(rows, { identify });
    const result = await service.recognize(actor, file(PNG), 'space-1');
    expect(result).toMatchObject({
      matched: true,
      reason: null,
      ficheId: 'fiche-2',
      ficheTitle: 'Boiler',
      spaceId: 'space-1',
    });
    expect(identify).toHaveBeenCalledWith({
      image: PNG,
      mimeType: 'image/png',
      candidates: [
        { id: 'fiche-1', title: 'Pump', description: 'Water pump', spaceName: 'Maintenance' },
        { id: 'fiche-2', title: 'Boiler', description: 'Boiler', spaceName: 'Maintenance' },
      ],
    });
    expect(prisma.arFiche.findMany.mock.calls[0][0].where).toMatchObject({
      AND: [expect.objectContaining({ status: 'published' }), { spaceId: 'space-1' }],
    });
  });

  it('returns matched=false with the recogniser reason when no candidate matches', async () => {
    const rows = [{ id: 'fiche-1', title: 'Pump', description: '', spaceId: 'space-1', space: { name: 'M' } }];
    const { service } = makeService(rows, { identify: vi.fn().mockResolvedValue({ ficheId: null, reason: 'no_match' }) });
    expect(await service.recognize(actor, file(PNG))).toMatchObject({
      matched: false,
      reason: 'no_match',
      ficheId: null,
    });
  });

  it('rejects a missing or invalid image before any recognition', async () => {
    const identify = vi.fn();
    const { service } = makeService([], { identify });
    await expect(service.recognize(actor, undefined)).rejects.toThrow(/image file must be uploaded/);
    await expect(service.recognize(actor, file(Buffer.from('not-an-image')))).rejects.toThrow(/Unsupported image format/);
    expect(identify).not.toHaveBeenCalled();
  });
});
