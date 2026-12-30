/**
 * Catalogue of audited actions (issue #14). Documented in api/README.md ("Audit trail").
 * Add new actions here rather than passing free-form strings to AuditService.record().
 */
export const AuditCategory = {
  AUTHENTICATION: 'authentication',
  IDENTITY_ACCESS: 'identity_access',
  SECURITY: 'security',
  DOCUMENTS: 'documents',
  AR: 'ar',
} as const;
export type AuditCategory = (typeof AuditCategory)[keyof typeof AuditCategory];

export const AuditAction = {
  // authentication
  LOGIN_SUCCESS: 'login_success',
  LOGIN_FAILURE: 'login_failure',
  LOGOUT: 'logout',
  TOKEN_REFRESH_FAILURE: 'token_refresh_failure',
  SESSION_REVOKED: 'session_revoked',
  // identity_access
  USER_INVITED: 'user_invited',
  PASSWORD_SETUP: 'password_setup',
  USER_UPDATED: 'user_updated',
  USER_SUSPENDED: 'user_suspended',
  USER_REACTIVATED: 'user_reactivated',
  GROUP_CREATED: 'group_created',
  GROUP_UPDATED: 'group_updated',
  GROUP_DELETED: 'group_deleted',
  GROUP_MEMBER_ADDED: 'group_member_added',
  GROUP_MEMBER_REMOVED: 'group_member_removed',
  ROLE_ASSIGNED: 'role_assigned',
  ROLE_CREATED: 'role_created',
  ROLE_UPDATED: 'role_updated',
  ROLE_DELETED: 'role_deleted',
  SCHOOL_CREATED: 'school_created',
  SCHOOL_UPDATED: 'school_updated',
  SCHOOL_DEACTIVATED: 'school_deactivated',
  SCHOOL_REACTIVATED: 'school_reactivated',
  SCHOOL_DOMAIN_ADDED: 'school_domain_added',
  SCHOOL_DOMAIN_REMOVED: 'school_domain_removed',
  PERMISSION_GRANTED: 'permission_granted',
  PERMISSION_REVOKED: 'permission_revoked',
  ASSIGNMENT_UPDATED: 'assignment_updated',
  ASSIGNMENT_REMOVED: 'assignment_removed',
  // security
  ACCESS_DENIED: 'access_denied',
  ACCOUNT_LOCKED: 'account_locked',
  // documents
  DOCUMENT_UPLOADED: 'document_uploaded',
  DOCUMENT_UPDATED: 'document_updated',
  DOCUMENT_REPLACED: 'document_replaced',
  DOCUMENT_DELETED: 'document_deleted',
  DOCUMENT_PUBLISHED: 'document_published',
  DOCUMENT_ACCESS_CHANGED: 'document_access_changed',
  SPACE_CREATED: 'space_created',
  SPACE_UPDATED: 'space_updated',
  SPACE_DELETED: 'space_deleted',
  // augmented reality (spec §8)
  AR_FICHE_CREATED: 'ar_fiche_created',
  AR_FICHE_UPDATED: 'ar_fiche_updated',
  AR_FICHE_PUBLISHED: 'ar_fiche_published',
  AR_FICHE_DELETED: 'ar_fiche_deleted',
  AR_FICHE_IMAGE_UPDATED: 'ar_fiche_image_updated',
  AR_INTERVENTION_RECORDED: 'ar_intervention_recorded',
} as const;
export type AuditAction = (typeof AuditAction)[keyof typeof AuditAction];

