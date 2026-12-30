import type { PoolClient } from 'pg';
import { HttpError } from '../config/transaction';

type Queryable = Pick<PoolClient, 'query'>;
export interface Goods { productId: string | null; quantity: number }
/** Why the central stock moves, for its history. Movements inside a reseller's depot are not recorded. */
export interface Movement {
  kind: 'INITIAL' | 'RECEIPT' | 'CORRECTION' | 'SALE' | 'SALE_CANCELLED' | 'CREDIT_NOTE' | 'TRANSFER' | 'TRANSFER_CANCELLED';
  actorId: string;
  documentId?: string;
}

/** Quantity per product, always in the same order: two simultaneous movements never wait for each other in a circle. */
function perProduct(goods: Goods[]): [string, number][] {
  const total = new Map<string, number>();
  for (const { productId, quantity } of goods) {
    if (productId && quantity > 0) total.set(productId, (total.get(productId) || 0) + quantity);
  }
  return [...total].sort(([a], [b]) => a.localeCompare(b));
}

/**
 * Moves the central stock of one product and writes its history in one statement: neither can exist without the
 * other. Returns false, and changes nothing, if the stock would go below zero or the product does not exist.
 */
async function moveCentral(client: Queryable, companyId: string, productId: string, change: number, why: Movement): Promise<boolean> {
  const moved = await client.query(
    `WITH moved AS (
       UPDATE public.products SET stock_quantity = COALESCE(stock_quantity, 0) + $3::int
        WHERE company_id = $1 AND id = $2 AND ($3::int > 0 OR stock_quantity >= -$3::int)
        RETURNING id, stock_quantity)
     INSERT INTO public.stock_movements (company_id, product_id, kind, quantity_before, change, quantity_after, document_id, actor_id)
     SELECT $1, id, $4, stock_quantity - $3::int, $3::int, stock_quantity, $5, $6 FROM moved`,
    [companyId, productId, change, why.kind, why.documentId ?? null, why.actorId],
  );
  return Boolean(moved.rowCount);
}

/**
 * Takes goods out of a depot: a reseller's, or the central one (resellerId null). The check and the withdrawal are
 * one statement, so the stock never goes below zero, whoever sells or approves a restock at the same moment.
 */
export async function takeStock(client: Queryable, companyId: string, resellerId: string | null, goods: Goods[], why: Movement): Promise<void> {
  for (const [productId, quantity] of perProduct(goods)) {
    const taken = resellerId
      ? (await client.query(
        `UPDATE public.reseller_stocks SET quantity = quantity - $1, updated_at = NOW()
          WHERE reseller_id = $2 AND product_id = $3 AND quantity >= $1`, [quantity, resellerId, productId])).rowCount
      : await moveCentral(client, companyId, productId, -quantity, why);
    if (taken) continue;
    const name = (await client.query('SELECT name FROM public.products WHERE id = $1 AND company_id = $2', [productId, companyId])).rows[0]?.name;
    throw new HttpError(409, `Stock insuffisant au dépôt${resellerId ? '' : ' central'} : ${name ?? 'produit inconnu'}.`, 'OUT_OF_STOCK');
  }
}

/** Puts goods back into the depot they came from. */
export async function returnStock(client: Queryable, companyId: string, resellerId: string | null, goods: Goods[], why: Movement): Promise<void> {
  for (const [productId, quantity] of perProduct(goods)) {
    if (resellerId) {
      await client.query(
        `INSERT INTO public.reseller_stocks (reseller_id, product_id, quantity) VALUES ($1, $2, $3)
         ON CONFLICT (reseller_id, product_id) DO UPDATE SET quantity = public.reseller_stocks.quantity + EXCLUDED.quantity, updated_at = NOW()`,
        [resellerId, productId, quantity],
      );
    } else {
      await moveCentral(client, companyId, productId, quantity, why);
    }
  }
}

/** First line of the history of a new product. */
export async function recordInitialStock(client: Queryable, companyId: string, productId: string, quantity: number, actorId: string): Promise<void> {
  if (!quantity) return;
  await client.query(
    `INSERT INTO public.stock_movements (company_id, product_id, kind, quantity_before, change, quantity_after, actor_id)
     VALUES ($1, $2, 'INITIAL', 0, $3, $3, $4)`,
    [companyId, productId, quantity, actorId],
  );
}

export const CORRECTION_REASONS = ['LOSS', 'BREAKAGE', 'THEFT', 'EXPIRED', 'COUNT_ERROR', 'OTHER'];

export type StockChange =
  | { kind: 'RECEIPT'; quantity: number; purchasePrice: string | null; note: string | null }
  // expected: the stock on screen when the shelf was counted.
  | { kind: 'CORRECTION'; counted: number; expected: number; reason: string; note: string | null };

const bad = (message: string, code: string) => new HttpError(400, message, code);
const LIMIT = 1_000_000;

