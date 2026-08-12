# Local Business Prospector

A lightweight, dependency-free Node.js ESM application that provides a local web dashboard and a static website generation pipeline for local Google business prospecting. It allows users to search for nail salons and barber shops in a user-specified area using the Google Places API (New) Text Search, inspect discovered business details, and generate customized static website drafts via a Mastra agent network.

## Purpose

This tool is designed to automate lead generation and local business prospecting by extracting key contact details, reviews, and website links for specific business categories within a defined geographical area, and generating polished, brand-matched static websites for potential prospects.

## Anti-Bot, Scraping, & Privacy Policy

*   **No UI Scraping:** This application strictly uses the official Google Places API via HTTPS for business search, details, and photos/reviews.
*   **No Evasion/Captcha Bypass:** We do not implement or support Google Maps UI scraping, browser evasion, captcha bypass, or any other anti-bot evasion techniques. This ensures compliance with Google's Terms of Service and guarantees long-term robustness.
*   **Google-Only Media/Reviews:** Reviews and photos are sourced exclusively from official Google Places API responses. No social media, third-party sites, or UI scraping techniques are utilized.
*   **No Secrets in Outputs:** The static site generator and web server guarantee that no environment secrets or API keys (such as `GOOGLE_MAPS_API_KEY`, `OPENAI_API_KEY`, or `OPENAI_MODEL`) are written into the generated HTML, JSON, or manifest files.
*   **Public/Internal Boundary & Provenance Safety:** The generated public HTML (`index.html`) must represent the business in a normal, professional customer-facing manner. It is deterministically checked and audited to guarantee that no generator/developer provenance phrases or pipeline-internal metadata (e.g., "OMP simulation", "no API keys used", "cached source/data/metadata", "offline source", "not live Google/OpenAI/Mastra", "source_path", "api_usage", "live_agent_pipeline", "simulated_agents", "cached local search metadata", "cached primary type", "cached row", "this simulated page") are exposed. In contrast, all audit metadata, source attribution, and generation warnings remain strictly internal and are preserved in `site-data.json` and backend logs.
*   **Customer-Safe Handling of Missing Photos/Booking/Address:** LLM agents are explicitly instructed to translate any missing data or structural limitations into customer-safe, professional language rather than disclosing internal mechanics. For example, if no photos are available, the page must say something professional like "Photos coming soon!" rather than referencing offline/cached fixtures or simulated databases. Similarly, if online booking is unavailable (e.g., when no existing website exists), the booking CTA must be disabled/non-functional with customer-safe messaging like "Please call us to book your appointment." rather than mentioning missing API keys or simulated pipelines. If the business has no registered physical street address or the address text is missing, the page should omit the specific address block or reference a general location/area; while displaying the address is recommended and used when available, a missing visible street address is not a generation-blocking deterministic audit failure (though core details like the business name must always be displayed).

## API Setup & Cost Considerations

The tool requires a valid Google Places API Key and OpenAI API credentials for full live functionality.

1.  Set the environment variables:
    ```bash
    export GOOGLE_MAPS_API_KEY="your_google_maps_api_key_here"
    export OPENAI_API_KEY="your_openai_api_key_here"
    # OPENAI_MODEL is optional (defaults to openai/gpt-5.4) but remains an override
    export OPENAI_MODEL="openai/gpt-5.4"

    # Cloudflare R2 / S3 storage settings for Keep Site (optional)
    export CLOUDFLARE_R2_BUCKET="your-bucket-name"
    export CLOUDFLARE_R2_ACCESS_KEY_ID="your-access-key-id"
    export CLOUDFLARE_R2_SECRET_ACCESS_KEY="your-secret-access-key"
    export CLOUDFLARE_R2_ACCOUNT_ID="your-account-id"
    # Optional Pages scaffold base URL
    export CLOUDFLARE_PAGES_CUSTOMER_BASE_URL="https://customdomain.com"
    ```
2.  **Field Mask & Pricing Note:**
    *   **NEVER use wildcard (`*`) masks in production.** Under the Google Places API (New), using a wildcard field mask can return and bill for fields the tool does not need.
    *   This tool uses an **explicit field mask** to request only the data needed for prospecting. Phone, website, rating, and opening-hours fields are billed by Google as Text Search Enterprise fields.
    *   The explicit field mask includes:
        *   `places.id`
        *   `places.displayName`
        *   `places.formattedAddress`
        *   `places.location`
        *   `places.googleMapsUri`
        *   `places.businessStatus`
        *   `places.primaryType`
        *   `places.types`
        *   `places.nationalPhoneNumber`
        *   `places.internationalPhoneNumber`
        *   `places.websiteUri`
        *   `places.rating`
        *   `places.userRatingCount`
        *   `places.regularOpeningHours`
        *   `nextPageToken`

### Cloudflare R2 Persistence & Pilot Costs

