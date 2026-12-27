/**
 * Sidebar model and permission-driven menu specification for the portal (§4.5, Issue #92).
 *
 * Menu visibility is computed strictly from permission codes (`PERMISSION_MENU_MAP` / `item.permission`)
 * without hard-coding role names in components:
 *  - Platform admin: Dashboard, Schools, Users, Roles, Assignments, Spaces, Documents, Conversations, Metrics, Audit.
 *  - School admin: Dashboard, Users, Assignments, Spaces, Documents, Conversations, Metrics, Audit.
 *  - Staff with document-management rights: Spaces, Documents.
 */

/** Which admin console is being rendered (kept for legacy compatibility). */
export type AdminType = 'platform' | 'school';

/** `live` = the screen exists · `planned` = the destination is not built yet. */
export type NavItemState = 'live' | 'planned';

/** Legacy storage key kept for backward compatibility. */
export const ADMIN_TYPE_STORAGE_KEY = 'wamdp.adminType';

export interface NavigationItem {
  id: string;
  title: string;
  type: 'item' | 'collapse' | 'group';
  translate?: string;
  icon?: string;
  hidden?: boolean;
  url?: string;
  classes?: string;
  groupClasses?: string;
  exactMatch?: boolean;
  external?: boolean;
  target?: boolean;
  breadcrumbs?: boolean;
  children?: NavigationItem[];
  link?: string;
  description?: string;
  path?: string;
  /** API permission code that reveals this destination. */
  permission?: string;
  /** Consoles that show it (legacy fallback). */
  adminTypes?: AdminType[];
  /** Whether the destination is already built. */
  state?: NavItemState;
}

/**
 * Permission codes that satisfy a `documents:manage` check (aligned with backend PermissionsGuard).
 */
export const DOCUMENT_MANAGEMENT_PERMISSIONS = new Set<string>([
  'documents:manage',
  'documents.manage',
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
  'spaces:manage'
]);

/**
 * Permission-to-menu map (§4.5, Issue #92): maps each portal menu item id to the permission code
 * that grants access to it. No role names are used.
 */
export const PERMISSION_MENU_MAP: Readonly<Record<string, string>> = {
  dashboard: 'metrics:view',
  // `GET /schools` needs schools:read, which school admins hold too; create/delete stay platform-only
  // and the page hides those actions (#53).
  schools: 'schools:read',
  users: 'users:read',
  // Inviting (#58): `users:invite` is held by platform admins and school admins alike.
  invite: 'users:invite',
  roles: 'system:manage',
  assignments: 'users:assign_role',
  // Groups (#56): not shown to staff who only manage documents, even with `groups:read` (#277).
  groups: 'groups:read',
  spaces: 'documents:manage',
  documents: 'documents:manage',
  conversations: 'metrics:view',
  metrics: 'metrics:view',
  audit: 'audit:read',
  // Servers & database (#54): `system:manage` is platform-scoped, so only a platform admin sees it.
  system: 'system:manage'
};

