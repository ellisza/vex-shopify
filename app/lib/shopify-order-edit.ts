// Shared Shopify Admin API helpers for reading and editing orders.
// Generic order-edit primitives live here; business rules (which products
// qualify, how many packs to add) stay in the route that uses them.

const SHOPIFY_ADMIN_API_KEY = process.env.SHOPIFY_ADMIN_API_KEY || '';
const SHOPIFY_STORE_DOMAIN = process.env.SHOPIFY_STORE_DOMAIN || '';
const SHOPIFY_API_VERSION = '2024-04';

// TypeScript interfaces for Shopify order/checkout data
export interface LineItem {
  variant_id: string | number;
  product_id?: string | number;
  quantity: number;
  [key: string]: unknown;
}

export interface ShopifyOrder {
  id: string | number;
  admin_graphql_api_id?: string;
  order_number: string | number;
  line_items: LineItem[];
  [key: string]: unknown;
}

interface UserError {
  field: string | null;
  message: string;
}

export interface AdminApiResponse {
  data?: {
    orderEditBegin?: {
      calculatedOrder: { id: string };
      userErrors: UserError[];
    };
    orderEditAddVariant?: {
      calculatedLineItem: { id: string };
      userErrors: UserError[];
    };
    orderEditCommit?: {
      order: { id: string };
      userErrors: UserError[];
    };
  };
  errors?: Array<{ message: string; [key: string]: unknown }>;
}

function graphqlEndpoint(): string {
  return `https://${SHOPIFY_STORE_DOMAIN}/admin/api/${SHOPIFY_API_VERSION}/graphql.json`;
}

/**
 * Executes a GraphQL request against the Shopify Admin API and returns the
 * parsed JSON. Throws on HTTP errors or top-level GraphQL errors.
 */
async function shopifyGraphQL<T = unknown>(
  query: string,
  variables: Record<string, unknown>
): Promise<T> {
  const response = await fetch(graphqlEndpoint(), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Shopify-Access-Token': SHOPIFY_ADMIN_API_KEY
    },
    body: JSON.stringify({ query, variables })
  });

  if (!response.ok) {
    const statusText = await response.text();
    throw new Error(`Shopify HTTP error ${response.status}: ${statusText}`);
  }

  const result = await response.json();
  if (result.errors) {
    throw new Error('Shopify GraphQL error: ' + JSON.stringify(result.errors));
  }
  return result as T;
}

/**
 * Compares two Shopify IDs by their trailing numeric portion, so a raw numeric
 * ID and a gid://... ID for the same object are treated as equal.
 */
export function idMatches(
  a: string | number | undefined,
  b: string | number | undefined
): boolean {
  if (a === undefined || b === undefined || a === '' || b === '') return false;
  const tail = (v: string | number) => String(v).split('/').pop();
  return tail(a) === tail(b);
}

/**
 * Resolves the order's GID, constructing it from the numeric ID when the
 * webhook payload doesn't include the gid:// form.
 */
export function resolveOrderGid(order: ShopifyOrder): string {
  let orderGid = order.admin_graphql_api_id;
  if (!orderGid || !orderGid.startsWith('gid://')) {
    if (order.id) {
      orderGid = `gid://shopify/Order/${order.id}`;
    }
  }
  if (!orderGid) {
    throw new Error('Unable to determine order GID');
  }
  return orderGid;
}

/**
 * Queries an order's CURRENT committed line items and returns the total
 * quantity of the given variant already on the order.
 *
 * This is the basis for idempotency: a duplicate webhook delivery can re-read
 * the live order state and see what a prior run already added. The webhook
 * payload reflects the order at creation time and will NOT show our edits, so
 * callers must query live state here rather than trust the payload.
 */
