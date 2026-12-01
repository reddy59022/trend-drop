# UI gap audit — server endpoints vs client screens

Audit of every HTTP endpoint the Express app exposes against every call the
React client makes. Two numbers are easy to confuse: **routes** are screens,
**endpoints** are operations. Most screens call five to fifteen endpoints, so
63 routes backed by 332 endpoints is normal, not a 140-screen hole.

## Method

- Endpoints: every `router.get/post/put/patch/delete` and `router.route()`
  handler in `server/routes/*`, prefixed with its mount from `server/server.js`
  (430 definitions, including a few exported twice under two mount points).
- Client calls: every `api.*` / `axios.*` / `fetch(` call with a literal or
  template URL in `client/src` (406 call sites), matched by method and
  normalised path (`/listings/${id}` ≡ `/listings/:id`).
- Every endpoint reported as unreferenced was then re-checked by hand against
  the pages and `services/api.js`, because some URLs are assembled from
  variables or called through a provider SDK.

## Result

| Measure | Count |
| --- | --- |
| Endpoint definitions | 430 |
| Endpoints with a client call site | 332 |
| Unreferenced after path matching | 98 |
| Unreferenced *and* no string reference anywhere in the client | 22 |

The 22 zero-reference endpoints split as follows.

### No UI needed (server-to-server or scheduled)

| Endpoint | Why |
| --- | --- |
| `POST /shipping/easypost-webhook` | external carrier callback |
| `POST /payments/webhook` | Stripe callback |
| `POST /shipping/tracking-event`, `POST /shipping/auto-track` | carrier/cron ingestion |
| `POST /orders/auto-process`, `POST /orders/:id/auto-complete` | scheduled lifecycle jobs |
| `POST /payouts/auto-create` | scheduled payouts |
| `POST /cart/abandon`, `POST /cart/expired` | abandonment cron |
| `POST /payments/test-confirm` | sandbox helper used by specs |
| `POST /mobile/barcode-lookup` | native shell bridge |
| `GET /notifications/unread-count` | client uses `/notifications?unread=true`, which returns the same count |
| `GET /onboarding/checklist` | server-side helper; the page reads `/users/me/onboarding` |
| `POST /shipping/calculate-breakdown` | checkout math is computed locally; the endpoint is a quoting API |
| `GET /vendors/shared-inventory` (`PUT`) | enterprise API surface, used by API clients not the storefront |
| `GET /shipping/carriers`, `GET /shipping/tracking-statuses` | reference data for external label integrations |

### Implemented in this change (TDD, covered by unit + browser tests)

| Endpoint | Where it now lives |
| --- | --- |
| `GET /listings/bulk-export` | “Export CSV” on `/seller/listings/bulk` |
| `POST /listings/bulk-boost` | tier select + “Boost Selected” on the same page |
| `DELETE /notifications/:id` | per-row delete button on `/notifications` (confirm dialog) |
| `GET /seller-communities/:id/leaderboard` | “Leaderboard” on each community card |
| `POST /seller-communities/:id/challenges` | “New challenge” form on each community card |

Tests: `client/src/pages/__tests__/{BulkListingManager,Notifications,SellerCommunities}.test.js`
and `e2e/tests/prod/44-ui-gap-actions.spec.js` (5 browser tests, each asserts the
response and the resulting server state).

### Genuine gaps still open

| Endpoint | Missing surface | Risk |
| --- | --- | --- |
| `POST /shipping/label/:transactionId`, `GET /shipping/label/:transactionId`, `POST /shipping/void/:transactionId` | seller label purchase / download / void; `/orders/:id` only shows tracking once the label exists | money movement — needs product copy and refund behaviour agreed |
| `POST /orders/:id/process-return`, `POST /orders/:id/return-shipped` | seller-side return handling; the buyer can request a return but the seller cannot progress it | state machine — needs its own workflow spec |
| `POST /seller-communities/:id/achievements` | moderators cannot award a badge (leaderboard only counts them) | needs a member picker |
| `GET /admin/settlements/audit`, `POST /admin/settlements/reconcile` | no admin settlements screen | money movement — needs finance review |
| `GET /marketplace/geo-status` | no “marketplace unavailable in your region” banner | informational only |
| `GET /shop-boost/status/:sellerId` | no boost status card outside the listing form | low |

## Verdict

The real UI gap was **11 user-facing actions** behind 22 endpoints, not 140
missing screens. Five are implemented and tested here; six remain, and each is
blocked on either money movement (labels, settlements) or a workflow decision
(returns) rather than on missing endpoints.
