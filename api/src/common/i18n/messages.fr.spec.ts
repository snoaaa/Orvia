import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { INVALID_DOMAIN_MESSAGE } from '../../identity-and-access/utils/school-domain.util.js';
import { FR_MESSAGES } from './messages.fr.js';
import { translateMessage } from './translate-message.util.js';

const SRC = join(process.cwd(), 'src');

/** Not shown to a person: calls between services, developer tools, storage internals. */
const INTERNAL = [
  'rag-client/',
  'rag-performance/',
  'storage/',
  'config/',
  'audit/utils/',
  'documents/outbox/',
  'documents/guards/rag-callback.guard.ts',
  'documents/controllers/rag-internal-callbacks.controller.ts',
  'documents/services/document-processing-status.service.ts',
  'common/observability/',
  'auth/controllers/auth-dev.controller.ts',
  'audit/controllers/audit-dev.controller.ts',
];

/** Built from other texts in the code, so they are checked with their real values instead. */
const COMPOSED: Record<string, string[]> = {
  'Too many x. Try again in x secondx.': [
    'Too many questions. Try again in 1 second.',
    'Too many questions. Try again in 12 seconds.',
    'Too many requests. Try again in 1 second.',
    'Too many requests. Try again in 12 seconds.',
  ],
  'You cannot x your own account': ['You cannot suspend your own account', 'You cannot reactivate your own account'],
  'You can only x users whose schools you all administer': [
    'You can only suspend users whose schools you all administer',
    'You can only reactivate users whose schools you all administer',
  ],
  'You cannot x a user with a higher-level role': [
    'You cannot suspend a user with a higher-level role',
    'You cannot reactivate a user with a higher-level role',
  ],
  'Only platform administrators may x schools': [
    'Only platform administrators may deactivate schools',
    'Only platform administrators may reactivate schools',
  ],
  "'x' x": [`'gmail' ${INVALID_DOMAIN_MESSAGE}`, `domain ${INVALID_DOMAIN_MESSAGE}`],
  // Wiring mistakes, never met by a person using the app.
  'Answers cannot be streamed: messages cannot be stored': [],
  'RAG_SERVICE is not configured on ConversationsService': [],
};

const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort();

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return path.endsWith('.ts') && !/spec|shared-suite/.test(entry.name) ? [path] : [];
  });
}

/** Every text an exception or a validation rule can send, with `x` in place of the values. */
function messagesOf(path: string): string[] {
  const source = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const collect = (node: ts.Node): void => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      found.push(node.text);
    } else if (ts.isTemplateExpression(node)) {
      found.push(node.head.text + node.templateSpans.map((span) => `x${span.literal.text}`).join(''));
    } else if (ts.isConditionalExpression(node)) {
      collect(node.whenTrue);
      collect(node.whenFalse);
    } else if (ts.isObjectLiteralExpression(node)) {
      for (const property of node.properties) {
        if (ts.isPropertyAssignment(property) && property.name.getText() === 'message') collect(property.initializer);
      }
    }
  };
  const visit = (node: ts.Node): void => {
    if (ts.isNewExpression(node) && node.expression.getText().endsWith('Exception') && node.arguments?.[0]) {
      collect(node.arguments[0]);
    }
    if (/[\\/]dto[\\/]/.test(path) && ts.isPropertyAssignment(node) && node.name.getText() === 'message') {
      collect(node.initializer);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

describe('French messages (#305)', () => {
  it('has a French text for every error a person can see', () => {
    const missing = sourceFiles(SRC)
      .map((path) => ({ path, name: relative(SRC, path).split(sep).join('/') }))
      .filter(({ name }) => !INTERNAL.some((prefix) => name.startsWith(prefix)))
      .flatMap(({ path, name }) =>
        messagesOf(path)
          .flatMap((message) => COMPOSED[message] ?? [message])
          .filter((message) => translateMessage(message, 'fr') === message)
          .map((message) => `${name}: ${message}`),
      );

    expect(missing).toEqual([]);
  });

  it.each(Object.entries(FR_MESSAGES))('only uses known values: %s', (source, target) => {
    const known = placeholders(source);
    expect(target.trim()).not.toBe('');
    expect(placeholders(target).filter((name) => !known.includes(name))).toEqual([]);
  });
});