export async function getExistingVariantQuantity(
  orderGid: string,
  variantId: string
): Promise<number> {
  const query = `
    query getOrderLineItems($id: ID!) {
      order(id: $id) {
        lineItems(first: 250) {
          edges {
            node {
              quantity
              variant { id }
            }
          }
        }
      }
    }
  `;

  const result = await shopifyGraphQL<{
    data?: {
      order?: {
        lineItems?: { edges?: Array<{ node?: { quantity?: number; variant?: { id?: string } } }> };
      };
    };
  }>(query, { id: orderGid });

  const edges = result.data?.order?.lineItems?.edges || [];
  let existing = 0;
  for (const edge of edges) {
    const node = edge?.node;
    if (node && idMatches(node.variant?.id, variantId)) {
      existing += typeof node.quantity === 'number' ? node.quantity : 0;
    }
  }

  console.log(`Order ${orderGid} currently has ${existing} of variant ${variantId}`);
  return existing;
}

/**
 * Adds `quantity` of a product variant to an existing order via the Admin API
 * order-edit flow (begin -> add variant -> commit). Returns the commit result,
 * or null if a required config value is missing or the edit fails.
 */
export async function addVariantToOrder(
  orderGid: string,
  variantId: string,
  quantity: number,
  options: { notifyCustomer?: boolean; staffNote?: string } = {}
): Promise<AdminApiResponse | null> {
  if (!SHOPIFY_ADMIN_API_KEY || !variantId) {
    console.error('Missing required Shopify config for order edit (API key or variant ID)');
    return null;
  }

  if (quantity <= 0) {
    console.warn(`addVariantToOrder called with non-positive quantity (${quantity}); skipping`);
    return null;
  }

  const variantGid = /^gid:\/\/shopify\/ProductVariant\//.test(variantId)
    ? variantId
    : `gid://shopify/ProductVariant/${variantId}`;

  try {
    // Step 1: Begin an order edit session
    console.log(`Starting order edit for ${orderGid}, adding ${quantity} of ${variantGid}`);
    const beginResult = await shopifyGraphQL<AdminApiResponse>(
      `
        mutation orderEditBegin($id: ID!) {
          orderEditBegin(id: $id) {
            calculatedOrder { id }
            userErrors { field message }
          }
        }
      `,
      { id: orderGid }
    );

    const beginErrors = beginResult.data?.orderEditBegin?.userErrors;
    if (beginErrors && beginErrors.length > 0) {
      throw new Error('Error beginning order edit: ' + JSON.stringify(beginErrors));
    }

    const calculatedOrderId = beginResult.data?.orderEditBegin?.calculatedOrder?.id;
    if (!calculatedOrderId) {
      throw new Error('No calculatedOrder ID returned from orderEditBegin');
    }

    // Step 2: Add the variant to the calculated order
    const addResult = await shopifyGraphQL<AdminApiResponse>(
      `
        mutation orderEditAddVariant($id: ID!, $quantity: Int!, $variantId: ID!) {
          orderEditAddVariant(id: $id, variantId: $variantId, quantity: $quantity) {
            calculatedLineItem { id }
            userErrors { field message }
          }
        }
      `,
      { id: calculatedOrderId, variantId: variantGid, quantity }
    );

    const addErrors = addResult.data?.orderEditAddVariant?.userErrors;
    if (addErrors && addErrors.length > 0) {
      throw new Error('Error adding variant to order: ' + JSON.stringify(addErrors));
    }

    if (!addResult.data?.orderEditAddVariant?.calculatedLineItem?.id) {
      throw new Error('No calculatedLineItem ID returned from orderEditAddVariant');
    }

    // Step 3: Commit the changes
    console.log('Committing order edit changes');
    const commitResult = await shopifyGraphQL<AdminApiResponse>(
      `
        mutation orderEditCommit($id: ID!, $notifyCustomer: Boolean!, $staffNote: String) {
          orderEditCommit(id: $id, notifyCustomer: $notifyCustomer, staffNote: $staffNote) {
            order { id }
            userErrors { field message }
          }
        }
      `,
      {
        id: calculatedOrderId,
        notifyCustomer: options.notifyCustomer ?? false,
        staffNote: options.staffNote ?? `Added ${quantity} promotional item(s)`
      }
    );

    const commitErrors = commitResult.data?.orderEditCommit?.userErrors;
    if (commitErrors && commitErrors.length > 0) {
      throw new Error('Error committing order edit: ' + JSON.stringify(commitErrors));
    }

    console.log('Successfully committed order edit');
    return commitResult;
  } catch (error) {
    console.error('Error editing order:', error);
    return null;
  }
}