For draft website persistence, the application supports packaging draft static sites as ZIP files and uploading them to Cloudflare R2 storage. It also scaffolds Cloudflare Pages hosting metadata.
- **Environment variables required:** `CLOUDFLARE_R2_BUCKET`, `CLOUDFLARE_R2_ACCESS_KEY_ID`, `CLOUDFLARE_R2_SECRET_ACCESS_KEY`, and either `CLOUDFLARE_R2_ACCOUNT_ID` or `CLOUDFLARE_R2_ENDPOINT`.
- **Pilot Cost Model:** Under pilot volumes (under 100 kept sites/month), this feature is practically free. Cloudflare R2 has a generous free tier including 10 GB storage, 1M Class A operations, and 10M Class B operations. Kept ZIP files are small enough that total costs will remain within the free tier or only a few cents. Since hosting deployments are scaffold-only and no active Cloudflare Pages deployments are triggered, there are no Pages build costs. Future automated Pages deployments should watch the Free plan limit of 500 builds/month and 100 custom domains per project.
- **Private Draft ZIPs:** The kept ZIP contains the complete site draft bundle, including `site-data.json` (which contains Place details and LLM plan metadata). This ZIP is intended for developer/pipeline private retention. Hosting metadata is scaffold-only (no actual Pages deployments are executed). The `customer_safe_publish_required` flag is set to `true` to note that deployment must publish only the customer-safe public assets, not the private ZIP contents.

## Usage

Run the application using Node.js (v18+).

### Primary Workflow: Web UI & Site Generation

The web interface allows you to search for businesses, inspect their details, and click to generate a custom branded static website.

#### Running with Live APIs

To launch the server using your live API keys:

```bash
GOOGLE_MAPS_API_KEY=... OPENAI_API_KEY=... npm run web
```

By default, live site generation uses a Mastra-powered agent network (defaulting to the `openai/gpt-5.4` model if `OPENAI_MODEL` is not specified, while `OPENAI_MODEL` remains an override). Live generation requires `OPENAI_API_KEY`. Set `ALLOWED_ORIGINS` to a comma-separated origin allowlist when the dashboard is served behind a reverse proxy or cluster ingress. The legacy Responses fallback and legacy agent tracing flags are no longer supported.

The generation workflow operates in a hybrid mode:
*   **Reference Draft Mode (Fast Reference):** When `SITE_GENERATION_MODE=reference` is configured, the server bypasses the Mastra agent network and OpenAI API completely. It deterministically generates a polished, brand-matched static website draft using the business's real Google Places details and photos (name, category, address/location when available, hours, phone, rating/reviews, and real photos when available). This mode is ideal for high-volume cold prospecting, as it incurs zero LLM API cost or model latency.
*   **Fixture Mode (Offline):** The `POST /api/sites` endpoint behaves synchronously and returns the generated website draft immediately using mock local fixtures.
*   **Live Mode (Default):** The `POST /api/sites` endpoint validates inputs and queues a site generation job, returning HTTP 202 `{ jobId, status: 'queued', statusUrl: '/api/site-jobs/<jobId>' }` immediately. This uses the live Mastra-powered agent network (requires `OPENAI_API_KEY`) to generate premium, fully customized layouts, copy, and visual rationales.
*   **OMP Mode:** When `SITE_GENERATION_MODE=omp` is configured, production Kubernetes deployments call an internal OMP worker service over HTTP (`OMP_WORKER_URL`) instead of starting a dashboard-local `omp` subprocess. The dashboard sends the shared page-generation prompt to `POST /v1/brand-plans`, checks the worker with `GET /healthz`, and never exposes the worker URL/token in provider status or errors. Local development may omit `OMP_WORKER_URL` to keep the existing subprocess fallback.
*   **Live Mode Provider Switching:** Live mode follows the current provider switching behavior. Ephemeral session OpenAI keys configured via the settings panel take precedence over process environment variables. Consequently, providing a session OpenAI key allows the operator to switch the generation pipeline from reference mode to live mode (using the Mastra-powered agent network) even if `SITE_GENERATION_MODE=reference` is configured in the environment.
*   **Regeneration Confirmation:** If a site has already been generated for a business (i.e., its Place ID exists in the manifest), requesting site generation via `POST /api/sites` without `force: true` returns an HTTP `409 Conflict` JSON response containing the existing site details, the static URL, and a `needsConfirmation: true` flag. The dashboard UI presents a confirmation prompt to the operator before retrying the request with `force: true` to regenerate/overwrite the site. If canceled, the UI preserves the existing generated site draft.
*   **Keep Site (Upload Draft):** The `POST /api/sites/:slug/keep` endpoint persists the generated website for the prospect. Expects JSON body with `{ "placeId": string }` (client-supplied storage/hosting fields are ignored). If R2 storage is not configured, returns HTTP 400. If the site has already been kept for the current draft version (idempotency check matching the latest draft generated timestamp), it returns HTTP 200 with `{ site, url, keep, alreadyKept: true }` without uploading again. Otherwise, it queues an asynchronous keep-site job and returns HTTP 202 `{ jobId, status: 'queued', statusUrl: '/api/site-keep-jobs/:jobId' }`.
*   **Keep Site Job Polling:** The `GET /api/site-keep-jobs/:jobId` endpoint retrieves the status of a queued, running, succeeded, or failed keep-site job.
*   **Cost-Controlled Defaults:**
    *   *Lower Concurrency:* The backend limits active concurrent site generation jobs. In live mode, backend active-job concurrency defaults to `2` to control simultaneous API usage and token cost. In reference and fixture modes, where no external LLM API costs are incurred, active-job concurrency defaults to `5`.
    *   *LLM Quality-Review Bypass:* To optimize API token spend, the pipeline skips the LLM quality-review call when the deterministic markup audits successfully pass. To override this default and explicitly force the LLM quality-review call, set any of the following environment variables to `true`: `FORCE_LLM_QUALITY_REVIEW`, `FORCE_QUALITY_REVIEW`, or `CONSERVATIVE_QUALITY_REVIEW`.
