# Decision Note: Server-Side User Context & Access Filter Construction (`#219`)

- **Status**: Accepted (`#219`)
- **Spec Reference**: `docs/eng_Projet_DeveloppementMobile_Architecture web avance_Inge_4_ISI version2.pdf` (§4.7)
- **Shared Visibility Authority**: [`space-visibility.util.ts`](../../api/src/documents/utils/space-visibility.util.ts), [`document-visibility.util.ts`](../../api/src/documents/utils/document-visibility.util.ts), [`active-space.util.ts`](../../api/src/documents/utils/active-space.util.ts)

## Context

In Orvia, document authorization combines school assignments, role permissions, group/class memberships (both `group_members` and `user_assignments.group_id`), guest exclusions (`PARENT_GUEST` never inherits school-wide rules), active non-deleted spaces/documents, and `available` processed document versions. Client applications must never be trusted to supply or widen search filters or bypass empty-access checks.

## Decisions

1. **Server-Derived `RagAccessFilter` & Intersected Spaces ([`RagAccessFilterService`](../../api/src/rag-client/rag-access-filter.service.ts))**
   - Computes `schoolIds`, `roleNames`, active non-deleted `groupIds` (combining `group_members` and `user_assignments.group_id`), `allowAllSchools`, and permitted `authorizedSpaceIds` strictly from `@CurrentUser()` (`AuthenticatedUser` rebuilt on every request by [`AuthUserService`](../../api/src/auth/services/auth-user.service.ts)) and Prisma visibility queries built from [`buildVisibilityContext`](../../api/src/documents/utils/space-visibility.util.ts), `buildVisibleSpacesWhere`, `buildPublishedDocumentWhere`, `ACTIVE_SPACE`, `ACTIVE_DOCUMENT`, and `AVAILABLE_STATUS`.
   - Any space IDs requested by the client in `AskQuestionDto.spaceIds` are strictly intersected against active, visible spaces that contain at least one non-deleted `available` document visible to the caller. Unknown, deleted, draft-only, other-school, or other-class spaces are silently dropped.
   - `AskQuestionDto` enforces `forbidNonWhitelisted: true`, returning HTTP `400` if a client attempts to pass `accessFilter`, `allowAllSchools`, roles, or extra properties in the HTTP body.

2. **Zero-Retrieval Short-Circuit on Empty Access**
   - When the caller holds no active visibility scope or zero candidate spaces remain after server-side intersection (`!hasAccess`), [`ConversationsService.queryRagWithUserContext`](../../api/src/conversations/services/conversations.service.ts) returns a clear bilingual refusal (`notEnoughEvidence: true`, `citations: []`, `modelUsed: "policy-no-access"`) without calling `RagService.query(...)`.

3. **Conversation Context Attachment (`language`, `recentTurns`, `rollingSummary`)**
   - Resolves `language` (`'fr' | 'en'`) from the primary permitted space (`Space.language`).
   - Loads completed non-deleted turns ordered chronologically, slicing up to `20` recent turns (`recentTurns`) and condensing older turns outside the window into `rollingSummary` (`<= 4000` characters) within the `1.0` contract schema bounds.

4. **Content-Free Filter Hash Logging (`accessFilterSha256`)**
   - [`hashRagAccessFilter`](../../api/src/rag-client/rag-access-filter.service.ts) hashes canonical sorted `userId`, `allowAllSchools`, `schoolIds`, `roleNames`, `groupIds`, and `spaceIds` with SHA-256.
   - Stage logs record `accessFilterSha256`, `hasAccess`, and scalar counts (`spaceCount`, `recentTurnsCount`), never plaintext ACL identifiers or roles. [`log-redaction.ts`](../../api/src/common/observability/log-redaction.ts) also adds `accessFilter` / `access_filter` to `SENSITIVE_TEXT_FIELDS` as defense-in-depth.

## Corpus search (`#281`)

`GET /search` calls `POST /internal/v1/search` with two bounds: the caller's access filter, and the ids of the documents they may read (`documentIds`, up to 1000), computed from the rules of `GET /documents`. Every hit is then checked again in the database (document and version), because the index follows a change a few seconds later.

`accessFilter.managedSchoolIds` lists the schools where the caller manages documents: the index then also returns published documents shared only with a class, a role or a person of those schools. Drafts stay excluded. The chat does not send this field.
