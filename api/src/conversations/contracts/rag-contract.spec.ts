import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Ajv2020, type ValidateFunction } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { describe, expect, it } from 'vitest';
import { DOCUMENT_STATUSES } from '../../documents/utils/document-filters.util.js';
import { DOCUMENT_ACCESS_TARGET_TYPES } from '../../documents/utils/document-visibility.util.js';
import { AskQuestionDto, QUESTION_MAX_LENGTH, QUESTION_MAX_SPACES } from '../dto/ask-question.dto.js';
import { MessageMapper, type RawMessage } from '../mappers/message.mapper.js';
import { MESSAGE_GENERATION_STATUSES } from '../utils/generation-status.util.js';

interface ContractSchemaBundle {
  $id: string;
  $schema: string;
  'x-contractVersion': string;
  $defs: Record<string, unknown>;
}

const schemaPath = fileURLToPath(
  new URL('../../../../rag/schemas/internal-v1.contract.schema.json', import.meta.url),
);
const schemaBundle = JSON.parse(readFileSync(schemaPath, 'utf-8')) as ContractSchemaBundle;

function createAjvValidator(): Ajv2020 {
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  const addFormats = addFormatsModule as unknown as (instance: Ajv2020) => Ajv2020;
  addFormats(ajv);
  ajv.addSchema(schemaBundle, schemaBundle.$id);
  return ajv;
}

const ajv = createAjvValidator();

function getValidator(defName: string): ValidateFunction {
  const validate = ajv.getSchema(`${schemaBundle.$id}#/$defs/${defName}`);
  if (!validate) {
    throw new Error(`Missing schema definition: ${defName}`);
  }
  return validate;
}

const validateQuery = getValidator('RagQueryRequest');
const validateAnswer = getValidator('RagAnswerResponse');
const validateIngest = getValidator('RagIngestRequest');
const validateVersionStatus = getValidator('RagVersionStatusCallback');
const validateError = getValidator('ContractErrorResponse');

const toWireJson = (
  payload: object,
  extra: Record<string, unknown> = {},
): Record<string, unknown> => ({
  ...extra,
  ...(JSON.parse(JSON.stringify(payload)) as Record<string, unknown>),
});

