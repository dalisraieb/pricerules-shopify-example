/**
 * Thin wrapper over the Shopify Admin GraphQL API, just enough to:
 *   - list customers
 *   - write a JSON metafield onto a customer
 *
 * This intentionally does not pull in the full Shopify Admin API client
 * library, so it's easy to read end to end. Swap in `@shopify/shopify-api`
 * if you'd rather use the official client.
 *
 * Auth: this uses the OAuth client credentials grant (client_id + client_secret
 * -> a short-lived access token), rather than a static Admin API token. This
 * only works because the app and the store are in the same Shopify
 * organization (Dev Dashboard apps have no "reveal token" screen anymore).
 * See https://shopify.dev/docs/apps/build/authentication-authorization/client-credentials-grant
 */

const STORE = requireEnv("SHOPIFY_STORE"); // e.g. your-dev-store.myshopify.com
const CLIENT_ID = requireEnv("SHOPIFY_CLIENT_ID");
const CLIENT_SECRET = requireEnv("SHOPIFY_CLIENT_SECRET");
const API_VERSION = process.env.SHOPIFY_API_VERSION ?? "2025-10";

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

let cachedToken: { value: string; expiresAt: number } | null = null;

/**
 * Exchanges the app's client_id/client_secret for a short-lived Admin API
 * access token (client credentials grant, ~24h expiry), caching it for the
 * life of this process so a single sync run doesn't request a new token per
 * GraphQL call.
 */
async function getAccessToken(): Promise<string> {
  const now = Date.now();
  if (cachedToken && cachedToken.expiresAt > now + 60_000) {
    return cachedToken.value;
  }

  const res = await fetch(`https://${STORE}/admin/oauth/access_token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
    }),
  });

  if (!res.ok) {
    throw new Error(`Client credentials grant failed: ${res.status} ${await res.text()}`);
  }

  const body = (await res.json()) as { access_token: string; expires_in: number };
  cachedToken = { value: body.access_token, expiresAt: now + body.expires_in * 1000 };
  return body.access_token;
}

async function adminGraphQL<T>(query: string, variables: Record<string, unknown>): Promise<T> {
  const accessToken = await getAccessToken();
  const res = await fetch(`https://${STORE}/admin/api/${API_VERSION}/graphql.json`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Shopify-Access-Token": accessToken,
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
