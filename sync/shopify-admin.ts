/**
 * Thin wrapper over the Shopify Admin GraphQL API, just enough to:
 *   - list customers
 *   - write a JSON metafield onto a customer
 *
 * This intentionally does not pull in the full Shopify Admin API client
 * library, so it's easy to read end to end. Swap in `@shopify/shopify-api`
 * if you'd rather use the official client.
 */

const STORE = requireEnv("SHOPIFY_STORE"); // e.g. your-dev-store.myshopify.com
const ADMIN_TOKEN = requireEnv("SHOPIFY_ADMIN_ACCESS_TOKEN");
const API_VERSION = process.env.SHOPIFY_API_VERSION ?? "2025-10";

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

async function adminGraphQL<T>(query: string, variables: Record<string, unknown>): Promise<T> {
  const res = await fetch(`https://${STORE}/admin/api/${API_VERSION}/graphql.json`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Shopify-Access-Token": ADMIN_TOKEN,
    },
    body: JSON.stringify({ query, variables }),
  });

  if (!res.ok) {
    throw new Error(`Shopify Admin API error: ${res.status} ${await res.text()}`);
  }

  const body = (await res.json()) as { data?: T; errors?: unknown[] };
  if (body.errors?.length) {
    throw new Error(`Shopify Admin API returned errors: ${JSON.stringify(body.errors)}`);
  }
  return body.data as T;
}

export interface ShopifyCustomer {
  id: string; // gid://shopify/Customer/...
  email: string | null;
  // Map this to your PriceRules customer code however makes sense for your
  // store, e.g. a separate "pricerules.customer_code" metafield, a tag, or
  // (simplest) the email itself if that's how PriceRules identifies customers.
  priceRulesCode: string;
}

/**
 * Lists every customer, paginating through Shopify's cursor-based pagination.
 * Replace `priceRulesCode` below with however you actually derive the
 * PriceRules customer code for each Shopify customer.
 */
export async function listCustomers(): Promise<ShopifyCustomer[]> {
  const customers: ShopifyCustomer[] = [];
  let cursor: string | null = null;

  for (;;) {
    const data = await adminGraphQL<{
      customers: {
        pageInfo: { hasNextPage: boolean; endCursor: string | null };
        nodes: { id: string; email: string | null }[];
      };
    }>(
      `query ListCustomers($cursor: String) {
        customers(first: 100, after: $cursor) {
          pageInfo { hasNextPage endCursor }
          nodes { id email }
        }
      }`,
      { cursor },
    );

    for (const node of data.customers.nodes) {
      if (!node.email) continue; // adapt if you key by something else
      customers.push({ id: node.id, email: node.email, priceRulesCode: node.email });
    }

    if (!data.customers.pageInfo.hasNextPage) break;
    cursor = data.customers.pageInfo.endCursor;
  }

  return customers;
}

/**
 * Writes the resolved SKU -> price map onto a customer as a single JSON
 * metafield (namespace "pricerules", key "prices"). The Shopify Function
 * reads this same metafield at checkout.
 */
export async function writeCustomerPrices(
  customerId: string,
  pricesBySku: Record<string, number>,
): Promise<void> {
  await adminGraphQL(
    `mutation SetPrices($metafields: [MetafieldsSetInput!]!) {
      metafieldsSet(metafields: $metafields) {
        userErrors { field message }
      }
    }`,
    {
      metafields: [
        {
          ownerId: customerId,
          namespace: "pricerules",
          key: "prices",
          type: "json",
          value: JSON.stringify(pricesBySku),
        },
      ],
    },
  );
}
