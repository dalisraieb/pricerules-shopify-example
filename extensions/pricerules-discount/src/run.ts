/**
 * Shopify Function (Discount target): reads the buyer's synced PriceRules
 * prices (written by sync/sync-prices.ts into a customer metafield) and
 * returns a line-item discount bringing each priced SKU down to its
 * negotiated price.
 *
 * Functions run in a sandboxed Wasm environment with no network access, so
 * this NEVER calls the PriceRules API directly. All it has is whatever was
 * synced ahead of time into the metafield this reads below.
 *
 * NOTE: check this against the current Shopify Functions API version and
 * generated types (`shopify app function build` / the Shopify CLI's
 * generated `generated/api.ts`) before deploying, Shopify's Function schema
 * evolves between API versions.
 */

interface CartLine {
  id: string;
  quantity: number;
  cost: { amountPerQuantity: { amount: string } };
  merchandise: { sku?: string | null };
}

interface CartInput {
  cart: {
    buyerIdentity?: {
      customer?: {
        pricesMetafield?: { value: string } | null;
      } | null;
    } | null;
    lines: CartLine[];
  };
}

interface Discount {
  targets: { productVariant: { id: string } }[];
  value: { fixedAmount: { amount: string } };
}

interface FunctionResult {
  discounts: Discount[];
  discountApplicationStrategy: "FIRST" | "MAXIMUM" | "ALL";
}

export function cartLinesDiscountsGenerateRun(input: CartInput): FunctionResult {
  const rawPrices = input.cart.buyerIdentity?.customer?.pricesMetafield?.value;

  // No synced prices for this buyer (not a PriceRules customer, or the sync
  // hasn't run yet). Apply nothing, fall through to Shopify's normal price,
  // same as PriceRules' own NO_RULE behavior.
  if (!rawPrices) {
    return { discounts: [], discountApplicationStrategy: "FIRST" };
  }

  let pricesBySku: Record<string, number>;
  try {
    pricesBySku = JSON.parse(rawPrices);
  } catch {
    // Malformed metafield value, fail safe by discounting nothing rather
    // than guessing.
    return { discounts: [], discountApplicationStrategy: "FIRST" };
  }

  const discounts: Discount[] = [];

  for (const line of input.cart.lines) {
    const sku = line.merchandise.sku;
    if (!sku || !(sku in pricesBySku)) continue;

    const negotiatedPrice = pricesBySku[sku];
    const currentUnitPrice = Number(line.cost.amountPerQuantity.amount);
    const discountPerUnit = currentUnitPrice - negotiatedPrice;

    // Prices never go below 0, and we only discount, never mark up, same
    // rule as PriceRules' own resolution engine.
    if (discountPerUnit <= 0) continue;

    discounts.push({
      targets: [{ productVariant: { id: line.id } }],
      value: { fixedAmount: { amount: (discountPerUnit * line.quantity).toFixed(2) } },
    });
  }

  return {
    discounts,
    discountApplicationStrategy: "ALL",
  };
}