describe('Shared RAG contract schema interoperability (#119, #215)', () => {
  it('exports Draft 2020-12 contract schema bundle version 1.0', () => {
    expect(schemaBundle.$schema).toBe('https://json-schema.org/draft/2020-12/schema');
    expect(schemaBundle['x-contractVersion']).toBe('1.0');
    expect(Object.keys(schemaBundle.$defs)).toEqual(
      expect.arrayContaining([
        'RagQueryRequest',
        'RagAnswerResponse',
        'RagIngestRequest',
        'RagVersionStatusCallback',
        'ContractErrorResponse',
        'CitationZone',
        'MessageCitation',
      ]),
    );
  });

  it('validates real MessageMapper grounded answer, insufficient-evidence answer, and pending placeholder', () => {
    const docId = randomUUID();
    const versionId = randomUUID();
    const convId = randomUUID();
    const msgId = randomUUID();
    const createdAt = new Date('2026-12-06T12:00:00.000Z');
    const updatedAt = new Date('2026-12-06T12:00:02.000Z');

    const groundedRaw: RawMessage = {
      id: msgId,
      conversationId: convId,
      role: 'assistant',
      content: 'Le reglement impose une inscription avant le 15 septembre [1] avec piece jointe [2].',
      modelUsed: 'mock-rag-v1',
      parameters: { temperature: 0.1 },
      status: 'completed',
      notEnoughEvidence: false,
      authSnapshot: {
        userId: randomUUID(),
        schoolIds: [randomUUID()],
        roleNames: ['STUDENT'],
        groupIds: [],
        allowAllSchools: false,
      },
      createdAt,
      updatedAt,
      references: [
        {
          id: randomUUID(),
          marker: 2,
          documentVersionId: versionId,
          pageOrImageId: 'page-2',
          excerpt: 'Piece justificative obligatoire.',
          coordinates: null,
          documentVersion: {
            id: versionId,
            documentId: docId,
            versionNo: 1,
            status: 'available',
            document: { title: 'Reglement 2026.pdf', deletedAt: null },
          },
        },
        {
          id: randomUUID(),
          marker: 1,
          documentVersionId: versionId,
          pageOrImageId: 'page-1',
          excerpt: 'Cloture le 15 septembre.',
          coordinates: JSON.stringify({ x: 0.1, y: 0.2, width: 0.8, height: 0.12 }),
          documentVersion: {
            id: versionId,
            documentId: docId,
            versionNo: 1,
            status: 'available',
            document: { title: 'Reglement 2026.pdf', deletedAt: null },
          },
        },
      ],
    };

    const groundedEntity = MessageMapper.toEntity(groundedRaw);
    const groundedWire = toWireJson(groundedEntity, { contractVersion: '1.0' });
    expect(validateAnswer(groundedWire)).toBe(true);

    const noEvidenceEntity = MessageMapper.toEntity({
      ...groundedRaw,
      content: 'I do not have enough verified evidence in the selected documents.',
      notEnoughEvidence: true,
    });
    const noEvidenceWire = toWireJson(noEvidenceEntity, { contractVersion: '1.0' });
    expect(noEvidenceWire.citations).toEqual([]);
    expect(validateAnswer(noEvidenceWire)).toBe(true);

    const pendingEntity = MessageMapper.pendingAnswer(randomUUID(), convId, createdAt);
    const pendingWire = toWireJson(pendingEntity, { contractVersion: '1.0' });
    expect(validateAnswer(pendingWire)).toBe(true);
  });

  it('rejects insufficient-evidence answers with citations and invalid CitationZone bounds', () => {
    const validBase = toWireJson({
      contractVersion: '1.0',
      id: randomUUID(),
      conversationId: randomUUID(),
      role: 'assistant',
      content: 'Answer [1].',
      modelUsed: 'mock-rag-v1',
      status: 'done',
      notEnoughEvidence: false,
      citations: [
        {
          id: randomUUID(),
          marker: 1,
          documentId: randomUUID(),
          versionId: randomUUID(),
          documentName: 'Guide.pdf',
          versionNumber: 1,
          pageOrImageId: 'page-1',
          excerpt: 'Quoted excerpt.',
          zone: { x: 0.1, y: 0.2, width: 0.4, height: 0.1 },
          available: true,
        },
      ],
      createdAt: '2026-12-06T12:00:00.000Z',
      updatedAt: '2026-12-06T12:00:01.000Z',
    });
    expect(validateAnswer(validBase)).toBe(true);

    expect(validateAnswer({ ...validBase, notEnoughEvidence: true })).toBe(false);

    const citations = validBase.citations as Array<Record<string, unknown>>;
    expect(
      validateAnswer({
        ...validBase,
        citations: [{ ...citations[0], zone: { x: 0.1, y: 0.2, width: 0, height: 0.1 } }],
      }),
    ).toBe(false);
  });

  it('validates RagQueryRequest constraints aligned with AskQuestionDto (#119)', () => {
    const spaceA = randomUUID();
    const validQuery = {
      contractVersion: '1.0',
      conversationId: randomUUID(),
      messageId: randomUUID(),
      question: 'Quels documents faut-il fournir ?',
      spaceIds: [spaceA],
      language: 'fr',
      accessFilter: {
        userId: randomUUID(),
        schoolIds: [randomUUID()],
        roleNames: ['student'],
        groupIds: [],
      },
    };
    expect(validateQuery(validQuery)).toBe(true);

    expect(validateQuery({ ...validQuery, contractVersion: '2.0' })).toBe(false);
    expect(validateQuery({ ...validQuery, role: 'user' })).toBe(false);
    expect(validateQuery({ ...validQuery, question: '   ' })).toBe(false);
    expect(validateQuery({ ...validQuery, question: 'a'.repeat(4001) })).toBe(false);
    expect(validateQuery({ ...validQuery, spaceIds: [spaceA, spaceA] })).toBe(false);
    expect(
      validateQuery({ ...validQuery, spaceIds: Array.from({ length: 11 }, () => randomUUID()) }),
    ).toBe(false);

    const missingAcl = { ...validQuery } as Record<string, unknown>;
    delete missingAcl.accessFilter;
    expect(validateQuery(missingAcl)).toBe(false);
  });

  it('validates ingestion, status callbacks, and ContractErrorResponse envelopes', () => {
    const validIngest = {
      contractVersion: '1.0',
      idempotencyKey: 'ingest:1',
      schoolId: randomUUID(),
      spaceId: randomUUID(),
      documentId: randomUUID(),
      versionId: randomUUID(),
      versionNo: 1,
      storageKey: 'spaces/s1/doc.pdf',
      mimeType: 'application/pdf',
      checksum: 'a'.repeat(64),
      accessRules: [{ type: 'school', targetId: randomUUID() }],
    };
    expect(validateIngest(validIngest)).toBe(true);
    expect(validateIngest({ ...validIngest, languageHint: 'fr' })).toBe(true);
    expect(validateIngest({ ...validIngest, languageHint: 'en' })).toBe(true);
    expect(validateIngest({ ...validIngest, languageHint: 'de' })).toBe(false);
    expect(validateIngest({ ...validIngest, checksum: 'short' })).toBe(false);
    expect(validateIngest({ ...validIngest, mimeType: 'not-a-mime' })).toBe(false);

    const baseCallback = {
      contractVersion: '1.0',
      jobId: 'job-1',
      documentId: randomUUID(),
      versionId: randomUUID(),
      status: 'available',
    };
    expect(validateVersionStatus(baseCallback)).toBe(true);
    expect(validateVersionStatus({ ...baseCallback, status: 'error' })).toBe(false);
    expect(
      validateVersionStatus({ ...baseCallback, status: 'error', reason: 'OCR engine failed' }),
    ).toBe(true);

    expect(
      validateError({
        contractVersion: '1.0',
        errorCode: 'CONTRACT_UNSUPPORTED_VERSION',
        message: 'Unsupported contractVersion',
        requestId: 'req-err-1',
        retryable: false,
        details: [{ field: 'contractVersion', code: 'unsupported_contract_version', reason: 'Expected 1.0' }],
      }),
    ).toBe(true);
    expect(
      validateError({
        contractVersion: '1.0',
        errorCode: 'NOT_A_REAL_CODE',
        message: 'Bad code',
      }),
    ).toBe(false);
  });

  it('maintains 1:1 DTO and enum parity between NestJS constants and exported RAG schemas', () => {
    const queryProps = (
      schemaBundle.$defs.RagQueryRequest as {
        properties: {
          question: { maxLength: number };
          spaceIds: { maxItems: number };
        };
      }
    ).properties;
    expect(queryProps.question.maxLength).toBe(QUESTION_MAX_LENGTH);
    expect(queryProps.spaceIds.maxItems).toBe(QUESTION_MAX_SPACES);

    const answerStatusEnum = (
      schemaBundle.$defs.RagAnswerResponse as {
        properties: { status: { enum: string[] } };
      }
    ).properties.status.enum;
    expect(answerStatusEnum).toEqual([...MESSAGE_GENERATION_STATUSES]);

    const callbackStatusEnum = (
      schemaBundle.$defs.RagVersionStatusCallback as {
        properties: { status: { enum: string[] } };
      }
    ).properties.status.enum;
    expect(callbackStatusEnum).toEqual([...DOCUMENT_STATUSES]);

    const accessTargetEnum = (
      schemaBundle.$defs.AccessRuleSnapshot as {
        properties: { type: { enum: string[] } };
      }
    ).properties.type.enum;
    expect(accessTargetEnum).toEqual([...DOCUMENT_ACCESS_TARGET_TYPES]);

    const spaceId = randomUUID();
    const dto = plainToInstance(AskQuestionDto, {
      question: '  Explain gradient descent step by step.  ',
      spaceIds: [spaceId.toUpperCase()],
    });
    expect(validateSync(dto)).toEqual([]);

    const queryFromDto = {
      contractVersion: '1.0',
      conversationId: randomUUID(),
      messageId: randomUUID(),
      question: dto.question,
      spaceIds: dto.spaceIds ?? [],
      accessFilter: {
        userId: randomUUID(),
        schoolIds: [randomUUID()],
        roleNames: ['student'],
        groupIds: [],
      },
    };
    expect(validateQuery(queryFromDto)).toBe(true);

    expect(
      validateAnswer({
        contractVersion: '1.0',
        id: randomUUID(),
        conversationId: randomUUID(),
        role: 'assistant',
        content: '   ',
        modelUsed: 'mock-rag-v1',
        status: 'done',
        notEnoughEvidence: false,
        citations: [],
        createdAt: '2026-12-06T12:00:00.000Z',
        updatedAt: '2026-12-06T12:00:01.000Z',
      }),
    ).toBe(false);
  });
});