/** Which category each action belongs to. */
export const AUDIT_ACTION_CATEGORY: Record<AuditAction, AuditCategory> = {
  [AuditAction.LOGIN_SUCCESS]: AuditCategory.AUTHENTICATION,
  [AuditAction.LOGIN_FAILURE]: AuditCategory.AUTHENTICATION,
  [AuditAction.LOGOUT]: AuditCategory.AUTHENTICATION,
  [AuditAction.TOKEN_REFRESH_FAILURE]: AuditCategory.AUTHENTICATION,
  [AuditAction.SESSION_REVOKED]: AuditCategory.AUTHENTICATION,
  [AuditAction.USER_INVITED]: AuditCategory.IDENTITY_ACCESS,
  [AuditAction.PASSWORD_SETUP]: AuditCategory.IDENTITY_ACCESS,
  [AuditAction.USER_UPDATED]: AuditCategory.IDENTITY_ACCESS,
  [AuditAction.USER_SUSPENDED]: AuditCategory.IDENTITY_ACCESS,
  [AuditAction.USER_REACTIVATED]: AuditCategory.IDENTITY_ACCESS,
  [AuditAction.GROUP_CREATED]: AuditCategory.IDENTITY_ACCESS,
  [AuditAction.GROUP_UPDATED]: AuditCategory.IDENTITY_ACCESS,
  [AuditAction.GROUP_DELETED]: AuditCategory.IDENTITY_ACCESS,
  [AuditAction.GROUP_MEMBER_ADDED]: AuditCategory.IDENTITY_ACCESS,
  [AuditAction.GROUP_MEMBER_REMOVED]: AuditCategory.IDENTITY_ACCESS,
  [AuditAction.ROLE_ASSIGNED]: AuditCategory.IDENTITY_ACCESS,
  [AuditAction.ROLE_CREATED]: AuditCategory.IDENTITY_ACCESS,
  [AuditAction.ROLE_UPDATED]: AuditCategory.IDENTITY_ACCESS,
  [AuditAction.ROLE_DELETED]: AuditCategory.IDENTITY_ACCESS,
  [AuditAction.SCHOOL_CREATED]: AuditCategory.IDENTITY_ACCESS,
  [AuditAction.SCHOOL_UPDATED]: AuditCategory.IDENTITY_ACCESS,
  [AuditAction.SCHOOL_DEACTIVATED]: AuditCategory.IDENTITY_ACCESS,
  [AuditAction.SCHOOL_REACTIVATED]: AuditCategory.IDENTITY_ACCESS,
  [AuditAction.SCHOOL_DOMAIN_ADDED]: AuditCategory.IDENTITY_ACCESS,
  [AuditAction.SCHOOL_DOMAIN_REMOVED]: AuditCategory.IDENTITY_ACCESS,
  [AuditAction.PERMISSION_GRANTED]: AuditCategory.IDENTITY_ACCESS,
  [AuditAction.PERMISSION_REVOKED]: AuditCategory.IDENTITY_ACCESS,
  [AuditAction.ASSIGNMENT_UPDATED]: AuditCategory.IDENTITY_ACCESS,
  [AuditAction.ASSIGNMENT_REMOVED]: AuditCategory.IDENTITY_ACCESS,
  [AuditAction.ACCESS_DENIED]: AuditCategory.SECURITY,
  [AuditAction.ACCOUNT_LOCKED]: AuditCategory.SECURITY,
  [AuditAction.DOCUMENT_UPLOADED]: AuditCategory.DOCUMENTS,
  [AuditAction.DOCUMENT_UPDATED]: AuditCategory.DOCUMENTS,
  [AuditAction.DOCUMENT_REPLACED]: AuditCategory.DOCUMENTS,
  [AuditAction.DOCUMENT_DELETED]: AuditCategory.DOCUMENTS,
  [AuditAction.DOCUMENT_PUBLISHED]: AuditCategory.DOCUMENTS,
  [AuditAction.DOCUMENT_ACCESS_CHANGED]: AuditCategory.DOCUMENTS,
  [AuditAction.SPACE_CREATED]: AuditCategory.DOCUMENTS,
  [AuditAction.SPACE_UPDATED]: AuditCategory.DOCUMENTS,
  [AuditAction.SPACE_DELETED]: AuditCategory.DOCUMENTS,
  [AuditAction.AR_FICHE_CREATED]: AuditCategory.AR,
  [AuditAction.AR_FICHE_UPDATED]: AuditCategory.AR,
  [AuditAction.AR_FICHE_PUBLISHED]: AuditCategory.AR,
  [AuditAction.AR_FICHE_DELETED]: AuditCategory.AR,
  [AuditAction.AR_FICHE_IMAGE_UPDATED]: AuditCategory.AR,
  [AuditAction.AR_INTERVENTION_RECORDED]: AuditCategory.AR,
};

/** Primary key of the single audit_chain_head row. */
export const AUDIT_CHAIN_HEAD_ID = 1;

/** prev_hash of the very first event in the chain. */
export const AUDIT_GENESIS_HASH = '0'.repeat(64);

/** Bumped if the hashed payload layout ever changes, so old rows stay verifiable. */
export const AUDIT_HASH_VERSION = 1;
