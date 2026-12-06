import { createHash } from 'node:crypto';

const URI_CREDS_RE = /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/@:\s]+):([^/@\s]+)@/g;
const BEARER_HEADER_RE = /\b(Bearer\s+)[^\s,;'"`]+/gi;
const SERVICE_HEADER_RE = /\b(X-(?:Service|Backend|Internal)-Token\s*[:=]\s*)([^\s,;]+)/gi;
const KV_SECRET_RE =
  /\b((?:RAG_SERVICE_TOKEN(?:_PREVIOUS)?|RAG_BACKEND_CALLBACK_TOKEN|JWT_ACCESS_SECRET|password|passwd|pwd|token|secret|api_key)\s*[=:]\s*)([^\s&;,'"]+)/gi;
const JSON_SECRET_RE =
  /("?(?:password|passwd|pwd|token|secret|authorization|apiKey|api_key)"?\s*:\s*")([^"]+)(")/gi;

export const SENSITIVE_TEXT_FIELDS = new Set<string>([
  'question',
  'excerpt',
  'content',
  'documentText',
  'document_text',
  'chunkText',
  'chunk_text',
  'rawText',
  'raw_text',
  'prompt',
  'answer',
  'rollingSummary',
  'rolling_summary',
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
    .replace(KV_SECRET_RE, '$1***');
}

export function sanitizeLogFields(fields: Record<string, unknown>): Record<string, unknown> {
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
    if (typeof value === 'string') {
      sanitized[key] = redactSensitiveText(value);
      continue;
    }
    sanitized[key] = value;
  }
  return sanitized;
}
