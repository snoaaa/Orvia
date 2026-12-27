# Orvia — Google Play Console Submission & Closed Testing Pack

This guide contains everything generated and verified for submitting **Orvia** (`com.wamdp.orvia`) from **Draft** to **Closed Testing** (and later **Production**) on your personal Google Play Console account.

---

## 1. Before You Upload to Closed Testing — 3 Critical External Actions

Everything in the app, legal pages, signing keystore, icons, feature graphic, and screenshots is ready. Because `api/` is not yet deployed to a public HTTPS domain, complete these 3 external steps before inviting your 12 closed testers:

1. **Expose the Orvia Backend (`api/`) at a Public HTTPS URL**
   - Production builds strictly enforce `android:usesCleartextTraffic="false"` (`mobile/plugins/with-cleartext-http.js`). Local HTTP URLs (`http://localhost:8084` / LAN IPs) will not connect from external tester phones.
   - Once your API is reachable at `https://api.your-domain.tld`, rebuild the `.aab` in one command:
     ```powershell
     powershell -NoProfile -ExecutionPolicy Bypass -File d:\Projects\Orvia\mobile\scripts\build-play-aab.ps1 -ApiUrl "https://api.your-domain.tld"
     ```
2. **Add Play App Signing's SHA-1 to Google Cloud OAuth (Project `797083439604`)**
   - Orvia uses `react-native-nitro-google-signin` with Web Client ID:
     `797083439604-e83554drlntk5kb08ejjpmj2ls29uv94.apps.googleusercontent.com`
   - As soon as you upload your first `.aab` to Play Console and enroll in **Play App Signing**, copy your **App signing key certificate SHA-1** from:
     **Play Console -> Test and release -> Setup -> App signing**
   - In Google Cloud Console (same project `797083439604`), add an **Android OAuth 2.0 Client ID** with:
     - Package name: `com.wamdp.orvia`
     - SHA-1 #1: **Play App Signing key SHA-1** (for Play Store downloads)
     - SHA-1 #2: `DE:E9:0A:81:97:CC:AC:BC:34:06:6E:D7:04:6D:A6:51:8F:BD:A5:F2` (for local `.aab`/APK sideload testing with the upload key)
3. **Pre-Invite Test Accounts & Google Reviewer Account in Orvia Admin**
   - Mobile login is invite-only via Google Sign-In (`Admin` accounts are web-only; mobile accepts invited student, staff, or guest accounts).
   - Invite every closed tester's Gmail address **and** a dedicated Google reviewer account in Orvia Admin Console, assigned to a sample school and at least one readable document space with sample PDFs/documents so reviewers can test chat, citations, corpus search, and the document viewer.

---

## 2. Live Hosted Legal & Support URLs (GitHub Pages)

Already deployed on branch `gh-pages` and served over HTTPS via GitHub Pages (`https://snoaaa.github.io/Orvia/`):

| Purpose in Play Console | Live URL | Source File |
|---|---|---|
| Privacy Policy URL | `https://snoaaa.github.io/Orvia/privacy-policy.html` | `docs/play-console/site/privacy-policy.html` |
| Account / Data Deletion URL (Data Safety) | `https://snoaaa.github.io/Orvia/account-deletion.html` | `docs/play-console/site/account-deletion.html` |
| App Support / Developer Website | `https://snoaaa.github.io/Orvia/support.html` | `docs/play-console/site/support.html` |
| Landing / Portal Index | `https://snoaaa.github.io/Orvia/` | `docs/play-console/site/index.html` |

Inside the mobile app (`mobile/src/config/legal.ts`), **Settings -> Privacy Policy** and **Profile -> Delete Account** already open these live URLs via `expo-web-browser`.

---

## 3. Release Build & Signing Details

