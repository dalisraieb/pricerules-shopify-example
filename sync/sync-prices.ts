/**
 * Pulls negotiated prices from a PriceRules workspace and pushes them into
 * Shopify customer metafields, so the pricerules-discount Function can apply
 * them at checkout without any live network call.
 *
 * Run this on a schedule (cron, a scheduled task, or triggered off a webhook
 * when your pricing rules change) rather than on every checkout.
 *
 * NOTE: the exact request/response shape of PriceRules' public API is
 * authoritative at https://pricerules.app/docs/api-reference — check it
 * there before relying on this in production; this file is a worked example,
 * not a copy of the generated API contract.
 */

import { listCustomers, writeCustomerPrices } from "./shopify-admin.js";

const PRICERULES_BASE_URL = process.env.PRICERULES_BASE_URL ?? "https://pricerules.app";
const PRICERULES_API_KEY = requireEnv("PRICERULES_API_KEY");

// Replace with however you load your actual SKU list (your own catalog, a
// Shopify product export, etc). Kept as a flat list here for clarity.
const SKUS_TO_SYNC: string[] = (process.env.PRICERULES_SKUS ?? "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

interface ResolveItem {
  sku: string;
  final_price: number;
  match_reason: string;
}

interface ResolveBulkResponseEntry {
  customer: { id: string; found: boolean } | null;
  warnings: { code: string; message: string }[];
  items: ResolveItem[];
}

async function resolveBulk(
  customerCode: string,
  skus: string[],
): Promise<ResolveBulkResponseEntry> {
  const res = await fetch(`${PRICERULES_BASE_URL}/api/v1/pricing/resolve/bulk`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${PRICERULES_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      requests: [
        {
          customer_id: customerCode,
          products: skus.map((sku) => ({ sku, quantity: 1 })),
        },
      ],
    }),
  });

  if (!res.ok) {
    throw new Error(`PriceRules resolve/bulk failed: ${res.status} ${await res.text()}`);
  }

  const body = (await res.json()) as { data: ResolveBulkResponseEntry[] };
  return body.data[0];
}

async function main() {
  if (SKUS_TO_SYNC.length === 0) {
    console.error(
      "No SKUs to sync. Set PRICERULES_SKUS (comma-separated) or edit this script to load your catalog.",
    );
    process.exit(1);
  }

  const customers = await listCustomers();
  console.log(`Syncing prices for ${customers.length} customer(s) x ${SKUS_TO_SYNC.length} SKU(s)...`);

  let synced = 0;
  for (const customer of customers) {
    const result = await resolveBulk(customer.priceRulesCode, SKUS_TO_SYNC);

    if (result.warnings.some((w) => w.code === "CUSTOMER_NOT_FOUND")) {
      // Not every Shopify customer has a matching PriceRules customer code,
      // and that's fine, PriceRules prices them as anonymous. Skip writing a
      // metafield in that case so the Function falls through to Shopify's
      // normal price.
      continue;
    }

    const pricesBySku: Record<string, number> = {};
    for (const item of result.items) {
      if (item.match_reason !== "NO_RULE") {
        pricesBySku[item.sku] = item.final_price;
      }
    }

    if (Object.keys(pricesBySku).length === 0) continue;

    await writeCustomerPrices(customer.id, pricesBySku);
    synced += 1;
  }

  console.log(`Done. Wrote metafields for ${synced} customer(s).`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
