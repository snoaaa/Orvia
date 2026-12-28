# Orvia (`com.orvia.mobileapp`) — Complete Play Console Draft-to-Production Guide

This guide walks you click-by-click from your **Draft** in Google Play Console (`com.orvia.mobileapp`) through **Closed Testing Review**, **12-Tester / 14-Day Rollout**, and **Production Access**, with every backend URL, OAuth step, Sign-In question, Data Safety answer, and Store Listing field ready to paste.

---

## 0. Live Backend, Web Admin & Hosted URLs (Already Deployed & Verified)

Everything on the backend and legal hosting side is already live over HTTPS and tested end-to-end:

| Component | Live URL / Value | Notes |
|---|---|---|
| **Mobile Production API** | `https://orvia-api.141.95.162.141.sslip.io` | Already baked into the rebuilt `.aab` (`NODE_ENV=production`, Let's Encrypt TLS, MinIO S3, MySQL 8 hardened, real BGE-M3 + DeepSeek RAG) |
| **Admin Web Portal** | `https://orvia.141.95.162.141.sslip.io` | Use this in your browser to invite closed testers, create spaces, and upload school PDFs |
| **Admin Email** | `admin@wamdp.platform` | Retrieve generated password anytime via: `ssh ubuntu@141.95.162.141 "grep PLATFORM_ADMIN /opt/orvia-api/.env"` |
| **Pre-Seeded Demo School** | `Orvia Academy` (`bf0c574c-a5fa-4aec-99fe-a12b18c2c38e`) | Unrestricted domains — accepts **any** Gmail or Google Workspace account without extra domain setup |
| **Pre-Seeded Space & PDF** | `Orvia Campus Guide` → `Orvia Institutional Handbook` | Uploaded to MinIO S3, published to all users in `Orvia Academy`, and verified `available` in RAG/Qdrant |
| **Pre-Invited User** | `ab.noumsi@gmail.com` (`STAFF`) | Ready to sign in via Google on mobile & Web Portal |
| **Privacy Policy URL** | `https://snoaaa.github.io/Orvia/privacy-policy.html` | Wired into in-app **Settings → Privacy Policy** (`HTTP 200`, updated for `com.orvia.mobileapp`) |
| **Account Deletion URL** | `https://snoaaa.github.io/Orvia/account-deletion.html` | Wired into in-app **Profile → Delete Account** |
| **Website / Support URL** | `https://snoaaa.github.io/Orvia/` | Landing + [support.html](https://snoaaa.github.io/Orvia/support.html) |

### Release Package & Keystore Identity
- **Android Application ID / Package**: `com.orvia.mobileapp`
- **Version**: `1.0.0` (`versionCode: 1`), URL scheme `orvia`
- **SDK Levels**: `minSdkVersion 24`, `compileSdkVersion 37` (`android-37.0`), `targetSdkVersion 36`
- **Permissions**: `usesCleartextTraffic="false"` (HTTPS-only in production); `RECORD_AUDIO` and `READ_MEDIA_VIDEO` stripped; `READ_MEDIA_IMAGES` omitted (uses privacy-preserving Android Photo Picker)
- **Signed `.aab` File (local, gitignored)**: `d:\Projects\Orvia\docs\play-console\build\orvia-release.aab` (`76.27 MB` / `79,976,606` bytes, SHA-256 `42132D7CB5F119D105245F573A1BB4D84497B04570539E0A6AD3125C0C0F6051`, `jarsigner -verify` -> `jar verified.`, baked with `https://orvia-api.141.95.162.141.sslip.io`, `com.orvia.mobileapp`, `#133`, and `#134`)
- **Play Upload Keystore (local, gitignored)**: `d:\Projects\Orvia\mobile\orvia-upload.jks` (alias `orvia-upload`, credentials in `d:\Projects\Orvia\mobile\keystore.properties` — **back both files up off your PC!**)
  - **Upload Key SHA-1**: `DE:E9:0A:81:97:CC:AC:BC:34:06:6E:D7:04:6D:A6:51:8F:BD:A5:F2`
  - **Upload Key SHA-256**: `F6:52:C8:4A:A0:F6:D1:FB:BD:E5:FA:B0:10:50:78:74:39:94:54:B5:6E:58:B5:2D:92:FE:22:CE:9E:71:90:B7`
- **Upload Key Public Certificate PEM (ready for Play Console upload-key reset, gitignored)**: `d:\Projects\Orvia\docs\play-console\build\orvia-upload-cert.pem`

---

## 1. Two Quick Prerequisites Before Submitting Review in Play Console

Do these right around uploading your first `.aab` so Google reviewers and closed testers can sign in on the very first tap:

### Step 1A — Register Google Play's App Signing SHA-1 & Admin URL in Google Cloud Console (`797083439604`)
Your mobile `.aab` uses Web Client ID `797083439604-e83554drlntk5kb08ejjpmj2ls29uv94.apps.googleusercontent.com` (Android apps using `react-native-nitro-google-signin` require a matching **Android OAuth client** inside **that same Google Cloud project `797083439604`**):

1. First upload `docs/play-console/build/orvia-release.aab` into **Closed testing → Releases → Create new release** (save the release as draft without submitting yet).
2. In Play Console sidebar, go to **Test and release → Setup → App signing** and copy the **App signing key certificate → SHA-1 certificate fingerprint**.
3. Open **Google Cloud Console** (`project 797083439604` — if teammate `N2K-keli` owns it, add it together with them):
   - **APIs & Services → Credentials → Android OAuth Client ID**:
     - Package name: **`com.orvia.mobileapp`**
     - SHA-1 #1: **Play Console's App signing key SHA-1** *(required for Google Play downloads!)*
     - *(Optional second entry for local APK/bundle testing with your upload key)*: package `com.orvia.mobileapp`, SHA-1 `DE:E9:0A:81:97:CC:AC:BC:34:06:6E:D7:04:6D:A6:51:8F:BD:A5:F2`.
   - **Web OAuth Client ID** (`797083439604-e83554drlntk5kb08ejjpmj2ls29uv94.apps.googleusercontent.com`):
     - **Authorized JavaScript origins**: add `https://orvia.141.95.162.141.sslip.io`
     - **Authorized redirect URIs**: add `https://orvia.141.95.162.141.sslip.io/admin/login`
   - **Google Auth Platform → Audience**:
     - Either publish the OAuth consent screen to **In production** *(basic `openid email profile` scopes do not trigger restricted-scope review)*, **OR** keep it in Testing and add the **Play reviewer Gmail + all 12+ closed tester Gmails under Test Users**.

> **Note if you later want to switch to a different Google Cloud project:** update `GOOGLE_CLIENT_IDS` in `/opt/orvia-api/.env` on the VPS (first entry = Web Client ID) and rebuild in one command:
> `powershell -NoProfile -ExecutionPolicy Bypass -File d:\Projects\Orvia\mobile\scripts\build-play-aab.ps1 -ApiUrl "https://orvia-api.141.95.162.141.sslip.io" -GoogleWebClientId "<new-web-client-id>"`

### Step 1B — Create a Dedicated Play Reviewer Google Account & Pre-Invite Testers in Orvia Admin
Because Orvia mobile sign-in is **invite-only Google Sign-In** (unknown Google emails are refused, and admin accounts are web-only), and Google requires human phone/CAPTCHA verification to register a new `@gmail.com`:
1. Create a dedicated **non-personal** Gmail account just for Google Play Review (e.g. `orvia.play.review@gmail.com`) — **never** hand Play reviewers your personal Gmail password.
   - Inside that reviewer Gmail's Google Account Security settings, turn on **2-Step Verification** only if required by Google, and generate **10 one-time 8-digit Backup Codes** (otherwise keep verification friction minimal so automated/human reviewers in US/India/EU can log in without a phone SMS prompt).
2. Pre-invite the reviewer Gmail + all 15–20+ closed testers into **`Orvia Academy`** using **either**:
   - **Option 1 (Bulk CLI script)**:
     ```powershell
     powershell -NoProfile -ExecutionPolicy Bypass -File d:\Projects\Orvia\docs\play-console\invite-testers.ps1 -Emails "orvia.play.review@gmail.com","tester1@gmail.com","tester2@gmail.com"
     ```
   - **Option 2 (Admin Web Portal UI)**:
     - Retrieve your VPS admin password: `ssh ubuntu@141.95.162.141 "grep PLATFORM_ADMIN /opt/orvia-api/.env"`
     - Open **https://orvia.141.95.162.141.sslip.io/admin/users/invite** → sign in as `admin@wamdp.platform`, choose school **`Orvia Academy`**, role **`STUDENT`** (or `STAFF`), and invite each tester Gmail.

> *Already pre-invited in `Orvia Academy`:* `ab.noumsi@gmail.com` (`STAFF`). All invited users immediately see **`Orvia Campus Guide` → `Orvia Institutional Handbook`** (`available` in RAG).

---

## 2. Click-by-Click Play Console Walkthrough (Until App Leaves `Draft`)

Open your `com.orvia.mobileapp` Draft in **Google Play Console** and complete **every section in this order**:

### Step 0.5 — Fix `"signed with the wrong key"` (`24:7F:...` Expected vs `DE:E9:...` Upload Key)
If Play Console rejects `orvia-release.aab` saying it expects `SHA1: 24:7F:57:B6:BA:13:AD:91:EB:A2:E8:DE:B6:8C:32:22:4A:00:A9:34` (from an earlier build/keystore not present on this PC, such as teammate `@n2k-keli`'s Expo EAS keystore), you have two clean paths:

- **Path A (Play Console Upload Key Reset — No teammate needed, ~1–2 business days):**
  1. In Play Console left sidebar, go to **Test and release → Setup → App integrity** → **App signing** tab.
  2. Click **Request upload key reset**.
  3. Select *"I lost my upload key"* (or reset upload key) and upload the ready certificate PEM exported from `mobile\orvia-upload.jks`:
     **`d:\Projects\Orvia\docs\play-console\build\orvia-upload-cert.pem`** (`SHA1: DE:E9:0A:81:97:CC:AC:BC:34:06:6E:D7:04:6D:A6:51:8F:BD:A5:F2`).
  4. Submit the reset request. While waiting 1–2 business days for Google's approval email, complete **all** Store Listing, App Content, and Tester setup in Steps 1B–4 so you only need to drag-and-drop `orvia-release.aab` once approved!
- **Path B (Fastest if teammate `@n2k-keli` has the `24:7F:...` `.jks` on Expo EAS):**
  - If `@n2k-keli` downloads that `.jks` from **EAS Dashboard → `@n2k-keli/mobile` → Credentials → Android Keystore** along with its alias/passwords, replace `mobile/keystore.properties` + keystore file locally and run:
    `powershell -NoProfile -ExecutionPolicy Bypass -File d:\Projects\Orvia\mobile\scripts\build-play-aab.ps1 -SkipPrebuild -ApiUrl "https://orvia-api.141.95.162.141.sslip.io" -GoogleWebClientId "797083439604-e83554drlntk5kb08ejjpmj2ls29uv94.apps.googleusercontent.com"`

### Step 1 — Upload the Signed `.aab` in Closed Testing (Gets Your App Signing SHA-1)
Do **NOT** stay on *Create internal testing release* — on personal developer accounts created after Nov 13, 2023, only **Closed testing** counts toward the 12-tester / 14-day Production gate.

1. Left sidebar → **Test and release → Testing → Closed testing**.
2. Click **Manage track** on the **Alpha** (or custom closed) track → **Countries/regions** tab → **Add countries/regions** → select countries where you and your testers live (e.g., *Rest of the world* / France / your country / US so Google Play reviewers can download the app).
3. Switch to **Releases** tab → **Create new release**.
4. Under **App integrity / Play App Signing**: click **Choose signing key** → select **Use Google-generated key** (recommended default).
5. Under **App bundles** → click **Upload** → upload:
   `d:\Projects\Orvia\docs\play-console\build\orvia-release.aab`
6. Confirm Play Console shows:
   - Package name: `com.orvia.mobileapp`
   - Version code: `1` (`1.0.0`)
   - Target SDK: `36`
7. **Release name**: `1.0.0 (1)`
8. **Release notes** (`en-US`):
   ```
   Initial closed testing release of Orvia: institutional Google Sign-In, authorized document spaces, grounded AI Q&A with clickable source citations, full-text corpus search, PDF/image viewer, and profile settings.
   ```
9. Click **Save** *(you can resolve the App Signing SHA-1 in Step 1A now that the draft release exists)*.

---

### Step 2 — Answer ALL `App content` & Sign-In Questions (`Monitor and improve → Policy and programs → App content`)

Go to **App content** and complete **all 10+ cards** (Play will not let a Draft move to Closed Testing Review until every card under *Actioned* is completed):

#### Card 1: Privacy policy
- **Privacy policy URL**: `https://snoaaa.github.io/Orvia/privacy-policy.html`
- Click **Save**.

#### Card 2: App access *(ALL Sign-In / Login Questions!)*
Because Orvia opens directly onto **Continue with Google** and refuses uninvited users, Google **will reject** the submission if you choose "All functionality is available without special access".

1. Select: **All or some functionality in my app is restricted**.
2. Click **Add new instructions** and fill every field cleanly:
   - **Instruction name**: `Institutional Google Sign-In (Reviewer Account)`
   - **Username / phone number / email address**: `<your dedicated reviewer Gmail, e.g. orvia.play.review@gmail.com>`
   - **Password**: `<password for that dedicated reviewer Google account>`
   - **Do users need anything else to sign in?** → Fill **Any other information** cleanly so human & automated Play reviewers know *exactly* what to expect:
     ```
     Orvia is an institutional academic AI assistant restricted to pre-invited school accounts via Google Sign-In (end users cannot self-register inside the app; admin accounts use the web portal only).

     Reviewer access is already pre-provisioned in "Orvia Academy":
     1. Open Orvia and tap "Continue with Google" on the login screen.
     2. Select or sign in with the dedicated Google test account provided above (if Google prompts a security check from an unfamiliar review location, use one of these backup verification codes: <paste 2-3 unused 8-digit Google Backup Codes if 2FA is active, otherwise write "2FA is disabled for this review test account">).
     3. After sign-in, the reviewer lands directly in the main chat workspace with access to space "Orvia Campus Guide" and indexed sample document "Orvia Institutional Handbook".
     4. Test asking e.g. "What are the library hours?" to verify cited answers, tap inline citations to open the built-in PDF viewer, search in Search, switch spaces in Spaces, and inspect Profile/Privacy/Sign out in Settings.
     ```
3. Click **Add** → **Save**.

#### Card 3: Ads
- Select: **No, my app does not contain ads**.
- Click **Save**.

#### Card 4: Content rating (IARC Questionnaire)
1. Click **Start questionnaire**.
2. **Email address**: `ab.noumsi@gmail.com`
3. **Category**: Select **Utility, Productivity, Communication, or Other** *(or Educational / Reference if listed separately in your region)*.
4. Answer **No** to all violence, fear, sexuality, profanity, controlled substances, gambling, alcohol/tobacco, user-to-user chat/content sharing, physical location sharing, digital in-app purchases, web browser, and external news aggregator questions.
5. Note on **Generative AI** / **Chatbot**: if the IARC form asks whether the app includes AI/chatbot-generated content, select **Yes** (answers come strictly from authorized institutional documents, cite exact pages, state *"Not enough evidence"* when unsupported, and include a **Report answer** modal on every AI response).
6. Click **Save** → **Next** → **Submit**.

#### Card 5: Target audience and content
1. **Target age groups**: Select **18 and over** *(and optionally **16–17** / **13–15** for secondary/higher-ed students)*. **NEVER** select any box under 13 (selecting Under 13 triggers Families Policy restrictions and rejects invite-only B2B/university onboarding).
2. **Store presence / Appeal to children**: **"Could your store listing unintentionally appeal to children?"** → **No**.
3. Click **Save**.

#### Card 6: News apps
- **Is your app a news app?** → **No** → **Save**.

#### Card 7: COVID-19 contact tracing and status apps
- Select: **My app is not a publicly available COVID-19 contact tracing or status app** → **Save**.

#### Card 8: Data safety *(Every Sign-In & Data Collection Question!)*
Click **Start** / **Next** through the Data Safety wizard using these exact answers:

1. **Overview questions**:
   - **Does your app collect or share any of the required user data types?** → **Yes**
   - **Is all of the user data collected by your app encrypted in transit?** → **Yes** *(enforced via HTTPS TLS + `usesCleartextTraffic="false"`)*
   - **Which of the following methods of account creation does your app support?**
     *(Play Console asks this specifically for Sign-In / Account Deletion compliance!)*
     - Check **OAuth** *(Google Sign-In / OpenID Connect)*.
     - **Leave unchecked**: Username and password *(not used on mobile)*, Phone number, Other.
     - Wait: if Play Console shows **"Does your app allow users to create an account in the app?"** or **"My app does not allow users to create an account"**?
       - Pick **"Yes, my app supports account creation / sign-in via OAuth"** whenever Google Sign-In activates/links an account (`INVITED -> ACTIVE`), **OR** if Play asks *"How do users get an account?"*, you still MUST provide the **Account deletion URL**! Because Play Console's rule checks: *"If your app supports account creation (including Google OAuth first-login linking), you MUST provide a Web Account Deletion link"*. So check **OAuth** + **Yes** for deletion URL!
   - **Delete account URL**: `https://snoaaa.github.io/Orvia/account-deletion.html`
   - *(If asked "Does your app also provide a way for users to delete specific data without deleting their whole account?")*: **No** *(users can request full account deletion or update display profile fields; chat history ties to account lifecycle — keeps review clean and accurate)*.

2. **Data types** (select ONLY these boxes; leave Location, Audio/Microphone, Contacts, Calendar, Health, Financial, Web Browsing, and Advertising ID **UNCHECKED**):

| Play Console Section | Exact Item to Check | Collected / Shared | Ephemeral? | Required or Optional? | Purpose(s) |
|---|---|---|---|---|---|
| **Personal info** | **Name** | **Collected** (No to Shared) | No | **Users can't choose** (Required) | App functionality, Account management |
| **Personal info** | **Email address** | **Collected** (No to Shared) | No | **Users can't choose** (Required) | App functionality, Account management |
| **Personal info** | **User IDs** | **Collected** (No to Shared) | No | **Users can't choose** (Required) | App functionality, Account management, Fraud prevention, security, and compliance |
| **Messages** | **Other in-app messages** *(AI Q&A prompts & conversation history)* | **Collected** (No to Shared) | No | **Users can choose** (only when user submits queries) | App functionality |
| **Photos and videos** | **Photos** *(profile avatar / manager document photo attach)* | **Collected** (No to Shared) | No | **Users can choose** (Optional) | App functionality |
| **Files and docs** | **Files and docs** | **Collected** (No to Shared) | No | **Users can choose** (Optional) | App functionality |
| **App info and performance** | **Other app performance data** *(or Diagnostics — server request timestamps/audit logs)* | **Collected** (No to Shared) | No | **Users can't choose** (Required) | App functionality, Fraud prevention, security, and compliance |
| **Device or other IDs** | **Device or other IDs** *(per-install `deviceId` in Android Keystore)* | **Collected** (No to Shared) | No | **Users can't choose** (Required) | App functionality, Account management, Fraud prevention, security, and compliance |

> Note about **Data Sharing**: Under Google Play's Data Safety definition, sending data to your own cloud infrastructure / service providers acting solely on your behalf for core app functionality (`Orvia API`, `DeepSeek LLM` RAG inference, Google Sign-In verification) is **not** classified as third-party "Sharing" as long as there are no ads SDKs, analytics brokers, or model training — so mark **Collected: Yes, Shared: No**.

3. Click **Save** → **Submit**.

#### Card 9: Government apps
- **Is your app developed by or on behalf of a government?** → **No** → **Save**.

#### Card 10: Financial features
- **My app doesn't provide any financial features** → **Next** → **Save**.

#### Card 11: Health apps
- **My app does not have any health features** → **Save**.

#### Card 12: Generative AI / AI-generated content *(if shown in your Play Console)*
- Select **Yes**, and describe in-app safeguards:
  - Retrieval strictly scoped to authorized school spaces/documents.
  - Refuses cleanly (*"Not enough evidence"*) rather than fabricating sources.
  - Displays clickable page-level source citations & excerpt previews.
  - Every generated answer includes an in-app **Report** button (`hallucination`, `incorrect_citation`, `incomplete`, `irrelevant`, `toxic`, `other`) routed to school administrators.

---

### Step 3 — Store Settings & Main Store Listing (`Grow users → Store presence`)

1. Go to **Store settings**:
   - **App category**: **Education** *(or Productivity)*
   - **Tags**: Manage tags → add `Education`, `AI Assistant`, `Document Search`, `Study`
   - **Store listing contact details**:
     - **Email address**: `ab.noumsi@gmail.com`
     - **Website**: `https://snoaaa.github.io/Orvia/`
     - **Phone number**: optional
   - Click **Save**.

2. Go to **Main store listing** (`English (United States) – en-US` default):
   - **App name** *(<= 30 chars)*:
     `Orvia`
   - **Short description** *(72 chars <= 80)*:
     ```
     Cited AI answers from your school's official documents and study spaces.
     ```
   - **Full description** *(<= 4000 chars)*:
     ```
     Orvia is your institution's document-grounded AI assistant — built for students, faculty, and academic teams who need trustworthy answers with verifiable proof.

     Instead of guessing from unverified web sources, Orvia retrieves information exclusively from the spaces and official documents your school has shared with you, citing the exact source file and page for every claim.

     Key Features:
     • Verifiable Cited Answers: Ask questions naturally in English or French and inspect inline citations backed by exact excerpts, page numbers, and highlighted document regions.
     • Zero-Fabrication Refusal: When your authorized documents do not contain enough evidence, Orvia clearly tells you rather than inventing sources.
     • Full-Text Corpus Search: Search across titles, courses, and matching document passages, then jump straight to the referenced page.
     • Built-In Document Viewer: Open PDFs and document images cleanly inside the app with page navigation and zoom.
     • Organized Document Spaces: Browse spaces provisioned for your courses, departments, or research groups.
     • Conversation History & Actions: Save important answers, revisit past threads, copy or share formatted responses with citations, and report inaccurate outputs to institution administrators.
     • Light, Dark & Bilingual Experience: Full support for English and French alongside adaptive light and dark themes.

     Institutional Access Note:
     Orvia uses Google Sign-In linked to pre-invited school and institutional accounts. Contact your school administrator to ensure your Google email is invited before signing in.
     ```
   - **Graphics & Screenshots** (upload from these exact Windows paths):
     - **App icon** *(`512 × 512 px` PNG, `21.4 KB`)*:
       `d:\Projects\Orvia\docs\play-console\assets\icons\play-store-icon-512x512.png`
     - **Feature graphic** *(`1024 × 500 px` PNG, `211.0 KB`)*:
       `d:\Projects\Orvia\docs\play-console\assets\feature-graphic\feature-graphic-1024x500.png`
     - **Phone screenshots** *(`1080 × 1920 px`, `9:16` PNG — upload all 5; meets Play's `>= 4 screenshots >= 1080 px` promotion rule)*:
       1. `d:\Projects\Orvia\docs\play-console\assets\screenshots\01-sign-in.png`
       2. `d:\Projects\Orvia\docs\play-console\assets\screenshots\02-chat-citations.png`
       3. `d:\Projects\Orvia\docs\play-console\assets\screenshots\03-corpus-search.png`
       4. `d:\Projects\Orvia\docs\play-console\assets\screenshots\04-document-viewer.png`
       5. `d:\Projects\Orvia\docs\play-console\assets\screenshots\05-spaces.png`
     - **Foldable / Tablet / Desktop / Android XR / Video**: Leave blank (optional — not required to publish).
   - *(Optional French `fr-FR` translation — click Manage translations → Add French)*:
     - **App name**: `Orvia`
     - **Short description** *(77 chars)*: `Réponses IA sourcées à partir des documents officiels de votre établissement.`
     - **Full description**: use French copy from `mobile/src/i18n/fr.ts` / Section 4 below.
   - Click **Save**.

---

### Step 4 — Finalize Closed Testing & Send for Google Review (Exits `Draft`!)

1. Go back to **Test and release → Testing → Closed testing → Manage track → Testers** tab.
2. Under **Testers**: click **Create email list** (name it `Orvia Closed Testers`), add **15–20+ Gmail addresses** (must match the accounts you invited in `Orvia Academy` on `https://orvia.141.95.162.141.sslip.io`!), check the box next to the list, and click **Save**.
3. Scroll down to **Feedback URL or email address** *(if prompted)*: enter `ab.noumsi@gmail.com` or `https://snoaaa.github.io/Orvia/support.html` → **Save**.
4. Switch to **Releases** tab → click **Edit release** on your saved `1.0.0 (1)` draft → click **Next** → check **Review release** for any warnings/errors (there should be **0 errors**, only maybe an informational note about deobfuscation/Play App Signing).
5. Click **Save** → go to **Publishing overview** (top of left menu under *Release*) → click **Send changes for review**!
   - Wait for Google review (typically **1–7 days** on new personal developer accounts).
   - Once approved, your app leaves **Draft** permanently and enters **Closed testing (Available to testers)**!

---

### Step 5 — Complete the 14-Day Personal Account Closed Test & Apply for Production

1. Once Play Console approves your Closed testing track, return to **Closed testing → Manage track → Testers** and copy the **Join on Android** (or **Join on the web**) opt-in URL.
2. Send that link to your testers:
   - Each tester MUST tap **Accept invite / Become a tester**, install Orvia **directly from Google Play**, open the app, sign in with their invited Gmail, ask a question / read `Orvia Institutional Handbook`, and **keep it installed for at least 14 consecutive days** while opted in.
   - You need **>= 12 opted-in testers continuously for 14 full days** (15–20 invited protects you if 2–3 uninstall or fail to opt in).
3. On **Day 14+**, **Dashboard** unlocks the **"Apply for production"** button. When clicked, Play Console asks 3 short essay blocks — you can adapt these honest answers based on your actual 14-day test:
   - **Part 1 (About your closed test — recruitment, engagement, feedback)**:
     - Explain how you recruited 12+ testers (students/peers/colleagues) via direct invitation, pre-provisioned their emails in `Orvia Academy`, verified daily engagement across cited chat Q&A, corpus search, PDF viewing, and collected UI/bug feedback in `Settings → Feedback` / direct tester notes.
   - **Part 2 (About your app — value, target users, monetization)**:
     - Explain Orvia provides verifiable, document-grounded Q&A for schools/students with strict zero-fabrication citations (`com.orvia.mobileapp`), free institutional access with no ads.
   - **Part 3 (About production readiness)**:
     - Summarize issues fixed during closed testing (e.g. token persistence `#133`, HTTPS enforcement, permission tightening, offline/citation edge cases) and confirm server monitoring via `https://orvia-api.141.95.162.141.sslip.io/health`.

---

## 3. All Generated Brand Assets & Vector SVGs Inventory (`docs/play-console/assets/`)

- **Vector SVGs (`svg/`)**: `orvia-mark.svg`, `orvia-mark-white.svg`, `orvia-wordmark.svg`, `orvia-wordmark-white.svg`, `orvia-logo.svg`, `orvia-logo-white.svg`, `orvia-app-icon.svg`, `orvia-app-icon-dark.svg`
- **Icons (`icons/`)**: `play-store-icon-512x512.png`, `play-store-icon-dark-512x512.png`, `icon-1024x1024.png`, `icon-512x512.png`, `favicon-32x32.png`, `adaptive-foreground-432x432.png`, `adaptive-background-432x432.png`, `adaptive-monochrome-432x432.png`, `mipmap-xxxhdpi-192x192.png`, `mipmap-xxhdpi-144x144.png`, `mipmap-xhdpi-96x96.png`, `mipmap-hdpi-72x72.png`, `mipmap-mdpi-48x48.png`
- **Feature Graphic (`feature-graphic/`)**: `feature-graphic-1024x500.png` and `.jpg`
- **Phone Screenshots (`screenshots/`, 1080×1920)**: `01-sign-in.png` .. `05-spaces.png`

---

## 4. French (`fr-FR`) Store Description Copy (Optional Translation)

> **Orvia** est l'assistant documentaire de votre établissement, conçu pour les étudiants, enseignants et équipes académiques qui ont besoin de réponses fiables et vérifiables.
>
> Orvia interroge uniquement les espaces et documents officiels auxquels vous êtes autorisé(e) à accéder, et associe chaque affirmation à sa source exacte.
>
> Fonctionnalités clés :
> • Réponses sourcées et vérifiables : Posez vos questions en français ou en anglais et consultez les extraits exacts, numéros de page et zones surlignées.
> • Zéro invention : Si vos documents ne contiennent pas assez de preuves, Orvia vous l'indique clairement sans jamais inventer de source.
> • Recherche documentaire complète : Retrouvez des documents par titre ou passage et ouvrez directement la page concernée.
> • Visionneuse intégrée : Consultez vos PDF et images directement dans l'application.
> • Espaces et historique : Naviguez entre vos espaces de cours, retrouvez vos conversations, enregistrez vos réponses utiles et signalez toute anomalie aux administrateurs.
>
> Accès institutionnel :
> L'accès se fait via Google Sign-In pour les comptes préalablement invités par votre établissement scolaire ou universitaire.