*   **Live Failure Diagnostics:** Transient model transport failures such as `Cannot connect to API: other side closed` are retried inside the Mastra workflow before the job fails. If retries are exhausted, `/api/site-jobs/:jobId` returns a redacted actionable error with the last generation stage, and the server logs the redacted job ID/place ID/stage/error tuple for diagnosis.


### Live booking handoff

`POST /api/sites` accepts an optional `bookingEmbed` object for a provisioned booking tenant:

```json
{
  "scriptUrl": "https://cdn.example.com/embed/v1/booking.js",
  "apiOrigin": "https://book.example.com",
  "tenantKey": "bk_pub_...",
  "mode": "modal"
}
```

`BOOKING_EMBED_ORIGIN` allowlists the HTTPS script origin. `BOOKING_API_ORIGIN` optionally allowlists a separate HTTPS API origin; when it is unset and `apiOrigin` is omitted, the script origin is used. `modal` output includes a `data-booking-trigger` button, passes `api-origin` to the custom element, and emits CSP `script-src`/`connect-src` directives for the configured origins. Invalid origins, modes, or non-publishable keys fail the generation request. Omitting `bookingEmbed` keeps the customer-safe static preview.
### Upgrading Drafts for Interested Prospects
While `SITE_GENERATION_MODE=reference` provides rapid, source-grounded drafts for cold outreach, the Mastra/OpenAI pipeline serves as the premium regeneration/upgrade path. Once a cold prospect expresses interest, you can configure the server to live mode (or enter the temporary API keys) and trigger a regeneration. The live agent network will compose a custom, high-fidelity landing page with model-authored copy, tailored style guides, and sophisticated design rationales.

The live Mastra workflow now plans explicit section contracts (`section-plan`), drafts each required section independently (`section-drafting` for hero, about, services, reviews/proof, gallery, booking preview, and contact/visit), then runs a final composition pass that assembles the fragments into one complete `page_html` document and one unified `page_css` stylesheet. The composer receives the full section class inventory and CSS bundle so it can harmonize the stylesheet before deterministic QA.

The agent network returns a complete model-authored HTML document in `page_html`, a complete custom stylesheet in `page_css`, and design rationale JSON; the local renderer sanitizes the document, permits richer static creative markup such as sanitized inline styles and semantic editorial tags, enforces the Google-photo allowlist, injects the sanitized stylesheet/CSP, and fails closed if the model omits the custom page. A deterministic quality evaluator (`staticMarkupAuditTool`) checks that the generated page contains necessary semantic sections (hero, about, services, reviews/proof, gallery/photos, booking, and contact), enforces complete CSS coverage for all classes used, blocks generic AI-slop, placeholder copy, escaped CSS `url(...)` loads, forbidden form controls, and unsupported commercial claims such as invented pricing, same-day availability, awards, or staff credentials.

### Booking & Team Preview Module

To support prospecting and showcase high-fidelity design potential, generated nail salon landing pages receive a deterministic customer-facing booking and team preview module (`bookingPreview` section). This module includes:
*   **Service Selection Interface:** Polished, nonfunctional service selection cards.
*   **Generic Artist/Team Cards:** Visually clean cards representing stylists/artists without inventing specific staff names or details.
*   **Date & Time Preference Chips:** Nonfunctional choice chips allowing visitors to express broad preferences (e.g., "Morning preference", "Afternoon preference") rather than selecting exact appointment slots or showing real-time availability.
*   **Deterministic Call-to-Action (CTA):** Without a validated `bookingEmbed` object, the preview CTA remains a mock/disabled "Book Online" button (or call/confirm language when no website is registered). With a validated `bookingEmbed`, the generated section renders the live booking custom element; `modal` mode supplies a trigger button and `inline`/`page` modes render the element directly.
*   **Preview Invariant:** Reference and live-mode sites remain static proposals unless the authorized generation request supplies a validated `bookingEmbed`. Live booking markup exposes only the publishable tenant key; it never emits booking handoff tokens, API secrets, provider credentials, or customer records. OMP output may still generate client-side-only scripts, but those scripts must not submit to a backend or expose server, Node, shell, tool, or subagent execution.

