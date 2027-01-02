import { HttpClient, HttpErrorResponse, HttpParams } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable, catchError, throwError } from 'rxjs';
import { environment } from 'src/environments/environment';
import { I18nService } from '../../../core/i18n/i18n.service';
import {
  CreateSchoolPayload,
  PaginatedSchools,
  SCHOOL_STATUS_ALL,
  SchoolEntity,
  SchoolListFilter,
  UpdateSchoolPayload
} from '../models/school.model';

/**
 * Schools of the platform (`GET /schools`, #53).
 *
 * The list is school-scoped by the API: a platform admin reads every school, a school admin only their
 * own. Deactivating and reactivating need `schools:delete` (platform admins only), which the page uses to
 * hide those actions.
 */
@Injectable({
  providedIn: 'root'
})
export class SchoolManagementService {
  private readonly http = inject(HttpClient);
  private readonly i18n = inject(I18nService);
  private readonly apiUrl = environment.apiUrl;

  /** `GET /schools?page&limit&status&search` (Section 4.5). */
  getSchools(filters: Partial<SchoolListFilter> = {}): Observable<PaginatedSchools> {
    let params = new HttpParams()
      .set('page', (filters.page ?? 1).toString())
      .set('limit', (filters.limit ?? 10).toString());

    if (filters.status && filters.status !== SCHOOL_STATUS_ALL) {
      params = params.set('status', filters.status);
    }
    if (filters.search && filters.search.trim()) {
      params = params.set('search', filters.search.trim());
    }

    return this.http
      .get<PaginatedSchools>(`${this.apiUrl}/schools`, { params })
      .pipe(catchError((error) => throwError(() => error)));
  }

  /** `GET /schools/{id}`. */
  getSchoolById(id: string): Observable<SchoolEntity> {
    return this.http
      .get<SchoolEntity>(`${this.apiUrl}/schools/${id}`)
      .pipe(catchError((error) => throwError(() => error)));
  }

  /** `POST /schools` (platform admin, `schools:create`): 409 when the name or a domain is taken. */
  createSchool(payload: CreateSchoolPayload): Observable<SchoolEntity> {
    return this.http
      .post<SchoolEntity>(`${this.apiUrl}/schools`, payload)
      .pipe(catchError((error) => throwError(() => error)));
  }

  /** `PATCH /schools/{id}` (`schools:update`; a school admin only for their own school). */
  updateSchool(id: string, payload: UpdateSchoolPayload): Observable<SchoolEntity> {
    return this.http
      .patch<SchoolEntity>(`${this.apiUrl}/schools/${id}`, payload)
      .pipe(catchError((error) => throwError(() => error)));
  }

  /** `PATCH /schools/{id}/deactivate` (platform admin, `schools:delete`). */
  deactivateSchool(id: string): Observable<SchoolEntity> {
    return this.http
      .patch<SchoolEntity>(`${this.apiUrl}/schools/${id}/deactivate`, {})
      .pipe(catchError((error) => throwError(() => error)));
  }

  /** `PATCH /schools/{id}/reactivate` (platform admin, `schools:delete`). */
  reactivateSchool(id: string): Observable<SchoolEntity> {
    return this.http
      .patch<SchoolEntity>(`${this.apiUrl}/schools/${id}/reactivate`, {})
      .pipe(catchError((error) => throwError(() => error)));
  }

  /** Message of an API error, so the page can show what the backend said (same shape as the other screens). */
  extractErrorMessage(error: unknown, fallback = this.i18n.t('errors.unexpected')): string {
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
        return this.i18n.t('errors.signInRequired');
      }
      if (error.status === 403) {
        return this.i18n.t('errors.schoolForbidden');
      }
      if (error.status === 0) {
        return this.i18n.t('errors.unreachable');
      }
    }
    return fallback;
  }
}
