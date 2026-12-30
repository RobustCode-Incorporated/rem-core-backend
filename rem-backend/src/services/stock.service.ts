import type { PoolClient } from 'pg';
import { HttpError } from '../config/transaction';

type Queryable = Pick<PoolClient, 'query'>;
export interface Goods { productId: string | null; quantity: number }

/** Quantity per product, always in the same order: two simultaneous movements never wait for each other in a circle. */
function perProduct(goods: Goods[]): [string, number][] {
  const total = new Map<string, number>();
  for (const { productId, quantity } of goods) {
    if (productId && quantity > 0) total.set(productId, (total.get(productId) || 0) + quantity);
  }
  return [...total].sort(([a], [b]) => a.localeCompare(b));
}

/**
 * Takes goods out of a depot: a reseller's, or the central one (resellerId null). The check and the withdrawal are
 * one statement, so the stock never goes below zero, whoever sells or approves a restock at the same moment.
 */
export async function takeStock(client: Queryable, companyId: string, resellerId: string | null, goods: Goods[]): Promise<void> {
  for (const [productId, quantity] of perProduct(goods)) {
    const taken = resellerId
      ? await client.query(
        `UPDATE public.reseller_stocks SET quantity = quantity - $1, updated_at = NOW()
          WHERE reseller_id = $2 AND product_id = $3 AND quantity >= $1`, [quantity, resellerId, productId])
      : await client.query(
        `UPDATE public.products SET stock_quantity = stock_quantity - $1
          WHERE company_id = $2 AND id = $3 AND stock_quantity >= $1`, [quantity, companyId, productId]);
    if (taken.rowCount) continue;
    const name = (await client.query('SELECT name FROM public.products WHERE id = $1 AND company_id = $2', [productId, companyId])).rows[0]?.name;
    throw new HttpError(409, `Stock insuffisant au dépôt${resellerId ? '' : ' central'} : ${name ?? 'produit inconnu'}.`, 'OUT_OF_STOCK');
  }
}

/** Puts goods back into the depot they came from. */
export async function returnStock(client: Queryable, companyId: string, resellerId: string | null, goods: Goods[]): Promise<void> {
  for (const [productId, quantity] of perProduct(goods)) {
    if (resellerId) {
      await client.query(
        `INSERT INTO public.reseller_stocks (reseller_id, product_id, quantity) VALUES ($1, $2, $3)
         ON CONFLICT (reseller_id, product_id) DO UPDATE SET quantity = public.reseller_stocks.quantity + EXCLUDED.quantity, updated_at = NOW()`,
        [resellerId, productId, quantity],
      );
    } else {
      await client.query('UPDATE public.products SET stock_quantity = stock_quantity + $1 WHERE id = $2 AND company_id = $3', [quantity, productId, companyId]);
    }
  }
}