*   `SITE_GENERATION_MODE`: The generation engine mode.
    *   `reference`: Generates website drafts deterministically from real Google Places metadata and photos. Optimal for high-volume cold prospecting. Does not require an `OPENAI_API_KEY`. Defaults to a concurrency limit of `5` concurrent active jobs.
    *   `live` (default): Uses the full Mastra-powered agent network (requires `OPENAI_API_KEY`) to generate premium, fully customized layouts and copy. Defaults to a concurrency limit of `2` concurrent active jobs.
    *   `omp`: Production Kubernetes mode routes generation to an internal OMP worker service when `OMP_WORKER_URL` is set. Local development can omit `OMP_WORKER_URL` to use the legacy OMP subprocess fallback. OMP output is trusted and can include client-side-only scripts, animations, forms, modals, and custom Google elements; those scripts must not submit to a backend or expose server, Node, shell, tool, or subagent execution.
*   `OMP_WORKER_URL`: Absolute URL for the internal ClusterIP-only OMP worker service, for example `http://<internal-omp-worker-service>:8788`. Required for production `SITE_GENERATION_MODE=omp`.
*   `OMP_WORKER_TOKEN`: Optional bearer token sent from the dashboard to the OMP worker. In Kubernetes, source it from a Secret.
*   `OMP_RPC_COMMAND`: Local subprocess fallback command. Defaults to `'omp'` and is used only when OMP mode has no worker URL.
*   `OMP_RPC_MODEL`: Preferred OMP model sent to the worker or local subprocess when unset by explicit args. Defaults to `google-antigravity/gemini-3.6-flash-high`.
*   `OMP_RPC_FALLBACK_MODEL`: Fallback OMP model. Defaults to `gpt-5.4-mini`.
*   `OMP_RPC_SKILLS`: Skill filter sent when skills are enabled. Defaults to `design-taste-frontend`.
*   `OMP_RPC_AUTO_APPROVE`: Defaults to enabled so noninteractive OMP tool/subagent calls do not hang awaiting approval.
*   `OMP_RPC_DISABLE_TOOLS`: Set to `true` to disable OMP tools/subagents.
*   `OMP_RPC_DISABLE_SKILLS`: Set to `true` to disable OMP skills.
*   `OMP_RPC_THINKING`: Optional OMP thinking level (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `auto`).
*   `OMP_RPC_TRANSPORT`: Local subprocess fallback transport only: `rpc` (default) or `print`.
*   `OMP_RPC_ARGS`: Local subprocess fallback arguments only. When set, overrides the generated subprocess args and disables automatic fallback unless `OMP_RPC_FORCE_FALLBACK=true`.
*   `OMP_GENERATION_TIMEOUT_MS`: Timeout for OMP worker/subprocess generation jobs in milliseconds. Defaults to `900000` (15 minutes).
*   `BOOKING_API_URL`: Absolute base URL for the booking API that owns onboarding records. The authenticated dashboard endpoint `POST /api/onboarding/from-prospect` reloads canonical Places details and sends only the approved business-field allowlist.
*   `BOOKING_HANDOFF_TOKEN`: Narrow server-to-server bearer secret shared with the booking API's `PROSPECTOR_HANDOFF_TOKEN`. Source it from a secret store; it is never returned to the browser or written to prospect output.
*   `BOOKING_EMBED_ORIGIN`: Required when accepting `bookingEmbed`; the HTTPS origin serving the public embed script, for example `https://cdn.example.com`.
*   `BOOKING_API_ORIGIN`: Optional HTTPS origin for public booking API requests when it differs from the embed script origin, for example `https://book.example.com`. A supplied `bookingEmbed.apiOrigin` must match this allowlist.
*   `GOOGLE_MAPS_BROWSER_API_KEY`: The browser-restricted API key embedded in generated frontend HTML for the Maps JavaScript API / Places UI Kit. Trusted generated pages that contain `<gmp-*>` Google Maps web components now receive a normalized Maps JavaScript loader automatically when this key is configured; key-less loaders are omitted. Configure it separately from the server's backend Places key (`GOOGLE_MAPS_API_KEY`) to prevent key exposure.
*   `GOOGLE_MAPS_MAP_ID`: The optional map ID embedded in the generated HTML for customized Google Maps styling.
*   `FORCE_LLM_QUALITY_REVIEW` / `FORCE_QUALITY_REVIEW` / `CONSERVATIVE_QUALITY_REVIEW`: Optional cost-control override flags. When set to `true`, the live generation pipeline explicitly forces the LLM quality-review call to run even when all deterministic audits pass. By default, the LLM quality review is bypassed to conserve API token costs.
*   `SITE_TASTE_SKILL_PATH`: Optional override path for the installed `design-taste-frontend` Taste Skill `SKILL.md`. By default, live agents load `/Users/dan/Chamber/.agents/skills/design-taste-frontend/SKILL.md` and use it as the visual rubric, with factual discipline, static safety, and Google-photo allowlisting taking precedence over conflicting skill rules.
*   `SITE_STYLE_REFERENCE_GUIDE`: Optional user-provided style brief. When set, it is passed to the model as `referenceStyleGuide` so a specific reference site can guide visual quality without being hard-coded or copied as a template.
*   `ALLOWED_ORIGINS`: Optional comma-separated list of browser origins allowed to issue mutating API calls when the app is behind a reverse proxy or Talos ingress. Same-origin requests matching the `Host` header are always allowed.
*   `HOST` / `PORT`: Bind address and port. The source default is `127.0.0.1:8787`, but inside the Docker container it defaults to `0.0.0.0` for pod routing. Do not rely on loopback for authentication in production; configure `AUTH_MODE` instead.
*   `CLOUDFLARE_R2_BUCKET`: The name of the Cloudflare R2 bucket.
*   `CLOUDFLARE_R2_ACCESS_KEY_ID`: The R2 access key ID credential.
*   `CLOUDFLARE_R2_SECRET_ACCESS_KEY`: The R2 secret access key credential.
*   `CLOUDFLARE_R2_ACCOUNT_ID`: Cloudflare account ID, used to construct the endpoint URL if `CLOUDFLARE_R2_ENDPOINT` is unset.
*   `CLOUDFLARE_R2_ENDPOINT`: The absolute endpoint URL for S3 client compatibility. If set, overrides account ID derivation.
*   `CLOUDFLARE_R2_REGION`: The endpoint region. Defaults to `auto`.
*   `CLOUDFLARE_R2_PREFIX`: Object key prefix/directory inside the bucket. Defaults to `kept-sites`.
*   `KEEP_SITE_MAX_ZIP_BYTES`: Maximum allowed size of the generated draft ZIP archive. Defaults to `26214400` (25 MiB).
*   `CLOUDFLARE_PAGES_PROJECT_NAME`: Optional Pages project name. Included in the generated hosting metadata scaffold.
*   `CLOUDFLARE_PAGES_CUSTOMER_BASE_URL`: Optional customer-facing base URL for Pages hosting. Used to construct the planned customer URL in hosting metadata.



