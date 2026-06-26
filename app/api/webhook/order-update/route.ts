import { NextRequest, NextResponse } from 'next/server';
import crypto from 'crypto';
import {
  ShopifyOrder,
  resolveOrderGid,
  getExistingVariantQuantity,
  addVariantToOrder
} from '@/app/lib/shopify-order-edit';

// This is a webhook handler for the "checkout/completed" or "orders/create" events
// It detects when a qualifying purchase is made and adds a replacement pack directly
// to the order for fulfillment rather than just flagging it.

const SHOPIFY_WEBHOOK_SECRET = process.env.SHOPIFY_WEBHOOK_SECRET || '';
const BYPASS_WEBHOOK_VERIFICATION = process.env.BYPASS_WEBHOOK_VERIFICATION === 'true';

// Expansion packs (e.g. Chaos, Mayhem): a pair shares one replacement pack.
const TRIGGER_VARIANT_IDS = (process.env.TRIGGER_VARIANT_IDS || '').split(',');
// Big Bundle products: each unit ordered always earns its own replacement pack.
// Defaults to the known Big Bundle product ID; override via env if it changes.
const BIG_BUNDLE_PRODUCT_IDS = (process.env.BIG_BUNDLE_PRODUCT_IDS || '8400639819984')
  .split(',')
  .map((id) => id.trim())
  .filter(Boolean);
// The variant of the replacement (OG) pack that gets added to qualifying orders.
const OG_VARIANT_ID = process.env.OG_VARIANT_ID || '';

/**
 * Verifies that the webhook request is genuinely from Shopify
 */
function verifyShopifyWebhook(body: string, hmacHeader: string | null): boolean {
  // If in development mode and bypass is enabled, skip verification
  if (BYPASS_WEBHOOK_VERIFICATION) {
    console.warn('⚠️ Webhook verification bypassed - NEVER use this in production!');
    return true;
  }

  if (!SHOPIFY_WEBHOOK_SECRET || !hmacHeader) return false;

  const generatedHash = crypto
    .createHmac('sha256', SHOPIFY_WEBHOOK_SECRET)
    .update(body)
    .digest('base64');

  return crypto.timingSafeEqual(Buffer.from(generatedHash), Buffer.from(hmacHeader));
}

/**
 * Computes how many replacement (OG) packs an order qualifies for, based purely
 * on the customer-purchased products in the order.
 *
 * Expansion packs (e.g. Chaos, Mayhem): a Chaos + Mayhem pair shares one
 * replacement pack, so these contribute the MAX quantity across pack types.
 *
 * Big Bundles: every Big Bundle unit always earns its own replacement pack, so
 * these contribute their SUMMED quantity.
 *
 * The two contributions are added together.
 *
 * Examples:
 *   2 Chaos + 1 Mayhem                 -> max(2,1)        = 2
 *   1 Chaos + 1 Mayhem                 -> max(1,1)        = 1
 *   2 Chaos + 3 Mayhem                 -> max(2,3)        = 3
 *   2 Big Bundles + 3 Mayhem + 1 Chaos -> 2 + max(3,1)   = 5
 */
function getDesiredReplacementQuantity(order: ShopifyOrder): number {
  if (!order.line_items || !Array.isArray(order.line_items)) {
    return 0;
  }

  // Sum quantities per expansion pack type (a pack type may span multiple line items)
  const expansionQtyByPack: Record<string, number> = {};
  let bigBundleQty = 0;

  for (const item of order.line_items) {
    const productId = item.product_id ? String(item.product_id) : '';
    if (!productId) continue;
    const qty = typeof item.quantity === 'number' ? item.quantity : 0;

    if (TRIGGER_VARIANT_IDS.includes(productId)) {
      expansionQtyByPack[productId] = (expansionQtyByPack[productId] || 0) + qty;
    } else if (BIG_BUNDLE_PRODUCT_IDS.includes(productId)) {
      bigBundleQty += qty;
    }
  }

  const expansionQtys = Object.values(expansionQtyByPack);
  const expansionTotal = expansionQtys.length > 0 ? Math.max(...expansionQtys) : 0;
  const total = expansionTotal + bigBundleQty;

  console.log(
    `Desired replacement quantity: expansion(max)=${expansionTotal}, bigBundles(sum)=${bigBundleQty}, total=${total}`
  );
  return total;
}

export async function POST(request: NextRequest) {
  try {
    // Get the request body as text to verify the HMAC
    const rawBody = await request.text();

    // Verify webhook signature
    const hmacHeader = request.headers.get('x-shopify-hmac-sha256');
    if (!verifyShopifyWebhook(rawBody, hmacHeader)) {
      console.error('Invalid webhook signature');
      return NextResponse.json({ error: 'Invalid webhook signature' }, { status: 401 });
    }

    // Parse the body after verification
    const order = JSON.parse(rawBody) as ShopifyOrder;

    console.log('Received order webhook for order #', order.order_number);
    if (order.line_items) {
      console.log(`Order contains ${order.line_items.length} line items`);
      order.line_items.forEach((item, index) => {
        console.log(`Item ${index + 1}: product_id=${item.product_id}, variant_id=${item.variant_id}, quantity=${item.quantity}`);
      });
    }

    // How many replacement packs this order qualifies for, from purchased products.
    const desiredQuantity = getDesiredReplacementQuantity(order);

    if (desiredQuantity <= 0) {
      console.log('Order does not qualify for any replacement packs');
      return NextResponse.json({ success: true, message: 'Webhook received' }, { status: 200 });
    }

    // Reconcile against what's already on the order. Because Shopify can deliver
    // the same order webhook more than once, we query the live order state and
    // only add the difference — so duplicate deliveries never double-add.
    const orderGid = resolveOrderGid(order);
    const existingQuantity = await getExistingVariantQuantity(orderGid, OG_VARIANT_ID);
    const quantityToAdd = desiredQuantity - existingQuantity;

    if (quantityToAdd <= 0) {
      console.log(
        `Replacement packs already satisfied (have ${existingQuantity}, need ${desiredQuantity}); nothing to add`
      );
      return NextResponse.json(
        { success: true, message: 'Replacement packs already satisfied' },
        { status: 200 }
      );
    }

    console.log(
      `Adding ${quantityToAdd} replacement pack(s) (desired ${desiredQuantity}, existing ${existingQuantity})`
    );

    const result = await addVariantToOrder(orderGid, OG_VARIANT_ID, quantityToAdd, {
      notifyCustomer: false,
      staffNote: `Added ${quantityToAdd} replacement pack(s)`
    });

    if (!result || result.errors) {
      console.error('Error adding replacement pack to order:', result?.errors || 'Unknown error');
      return NextResponse.json(
        { error: 'Failed to add replacement pack to order', details: result?.errors || 'Unknown error' },
        { status: 500 }
      );
    }

    return NextResponse.json(
      { success: true, message: `Added ${quantityToAdd} replacement pack(s) to order` },
      { status: 200 }
    );
  } catch (error) {
    console.error('Error processing webhook:', error);
    return NextResponse.json(
      { error: 'Error processing webhook', details: String(error) },
      { status: 500 }
    );
  }
}
