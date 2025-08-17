import 'dotenv/config';
import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';

/* ========= ENV ========= */
const {
  SHOPIFY_SHOP,                 // e.g. "hyrbtf-pg.myshopify.com" or "logorollingpapers.com"
  SHOPIFY_ACCESS_TOKEN,         // Admin API access token
  SHOPIFY_API_VERSION = '2024-07',
  ALLOWED_ORIGINS = '',         // Comma-separated origins, supports "*" and wildcards like https://*.myshopify.com
  PORT = 3000,

  SHOPIFY_STORE_DOMAIN,
  SHOPIFY_ADMIN_ACCESS_TOKEN
} = process.env;

/* Normalize any input (custom domain or URL) into *.myshopify.com */
function normalizeMyShopifyDomain(shop) {
  if (!shop) return '';
  let s = shop.trim()
    .replace(/^https?:\/\//, '')
    .replace(/\/.*$/, ''); // strip path

  if (s.endsWith('.myshopify.com')) return s; // already good

  // turn apex / custom domain into subdomain guess
  const base = s.replace(/^www\./, '').replace(/\..*$/, '');
  return `${base}.myshopify.com`;
}

const STORE = normalizeMyShopifyDomain(SHOPIFY_SHOP || SHOPIFY_STORE_DOMAIN);
const TOKEN = SHOPIFY_ACCESS_TOKEN || SHOPIFY_ADMIN_ACCESS_TOKEN;

if (!STORE || !TOKEN) {
  console.error('Missing env. Set SHOPIFY_SHOP (or SHOPIFY_STORE_DOMAIN) and SHOPIFY_ACCESS_TOKEN (or SHOPIFY_ADMIN_ACCESS_TOKEN).');
  process.exit(1);
}

/* ========= APP ========= */
const app = express();
app.set('trust proxy', 1);
app.use(helmet());
app.use(express.json({ limit: '100kb' }));

/* ========= CORS =========
   If ALLOWED_ORIGINS is empty, we allow your live domain (if SHOPIFY_SHOP was a non-myshopify domain)
   and your myshopify preview by default. Otherwise we use the env list. Supports "*" and wildcards. */
function compileOriginPatterns(list) {
  return list
    .map(s => s.trim())
    .filter(Boolean)
    .map((pattern) => {
      const escaped = pattern
        .replace(/^http:\/\//, 'http://')
        .replace(/^https:\/\//, 'https://')
        .replace(/[.+?^${}()|[\]\\]/g, '\\$&')  // escape regex meta
        .replace(/\\\*/g, '.*');                // wildcard -> .*
      return new RegExp(`^${escaped}$`);
    });
}

const defaultOrigins = (() => {
  const raw = (process.env.SHOPIFY_SHOP || '').trim();
  const apex = raw && !raw.endsWith('.myshopify.com')
    ? `https://${raw.replace(/^https?:\/\//, '').replace(/\/.*$/, '')}`
    : '';
  return [apex, `https://${STORE}`].filter(Boolean);
})();

const originsEnv = (ALLOWED_ORIGINS || '').trim();
const allowAll = originsEnv === '*';
const allowedList = originsEnv ? originsEnv.split(',') : defaultOrigins;
const allowedPatterns = compileOriginPatterns(allowedList);

app.use(
  cors({
    origin(origin, cb) {
      if (!origin || allowAll) return cb(null, true); // curl/postman or allow all
      const ok = allowedPatterns.some(rx => rx.test(origin));
      if (ok) return cb(null, true);
      console.warn(`[CORS] Blocked origin: ${origin}`);
      return cb(new Error('Not allowed by CORS'), false);
    },
    optionsSuccessStatus: 204,
    // If you need cookies across origins, also set credentials: true and reflect the exact origin above.
    // credentials: true,
  })
);

/* ========= RATE LIMIT ========= */
const limiter = rateLimit({ windowMs: 60 * 1000, max: 40 });
app.use('/create-draft', limiter);

/* ========= VALIDATION ========= */
const AddressSchema = z.object({
  first_name: z.string().optional(),
  last_name: z.string().optional(),
  company: z.string().optional(),
  address1: z.string(),
  address2: z.string().optional(),
  city: z.string(),
  province: z.string().optional(),
  zip: z.string(),
  country: z.string(),
  phone: z.string().optional()
});

const CreateDraftSchema = z.object({
  title: z.string().min(1).default('Custom Item'),
  price: z.coerce.number().min(0.5).max(100000),
  quantity: z.coerce.number().int().min(1).max(100),

  // Associate either by ID or just leave top-level email on the draft
  customerId: z.union([z.coerce.number().int(), z.string()]).optional(),
  email: z.string().email().optional(),

  // Shipping
  shippingPrice: z.coerce.number().min(0).max(100000).default(0),
  shippingTitle: z.string().default('Shipping'),
  shippingAddress: AddressSchema.optional(),
  useCustomerDefaultAddress: z.boolean().optional(),

  // Extras
  imageUrl: z.string().url().optional(),
  note: z.string().optional(),
  // e.g. {"Color":"Red","Size":"XL"}
  properties: z.record(z.string()).optional()
});

/* ========= SHOPIFY ADMIN HELPER ========= */
async function shopifyAdmin(path, init = {}) {
  const url = `https://${STORE}/admin/api/${SHOPIFY_API_VERSION}${path}`;
  const r = await fetch(url, {
    ...init,
    headers: {
      'X-Shopify-Access-Token': TOKEN,
      'Content-Type': 'application/json',
      'Accept': 'application/json',
      ...(init.headers || {})
    }
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) {
    const err = new Error('Shopify Admin API error');
    err.status = r.status;
    err.payload = data;
    throw err;
  }
  return data;
}

/* ========= ROUTES ========= */
app.get('/health', (req, res) => res.json({ ok: true, store: STORE }));

// Create a Draft Order and return the invoice URL
app.post('/create-draft', async (req, res) => {
  try {
    const input = CreateDraftSchema.parse(req.body || {});

    const lineItem = {
      title: input.title,
      quantity: input.quantity,
      price: input.price.toFixed(2),
      requires_shipping: true
    };

    // Line item properties
    const props = [];
    if (input.properties) {
      for (const [name, value] of Object.entries(input.properties)) props.push({ name, value });
    }
    if (input.imageUrl) props.push({ name: 'Image URL', value: input.imageUrl });
    if (props.length) lineItem.properties = props;

    const draftBody = {
      draft_order: {
        line_items: [lineItem],

        // Associate by customer ID if provided, else just put email on draft
        ...(input.customerId ? { customer: { id: Number(input.customerId) } } : {}),
        ...(input.email ? { email: input.email } : {}),

        ...(input.shippingAddress ? { shipping_address: input.shippingAddress } : {}),
        ...(input.shippingPrice > 0
          ? { shipping_line: { title: input.shippingTitle, price: input.shippingPrice.toFixed(2) } }
          : {}),
        use_customer_default_address: !!input.useCustomerDefaultAddress,

        ...(input.note ? { note: input.note } : {}),
        ...(input.imageUrl ? { note_attributes: [{ name: 'Image URL', value: input.imageUrl }] } : {})
      }
    };

    const data = await shopifyAdmin('/draft_orders.json', {
      method: 'POST',
      body: JSON.stringify(draftBody)
    });

    const draft = data?.draft_order;
    if (!draft?.invoice_url) {
      // Rare; refetch once
      const refetched = await shopifyAdmin(`/draft_orders/${draft.id}.json`);
      return res.json({
        draftOrderId: refetched?.draft_order?.id,
        name: refetched?.draft_order?.name,
        invoiceUrl: refetched?.draft_order?.invoice_url
      });
    }

    res.json({ draftOrderId: draft.id, name: draft.name, invoiceUrl: draft.invoice_url });
  } catch (e) {
    if (e.name === 'ZodError') return res.status(400).json({ error: e.issues });
    console.error('Create draft failed:', e.payload || e);
    return res.status(e.status || 500).json({ error: e.payload || e.message || 'Server error' });
  }
});

/* ========= START ========= */
app.listen(Number(PORT), () => {
  console.log(`Server listening on http://localhost:${PORT}`);
});
