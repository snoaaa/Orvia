import { HttpClient, HttpParams } from '@angular/common/http';
import { Injectable } from '@angular/core';
import { Observable } from 'rxjs';
import { environment } from 'src/environments/environment';
import {
  ArFiche,
  ArFichePayload,
  ArFichesQuery,
  ArFicheSummary,
  ArIntervention,
  ArInterventionsQuery,
  Paginated
} from '../models/ar.models';

/** Portal API client for AR assistance management (`ar:manage`): fiches/steps/markers and interventions. */
@Injectable({ providedIn: 'root' })
export class ArService {
  private readonly apiUrl = environment.apiUrl;

  constructor(private readonly http: HttpClient) {}

  /** Spaces offered when creating a fiche (the API scopes the list to the caller's schools). */
  listSpaces(): Observable<{ data: Array<{ id: string; name: string }> }> {
    return this.http.get<{ data: Array<{ id: string; name: string }> }>(`${this.apiUrl}/documents/spaces`, {
      params: new HttpParams().set('limit', '100')
    });
  }

  listFiches(query: ArFichesQuery = {}): Observable<Paginated<ArFicheSummary>> {
    return this.http.get<Paginated<ArFicheSummary>>(`${this.apiUrl}/ar/fiches`, {
      params: this.toParams(query)
    });
  }

  getFiche(id: string): Observable<ArFiche> {
    return this.http.get<ArFiche>(`${this.apiUrl}/ar/fiches/${encodeURIComponent(id)}`);
  }

  createFiche(payload: ArFichePayload): Observable<ArFiche> {
    return this.http.post<ArFiche>(`${this.apiUrl}/ar/fiches`, payload);
  }

  updateFiche(id: string, payload: ArFichePayload): Observable<ArFiche> {
    return this.http.patch<ArFiche>(`${this.apiUrl}/ar/fiches/${encodeURIComponent(id)}`, payload);
  }

  deleteFiche(id: string): Observable<void> {
    return this.http.delete<void>(`${this.apiUrl}/ar/fiches/${encodeURIComponent(id)}`);
  }

  uploadReferenceImage(id: string, file: File): Observable<ArFiche> {
    const form = new FormData();
    form.append('file', file, file.name);
    return this.http.post<ArFiche>(`${this.apiUrl}/ar/fiches/${encodeURIComponent(id)}/reference-image`, form);
  }

  deleteReferenceImage(id: string): Observable<ArFiche> {
    return this.http.delete<ArFiche>(`${this.apiUrl}/ar/fiches/${encodeURIComponent(id)}/reference-image`);
  }

  listInterventions(query: ArInterventionsQuery = {}): Observable<Paginated<ArIntervention>> {
    return this.http.get<Paginated<ArIntervention>>(`${this.apiUrl}/ar/interventions`, {
      params: this.toParams(query)
    });
  }

  getIntervention(id: string): Observable<ArIntervention> {
    return this.http.get<ArIntervention>(`${this.apiUrl}/ar/interventions/${encodeURIComponent(id)}`);
  }

  /** Absolute URL of an image path returned by the API (`referenceImageUrl`, `photoUrl`), or null. */
  mediaUrl(path: string | null | undefined): string | null {
    if (!path) return null;
    return path.startsWith('http') ? path : `${this.apiUrl}${path}`;
  }

  /**
   * Loads a protected image (`referenceImageUrl`, `photoUrl`) through HttpClient so the auth interceptor
   * attaches the bearer token (a plain `<img src>` cannot send it). Returns null when there is no image.
   */
  imageBlob(path: string | null | undefined): Observable<Blob> | null {
    const url = this.mediaUrl(path);
    return url ? this.http.get(url, { responseType: 'blob' }) : null;
  }

  private toParams(query: object): HttpParams {
    let params = new HttpParams();
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined && value !== null && value !== '') {
        params = params.set(key, String(value));
      }
    }
    return params;
  }
}
