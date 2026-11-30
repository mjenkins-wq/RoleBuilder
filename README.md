# Hive (formerly Role Framework Builder) — Cloudflare Worker

A private, Access-protected role framework and self-assessment app. It is designed to run as a Cloudflare Worker with Workers Builds for automatic deployments from GitHub.

## What it does

- Keeps each user's boards, scores, and reflections in a separate Durable Object storage record keyed by the identity verified by Cloudflare Access.
- Starts each new account with editable Partner Director and Marketing Director framework boards and a first-visit welcome screen. Users can preview the curated starter boards (created by the Role Framework Builder team) and create a personal board; only their own boards are shown outside the admin inventory, and private assessment data is never included in previews.
- Defaults new boards to AI generation from a job title, with optional role context for tailoring scope and competencies. Only the submitted title and context are sent for framework generation, not saved boards, scores, or reflections. Users can refine an existing role into a separate board so the original assessment remains intact. AI draft generation is validated and limited server-side to 10 requests per user per hour.
- For leadership roles (including VP, Director, Manager, Lead, Head, and Chief), ensures a **People Management & Leadership** master tile with **Hiring and Recruitment**, **People Management**, and **Performance Coaching** focus areas. Existing leadership boards receive this tile on next load, with existing focus-area assessments preserved.
- Supports private role boards, explicit board renaming, header/focus-area editing, board deletion with its associated private assessment data, a traditional table view, 1–5 self-assessment scores, private reflection fields, and a review heatmap / top-and-bottom view. The self-assessment is organized into clickable header sections.
- Provides an admin-only board inventory. Admins can inspect all board definitions and owners, but the endpoint deliberately omits assessment scores and reflection notes.
- Uses Cloudflare Access identity on the server. It does not accept a user ID, email, or admin flag from the browser as proof of identity.

## Deploy through Cloudflare Workers Builds

1. Make sure the Cloudflare Worker you created is named `role-framework-builder`. If it has a different name, update `name` in `wrangler.jsonc` to match it before connecting Builds.
2. In the Cloudflare dashboard, open **Workers & Pages → your Worker → Settings → Builds → Connect**, then connect this GitHub repository and the `main` branch. The GitHub **Cloudflare Workers and Pages** app must be installed on `mjenkins-wq` and allowed to access `RoleFramework`.
3. Use the repository root as the project root. Use `npm install` as the build command (or leave it empty if the dashboard installs dependencies automatically) and `npm run deploy` as the deploy command.
4. Keep Cloudflare Access enabled for all Worker traffic. The app API requires `ctx.access` on every request. Static files are embedded into the Worker at build time so Access identity remains available to the API handler.

Cloudflare Workers Builds deploys when a commit is pushed to the connected production branch. Confirm Access is enabled before publishing application code. Check results in the Worker's **Deployments → View Build History** page; retry a failed build from its menu after resolving the reported cause.

## Admin setup

Set a Worker **secret** named `ADMIN_EMAILS` to one or more comma-separated, exact email addresses, for example `admin@example.com`. Set it in the dashboard under the Worker's **Settings → Variables and Secrets** (or use `npx wrangler secret put ADMIN_EMAILS`). Admin status is decided on the server from the verified Access identity. Alternatively, an Access identity group named `role-framework-admins` can be included in the identity's `groups` claim.

A regular user can only load or update their own record. The `/api/admin/boards` endpoint checks admin authorization and returns framework structure and owner email only; assessment scores and notes are not included.

## Data and privacy notes

- The single Durable Object instance stores records under distinct per-user keys. The browser never chooses the storage key; the Worker derives it from the verified Access identity.
- The prior Gadget stored a shared state object. This Worker seeds reusable framework structures only; it intentionally does **not** migrate any shared legacy self-assessment scores or reflections into the new private system.
- Use a stable Cloudflare Access identity provider. If a user's verified email changes and Access does not provide a stable `sub`, the email fallback is treated as a new account.
- Protect the Worker with Access before using it for real board or assessment data.

## Local development

```sh
npm install
npx wrangler dev
```

For local API testing, configure Wrangler's local Access identity simulation or use the deployed Worker through its Access-protected URL. Do not disable authentication in production.

## Configuration

- `wrangler.jsonc`: Worker name and SQLite-backed Durable Object migration.
- `src/worker.js`: Access-authenticated API, static asset responses, and per-user storage.
- `scripts/embed-assets.mjs`: embeds the responsive browser UI in the Worker bundle during build.
- `public/`: responsive browser UI.
- `ADMIN_EMAILS`: runtime secret; do not commit admin addresses or tokens into source control.

Workers AI generation uses the `AI` binding configured in `wrangler.jsonc` and the `@cf/meta/llama-3.3-70b-instruct-fp8-fast` model with JSON Schema output mode. The Cloudflare account must have Workers AI enabled for the binding to work. The model uses only the submitted job title and optional role context; users should review and edit generated frameworks before relying on them. Usage is subject to Cloudflare Workers AI pricing.

## Using Claude for role generation (optional)

Role generation uses Claude first when `ANTHROPIC_MODEL` is set (it is declared in `wrangler.jsonc`), and falls back to Workers AI if every Claude attempt fails.

- `ANTHROPIC_MODEL` — currently `anthropic/claude-sonnet-5.5` (Cloudflare's model ID). Change it in `wrangler.jsonc`.
- Two routes are tried in order:
  1. **Direct** — if the `ANTHROPIC_API_KEY` **secret** is set, the Worker calls Anthropic's API with the matching native model name (`claude-sonnet-5-5`).
  2. **Binding** — if the model ID contains a `/`, the Worker calls it through the `AI` binding and AI Gateway, billed to your Cloudflare account (Unified Billing) or a BYOK key stored on the gateway. Set `AI_GATEWAY_ID` to use a gateway other than `default`.
- Never commit secrets. Set `ANTHROPIC_API_KEY` under Settings → Variables and Secrets (type *Secret*) or with `npx wrangler secret put ANTHROPIC_API_KEY`.

Only the job title and optional role context are sent. Claude returns the framework through a forced tool call, so the response is structured JSON.
