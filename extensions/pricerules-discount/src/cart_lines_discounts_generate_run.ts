/**
 * Shopify Function (Discount target: cart.lines.discounts.generate.run).
 *
 * Reads the buyer's synced PriceRules prices (written by sync/sync-prices.ts
 * into a customer metafield) and returns a line-item discount bringing each
 * priced SKU down to its negotiated price.
 *
 * Functions run in a sandboxed Wasm environment with no network access, so
 * this NEVER calls the PriceRules API directly. All it has is whatever was
 * synced ahead of time into the metafield this reads below.
 *
 * Scaffolded with `shopify app generate extension` (CLI-generated build
 * tooling and generated/api.ts types) rather than hand-written — Shopify's
 * Functions API and package names move between API versions, so always
 * start from the CLI's own scaffold rather than copying this file's shape
 * blind into a different api_version.
 */
import {
  DiscountClass,
  ProductDiscountSelectionStrategy,
  CartInput,
  CartLinesDiscountsGenerateRunResult,
} from "../generated/api";

type PriceMap = Record<string, number>;

export function cartLinesDiscountsGenerateRun(
  input: CartInput,
): CartLinesDiscountsGenerateRunResult {
  const hasProductDiscountClass = input.discount.discountClasses.includes(
    DiscountClass.Product,
  );

  if (!hasProductDiscountClass || !input.cart.lines.length) {
    return { operations: [] };
  }

  const metafieldValue = input.cart.buyerIdentity?.customer?.metafield?.value;

  // No synced prices for this buyer (not a PriceRules customer, or the sync
  // hasn't run yet). Apply nothing, fall through to Shopify's normal price,
  // same as PriceRules' own NO_RULE behavior.
  if (!metafieldValue) {
    return { operations: [] };
  }

  let prices: PriceMap;
  try {
    prices = JSON.parse(metafieldValue);
  } catch {
    // Malformed metafield value, fail safe by discounting nothing rather
    // than guessing.
    return { operations: [] };
  }

  const candidates = [];

  for (const line of input.cart.lines) {
    if (line.merchandise.__typename !== "ProductVariant") {
      continue;
    }

    const sku = line.merchandise.sku;
    if (!sku) continue;

    const resolvedPrice = prices[sku];
    const currentPrice = Number(line.cost.amountPerQuantity.amount);

    // Prices never go below 0, and we only discount, never mark up, same
    // rule as PriceRules' own resolution engine.
    if (
      typeof resolvedPrice !== "number" ||
      resolvedPrice <= 0 ||
      resolvedPrice >= currentPrice
    ) {
      continue;
    }

    const discountPerUnit = currentPrice - resolvedPrice;

    candidates.push({
      message: "PriceRules price",
      targets: [
        {
          cartLine: {
            id: line.id,
          },
        },
      ],
      value: {
        fixedAmount: {
          amount: discountPerUnit,
          appliesToEachItem: true,
        },
      },
    });
  }

  if (!candidates.length) {
    return { operations: [] };
  }

  return {
    operations: [
      {
        productDiscountsAdd: {
          candidates,
          selectionStrategy: ProductDiscountSelectionStrategy.All,
        },
      },
    ],
  };
}
