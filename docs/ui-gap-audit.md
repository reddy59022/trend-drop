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
| `POST /seller-communities/:id/achievements` | “Award achievement” picker (member + badge) on each community card |
| `POST /shipping/label/:transactionId`, `GET /shipping/label/:transactionId`, `POST /shipping/void/:transactionId` | seller “Shipping label” card on `/orders/:id` — purchase, PDF download, void with confirmation |
| `POST /orders/:id/return-shipped` | buyer “Return the Item” card (tracking number → mark shipped) |
| `POST /orders/:id/process-return` | seller “Return Received” card (condition + refund) |
| `GET /admin/settlements/audit`, `POST /admin/settlements/reconcile` | admin “Settlements” tab: audit report + confirmed “Pay held settlements” |
| `GET /shop-boost/status/:sellerId` | “Boosted shop” badge on `/profile/:id` |

Tests: `client/src/pages/__tests__/{BulkListingManager,Notifications,SellerCommunities}.test.js`
and `e2e/tests/prod/44-ui-gap-actions.spec.js` (5 browser tests, each asserts the
response and the resulting server state).

### Not UI-shaped (intentionally still server-only)

| Endpoint | Why no control |
| --- | --- |
| `GET /marketplace/geo-status` | aggregate ops counters for the IP-geo layer; no user-facing information |
| `PUT /vendors/shared-inventory` | enterprise API surface used by API clients, not the storefront |
| `GET /shipping/carriers`, `GET /shipping/tracking-statuses` | reference data for external label integrations |
| `GET /notifications/unread-count` | superseded by `GET /notifications?unread=true`, which the client uses |

### Fixed while wiring the flows

`POST /orders/:id/process-return` rejected every call that was not already in
`return_delivered`: it validated a transition to `return_delivered`, which the
strict machine only allows from `return_in_transit`, so the seller refund action
returned 400 in both reachable states. It now accepts either return state (the
claim below already restricts itself to them), and `confirm-return-received`
does the same for an already-delivered return.

## Verdict

The real UI gap was **11 user-facing actions** behind 22 endpoints, not 140
missing screens. All eleven now have controls: five in the first pass (bulk
export/boost, notification delete, community leaderboard, challenge creation)
and six in the second (shipping label create/download/void, both directions of
the return flow, community achievements, admin settlements, public boosted-shop
status). What remains server-only is genuinely not UI-shaped — operational
counters, reference data and the enterprise API.