export const NavigationItems: NavigationItem[] = [
  {
    id: 'overview',
    title: 'Overview',
    type: 'group',
    children: [
      {
        id: 'dashboard',
        title: 'Dashboard',
        type: 'item',
        classes: 'nav-item',
        url: '/admin/dashboard/default',
        icon: 'ti ti-dashboard',
        permission: PERMISSION_MENU_MAP['dashboard'],
        state: 'live'
      }
    ]
  },
  {
    id: 'identity',
    title: 'Identity & Access',
    type: 'group',
    children: [
      {
        id: 'schools',
        title: 'Schools',
        type: 'item',
        classes: 'nav-item',
        url: '/admin/schools',
        icon: 'ti ti-school',
        permission: PERMISSION_MENU_MAP['schools'],
        adminTypes: ['platform'],
        state: 'live'
      },
      {
        id: 'users',
        title: 'Users',
        type: 'item',
        classes: 'nav-item',
        url: '/admin/users',
        icon: 'ti ti-users',
        permission: PERMISSION_MENU_MAP['users'],
        state: 'live'
      },
      {
        id: 'roles',
        title: 'Roles',
        type: 'item',
        classes: 'nav-item',
        url: '/admin/roles',
        icon: 'ti ti-shield-lock',
        permission: PERMISSION_MENU_MAP['roles'],
        adminTypes: ['platform'],
        state: 'live'
      },
      {
        id: 'assignments',
        title: 'Assignments',
        type: 'item',
        classes: 'nav-item',
        url: '/admin/assignments',
        icon: 'ti ti-user-check',
        permission: PERMISSION_MENU_MAP['assignments'],
        state: 'live'
      },
      {
        // #56: classes, departments and teams, with their rosters and creator.
        id: 'groups',
        title: 'Groups',
        type: 'item',
        classes: 'nav-item',
        url: '/admin/groups',
        icon: 'ti ti-sitemap',
        permission: PERMISSION_MENU_MAP['groups'],
        state: 'live'
      },
      {
        // #58: inviting a person (single, or in bulk from CSV/JSON) — the way a new user joins.
        id: 'invite',
        title: 'Invite Users',
        type: 'item',
        classes: 'nav-item',
        url: '/admin/users/invite',
        icon: 'ti ti-user-plus',
        permission: PERMISSION_MENU_MAP['invite'],
        state: 'live'
      }
    ]
  },
  {
    id: 'content',
    title: 'Content & Knowledge',
    type: 'group',
    children: [
      {
        id: 'spaces',
        title: 'Spaces',
        type: 'item',
        classes: 'nav-item',
        url: '/admin/spaces',
        icon: 'ti ti-book',
        permission: PERMISSION_MENU_MAP['spaces'],
        state: 'live'
      },
      {
        id: 'documents',
        title: 'Documents',
        type: 'item',
        classes: 'nav-item',
        url: '/admin/documents',
        icon: 'ti ti-file-text',
        permission: PERMISSION_MENU_MAP['documents'],
        state: 'live'
      }
    ]
  },
  {
    id: 'assistant',
    title: 'Assistant & Quality',
    type: 'group',
    children: [
      {
        id: 'conversations',
        title: 'Conversations',
        type: 'item',
        classes: 'nav-item',
        url: '/admin/conversations',
        icon: 'ti ti-messages',
        permission: PERMISSION_MENU_MAP['conversations'],
        state: 'live'
      },
      {
        id: 'metrics',
        title: 'Metrics',
        type: 'item',
        classes: 'nav-item',
        url: '/admin/metrics',
        icon: 'ti ti-chart-line',
        permission: PERMISSION_MENU_MAP['metrics'],
        state: 'live'
      }
    ]
  },
  {
    id: 'security',
    title: 'Security & Sessions',
    type: 'group',
    children: [
      {
        id: 'audit',
        title: 'Audit',
        type: 'item',
        classes: 'nav-item',
        url: '/admin/audit',
        icon: 'ti ti-history',
        permission: PERMISSION_MENU_MAP['audit'],
        state: 'live'
      },
      {
        // #54: platform administrators only, under Security & Sessions.
        id: 'system',
        title: 'Servers & Database',
        type: 'item',
        classes: 'nav-item',
        url: '/admin/system',
        icon: 'ti ti-server',
        permission: PERMISSION_MENU_MAP['system'],
        state: 'live'
      }
    ]
  }
];

/** Permissions that open the administration of people, schools or the platform. */
const ADMINISTRATION_PERMISSIONS: ReadonlySet<string> = new Set([
  'system:manage',
  'metrics:view',
  'audit:read',
  'schools:read',
  'users:read',
  'users:invite',
  'users:assign_role',
  'groups:create',
  'groups:update',
  'groups:delete',
  'groups:manage_members'
]);

/**
 * Staff whose only portal right is to manage documents get the limited portal: Spaces and Documents (§4.5, #277).
 * They may hold `groups:read`, but only to choose the classes and groups a document is published to.
 */
export function hasLimitedDocumentPortal(userPermissions: readonly string[]): boolean {
  return (
    !userPermissions.includes('*') &&
    userPermissions.some((p) => DOCUMENT_MANAGEMENT_PERMISSIONS.has(p)) &&
    !userPermissions.some((p) => ADMINISTRATION_PERMISSIONS.has(p))
  );
}

/**
 * Checks whether a set of user permissions satisfies `requiredPermission`
 * (supports '*' wildcard and `documents:manage` / `documents.manage` equivalence).
 */
export function hasMenuPermission(
  userPermissions: readonly string[],
  requiredPermission?: string
): boolean {
  if (!requiredPermission) return true;
  if (userPermissions.includes('*')) return true;
  if (
    requiredPermission === PERMISSION_MENU_MAP['groups'] &&
    hasLimitedDocumentPortal(userPermissions)
  ) {
    return false;
  }
  if (userPermissions.includes(requiredPermission)) return true;

  if (
    requiredPermission === 'documents:manage' ||
    requiredPermission === 'documents.manage' ||
    DOCUMENT_MANAGEMENT_PERMISSIONS.has(requiredPermission)
  ) {
    return userPermissions.some((p) => DOCUMENT_MANAGEMENT_PERMISSIONS.has(p));
  }

  return false;
}

/**
 * Builds the visible sidebar menu purely from the signed-in user's permission codes,
 * stripping out any group whose children are all hidden (#92).
 */
export function navigationForPermissions(userPermissions: readonly string[]): NavigationItem[] {
  return NavigationItems.map((group) => ({
    ...group,
    children: (group.children ?? []).filter((item) =>
      hasMenuPermission(userPermissions, item.permission)
    )
  })).filter((group) => (group.children?.length ?? 0) > 0);
}

/**
 * Legacy helper kept for backward compatibility with older specs.
 */
export function navigationFor(adminType: AdminType): NavigationItem[] {
  return NavigationItems.map((group) => ({
    ...group,
    children: (group.children ?? []).filter(
      (item) => !item.adminTypes || item.adminTypes.includes(adminType)
    )
  })).filter((group) => (group.children?.length ?? 0) > 0);
}