- **Application ID / Package**: `com.wamdp.orvia`
- **Version**: `1.0.0` (`versionCode: 1`)
- **URL Scheme**: `orvia`
- **SDK Targets (Expo SDK 55)**: `minSdkVersion 24`, `compileSdkVersion 37` (`android-37.0`), `targetSdkVersion 36` (verified in merged release manifest; meets Google Play Android 15 / API 35 requirement)
- **Permissions Blocked**: `android.permission.RECORD_AUDIO` and `android.permission.READ_MEDIA_VIDEO` stripped (`tools:node="remove"`, `expo-image-picker` `microphonePermission: false`); `READ_MEDIA_IMAGES` absent (uses Android Photo Picker); storage permissions bounded to `maxSdkVersion="32"`
- **Cleartext HTTP**: Disabled in production (`android:usesCleartextTraffic="false"` verified in merged release manifest)
- **Signed Release AAB Path (local, gitignored)**: `docs/play-console/build/orvia-release.aab`
  - **Built & Verified Size**: `76.27 MB` (`79,975,673` bytes, includes `#133` Keystore session persistence & silent refresh)
  - **AAB File SHA-256**: `08ABEBB4D781AE34AB17D7AF5C0CDC5FC86625DA1B30AB6B1AB0B27CB257115A`
  - **Signature Verified**: `jarsigner -verify` -> `jar verified.` (`SHA384withRSA`, `CN=Orvia, OU=Mobile, O=Orvia, L=Paris, ST=Ile-de-France, C=FR`)
- **Upload Keystore (local only, gitignored)**: `mobile/orvia-upload.jks`
  - **Alias**: `orvia-upload`
  - **Credentials File (gitignored)**: `mobile/keystore.properties` (back up `orvia-upload.jks` and `keystore.properties` securely off-machine!)
  - **Upload Key SHA-1**: `DE:E9:0A:81:97:CC:AC:BC:34:06:6E:D7:04:6D:A6:51:8F:BD:A5:F2`
  - **Upload Key SHA-256**: `F6:52:C8:4A:A0:F6:D1:FB:BD:E5:FA:B0:10:50:78:74:39:94:54:B5:6E:58:B5:2D:92:FE:22:CE:9E:71:90:B7`

---

## 4. Play Console -> Monitor and improve -> Policy and programs -> App content

Complete every declaration card in **App content** using these exact answers:

### A. Privacy policy
- **Privacy policy URL**: `https://snoaaa.github.io/Orvia/privacy-policy.html`

### B. App access
- Select: **All or some functionality in my app is restricted**
- Add instructions (e.g. `Institutional Google Sign-In`):
  - **Instruction Name**: `Google Sign-In Reviewer Account`
  - **Username / Email**: `<your dedicated reviewer Gmail address pre-invited in Orvia>`
  - **Password**: `<password for that reviewer Google account>` (note: provide a dedicated non-personal Google test account created solely for Play review, pre-invited as a Student/Staff user in Orvia with access to at least one Space containing sample PDFs, and disable strict 2FA prompts or provide 8-digit backup codes if needed)
  - **Any other information**:
    > Orvia is an invite-only academic assistant for participating institutions. Sign in on the opening screen by tapping "Continue with Google" using the pre-invited Google account above. Once signed in, you can ask questions with document citations in Chat, search documents in Search, switch document spaces in Spaces, browse/open documents in the PDF/image viewer, and manage profile/language/theme in Settings.

### C. Ads
- Select: **No, my app does not contain ads**

### D. Content rating (IARC Questionnaire)
- **Category**: **Reference, News, or Educational** (or Utility / Productivity / Educational)
- **Primary answers**:
  - Violence / Gore / Sexual Content / Profanity / Controlled Substances / Gambling: **No**
  - Does the app allow users to interact or exchange content with other users? **No** (private assistant chat scoped to authorized school documents; no public user-to-user messaging or social feed)
  - Does the app share the user's current physical location with other users? **No**
  - Does the app allow purchasing digital goods? **No**
  - Is the app primarily a web browser or search engine? **No**
  - Does the app generate responses using AI? **Yes** — AI answers are strictly grounded in institutional documents and include source citations + a user **Report** action (`Report answer` modal for inaccurate/hallucinated/inappropriate outputs).

