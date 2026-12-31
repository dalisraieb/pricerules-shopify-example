# PriceRules + Shopify (reference integration)

PriceRules ([pricerules.app](https://pricerules.app)) answers one question for your
store: *"what does customer X pay for SKU Y at quantity Q?"* It ships a ready-made
plugin for WooCommerce today. Shopify has no native PriceRules app yet, so this repo
is a worked example of wiring the same pricing engine into a Shopify store using
pieces Shopify already gives every merchant: **metafields** and a **Shopify Function**.

This is not an app you install. It's a pattern you adapt: a small sync job plus a
discount Function, both small enough to read in one sitting.

## Why this shape, and not a live API call at checkout

The intuitive design, "call the PriceRules API from checkout and get back a price",
does not work on Shopify. Checkout UI Extensions cannot change the charged price,
only **Shopify Functions** can, and Functions run sandboxed (compiled to Wasm) with
**no network access at runtime**. There is no live HTTP call at the moment of checkout.

So instead of a live call, this repo does what PriceRules' own backend already does
for WooCommerce: resolve prices ahead of time and cache the result close to where
it's needed.

```
 ┌──────────────┐   resolve/bulk    ┌─────────────────┐   write metafields   ┌──────────┐
 │ PriceRules    │ ────────────────▶│  sync-prices.ts  │ ────────────────────▶│ Shopify  │
 │ workspace API │                  │  (runs on a      │  (Admin API,          │ metafields│
 └──────────────┘                  │   schedule)      │   GraphQL)            └──────────┘
                                                                                     │
                                                                                     ▼
                                                                          ┌────────────────────┐
                                                                          │ pricerules-discount │
                                                                          │ (Shopify Function,   │
                                                                          │  reads metafields,   │
                                                                          │  applies the price    │
                                                                          │  at checkout)         │
                                                                          └────────────────────┘
```

Same architecture as price-worker's Redis cache for WooCommerce, just targeting
Shopify metafields as the "cache" instead of Redis.

## What's here

```
sync/
  shopify-admin.ts    # thin wrapper over the Shopify Admin GraphQL API (metafield writes)
  sync-prices.ts      # calls your PriceRules resolve/bulk endpoint, writes results to Shopify
  package.json

extensions/
  pricerules-discount/
    shopify.extension.toml
    src/cart_lines_discounts_generate_run.ts        # Shopify Function: reads the synced metafield, returns a discount
    src/cart_lines_discounts_generate_run.graphql   # the data the Function reads from the cart
    package.json
```

**Don't hand-copy `extensions/pricerules-discount/` into a fresh app.** Shopify's
Function build tooling (package names, the build command, `generated/api.ts`'s
shape) changes between API versions, and a hand-maintained `package.json` will
drift out of date. Instead, scaffold a new Function extension with the CLI
(`shopify app generate extension` → pick **Discount** under "Functions" → name
it `pricerules-discount`) and then just port in the logic from
`src/cart_lines_discounts_generate_run.ts` and the query from
`src/cart_lines_discounts_generate_run.graphql` — those two files are the part
specific to PriceRules; everything else the CLI generates for you is current as
of whatever Shopify CLI version you have installed.

## Setup

1. **A Shopify Partner account + dev store.** Free, no card needed:
   [partners.shopify.com](https://partners.shopify.com). Functions can only be
   tested against a real store, nothing fakes that locally.
2. **A PriceRules API key** for your workspace (Settings → API in the dashboard).
3. Install the [Shopify CLI](https://shopify.dev/docs/apps/build/cli-for-apps),
   scaffold an app (`npm init @shopify/app@latest`), then generate the Function
   extension inside it (`shopify app generate extension`, pick **Discount**) and
   port in this repo's `src/` files as above.
4. In the generated app's `shopify.app.toml`, make sure `access_scopes.scopes`
   includes `read_products,write_products,read_customers,write_customers,write_discounts`
   — the Function needs `write_products` to register as a discount type at all,
   and `write_discounts` to create the automatic discount via the Admin API
   below.
5. `shopify app deploy` to build and register the Function, then `shopify app dev`
   to install it on your dev store (it prompts you to pick the store and
   auto-grants the scopes above).
6. **Activate the discount.** Because this Function has no companion "discount
   function settings" UI extension, picking it from Shopify admin's
   *Discounts → Create discount* dialog just opens your app's embedded home
   page, not a creation form — that's expected, not a bug. Create the automatic
   discount directly via the Admin GraphQL API instead (easiest from the
   GraphiQL console `shopify app dev` prints a URL for):
   ```graphql
   mutation {
     discountAutomaticAppCreate(automaticAppDiscount: {
       title: "PriceRules dynamic pricing"
       functionId: "<id from the shopifyFunctions query below>"
       startsAt: "2026-01-01T00:00:00Z"
       discountClasses: [PRODUCT]
       combinesWith: { orderDiscounts: true, productDiscounts: false, shippingDiscounts: true }
     }) {
       automaticAppDiscount { discountId title status }
       userErrors { field message }
     }
   }
   ```
   Get the function ID first with:
   ```graphql
   query { shopifyFunctions(first: 10) { nodes { id title apiType } } }
   ```
7. Set environment variables for the sync script. Dev Dashboard apps no longer
   show a static "Admin API access token" to copy — instead the sync script
   exchanges your app's client ID/secret for a short-lived token on each run
   (the [client credentials grant](https://shopify.dev/docs/apps/build/authentication-authorization/client-credentials-grant),
   which only works because the app and the store are in the same
   organization). Get `SHOPIFY_CLIENT_ID` / `SHOPIFY_CLIENT_SECRET` from your
   app's Dev Dashboard page → Settings → Credentials:
   ```
   PRICERULES_API_KEY=sk_live_...
   PRICERULES_BASE_URL=https://pricerules.app
   SHOPIFY_STORE=your-dev-store.myshopify.com
   SHOPIFY_CLIENT_ID=...
   SHOPIFY_CLIENT_SECRET=...
   ```
8. Run the sync once by hand to see it work:
   ```bash
   cd sync && npm install && npm run sync
   ```

## What the sync script actually does

For each Shopify customer you want priced by PriceRules, it:

1. Looks up (or you maintain) a mapping from the Shopify customer to your
   PriceRules customer code.
2. Calls `POST /api/v1/pricing/resolve/bulk` for every SKU in your catalog at
   quantity 1 (adjust if you price by quantity breaks too).
3. Writes the resolved prices into a `pricerules.prices` **metafield on the
   customer** (a JSON map of `sku -> price`), via the Shopify Admin API.

Run this on a schedule (a cron job, a scheduled task, a webhook on
`customers/update` or on your own rule changes, whichever fits how often your
rules change) rather than on every checkout.

## What the Function does

`extensions/pricerules-discount/src/run.ts` reads the current cart, reads the
buyer's `pricerules.prices` metafield, and for each line item whose SKU has a
synced price, returns a discount that brings the line to that price. If the
metafield is missing or a SKU isn't in it, that line is left alone (falls through
to the normal Shopify price), mirroring PriceRules' own `NO_RULE` behavior.

## Honest limitations of this example

- This is a **reference pattern**, not a packaged, installable app. Expect to
  adapt the customer-code mapping and the sync trigger to your own store.
- Discount Functions can only discount, they cannot show a different list price
  on the product page itself, that's the theme's job (a theme app extension can
  read the same metafield to adjust the displayed price before checkout).
- One metafield write per customer sync keeps this simple; a very large catalog
  may want to shard the JSON map or push per-SKU metafields instead.

## License

MIT. Adapt freely.
