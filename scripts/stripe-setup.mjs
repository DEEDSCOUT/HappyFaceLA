// Stripe Product/Price/Payment Link Setup
// Default to an offline plan. Only an approved run may load the local key or SDK.

import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, "..");

// Silently load .env.local without printing values
function loadEnvLocal() {
  const envPath = resolve(ROOT, ".env.local");
  const raw = readFileSync(envPath, "utf-8");
  const env = {};
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx === -1) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    const value = trimmed.slice(eqIdx + 1).trim();
    if (key && value) {
      env[key] = value;
    }
  }
  return env;
}

const PRODUCT_NAME = "Happy Faces LA Booking Deposit";
const DEPOSIT_AMOUNT = 5000; // $50.00 USD in cents
const PRODUCT_METADATA = {
  business: "Happy Faces LA",
  payment_type: "booking_deposit",
  deposit_amount: "50",
  currency: "usd",
};

// ── Step 4: Create or verify product ──────────────────────────────────────

async function findOrCreateProduct(stripe) {
  // Search for existing product by metadata
  const existing = await stripe.products.search({
    query: `active:\"true\" AND metadata[\"payment_type\"]:\"booking_deposit\"`,
    limit: 1,
  });

  if (existing.data.length > 0) {
    const product = existing.data[0];
    console.log(`📦 Product exists: "${product.name}" (${product.id})`);
    return product;
  }

  const product = await stripe.products.create({
    name: PRODUCT_NAME,
    description: "Booking deposit applied toward event balance.",
    metadata: PRODUCT_METADATA,
    active: true,
  });

  console.log(`📦 Product created: "${product.name}" (${product.id})`);
  return product;
}

// ── Step 4: Create or verify price ────────────────────────────────────────

async function findOrCreatePrice(stripe, productId) {
  // Search for existing price on this product
  const prices = await stripe.prices.list({
    product: productId,
    active: true,
    type: "one_time",
    limit: 5,
  });

  const exactMatch = prices.data.find(
    (p) =>
      p.unit_amount === DEPOSIT_AMOUNT && p.currency === "usd"
  );

  if (exactMatch) {
    console.log(`💰 Price exists: $${(exactMatch.unit_amount / 100).toFixed(2)} ${exactMatch.currency.toUpperCase()} (${exactMatch.id})`);
    return exactMatch;
  }

  const price = await stripe.prices.create({
    product: productId,
    unit_amount: DEPOSIT_AMOUNT,
    currency: "usd",
    metadata: PRODUCT_METADATA,
  });

  console.log(`💰 Price created: $${(price.unit_amount / 100).toFixed(2)} ${price.currency.toUpperCase()} (${price.id})`);
  return price;
}

// ── Step 5: Create or verify reusable payment link ────────────────────────

async function findOrCreatePaymentLink(stripe, priceId) {
  // Search for existing payment link for this price
  const links = await stripe.paymentLinks.list({
    active: true,
    limit: 100,
  });

  // A payment link references line_items which contain price IDs
  // We need to fetch each to check line items
  for (const link of links.data) {
    const lineItems = await stripe.paymentLinks.listLineItems(link.id, { limit: 5 });
    const matches = lineItems.data.some(
      (item) => item.price?.id === priceId
    );
    if (matches) {
      console.log(`🔗 Payment link exists`);
      console.log(`   Reusable: ${link.after_completion?.type === "redirect" ? "YES" : "check metadata"}`);
      console.log(`   Amount: $${(DEPOSIT_AMOUNT / 100).toFixed(2)} USD`);
      return link;
    }
  }

  const paymentLink = await stripe.paymentLinks.create({
    line_items: [{ price: priceId, quantity: 1 }],
    after_completion: { type: "redirect", redirect: { url: "https://happyfacesla.com/booking-policy/" } },
    payment_method_types: ["card"],
    // Reusable payment link flags
    allow_promotion_codes: false,
    billing_address_collection: "auto",
    customer_creation: "if_required",
    custom_text: {
      submit: { message: "Your $50 deposit will be applied toward your event balance." },
    },
    invoice_creation: { enabled: true },
    phone_number_collection: { enabled: false },
    shipping_address_collection: { allowed_countries: [] }, // No shipping
    // Quantity adjustment: disabled by not including adjustable_quantity
  });

  console.log(`🔗 Payment link created`);
  console.log(`   Reusable: YES`);
  console.log(`   Amount: $${(DEPOSIT_AMOUNT / 100).toFixed(2)} USD`);
  return paymentLink;
}

// ── Run ────────────────────────────────────────────────────────────────────

async function createStripeClient(key) {
  const { default: Stripe } = await import("stripe");
  return new Stripe(key, { apiVersion: "2026-05-27.dahlia" });
}

export async function runSetup(args, readConfig = loadEnvLocal, createClient = createStripeClient) {
  if (args.length === 0 || (args.length === 1 && args[0] === "--dry-run")) {
    console.log("Dry run. No credentials loaded or Stripe API calls made.");
    console.log("Plan to reuse or create the booking deposit product, a one-time USD 50 price and a reusable card payment link.");
    console.log("Apply requires --apply --owner-approved. A live key also requires --live.");
    return;
  }

  const flags = new Set(args);
  if (flags.size !== args.length || !flags.has("--apply") || !flags.has("--owner-approved") ||
      args.some((arg) => !["--apply", "--owner-approved", "--live"].includes(arg))) {
    throw new Error("Refusing Stripe setup. Use --dry-run or --apply --owner-approved [--live].");
  }

  const key = readConfig().STRIPE_SECRET_KEY;
  const mode = typeof key === "string" && /^(?:sk|rk)_(test|live)_[A-Za-z0-9]+$/.exec(key)?.[1];
  if (!mode || (mode === "live") !== flags.has("--live")) {
    throw new Error("Refusing Stripe setup. A valid key matching the approved mode is required.");
  }

  const stripe = await createClient(key);
  console.log("Approved Stripe setup in " + mode + " mode.");
  const product = await findOrCreateProduct(stripe);
  const price = await findOrCreatePrice(stripe, product.id);
  await findOrCreatePaymentLink(stripe, price.id);
  console.log("Setup complete. No charges, payouts or refunds requested.");
}

if (import.meta.main) {
  runSetup(process.argv.slice(2)).catch((error) => {
    // Do not echo raw SDK responses, configuration or secret values.
    const reason = error instanceof Error && error.message.startsWith("Refusing Stripe setup.")
      ? error.message
      : "Stripe setup failed. Check local configuration and reconcile any partial setup before retrying.";
    console.error(reason);
    process.exitCode = 1;
  });
}
