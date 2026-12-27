/** The document-management permission (§4.5) and its alias. */
export const DOCUMENT_MANAGE_PERMISSIONS: readonly string[] = ['documents:manage', 'documents.manage'];

/** What the document-management permission includes: its holder needs none of these codes separately. */
const COVERED_BY_DOCUMENT_MANAGE = new Set([
  ...DOCUMENT_MANAGE_PERMISSIONS,
  'documents:create',
  'documents:update',
  'documents:delete',
  'documents:publish',
  'documents:manage_access',
  'documents:process',
  'documents:access.manage',
  'documents.access.manage',
  'spaces:create',
  'spaces:update',
  'spaces:delete',
  'spaces:manage',
]);

/**
 * Whether the codes in `held` allow `required`: the code itself, `*`, or the document-management permission for
 * everything it includes. It does not work the other way round (#276): a narrower code such as `spaces:create`
 * or `documents:update` never makes its holder a document manager.
 */
export function grantsPermission(held: readonly string[], required: string): boolean {
  if (held.includes('*') || held.includes(required)) return true;
  return COVERED_BY_DOCUMENT_MANAGE.has(required) && held.some((code) => DOCUMENT_MANAGE_PERMISSIONS.includes(code));
}