#### Polished Dashboard & Team Workflow UI Features

- **Modern SaaS Interface**:
  * **Dynamic Searched-Area Dashboard**: The UI stops presenting a fixed market (e.g. Austin, TX) and dynamically displays data for the active searched area input by the operator.
  * **Dark Navy Sidebar**: Organizes system navigation and tracks history, listing previous search sessions (Saved Searches) by their search area.
  * **Top Command Search**: Centralized command bar for quick navigation, category execution, and location targeting.
- **Dynamic KPI Cards**: Five real-time status metric cards summarizing active lead status:
  * **Prospects Found**: Total unique businesses matching the active query.
  * **Needs Website**: Discovered businesses that do not have a website URI registered.
  * **Call Queue**: Leads currently queued for phone outreach.
  * **High Lead Score**: Hot prospects with top priority lead scores.
  * **Follow Up**: Prospects with pending scheduled callbacks or follow-ups.
  * *State-Derived Counts*: The UI derives all dashboard metric counts dynamically from the actual active `businesses` state and their respective call-tracking status, avoiding hard-coded counts (except for empty-state previews).
- **Interactive Map-Style Lead Panel**:
  * **Coordinate-Backed Markers**: Renders markers for businesses. It uses actual Google Places API coordinates (latitude and longitude) when present, and falls back to approximate searched-area markers when coordinates are missing.
  * **Map Legend & Neighborhood Labels**: Visually categorizes leads by prioritization and geographic neighborhood clusters. Default neighborhood labels (e.g., Downtown, East Austin, South Congress) are used as a clearly labeled example configuration for the default location.
- **Generated Site Preview**:
  * **Hybrid Preview Drawer**: A slide-out panel that loads and displays the generated website metadata from `/sites/:slug/site-data.json` (such as the brand plan and Place Details) alongside a real live HTML iframe preview of the generated landing page draft where practical.
- **Integrated Actions & Search Controls**:
  * **Honest Search Scope**: The UI includes a search scope selection that honestly reflects the cheap/rich detail level requested from the Places API:
    * *Cheap*: Fast query returning basic contact details.
    * *Rich*: Full details query including ratings, weekday hours, reviews, and photo names.
  * **Bulk Enrichment Chunking**: Lazy enrichment of place details is automatically chunked into batches of up to 25 place IDs per request to optimize Places API utilization and avoid request timeouts.
  * **Call Tracking CRM Action**: Directly handles prospect tracking workflow states, transitions, caller queues, and detailed call notes. When clearing call tracking fields (Priority, Assignee, or Call Notes), the application uses strict null/empty semantics to cleanly update and reset the records.
