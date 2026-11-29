# Country-scoped catalog visibility (Feature 2)

`INTERNATIONAL_SHOPPING_ENABLED` decides whether TrendDrop is a set of
domestic markets or one global marketplace.

| Flag | Buyer experience |
| --- | --- |
| `false` (default) | A visitor sees **every listing that ships from their own country and nothing else**. Cross-border checkout is refused. |
| `true` | The global catalog is visible and cross-border checkout is allowed. |

Visibility is enforced server-side. Hiding cards in the client would leak the
same items through the API, wishlists and search.

## One authority: `shipsFrom`

`shipsFrom` on the listing is the item's origin country. It is:

- what the card shows and the shipping quote uses,
- what the catalog and facets filter on,
- what the checkout gates (`create-intent`, `confirm-batch`, single confirm,
  legacy cart checkout) compare against the buyer's country.

Because all four use one field, **a listing you can see is a listing you can
buy**, and a listing you cannot buy is not discoverable. The seller's profile
country is only a fallback for legacy rows that predate the field. The schema
uppercases and trims `shipsFrom`, so `us` and `US` are the same market.

## How the viewer's country is resolved

`server/utils/listingVisibility.js` delegates to `resolveRequestCountry`, the
resolver the region gate already uses:

1. **IP evidence** — CDN geo header (`CF-IPCountry`, CloudFront, Vercel,
   App Engine, Azure, Fastly) or the offline `geoip-lite` lookup. Trusted only
   when the request arrived through a proxy hop, so a direct client cannot
   spoof it.
2. **Authenticated profile country** from the Bearer token.
3. **`X-Country-Code`** client hint (native apps on networks where the IP
   lookup fails). It can never override IP evidence.
4. `PLATFORM_COUNTRY` / Render region as a last resort.

No evidence at all (private IP, unknown lookup) fails **open**: the catalog is
returned unscoped. That mirrors the documented region-gate policy — commerce
must not break because a geo lookup failed — and is safe because checkout
still refuses a cross-border purchase.

## Surfaces covered

| Surface | Endpoint |
| --- | --- |
| Catalog / home | `GET /api/listings` |
| Catalog search | `GET /api/listings/search` |
| Filter facets | `GET /api/search/brands`, `/colors`, `/sizes` |
| Listing detail + similar items | `GET /api/listings/:id` |
| Public closet | `GET /api/listings/user/:userId`, `GET /api/users/:id/closet` |
| Following feed | `GET /api/users/feed` |
| Saved-search results | `GET /api/saved-searches/:id/results` |

Scoped responses carry the market that answered:

```json
{ "listings": [], "total": 4, "marketScope": { "countryScoped": true, "country": "US" } }
```

Owners (their own listing) and admins bypass the scope for direct links, so
sellers can manage a foreign-origin item and support can investigate it.

Drafts, sold and out-of-stock rows stay excluded in every market.

## Verification

```bash
cd server
NODE_ENV=test npx jest --runInBand --forceExit tests/countryVisibility.test.js
```

The 18-case suite pins: completeness of the home market across pagination,
zero leakage of foreign ids, GB/DE markets, drafts/sold/out-of-stock, search,
facets, closets, feed, saved searches, direct-link 404 with owner/admin
bypass, profile-country scope without a hint, IP-over-hint anti-spoofing, the
documented fail-open path, the flag-on global catalog, and the
visible⇒purchasable invariant (`shipsFrom` versus the checkout gate).
