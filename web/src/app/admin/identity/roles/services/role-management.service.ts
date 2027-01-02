import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable, catchError, map, of, throwError } from 'rxjs';
import { environment } from 'src/environments/environment';
import { I18nService } from '../../../core/i18n/i18n.service';
import type { TranslationDictionary } from '../../../core/i18n/translations.fr';
import {
  CreateRolePayload,
  GroupedPermissionCategory,
  PermissionEntity,
  RoleEntity,
  UpdateRolePayload,
  isSystemBaseRole
} from '../models/role.model';

export const FALLBACK_PERMISSIONS: PermissionEntity[] = [
  // System & Administration
  { code: 'system:manage', description: null },
  { code: 'audit:read', description: null },
  { code: 'audit:export', description: null },
  { code: 'metrics:view', description: null },

  // Schools & Multi-tenancy
  { code: 'schools:create', description: null },
  { code: 'schools:read', description: null },
  { code: 'schools:update', description: null },
  { code: 'schools:delete', description: null },

  // Users & Membership
  { code: 'users:invite', description: null },
  { code: 'users:create', description: null },
  { code: 'users:read', description: null },
  { code: 'users:update', description: null },
  { code: 'users:suspend', description: null },
  { code: 'users:assign_role', description: null },

  // Academic Groups & Classes
  { code: 'groups:create', description: null },
  { code: 'groups:read', description: null },
  { code: 'groups:update', description: null },
  { code: 'groups:delete', description: null },
  { code: 'groups:manage_members', description: null },

  // Knowledge Spaces & Repositories
  { code: 'spaces:create', description: null },
  { code: 'spaces:read', description: null },
  { code: 'spaces:update', description: null },
  { code: 'spaces:delete', description: null },

  // Documents & Processing
  { code: 'documents:manage', description: null },
  { code: 'documents:create', description: null },
  { code: 'documents:read', description: null },
  { code: 'documents:update', description: null },
  { code: 'documents:delete', description: null },
  { code: 'documents:publish', description: null },
  { code: 'documents:manage_access', description: null },
  { code: 'documents:process', description: null },

  // Conversations & RAG
  { code: 'conversations:create', description: null },
  { code: 'conversations:read', description: null },
  { code: 'conversations:update', description: null },
  { code: 'conversations:delete', description: null },
  { code: 'messages:send', description: null },
  { code: 'rag:query', description: null },
  { code: 'answers:save', description: null },
  { code: 'answers:report', description: null },

  // Mobile & Synchronization
  { code: 'devices:register', description: null },
  { code: 'devices:manage', description: null },
  { code: 'sync:execute', description: null },
  { code: 'offline:select', description: null }
];

@Injectable({
  providedIn: 'root'
})
export class RoleManagementService {
  private readonly http = inject(HttpClient);
  private readonly i18n = inject(I18nService);
  private readonly apiUrl = environment.apiUrl;

  /**
   * Fetches all roles with assigned permissions and user counts.
   */
  getRoles(): Observable<RoleEntity[]> {
    return this.http.get<RoleEntity[]>(`${this.apiUrl}/identity/roles`).pipe(
      map((roles) =>
        roles.map((r) => ({
          ...r,
          isBase: r.isBase ?? isSystemBaseRole(r.name)
        }))
      ),
      catchError((error) => throwError(() => error))
    );
  }

  /**
   * Fetches a single role by UUID or role name.
   */
  getRoleById(id: string): Observable<RoleEntity> {
    return this.http.get<RoleEntity>(`${this.apiUrl}/identity/roles/${id}`).pipe(
      map((role) => ({
        ...role,
        isBase: role.isBase ?? isSystemBaseRole(role.name)
      })),
      catchError((error) => throwError(() => error))
    );
  }

  /**
   * Creates a new custom role with associated permissions and scope.
   */
  createRole(payload: CreateRolePayload): Observable<RoleEntity> {
    return this.http.post<RoleEntity>(`${this.apiUrl}/identity/roles`, payload).pipe(
      map((role) => ({
        ...role,
        isBase: role.isBase ?? isSystemBaseRole(role.name)
      })),
      catchError((error) => throwError(() => error))
    );
  }