- **Team Workflow & Data Controls**:
  * **Saved Searches**: Clicking a saved search in the sidebar instantly fetches and restores the search configuration (area, scope, categories) and the results, preserving any current UI selections. Subsequent "Load More" actions continue seamlessly from the saved `queryPlan` pagination state.
  * **Do Not Call (DNC) Enforcement**: Enforced at both the frontend (disables website generation/re-draft UI controls, and automatically excludes leads from bulk selections and generation) and backend levels (the site generation endpoint explicitly blocks generation for leads flagged as `do_not_call`).
  * **Draft Reviews**: Supports marking website drafts as `Needs Review`, `Approved`, or `Rejected` directly from the dashboard via dedicated review buttons (stored in the local browser session).
  * **Diagnostics & Provider Status**: Provides full visibility into active site-generation job status (showing current stage logs, progress details, and failure diagnostics) and API provider configurations (displaying Google and OpenAI status and credentials source).
  * **CSV Export**: Exports currently selected or filtered prospects with their call-tracking status and generated site URLs.
#### Running with Fixture Mode (Offline)

To run and test the application completely offline using static fixtures (no API charges or internet required):

```bash
PLACES_FIXTURE=test/fixtures/places.json DETAILS_FIXTURE=test/fixtures/place-details.json PHOTO_FIXTURE=test/fixtures/photo-media.json LLM_FIXTURE=test/fixtures/brand-sites.json SITES_OUT=out/sites npm run web
```

Once the server starts, perform the following steps:
1. Open your browser and navigate to **http://127.0.0.1:8787**.
2. Enter a target location (e.g., `"Austin, TX"`) in the search field.
3. Check the desired business categories (nail salon, barber shop) and click the **Search** button.
4. Inspect the discovered businesses on their respective cards.
5. Click the **Generate website** button on any business card to trigger the LLM website generation pipeline.

### Secondary Workflow: CLI Prospecting (Leads Export)

For automated lead generation without the web UI, you can run the CLI tool directly to export leads to a CSV or JSON file.

```bash
node bin/local-business-prospector.mjs \
  --area "Austin, TX" \
  --category "nail salon" \
  --category "barber shop" \
  --format csv \
  --out out/leads.csv
```

#### CLI Options

*   `--area` (Required): The target geographical area (e.g., `"Austin, TX"`).
*   `--category` (Optional): The business category to search for. Can be specified multiple times. Defaults to `["nail salon", "barber shop"]`.
*   `--format` (Optional): Output file format. Supports `csv` (default) and `json`.
*   `--out` (Optional): The file path where the leads will be saved. Defaults to stdout if not specified.
*   `--limit` (Optional): Limit of total places to fetch per category. Caps at 60 total per category.
## Output Schema

The tool outputs a CSV with the following columns:

| Column | Source API Field | Description |
| :--- | :--- | :--- |
| `category` | Injected search categories | The search category or categories the business matched. If a business matches multiple categories, they are joined with `; ` (e.g. `nail salon; barber shop`). |
| `name` | `displayName.text` | The localized name of the place. |
| `has_website` | Computed from `websiteUri` | Boolean (`true`/`false`) indicating whether the place has a website. |
| `website` | `websiteUri` | The business website URI. |
| `phone` | `nationalPhoneNumber` | The business national phone number. |
| `international_phone` | `internationalPhoneNumber` | The business international phone number. |
| `address` | `formattedAddress` | The full postal address of the business. |
| `rating` | `rating` | The average user rating of the place (from 1.0 to 5.0). |
| `user_rating_count` | `userRatingCount` | The total number of user reviews. |
| `business_status` | `businessStatus` | The status of the business (e.g., `OPERATIONAL`, `CLOSED_TEMPORARILY`, `CLOSED_PERMANENTLY`). |
| `primary_type` | `primaryType` | The primary category type of the business. |
| `google_maps_uri` | `googleMapsUri` | Direct Google Maps URI for the place. |
| `place_id` | `id` | The unique stable Google Place ID used for deduplication. |
| `types` | `types` | The complete list of types associated with the business, joined by `, `. |
| `weekday_hours` | `regularOpeningHours.weekdayDescriptions` | The weekly opening hours, joined by ` \| `. |

### Deduplication Strategy

If a place is found in multiple category searches, it is deduplicated using the `place_id` (the Google Place `id` field). The `category` column in the final CSV is joined with `; ` representing all categories matching the place during the run.

## Testing & Fixtures

The codebase relies on strict behavior testing.

*   **No Network in Tests:** Tests use static fixtures and injected local fetch handlers only at the external Google API boundary. They never hit the live Google Places API.
*   **Run Tests:**
    ```bash
    npm test
    ```

## Deployment Hardening & Production Operations

This application is designed for local operations and Talos Linux Kubernetes cluster deployment. Unauthenticated production exposure is unacceptable. We do not rely on loopback binding for authentication; instead, you must explicitly configure authentication using the `AUTH_MODE` environment variable.

### 1. Authentication & Ingress Integration
- **`AUTH_MODE` Choices**: Configures the API server authentication boundary. Options are:
  * `off`: Default. Unauthenticated local-dev mode only. Restricts access to the loopback interface unless `ALLOW_UNAUTHENTICATED_PUBLIC=true` is set.
  * `operator-token`: Verifies incoming requests via a Bearer token matching `OPERATOR_TOKEN`.
  * `trusted-proxy`: Header-based authentication. Trusts the `X-Auth-Proxy-Secret` header matching `TRUSTED_PROXY_SECRET` (useful for Talos Ingress / reverse proxy integration).
  * `cloudflare-access`: Trusts Cloudflare Access-authenticated requests that include standard `Cf-Access-Authenticated-User-Email` and `Cf-Access-Jwt-Assertion` headers. Use this for the production `prospector.danieljcheung.com` deployment; Cloudflare Access owns the browser password/OTP gate before traffic reaches the tunnel.
