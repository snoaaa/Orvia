import { CommonModule, DOCUMENT } from '@angular/common';
import { Component, DestroyRef, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { RouterModule } from '@angular/router';
import { GoeyToastService } from 'goey-toast-angular';
import { EMPTY, Subject, catchError, forkJoin, map, switchMap } from 'rxjs';
import { I18nService } from '../../../core/i18n/i18n.service';
import { TranslatePipe } from '../../../core/i18n/translate.pipe';
import { PortalSessionService } from '../../../identity/services/portal-session.service';
import {
  ACCESS_SENTENCE_MAX_TARGETS,
  accessSentence
} from '../../document-access/models/access-sentence.util';
import { sessionGrants, sessionGrantsInSchool } from '../../shared/api-permissions.util';
import { localizedDocType, localizedFailureReason } from '../../shared/doc-i18n.util';
import {
  DOCUMENT_SEARCH_MAX_LENGTH,
  DocumentStatus,
  PROCESSING_STATUSES,
  PaginatedDocuments,
  SpaceDocument,
  lastIndexedAt
} from '../../space-documents/models/document.model';
import { SpaceDocumentService } from '../../space-documents/services/space-document.service';
import { SpaceEntity } from '../../spaces/models/space.model';
import { SpaceManagementService } from '../../spaces/services/space-management.service';
import { DocumentStatusBadgeComponent } from '../document-status-badge/document-status-badge.component';
import {
  ProcessingDetailsModalComponent,
  ProcessingDetailsTarget
} from '../processing-details-modal/processing-details-modal.component';
import { RetryProcessingButtonComponent } from '../retry-processing-button/retry-processing-button.component';

export type ProcessingTab = 'errors' | 'processing' | 'all';

/** Debounce of the search box, in milliseconds. */
export const OVERVIEW_SEARCH_DEBOUNCE_MS = 300;
/** How often the page refreshes while one of its documents is processing. */
export const OVERVIEW_REFRESH_MS = 5000;

const IN_PROGRESS: readonly DocumentStatus[] = [...PROCESSING_STATUSES] as DocumentStatus[];
const TAB_STATUSES: Record<ProcessingTab, readonly DocumentStatus[] | undefined> = {
  errors: ['error'],
  processing: IN_PROGRESS,
  all: undefined
};

/**
 * Processing overview (`/admin/documents`, #118): every document the user may manage, across spaces, by
 * processing state (Errors / Processing / All). The API scopes it: platform admins see every school, the
 * others their own school(s). Statuses refresh by themselves while a document of the page is processing,
 * and each status opens the processing details, with "Retry processing" for failed documents.
 */
@Component({
  selector: 'app-processing-overview',
  standalone: true,
  imports: [
    CommonModule,
    FormsModule,
    RouterModule,
    DocumentStatusBadgeComponent,
    ProcessingDetailsModalComponent,
    RetryProcessingButtonComponent,
    TranslatePipe
  ],
  templateUrl: './processing-overview.component.html',
  styleUrls: ['./processing-overview.component.scss']
})
export class ProcessingOverviewComponent {
  private readonly documentService = inject(SpaceDocumentService);
  private readonly spaceService = inject(SpaceManagementService);
  private readonly toast = inject(GoeyToastService, { optional: true });
  private readonly browserDocument = inject(DOCUMENT);
  private readonly destroyRef = inject(DestroyRef);
  readonly session = inject(PortalSessionService);
  readonly i18n = inject(I18nService);
  readonly failureReason = (reason: string | null | undefined) => localizedFailureReason(this.i18n, reason);

  readonly searchMaxLength = DOCUMENT_SEARCH_MAX_LENGTH;
  readonly maxAccessTargets = ACCESS_SENTENCE_MAX_TARGETS;
  readonly lastIndexedAt = lastIndexedAt;

  typeLabel(mimeType: string | null | undefined): string {
    return localizedDocType(this.i18n, mimeType);
  }

  accessSummaryText(
    summary: NonNullable<SpaceDocument['accessSummary']>,
    maxTargets?: number
  ): string {
    return accessSentence(summary, maxTargets, this.i18n.locale());
  }

  readonly tab = signal<ProcessingTab>('errors');
  /** Number of documents in error and in processing, shown on the tabs. */
  readonly errorCount = signal<number | null>(null);
  readonly processingCount = signal<number | null>(null);

  readonly documents = signal<SpaceDocument[]>([]);
  readonly total = signal(0);
  readonly currentPage = signal(1);
  readonly pageSize = signal(10);
  readonly totalPages = signal(1);
  readonly isInitialLoading = signal(true);
  readonly isUpdating = signal(false);
  readonly errorMessage = signal('');

  readonly searchInput = signal('');
  readonly searchTerm = signal('');

  /** Spaces of the listed documents, by id (null: could not be loaded). */
  readonly spaces = signal<ReadonlyMap<string, SpaceEntity | null>>(new Map());
  readonly detailsTarget = signal<ProcessingDetailsTarget | null>(null);
  private detailsSchoolId: string | null = null;

  readonly canUpload = computed(() => sessionGrants(this.session, 'documents:manage'));
  readonly hasProcessing = computed(() =>
    this.documents().some((d) => PROCESSING_STATUSES.has(d.currentVersion?.status ?? ''))
  );

  private readonly reload$ = new Subject<boolean>();
  private searchTimer?: ReturnType<typeof setTimeout>;
  private refreshTimer?: ReturnType<typeof setTimeout>;

  constructor() {
    // switchMap keeps only the answer of the latest request; errors are handled per request.
    this.reload$
      .pipe(
        switchMap((quiet) =>
          this.documentService
            .getDocuments({
              page: this.currentPage(),
              limit: this.pageSize(),
              q: this.searchTerm(),
              status: TAB_STATUSES[this.tab()]
            })
            .pipe(
              map((res) => ({ res, quiet })),
              catchError((error: unknown) => {
                this.showLoadError(error, quiet);
                return EMPTY;
              })
            )
        ),
        takeUntilDestroyed()
      )
      .subscribe(({ res, quiet }) => this.showPage(res, quiet));

    // Opens on the errors when there are any: they are what needs attention.
    this.loadCounts(true);

    const onVisibilityChange = () => {
      if (
        !this.browserDocument.hidden &&
        !this.isInitialLoading() &&
        !this.isUpdating() &&
        this.hasProcessing()
      ) {
        this.loadDocuments(true);
      }
    };
    this.browserDocument.addEventListener('visibilitychange', onVisibilityChange);
    this.destroyRef.onDestroy(() => {
      clearTimeout(this.searchTimer);
      clearTimeout(this.refreshTimer);
      this.browserDocument.removeEventListener('visibilitychange', onVisibilityChange);
    });
  }

  /**
   * Fetches the page (and the tab counts) again. `quiet` is the automatic refresh: no loading indicator
   * and no error message (it tries again later).
   */
  loadDocuments(quiet = false): void {
    clearTimeout(this.refreshTimer);
    if (!quiet) {
      this.applyTypedSearch();
      if (this.documents().length > 0) this.isUpdating.set(true);
      this.errorMessage.set('');
    }
    this.reload$.next(quiet);
    this.loadCounts(false);
  }

  selectTab(tab: ProcessingTab): void {
    if (tab === this.tab()) return;
    this.tab.set(tab);
    this.currentPage.set(1);
    this.loadDocuments();
  }

  onSearchChange(term: string): void {
    this.searchInput.set(term);
    clearTimeout(this.searchTimer);
    this.searchTimer = setTimeout(() => {
      this.searchTimer = undefined;
      if (this.searchInput() !== this.searchTerm()) this.loadDocuments();
    }, OVERVIEW_SEARCH_DEBOUNCE_MS);
  }

  changePageSize(size: number): void {
    this.pageSize.set(size);
    this.currentPage.set(1);
    this.loadDocuments();
  }

  goToPage(page: number): void {
    if (page < 1 || page > this.totalPages() || page === this.currentPage()) return;
    this.currentPage.set(page);
    this.loadDocuments();
  }

  space(doc: SpaceDocument): SpaceEntity | null | undefined {
    return this.spaces().get(doc.spaceId);
  }

  /**
   * Whether the user manages documents in the document's school (processing details and retry need it).
   * Until the space is known, the user's permissions in their active school decide.
   */
  canManage(doc: SpaceDocument): boolean {
    const schoolId = this.space(doc)?.schoolId;
    return schoolId
      ? sessionGrantsInSchool(this.session, schoolId, 'documents:manage')
      : sessionGrants(this.session, 'documents:manage');
  }

  openDetails(doc: SpaceDocument): void {
    this.detailsSchoolId = this.space(doc)?.schoolId ?? null;
    this.detailsTarget.set({ id: doc.id, title: doc.title });
  }

  closeDetails(): void {
    this.detailsTarget.set(null);
  }

  /** Whether the open details dialog may offer "Retry processing". */
  canRetryDetails(): boolean {
    return this.detailsSchoolId
      ? sessionGrantsInSchool(this.session, this.detailsSchoolId, 'documents:manage')
      : sessionGrants(this.session, 'documents:manage');
  }

  /** Counts of the Errors and Processing tabs; `pickTab` opens on Errors only when there are some. */
  private loadCounts(pickTab: boolean): void {
    const count = (status: readonly DocumentStatus[]) =>
      this.documentService.getDocuments({ page: 1, limit: 1, status });
    forkJoin({ errors: count(['error']), processing: count(IN_PROGRESS) })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: ({ errors, processing }) => {
          this.errorCount.set(errors.total);
          this.processingCount.set(processing.total);
          if (pickTab) this.openOn(errors.total > 0 ? 'errors' : 'all');
        },
        error: () => {
          // The counts are a convenience: the list itself still loads (and reports its own errors).
          this.errorCount.set(null);
          this.processingCount.set(null);
          if (pickTab) this.openOn('errors');
        }
      });
  }

  private openOn(tab: ProcessingTab): void {
    this.tab.set(tab);
    this.currentPage.set(1);
    clearTimeout(this.refreshTimer);
    this.reload$.next(false);
  }

  /** Applies the typed search before a request; a new search starts from the first page. */
  private applyTypedSearch(): void {
    clearTimeout(this.searchTimer);
    this.searchTimer = undefined;
    if (this.searchInput() !== this.searchTerm()) {
      this.searchTerm.set(this.searchInput());
      this.currentPage.set(1);
    }
  }

  private showPage(res: PaginatedDocuments, quiet: boolean): void {
    const totalPages = res.totalPages || Math.ceil(res.total / res.limit) || 1;
    // A page past the end (documents retried or deleted meanwhile): show the last page instead.
    if (res.data.length === 0 && res.total > 0 && res.page > totalPages) {
      this.currentPage.set(totalPages);
      this.loadDocuments(quiet);
      return;
    }
    this.documents.set(res.data);
    this.total.set(res.total);
    this.currentPage.set(res.page);
    this.pageSize.set(res.limit);
    this.totalPages.set(totalPages);
    this.isInitialLoading.set(false);
    this.isUpdating.set(false);
    this.errorMessage.set('');
    this.loadSpaces(res.data);
    this.scheduleRefresh();
  }

  private showLoadError(error: unknown, quiet: boolean): void {
    this.isInitialLoading.set(false);
    this.isUpdating.set(false);
    if (quiet) {
      this.scheduleRefresh();
      return;
    }
    const isFr = this.i18n.locale() === 'fr';
    const message = this.documentService.errorMessage(
      error,
      isFr ? 'Impossible de charger les documents.' : 'Failed to load the documents.'
    );
    this.errorMessage.set(message);
    this.toast?.error(isFr ? 'Impossible de charger les documents' : 'Failed to load documents', {
      description: message
    });
  }

  /** Loads the spaces of the page that are not known yet, once each. */
  private loadSpaces(docs: readonly SpaceDocument[]): void {
    const known = this.spaces();
    const missing = [...new Set(docs.map((d) => d.spaceId))].filter((id) => !known.has(id));
    for (const id of missing) {
      // Marked first, so a refresh before the answer does not ask again.
      this.spaces.update((map) => new Map(map).set(id, null));
      this.spaceService
        .getSpace(id)
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe({
          next: (space) => this.spaces.update((map) => new Map(map).set(id, space)),
          error: () => undefined
        });
    }
  }

  private scheduleRefresh(): void {
    clearTimeout(this.refreshTimer);
    if (!this.hasProcessing()) return;
    this.refreshTimer = setTimeout(() => {
      if (!this.browserDocument.hidden) this.loadDocuments(true);
    }, OVERVIEW_REFRESH_MS);
  }
}
