import { HttpClient, HttpErrorResponse, HttpParams } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { EMPTY, Observable, catchError, expand, reduce, throwError } from 'rxjs';
import { environment } from 'src/environments/environment';
import {
  ActiveSession,
  AssignableRoleOption,
  InviteUserPayload,
  PaginatedUsers,
  SchoolSummaryOption,
  UpdateUserPayload,
  UserEntity,
  UserListFilter
} from '../models/user.model';

@Injectable({
  providedIn: 'root'
})
export class UserManagementService {
  private readonly http = inject(HttpClient);
  private readonly apiUrl = environment.apiUrl;

  /**
   * Fetches paginated users with optional search, school, role, and status filters.
   */
  getUsers(filters: Partial<UserListFilter> = {}): Observable<PaginatedUsers> {
    let params = new HttpParams()
      .set('page', (filters.page ?? 1).toString())
      .set('limit', (filters.limit ?? 10).toString());

    if (filters.status && filters.status !== 'ALL') {
      params = params.set('status', filters.status.toUpperCase());
    }
    if (filters.search && filters.search.trim()) {
      params = params.set('search', filters.search.trim());
    }
    if (filters.schoolId && filters.schoolId.trim()) {
      params = params.set('schoolId', filters.schoolId.trim());
    }
    if (filters.excludeGroupId && filters.excludeGroupId.trim()) {
      params = params.set('excludeGroupId', filters.excludeGroupId.trim());
    }
    if (filters.role && filters.role !== 'ALL' && filters.role.trim()) {
      params = params.set('role', filters.role.trim());
    }
    if (filters.sortBy) {
      params = params.set('sortBy', filters.sortBy);
    }
    if (filters.sortOrder) {
      params = params.set('sortOrder', filters.sortOrder);
    }

    return this.http.get<PaginatedUsers>(`${this.apiUrl}/identity/users`, { params }).pipe(
      catchError((error) => {
        return throwError(() => error);
      })
    );
  }

  /**
   * Fetches a single user by ID.
   */
  getUserById(id: string): Observable<UserEntity> {
    return this.http.get<UserEntity>(`${this.apiUrl}/users/${id}`).pipe(
      catchError((error) => {
        return throwError(() => error);
      })
    );
  }

  /**
   * Updates user profile fields (`fullName`, `email`) via `PATCH /users/:id`.
   * Account status cannot be changed through this endpoint (#95).
   */
  updateUser(id: string, payload: UpdateUserPayload): Observable<UserEntity> {
    const cleanPayload: UpdateUserPayload = {
      ...(payload.fullName !== undefined ? { fullName: payload.fullName } : {}),
      ...(payload.email !== undefined ? { email: payload.email } : {})
    };
    return this.http.patch<UserEntity>(`${this.apiUrl}/users/${id}`, cleanPayload).pipe(
      catchError((error) => {
        return throwError(() => error);
      })
    );
  }

  /**
   * Suspends a user account and immediately revokes all their active sessions
   * via the dedicated `PATCH /users/:id/suspend` endpoint (#95).
   */
  suspendUser(id: string): Observable<UserEntity> {
    return this.http.patch<UserEntity>(`${this.apiUrl}/users/${id}/suspend`, {}).pipe(
      catchError((error) => {
        return throwError(() => error);
      })
    );
  }

  /**
   * Reactivates a suspended user account via the dedicated
   * `PATCH /users/:id/reactivate` endpoint (#95).
   */
  reactivateUser(id: string): Observable<UserEntity> {
    return this.http.patch<UserEntity>(`${this.apiUrl}/users/${id}/reactivate`, {}).pipe(
      catchError((error) => {
        return throwError(() => error);
      })
    );
  }

  /**
   * Fetches the roles the current administrator is permitted to assign (#94).
   */
  getAssignableRoles(schoolId?: string): Observable<AssignableRoleOption[]> {    let params = new HttpParams();
    if (schoolId && schoolId.trim()) {
      params = params.set('schoolId', schoolId.trim());
    }
    return this.http
      .get<AssignableRoleOption[]>(`${this.apiUrl}/assignments/assignable-roles`, { params })
      .pipe(catchError((error) => throwError(() => error)));
  }