- **`ALLOW_UNAUTHENTICATED_PUBLIC`**: Set to "true" to allow public access in "off" mode (never use in production).
- **`ALLOWED_ORIGINS`**: Comma-separated browser origins allowed for CORS when served behind a reverse proxy.
- **`CREDENTIAL_ENTRY_MODE` Choices**: Configures if ephemeral session key entry is enabled:
  * `session`: Enables authenticated ephemeral server-side session credential entry (returning `credentialEntry.mode = 'session'` in the API status). Users can POST temporary keys to `/api/settings/providers` and DELETE them when done.
  * (any other value / unset): Default. Ephemeral key entry is disabled (returning `credentialEntry.mode = 'disabled'` in the API status). API keys are sourced solely from process environment variables (`GOOGLE_MAPS_API_KEY`, `OPENAI_API_KEY`), which remains the recommended secure source of truth in production (e.g. using Kubernetes Secrets). Mutating provider endpoints are disabled.
- **Ephemeral Session Credentials Security**:
  * Keys entered in `session` mode are stored strictly in-memory on the server and are never written to any persistent storage or logs.
  * Keys are never stored in browser storage (such as `localStorage` or `sessionStorage`) and are never returned raw in any API response (responses are redacted to show only the configuration source and the last 4 characters).
  * Any server restart instantly clears all session keys.
- **Talos Host Binding (`HOST=0.0.0.0`)**:
  * Inside the container, the host binds to `0.0.0.0` to allow routing.
  * Talos deployments must deploy behind a Kubernetes Service, NetworkPolicy, and Ingress controller with authentication enforced to prevent public unauthenticated access.
### 2. Multi-Stage Docker Build
The Dockerfile is structured as a multi-stage build:
- **Build Stage**: Installs development dependencies via `npm ci` and compiles TypeScript backend/Vite UI.
- **Runner Stage**: Copies only the compiled assets and runtime production dependencies. It runs under the non-root `node` user (UID 1000) and executes with a read-only root filesystem.
- **Healthcheck**: The container includes a built-in healthcheck using native Node fetch that queries `/health` every 30 seconds.

To build the image:
```bash
docker build -t local-business-prospector .
```

To run the container securely:
```bash
docker run --rm \
    --read-only \
    --tmpfs /tmp \
    --cap-drop=ALL \
    --security-opt=no-new-privileges:true \
    --user 1000:1000 \
    -p 8787:8787 \
    -e AUTH_MODE="operator-token" \
    -e OPERATOR_TOKEN="your-secure-operator-token" \
    -e SQLITE_DB_PATH="/app/out/local-business-prospector.sqlite" \
    -e GOOGLE_MAPS_API_KEY="your-google-key" \
    -e OPENAI_API_KEY="your-openai-key" \
    -e CLOUDFLARE_R2_BUCKET="your-bucket" \
    -e CLOUDFLARE_R2_ACCESS_KEY_ID="your-access-key-id" \
    -e CLOUDFLARE_R2_SECRET_ACCESS_KEY="your-secret-key" \
    -e CLOUDFLARE_R2_ACCOUNT_ID="your-account-id" \
    -v "$(pwd)/out:/app/out" \
    local-business-prospector
```

### 3. Kubernetes Production Topology & SQLite PVC Boundary
Production runs at `https://prospector.danieljcheung.com`. The public Ingress routes only to the Node dashboard/API Service. The OMP worker is an internal ClusterIP-only Service with no public Ingress; NetworkPolicy should allow dashboard pods, and only dashboard pods, to call it.

Dashboard environment for Kubernetes-hosted OMP mode:
```bash
SITE_GENERATION_MODE=omp
OMP_WORKER_URL=http://<internal-omp-worker-service>:8788
OMP_WORKER_TOKEN=<from Kubernetes Secret>
SQLITE_DB_PATH=/app/out/local-business-prospector.sqlite
SITES_OUT=/app/out/sites
AUTH_MODE=cloudflare-access
ALLOWED_ORIGINS=https://prospector.danieljcheung.com
```

The root filesystem inside the container is read-only. Mount one ReadWriteOnce PVC at `/app/out` and run one dashboard writer replica:
- `/app/out/local-business-prospector.sqlite` - SQLite state database. Global call/lead state is stored by Google `place_id` in SQLite and overlaid onto saved searches.
- `/app/out/sites/` - Generated brand static sites and the master `manifest.json`.
- `/app/out/searches/` - Legacy local JSON search logs only. JSON fallback is local/legacy and is not production-ready.
- `/app/out/cache/` - Cached Google Places API results.

If the deployment later needs multiple active dashboard writers, replace SQLite with Postgres before scaling. Do not run multiple writers against the same SQLite RWO PVC.

