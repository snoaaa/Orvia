import { HttpClient, HttpErrorResponse, HttpParams } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable, catchError, throwError } from 'rxjs';
import { environment } from 'src/environments/environment';
import { I18nService } from '../../../core/i18n/i18n.service';
import {
  CreateGroupPayload,
  GROUP_TYPE_ALL,
  GroupEntity,
  GroupMemberListFilter,
  GroupListFilter,
  PaginatedGroupMembers,
  PaginatedGroups,
  UpdateGroupPayload
} from '../models/group.model';

/**
 * Groups (classes, departments, teams) and their rosters (#56).
 *
 * The API does the scoping: a platform admin reads and changes every school's groups, a school admin only
 * their own, and a content manager can read the groups of their school (`groups:read`). Member changes
 * need `groups:manage_members`, group edits `groups:update`, deletions `groups:delete` and creations
 * `groups:create` — the pages hide what the user cannot do, the API enforces it.
 */
@Injectable({
  providedIn: 'root'
})
export class GroupManagementService {
  private readonly http = inject(HttpClient);
  private readonly i18n = inject(I18nService);
  private readonly apiUrl = environment.apiUrl;

  /** `GET /groups?page&limit&search&type&schoolId`. */
  getGroups(filters: Partial<GroupListFilter> = {}): Observable<PaginatedGroups> {
    let params = new HttpParams()
      .set('page', (filters.page ?? 1).toString())
      .set('limit', (filters.limit ?? 10).toString());

    if (filters.search && filters.search.trim()) {
      params = params.set('search', filters.search.trim());
    }
    if (filters.type && filters.type !== GROUP_TYPE_ALL) {
      params = params.set('type', filters.type);
    }
    if (filters.schoolId && filters.schoolId.trim()) {
      params = params.set('schoolId', filters.schoolId.trim());
    }

    return this.http
      .get<PaginatedGroups>(`${this.apiUrl}/groups`, { params })
      .pipe(catchError((error) => throwError(() => error)));
  }

  /** `GET /groups/{id}`. */
  getGroup(id: string): Observable<GroupEntity> {
    return this.http
      .get<GroupEntity>(`${this.apiUrl}/groups/${id}`)
      .pipe(catchError((error) => throwError(() => error)));
  }

  /** `POST /groups` (`groups:create`): 409 when the school already has this name. */
  createGroup(payload: CreateGroupPayload): Observable<GroupEntity> {
    return this.http
      .post<GroupEntity>(`${this.apiUrl}/groups`, payload)
      .pipe(catchError((error) => throwError(() => error)));
  }

  /** `PATCH /groups/{id}` (`groups:update`). */
  updateGroup(id: string, payload: UpdateGroupPayload): Observable<GroupEntity> {
    return this.http
      .patch<GroupEntity>(`${this.apiUrl}/groups/${id}`, payload)
      .pipe(catchError((error) => throwError(() => error)));
  }

  /** `DELETE /groups/{id}` (`groups:delete`, soft delete). */
  deleteGroup(id: string): Observable<void> {
    return this.http
      .delete<void>(`${this.apiUrl}/groups/${id}`)
      .pipe(catchError((error) => throwError(() => error)));
  }

  /** `GET /groups/{id}/members?page&limit&search`: one page of the roster. */
  getMembers(id: string, filters: Partial<GroupMemberListFilter> = {}): Observable<PaginatedGroupMembers> {
    let params = new HttpParams()
      .set('page', (filters.page ?? 1).toString())
      .set('limit', (filters.limit ?? 10).toString());

    if (filters.search && filters.search.trim()) {
      params = params.set('search', filters.search.trim());
    }

    return this.http
      .get<PaginatedGroupMembers>(`${this.apiUrl}/groups/${id}/members`, { params })
      .pipe(catchError((error) => throwError(() => error)));
  }

  /** `POST /groups/{id}/members` (`groups:manage_members`): all-or-nothing, reports who was already in. */
  addMembers(id: string, userIds: string[]): Observable<{ added: string[]; alreadyMembers: string[]; memberCount: number }> {
    return this.http
      .post<{ added: string[]; alreadyMembers: string[]; memberCount: number }>(`${this.apiUrl}/groups/${id}/members`, {
        userIds
      })
      .pipe(catchError((error) => throwError(() => error)));
  }

  /** `DELETE /groups/{id}/members/{userId}` (`groups:manage_members`). */
  removeMember(id: string, userId: string): Observable<void> {
    return this.http
      .delete<void>(`${this.apiUrl}/groups/${id}/members/${userId}`)
      .pipe(catchError((error) => throwError(() => error)));
  }

  /** Message of an API error, so the pages can show what the backend said. */
  extractErrorMessage(error: unknown, fallback = this.i18n.t('errors.unexpected')): string {
    if (error instanceof HttpErrorResponse) {
      if (error.error && typeof error.error === 'object') {
        const body = error.error as { message?: string | string[]; error?: string };
        if (Array.isArray(body.message)) return body.message.join('. ');
        if (typeof body.message === 'string') return body.message;
        if (typeof body.error === 'string') return body.error;
      }
      if (error.status === 401) return this.i18n.t('errors.signInRequired');
      if (error.status === 403) return this.i18n.t('errors.groupForbidden');
      if (error.status === 0) return this.i18n.t('errors.unreachable');
    }
    return fallback;
  }
}