### E. Target audience and content
- **Target age groups**: Select **18 and over** (and optionally **13–15**, **16–17** for secondary/university institutional students; **do NOT select Under 13 / Children**, otherwise the Families Policy and Teacher Approved questionnaires apply).
- **Could your store listing unintentionally appeal to children?** -> **No**.

### F. News apps
- **Is your app a news app?** -> **No**

### G. COVID-19 contact tracing and status apps
- **Answer**: **My app is not a publicly available COVID-19 contact tracing or status app**

### H. Data safety
- **Does your app collect or share any of the required user data types?** -> **Yes**
- **Is all of the user data collected by your app encrypted in transit?** -> **Yes** (`usesCleartextTraffic="false"`, HTTPS/TLS in production)
- **Which of the following methods of account creation does your app support?**
  - Select **OAuth** (Google Sign-In; note: accounts are pre-provisioned/invited by school administrators, no open public password registration in-app).
- **Add a link that users can use to request that their account and associated data is deleted**:
  - URL: `https://snoaaa.github.io/Orvia/account-deletion.html`
- **Data types collected** (check these items in Play Console; **Collected: Yes**, **Shared: No**, **Processed ephemerally: No** [unless noted], **Required** for account/core features, **Users can't choose** when required by institutional login, OR **Optional** for camera/document uploads):

| Category | Data Type | Collected / Shared | Required or Optional | Purpose |
|---|---|---|---|---|
| **Personal info** | **Name** | Collected: Yes / Shared: No | Required | App functionality (display name & nickname synced via `PATCH /profile`), Account management |
| **Personal info** | **Email address** | Collected: Yes / Shared: No | Required | App functionality, Account management (Google OpenID link & school authorization) |
| **Personal info** | **User IDs** | Collected: Yes / Shared: No | Required | App functionality, Account management, Security/Fraud prevention (`google_sub`, account UUID) |
| **Messages** | **Other in-app messages** *(or Photos/Files below)* — chat prompts & conversation history | Collected: Yes / Shared: No | Required (for chat) | App functionality (answering questions with cited institutional sources & history sync) |
| **Photos and videos** | **Photos** | Collected: Yes / Shared: No | Optional (permission only when manager uploads/captures a document image or avatar) | App functionality |
| **Files and docs** | **Files and docs** | Collected: Yes / Shared: No | Optional | App functionality |
| **App info and performance** | **Other app performance data** / server request diagnostics (IP, timestamps) | Collected: Yes / Shared: No | Required | App functionality, Fraud prevention, security, and compliance (rate limiting & institutional audit logs) |
| **Device or other IDs** | **Device or other IDs** | Collected: Yes / Shared: No | Required | App functionality, Account management, Fraud prevention, security, and compliance (per-install `deviceId` stored in Android Keystore for refresh-token rotation) |

> **Do NOT declare**: Location (Orvia does not collect GPS location), Audio/Voice recordings (`RECORD_AUDIO` removed), Contacts, Calendar, Health & fitness, Financial info, Web browsing history, Advertising ID (Orvia uses no ads SDK).

### I. Government apps
- **Is your app developed by or on behalf of a government?** -> **No**

### J. Financial features
- Select: **My app doesn't provide any financial features**

### K. Health apps
- Select: **My app does not have any health features**

### L. Generative AI / AI-generated content (if prompted)
- Select: **Yes** (uses RAG + LLM inference to answer questions grounded in institutional documents).
- Point out in-app safeguards implemented in Orvia:
  - Strict refusal state ("Not enough evidence") when authorized documents lack verifiable support.
  - Inline source citations linked directly to document page & excerpt.
  - In-app **Report** action on every generated response (`ReportModal`: `hallucination`, `incorrect_citation`, `incomplete`, `irrelevant`, `toxic`, `other`) routed to school administrators.

---

## 5. Main Store Listing — Ready-to-Paste Copy (EN & FR)

### Basic App Details
- **Default language**: `English (United States) – en-US` (also add translation `French – fr-FR`)
- **App category**: **Education** (or **Productivity**)
- **Tags**: Education, AI assistant, Document search, Study tools
- **Developer contact email**: `ab.noumsi@gmail.com`
- **Website**: `https://snoaaa.github.io/Orvia/`

### English (`en-US`) Store Listing
- **App name** (<= 30 chars):
  `Orvia` *(5 chars)* — or `Orvia: School AI Assistant` *(26 chars)*
- **Short description** (<= 80 chars — **72 chars**):
  `Cited AI answers from your school's official documents and study spaces.`
- **Full description** (<= 4,000 chars):
  > **Orvia** is your institution's document-grounded AI assistant — built for students, faculty, and academic teams who need trustworthy answers with verifiable proof.
  >
  > Instead of guessing from unverified web sources, Orvia retrieves information exclusively from the spaces and official documents your school has shared with you, citing the exact source file and page for every claim.
  >
  > **Key Features**
  > - **Verifiable Cited Answers**: Ask questions naturally in English or French and inspect inline citations backed by exact excerpts, page numbers, and highlighted document regions.
  > - **Zero-Fabrication Refusal**: When your authorized documents do not contain enough evidence, Orvia clearly tells you rather than inventing sources.
  > - **Full-Text Corpus Search**: Search across titles, courses, and matching document passages, then jump straight to the referenced page.
  > - **Built-In Document Viewer**: Open PDFs and document images cleanly inside the app with page navigation and zoom.
  > - **Organized Document Spaces**: Browse spaces provisioned for your courses, departments, or research groups.
  > - **Conversation History & Actions**: Save important answers, revisit past threads, copy or share formatted responses with citations, and report inaccurate outputs to institution administrators.
  > - **Light, Dark & Bilingual Experience**: Full support for English and French alongside adaptive light and dark themes.
  >
  > **Institutional Access Note**
  > Orvia uses Google Sign-In linked to pre-invited school and institutional accounts. Please contact your school administrator to ensure your Google email is invited before signing in.

### French (`fr-FR`) Store Listing (Optional Recommended Localization)
- **App name**: `Orvia`
- **Short description** (**77 chars** <= 80):
  `Réponses IA sourcées à partir des documents officiels de votre établissement.`
- **Full description**:
  > **Orvia** est l'assistant documentaire de votre établissement, conçu pour les étudiants, enseignants et équipes académiques qui ont besoin de réponses fiables et vérifiables.
  >
  > Orvia interroge uniquement les espaces et documents officiels auxquels vous êtes autorisé(e) à accéder, et associe chaque affirmation à sa source exacte.
  >
  > **Fonctionnalités clés**
  > - **Réponses sourcées et vérifiables** : Posez vos questions en français ou en anglais et consultez les extraits exacts, numéros de page et zones surlignées.
  > - **Zéro invention** : Si vos documents ne contiennent pas assez de preuves, Orvia vous l'indique clairement sans jamais inventer de source.
  > - **Recherche documentaire complète** : Retrouvez des documents par titre ou passage et ouvrez directement la page concernée.
  > - **Visionneuse intégrée** : Consultez vos PDF et images directement dans l'application.
  > - **Espaces et historique** : Naviguez entre vos espaces de cours, retrouvez vos conversations, enregistrez vos réponses utiles et signalez toute anomalie aux administrateurs.
  >
  > **Accès institutionnel**
  > L'accès se fait via Google Sign-In pour les comptes préalablement invités par votre établissement scolaire ou universitaire.

---

## 6. Generated Logo Suite, SVGs, Icons, Feature Graphic & Screenshots

All assets live in `docs/play-console/assets/`:

### A. Vector SVGs (`docs/play-console/assets/svg/`)
- `orvia-mark.svg` (`512x512` viewBox) — Traced Orvia geometric symbol (dark ink `#111827`)
- `orvia-mark-white.svg` (`512x512` viewBox) — White mark for dark backgrounds
- `orvia-wordmark.svg` (`182x74` viewBox) — Traced "Orvia" wordmark
- `orvia-wordmark-white.svg` (`182x74` viewBox) — White wordmark for dark backgrounds
- `orvia-logo.svg` (`515x275` viewBox) — Full stacked logo (mark + wordmark)
- `orvia-logo-white.svg` (`515x275` viewBox) — White full stacked logo
- `orvia-app-icon.svg` (`512x512` viewBox) — Light app icon artwork
- `orvia-app-icon-dark.svg` (`512x512` viewBox) — Dark app icon artwork

### B. Raster Icons & Android Densities (`docs/play-console/assets/icons/`)
- `play-store-icon-512x512.png` (`512x512`, RGBA PNG) — **Upload this in Play Console App Icon slot**
- `play-store-icon-dark-512x512.png` (`512x512`, RGBA PNG) — Dark marketing variant
- `icon-1024x1024.png` (`1024x1024`), `icon-512x512.png` (`512x512`), `favicon-32x32.png` (`32x32`)
- Android Adaptive Icon layers (`432x432`): `adaptive-foreground-432x432.png`, `adaptive-background-432x432.png`, `adaptive-monochrome-432x432.png`
- Legacy launcher `mipmap` PNGs: `mipmap-xxxhdpi-192x192.png`, `mipmap-xxhdpi-144x144.png`, `mipmap-xhdpi-96x96.png`, `mipmap-hdpi-72x72.png`, `mipmap-mdpi-48x48.png`

### C. Play Store Feature Graphic (`docs/play-console/assets/feature-graphic/`)
- `feature-graphic-1024x500.png` (`1024x500` PNG) — **Upload this in Play Console Feature graphic slot**
- `feature-graphic-1024x500.jpg` (`1024x500` JPG alternate)

### D. Phone Screenshots (`docs/play-console/assets/screenshots/`, `1080x1920`, 9:16)
Upload at least 2 (recommended all 5) in **Phone screenshots**:
1. `01-sign-in.png` — Institutional Google Sign-In screen
2. `02-chat-citations.png` — Grounded AI answer with inline clickable source citations
3. `03-corpus-search.png` — Full-text corpus & passage search
4. `04-document-viewer.png` — Built-in PDF/document viewer with page navigation
5. `05-spaces.png` — Authorized institutional document spaces

> Note: Google Play also asks whether you have Tablet / Chromebook screenshots; Phone screenshots alone are sufficient for Closed Testing, or you may add 7-inch / 10-inch screenshots later if targeting tablets specifically.

---

## 7. Closed Testing Rollout (Personal Developer Account Rules)

Because your Play Console account is a **personal** developer account:
1. Go to **Test and release -> Testing -> Closed testing** (do **not** use Internal testing alone, as Internal testing does not count toward Production eligibility).
2. Create or use the closed testing track -> **Countries/regions**: select the countries where your testers live.
3. Under **Testers**, create an email list of **15–20+ Gmail accounts** (minimum requirement is **12**, having a buffer prevents dropping below 12 if someone uninstalls).
4. Under **Releases -> Create new release**:
   - Accept **Google Play App Signing**.
   - Upload `docs/play-console/build/orvia-release.aab` (rebuilt first with `-ApiUrl "https://..."`).
   - Add **Release name**: `1.0.0 (1)` and **Release notes** (`en-US`):
     `Initial closed testing release of Orvia: Google Sign-In, document spaces, cited Q&A chat, corpus search, document viewer, and profile settings.`
   - Save -> **Next** -> **Review release** -> **Send changes to review**.
5. Copy the **Join on Android / Join on the web** opt-in link from the **Testers** tab **once Google approves the Closed Testing release**.
6. Send the opt-in link to your testers and verify **all >= 12 testers** tap "Become a tester", install Orvia from Google Play, actually open & sign into it, and keep it installed for **at least 14 consecutive days continuously**.
7. Also verify all testers' Gmail addresses are pre-invited inside your Orvia Admin portal and mapped to your **App Signing SHA-1** in Google Cloud Console.
8. After 14 continuous days with >= 12 opted-in testers, click **Apply for Production** in Dashboard and submit your closed-testing feedback summary.