  /**
   * Invites a user (#58): `POST /identity/users/invite`.
   *
   * The user is created with status `INVITED` and no password (they join with Google). The API checks the
   * email domain against the school's allowed domains (400 with the domain named), refuses a duplicate
   * address (409), and puts the user in the optional group through their school assignment.
   */
  inviteUser(payload: InviteUserPayload): Observable<UserEntity> {
    return this.http.post<UserEntity>(`${this.apiUrl}/identity/users/invite`, payload).pipe(
      catchError((error) => {
        return throwError(() => error);
      })
    );
  }

  /**
   * Re-sends the invitation email to an `INVITED` user (`POST /identity/users/:id/resend-invite`).
   * For invited administrators this invalidates previous unused setup links and returns a fresh token.
   */
  resendInvitation(id: string): Observable<UserEntity> {
    return this.http
      .post<UserEntity>(`${this.apiUrl}/identity/users/${encodeURIComponent(id)}/resend-invite`, {})
      .pipe(
        catchError((error) => {
          return throwError(() => error);
        })
      );
  }

  /**
   * Fetches all schools visible to the current administrator (across pages).
   */
  getSchools(): Observable<SchoolSummaryOption[]> {
    const fetchPage = (page: number) => {
      const params = new HttpParams().set('page', String(page)).set('limit', '100');
      return this.http.get<{ data: SchoolSummaryOption[]; page?: number; totalPages?: number }>(
        `${this.apiUrl}/schools`,
        { params }
      );
    };

    return fetchPage(1).pipe(
      expand((res) => (res.page && res.totalPages && res.page < res.totalPages ? fetchPage(res.page + 1) : EMPTY)),
      reduce((all, res) => [...all, ...(res.data ?? [])], [] as SchoolSummaryOption[]),
      catchError((error) => throwError(() => error))
    );
  }

  /**
   * Assigns or updates a user's role in a school (`PATCH /identity/users/:id/role`).
   */
  assignRole(userId: string, schoolId: string, role: string): Observable<UserEntity> {
    return this.http
      .patch<UserEntity>(`${this.apiUrl}/identity/users/${userId}/role`, { schoolId, role })
      .pipe(catchError((error) => throwError(() => error)));
  }

  /**
   * Grants or revokes document-management rights for a staff member in a school (§4.5, #88, #94).
   */
  setDocumentManagement(userId: string, schoolId: string, granted: boolean): Observable<UserEntity> {
    return this.http
      .post<UserEntity>(`${this.apiUrl}/users/${userId}/document-management`, {
        schoolId,
        granted
      })
      .pipe(catchError((error) => throwError(() => error)));
  }

  /**
   * Fetches the user's active sessions and registered devices.
   */
  getUserSessions(userId: string): Observable<ActiveSession[]> {
    return this.http.get<ActiveSession[]>(`${this.apiUrl}/identity/users/${userId}/sessions`).pipe(
      catchError((error) => {
        return throwError(() => error);
      })
    );
  }

  /**
   * Revokes a single session for the specified user.
   */
  revokeSession(userId: string, sessionId: string): Observable<void> {
    return this.http.delete<void>(`${this.apiUrl}/identity/users/${userId}/sessions/${sessionId}`).pipe(
      catchError((error) => {
        return throwError(() => error);
      })
    );
  }

  /**
   * Revokes all active sessions for the specified user (e.g. account compromised).
   */
  revokeAllSessions(userId: string): Observable<{ revoked: number }> {
    return this.http.delete<{ revoked: number }>(`${this.apiUrl}/identity/users/${userId}/sessions`).pipe(
      catchError((error) => {
        return throwError(() => error);
      })
    );
  }

  /**
   * Extracts clean, human-readable error messages from NestJS backend responses.
   */
  extractErrorMessage(error: unknown, fallback: string = 'An unexpected error occurred'): string {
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
      if (error.status === 401) {
        return 'Authentication required. Please sign in to access user management.';
      }
      if (error.status === 403) {
        return 'Permission denied: You do not have sufficient rights or school scope for this action.';
      }
      if (error.status === 404) {
        return 'The requested resource was not found.';
      }
      if (error.status === 409) {
        return 'Conflict: An account with this email address already exists.';
      }
      if (error.status === 0) {
        return 'Unable to reach API server. Please verify the backend is running.';
      }
    }
    return fallback;
  }
}
