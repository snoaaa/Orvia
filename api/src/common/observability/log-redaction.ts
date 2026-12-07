import { createHash } from 'node:crypto';

const URI_CREDS_RE = /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/@:\s]+):([^/@\s]+)@/g;
const BEARER_HEADER_RE = /\b(Bearer\s+)[^\s,;'"`]+/gi;
const SERVICE_HEADER_RE = /\b((?:X-(?:Service|Backend|Internal|Api)-Token|X-Api-Key)\s*[:=]\s*)([^\s,;]+)/gi;
const SK_TOKEN_RE = /\bsk-[A-Za-z0-9_-]{8,}\b/g;
const KV_SECRET_RE =
  /\b((?:RAG_SERVICE_TOKEN(?:_PREVIOUS)?|RAG_BACKEND_CALLBACK_TOKEN|RAG_DEEPSEEK_API_KEY|DEEPSEEK_API_KEY|JWT_ACCESS_SECRET|password|passwd|pwd|token|secret|api[-_]?key)\s*[=:]\s*)([^\s&;,'"]+)/gi;
const JSON_SECRET_RE =
  /("?(?:password|passwd|pwd|token|secret|authorization|apiKey|api_key)"?\s*:\s*")([^"]+)(")/gi;

const MAX_SANITIZE_DEPTH = 4;

export const SENSITIVE_TEXT_FIELDS = new Set<string>([
  'question',
  'query',
  'rewrittenQuery',
  'rewritten_query',
  'excerpt',
  'content',
  'documentText',
  'document_text',
  'chunkText',
  'chunk_text',
  'rawText',
  'raw_text',
  'extractedText',
  'extracted_text',
  'ocrText',
  'ocr_text',
  'pageText',
  'page_text',
  'prompt',
  'answer',
  'rollingSummary',
  'rolling_summary',
  'accessFilter',
  'access_filter',
]);

export const SENSITIVE_SECRET_FIELDS = new Set<string>([
  'password',
  'passwd',
  'pwd',
  'token',
  'secret',
  'authorization',
  'apiKey',
  'api_key',
  'serviceToken',
  'service_token',
  'backendCallbackToken',
  'backend_callback_token',
]);

export interface TextFingerprint {
  sha256: string;
  length: number;
}

export function summarizeTextForLog(text: string): TextFingerprint {
  return {
    sha256: createHash('sha256').update(text, 'utf8').digest('hex'),
    length: text.length,
  };
}

export function redactSensitiveText(text: string): string {
  return text
    .replace(URI_CREDS_RE, '$1$2:***@')
    .replace(BEARER_HEADER_RE, '$1***')
    .replace(SERVICE_HEADER_RE, '$1***')
    .replace(JSON_SECRET_RE, '$1***$3')
    .replace(KV_SECRET_RE, '$1***')
    .replace(SK_TOKEN_RE, 'sk-***');
}

function sanitizeValue(value: unknown, depth: number): unknown {
  if (typeof value === 'string') {
    return redactSensitiveText(value);
  }
  if (depth >= MAX_SANITIZE_DEPTH || value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeValue(item, depth + 1));
  }
  return sanitizeLogFields(value as Record<string, unknown>, depth + 1);
}

export function sanitizeLogFields(fields: Record<string, unknown>, depth = 0): Record<string, unknown> {
  const sanitized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined || value === null) {
      continue;
    }
    if (SENSITIVE_SECRET_FIELDS.has(key)) {
      sanitized[key] = '***';
      continue;
    }
    if (SENSITIVE_TEXT_FIELDS.has(key)) {
      const raw = typeof value === 'string' ? value : JSON.stringify(value);
      const { sha256, length } = summarizeTextForLog(raw);
      sanitized[`${key}Sha256`] = sha256;
      sanitized[`${key}Length`] = length;
      continue;
    }
    sanitized[key] = sanitizeValue(value, depth);
  }
  return sanitized;
}