  /**
   * Updates an existing custom role's metadata and permissions.
   */
  updateRole(id: string, payload: UpdateRolePayload): Observable<RoleEntity> {
    return this.http.patch<RoleEntity>(`${this.apiUrl}/identity/roles/${id}`, payload).pipe(
      map((role) => ({
        ...role,
        isBase: role.isBase ?? isSystemBaseRole(role.name)
      })),
      catchError((error) => throwError(() => error))
    );
  }

  /**
   * Deletes a custom role if it is not currently assigned to any users.
   */
  deleteRole(id: string): Observable<{ success: boolean; message: string }> {
    return this.http
      .delete<{ success: boolean; message: string }>(`${this.apiUrl}/identity/roles/${id}`)
      .pipe(catchError((error) => throwError(() => error)));
  }

  /**
   * Fetches the global list of permissions. Falls back to static seed permissions if necessary.
   */
  getPermissions(): Observable<PermissionEntity[]> {
    return this.http.get<PermissionEntity[]>(`${this.apiUrl}/identity/permissions`).pipe(
      map((perms) => (perms && perms.length > 0 ? perms : FALLBACK_PERMISSIONS)),
      catchError(() => of(FALLBACK_PERMISSIONS))
    );
  }

  /**
   * Groups a list of permissions into standardized domain categories for UI selection.
   */
  groupPermissions(permissions: PermissionEntity[]): GroupedPermissionCategory[] {
    const descriptions: Readonly<Record<string, string>> = this.i18n.dict().permissions;
    const list = (permissions.length > 0 ? permissions : FALLBACK_PERMISSIONS).map((p) => ({
      ...p,
      description: descriptions[p.code] ?? p.description
    }));

    const categories: Array<{
      key: keyof TranslationDictionary['permissionCategories'];
      icon: string;
      prefixes: string[];
    }> = [
      {
        key: 'system',
        icon: 'ti ti-settings',
        prefixes: ['system', 'audit', 'metrics']
      },
      {
        key: 'schools',
        icon: 'ti ti-school',
        prefixes: ['schools']
      },
      {
        key: 'users',
        icon: 'ti ti-users',
        prefixes: ['users']
      },
      {
        key: 'groups',
        icon: 'ti ti-sitemap',
        prefixes: ['groups']
      },
      {
        key: 'spaces',
        icon: 'ti ti-folder',
        prefixes: ['spaces']
      },
      {
        key: 'documents',
        icon: 'ti ti-file-text',
        prefixes: ['documents']
      },
      {
        key: 'conversations',
        icon: 'ti ti-messages',
        prefixes: ['conversations', 'messages', 'rag', 'answers']
      },
      {
        key: 'mobile',
        icon: 'ti ti-device-mobile',
        prefixes: ['devices', 'sync', 'offline']
      }
    ];

    const texts = this.i18n.dict().permissionCategories;
    return categories.map((cat) => ({
      key: cat.key,
      title: texts[cat.key].title,
      icon: cat.icon,
      description: texts[cat.key].description,
      permissions: list.filter((p) => {
        const prefix = p.code.split(':')[0];
        return cat.prefixes.includes(prefix);
      })
    }));
  }

  /**
   * Helper to check whether a role name is an immutable base role.
   */
  isBaseRole(roleName: string | undefined | null): boolean {
    return isSystemBaseRole(roleName);
  }

  /**
   * Extracts clean, human-readable error messages from NestJS backend responses.
   */
  extractErrorMessage(error: unknown, fallback: string = this.i18n.t('errors.unexpected')): string {
    if (error instanceof HttpErrorResponse) {
      if (error.error && typeof error.error === 'object') {
        const body = error.error as { message?: string | string[]; error?: string };
        if (Array.isArray(body.message)) {
          return body.message.join('. ');
        }
        if (typeof body.message === 'string') {
          return body.message;
        }
        if (typeof body.error === 'string') {
          return body.error;
        }
      }
      if (error.status === 400) {
        return this.i18n.t('errors.roleInvalid');
      }
      if (error.status === 401) {
        return this.i18n.t('errors.signInRequired');
      }
      if (error.status === 403) {
        return this.i18n.t('errors.rolesForbidden');
      }
      if (error.status === 404) {
        return this.i18n.t('errors.roleNotFound');
      }
      if (error.status === 409) {
        return this.i18n.t('errors.roleNameTaken');
      }
      if (error.status === 0) {
        return this.i18n.t('errors.unreachable');
      }
    }
    return fallback;
  }
}