#### Kubernetes Secrets Guidance
Do not place OMP worker tokens, OMP provider credentials, Google keys, or R2 credentials as plaintext in Deployment YAML. Source `OMP_WORKER_TOKEN`, OMP provider auth for the worker, `GOOGLE_MAPS_API_KEY`, and Cloudflare R2 credentials from Kubernetes Secrets. OMP provider auth belongs to the worker Secret/PVC, not to the dashboard settings UI.

#### Private Draft ZIPs & Pages Scaffold Invariant
- **Private Keep-Site Archive:** The "Keep Site" operation builds a ZIP containing the complete site draft bundle, including `site-data.json` (which contains Google Places details and internal brand plans). Since these files contain non-public prospecting details and potential layout warnings, the ZIP is treated as a private retention artifact and must NOT be publicly hosted or exposed to end customers.
- **Scaffold-Only Pages Hosting:** The Cloudflare Pages hosting configuration generated during "Keep Site" is scaffold-only. No live deployment requests are issued to Cloudflare Pages APIs. The metadata includes the `customer_safe_publish_required: true` flag to specify that any future customer-facing deploy processes must publish only the static public assets (excluding `site-data.json`), rather than exposing the private ZIP archive.

#### Cloudflare Drop / Wrangler Boundary
As of the official Cloudflare docs reviewed for this plan, there is no separate production hosting product literally named `Cloudflare Drop`. The matching static-site features are Cloudflare Pages Direct Upload and dashboard drag-and-drop; the matching agentic feature is Temporary Cloudflare Accounts for AI agents using `wrangler deploy --temporary`.
- Cloudflare Pages Direct Upload with Wrangler deploys a prebuilt folder using `npx wrangler pages deploy <PUBLIC_DIR> --project-name=<PROJECT_NAME>`. Wrangler does not support ZIP uploads for Pages Direct Upload; documented limits are 20,000 files and 25 MiB per file.
- Cloudflare dashboard drag-and-drop can upload a folder or ZIP manually; documented limits are 1,000 files and 25 MiB per file.
- Temporary Cloudflare Accounts require Wrangler 4.102.0 or later, use `npx wrangler deploy --temporary`, produce a claim URL, and expire after 60 minutes if unclaimed. Official docs say this is not for production or CI/CD.
- None of these mechanisms replace the cluster-hosted Node dashboard/API because this app needs server routes, auth, SQLite/PVC state, generated-site file storage, and an internal OMP worker.
- Never upload the private Keep Site ZIP to Pages Direct Upload, dashboard drag-and-drop, temporary Workers static assets, or any “Drop” flow because it includes `site-data.json` and internal prospect/brand metadata.
- Safe manual Pages/Drop publishing requires a customer-safe folder containing only public static assets, typically `index.html` and non-private assets, excluding `site-data.json`, `manifest.json`, `*-data.json`, and private ZIPs. `customer_safe_publish_required: true` is the reminder to filter before customer publication.
- Do not add runtime `wrangler` shell-outs, `wrangler deploy --temporary`, Cloudflare Pages API deployments, or temporary-account claim flows in this pass.

### 4. Health & Readiness Probes
The application exposes separate unauthenticated liveness and readiness endpoints:
- `/health` and `/api/health` are shallow liveness probes and return exactly `{ "status": "healthy" }`.
- `/ready` and `/api/ready` are production readiness probes. They fail when SQLite is not configured/healthy, `SITES_OUT` is not readable and writable, or `SITE_GENERATION_MODE=omp` requires an OMP worker but `OMP_WORKER_URL` is missing or `/healthz` fails.

Use livenessProbe on `/health` and readinessProbe on `/ready`:
```yaml
livenessProbe:
  httpGet:
    path: /health
    port: 8787
  initialDelaySeconds: 5
  periodSeconds: 10
readinessProbe:
  httpGet:
    path: /ready
    port: 8787
  initialDelaySeconds: 5
  periodSeconds: 10
```

### 5. Metrics & Telemetry Rationale
To keep container footprint minimal, there is no active Prometheus scraper endpoint. Job progress (both site generation and Cloudflare R2 keep/upload jobs) can be monitored by polling `/api/site-jobs/:jobId` and `/api/site-keep-jobs/:jobId` respectively. Master metadata can be read from `out/sites/manifest.json`. In addition, standard logs record runtime actions and redacted error codes.
Search fanout, enrichment batches, active site-generation and keep jobs, request body sizes, and call-tracking text fields are bounded to prevent accidental API spend or local resource exhaustion.

### 6. Validation Commands
- Verify container health status:
  `docker inspect --format='{{json .State.Health}}' <container-id>`
- Verify local API server health:
  `curl -f http://127.0.0.1:8787/health`
- Verify Keep Site endpoint status via curl:
  `curl -i -X POST -H "Content-Type: application/json" -d '{"placeId":"your-place-id"}' http://127.0.0.1:8787/api/sites/your-slug/keep`
- Validate build and execute backend/UI tests:
  `npm run validate`