export function parseStockChange(kind: StockChange['kind'], body: any): StockChange {
  const note = typeof body?.note === 'string' ? body.note.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim() || null : null;
  if (note && note.length > 250) throw bad('Texte trop long.', 'NOTE_TOO_LONG');
  if (kind === 'RECEIPT') {
    if (!Number.isInteger(body?.quantity) || body.quantity < 1 || body.quantity > LIMIT) throw bad('Quantité invalide.', 'INVALID_QUANTITY');
    const price = String(body.purchasePrice ?? '').trim().replace(',', '.');
    if (price && !/^\d{1,13}(\.\d{1,2})?$/.test(price)) throw bad("Prix d'achat invalide.", 'INVALID_PRICE');
    return { kind, quantity: body.quantity, purchasePrice: price || null, note };
  }
  if (!Number.isInteger(body?.counted) || body.counted < 0 || body.counted > LIMIT || !Number.isInteger(body.expected)) {
    throw bad('Quantité invalide.', 'INVALID_QUANTITY');
  }
  if (!CORRECTION_REASONS.includes(body.reason) || (body.reason === 'OTHER' && !note)) throw bad('Le motif est obligatoire.', 'REASON_REQUIRED');
  return { kind, counted: body.counted, expected: body.expected, reason: body.reason, note };
}

/**
 * A receipt adds to whatever the stock is now. A correction sets the counted quantity, but only if nothing moved
 * since the stock it was compared with was read: a sale made while counting is never erased, the count is checked
 * again. The new purchase price is for what comes next: no past document or movement is recomputed.
 */
export async function changeStock(client: Queryable, user: { id: string; companyId: string }, productId: string, change: StockChange) {
  const product = (await client.query(
    'SELECT COALESCE(stock_quantity, 0) AS stock, purchase_price FROM public.products WHERE id = $1 AND company_id = $2 FOR UPDATE', [productId, user.companyId],
  )).rows[0];
  if (!product) throw new HttpError(404, 'Produit introuvable dans votre catalogue.', 'NOT_FOUND');
  const before = product.stock as number;
  if (change.kind === 'CORRECTION' && change.expected !== before) {
    throw new HttpError(409, `Le stock a changé pendant le comptage : ${before} maintenant. Vérifiez votre comptage.`, 'STOCK_CHANGED');
  }
  const after = change.kind === 'RECEIPT' ? before + change.quantity : change.counted;
  if (after > 2_000_000_000) throw bad('Quantité invalide.', 'INVALID_QUANTITY');
  const price = change.kind === 'RECEIPT' && change.purchasePrice !== null && Number(change.purchasePrice) !== Number(product.purchase_price)
    ? change.purchasePrice : null;
  await client.query(
    'UPDATE public.products SET stock_quantity = $3, purchase_price = COALESCE($4::numeric, purchase_price) WHERE id = $1 AND company_id = $2',
    [productId, user.companyId, after, price],
  );
  await client.query(
    `INSERT INTO public.stock_movements
       (company_id, product_id, kind, quantity_before, change, quantity_after, reason, note, old_purchase_price, new_purchase_price, actor_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [
      user.companyId, productId, change.kind, before, after - before, after, change.kind === 'CORRECTION' ? change.reason : null, change.note,
      price === null ? null : product.purchase_price, price, user.id,
    ],
  );
  return { productId, before, change: after - before, stock: after };
}

const PAGE = 30;

/** The item as it is now, and its history, latest first. */
export async function stockHistory(q: Queryable, companyId: string, productId: string, beforeId: string | null) {
  // One statement, one snapshot: the stock shown is the one the first line of the history ends with.
  const { rows } = await q.query(
    `SELECT p.name, COALESCE(p.stock_quantity, 0) AS stock, p.purchase_price, p.currency, m.*
       FROM public.products p
       LEFT JOIN LATERAL (
         SELECT s.id::text, s.kind, s.quantity_before, s.change, s.quantity_after, s.reason, s.note, s.old_purchase_price, s.new_purchase_price,
                s.created_at, NULLIF(concat_ws(' ', u.first_name, u.last_name), '') AS actor, COALESCE(d.invoice_number, d.number) AS document,
                CASE WHEN s.kind LIKE 'TRANSFER%' THEN r.name END AS reseller
           FROM public.stock_movements s
           LEFT JOIN public.users u ON u.id = s.actor_id AND u.company_id = s.company_id
           LEFT JOIN public.documents d ON d.id = s.document_id AND d.company_id = s.company_id
           LEFT JOIN public.resellers r ON r.id = d.reseller_id
          WHERE s.company_id = p.company_id AND s.product_id = p.id AND ($3::bigint IS NULL OR s.id < $3::bigint)
          ORDER BY s.id DESC LIMIT ${PAGE + 1}) m ON true
      WHERE p.id = $1 AND p.company_id = $2
      ORDER BY m.id::bigint DESC`,
    [productId, companyId, beforeId],
  );
  if (!rows.length) throw new HttpError(404, 'Produit introuvable dans votre catalogue.', 'NOT_FOUND');
  const [{ name, stock, purchase_price, currency }] = rows;
  const movements = rows.filter((r) => r.id).map(({ name: _n, stock: _s, purchase_price: _p, currency: _c, ...m }) => m);
  return { product: { id: productId, name, stock, purchase_price, currency }, movements: movements.slice(0, PAGE), more: movements.length > PAGE };
}
