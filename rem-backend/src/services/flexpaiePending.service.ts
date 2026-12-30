import { db } from '../config/db';
import { createLogger } from '../config/logger';

const logger = createLogger();

const UNREACHED = ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT'];

/**
 * The payment request got no usable answer. If FlexPaie was never reached, the attempt is over. Otherwise
 * the customer may well see it on the phone: the payment stays pending, the callback or a later check
 * settles it, and nobody is told to pay again.
 */
export async function afterCheckoutError(companyId: string, error: any): Promise<{ status: number; body: Record<string, unknown> }> {
  const unreachable = { status: 502, body: { code: 'FLEXPAIE_UNREACHABLE', error: 'FlexPaie est injoignable pour le moment. Réessayez dans un instant.' } };
  try {
    const reference = (await db.query(
      `SELECT reference FROM subscription_payments
        WHERE company_id = $1 AND status = 'pending' AND order_number IS NULL AND created_at > now() - interval '2 minutes'
        ORDER BY created_at DESC LIMIT 1`,
      [companyId],
    )).rows[0]?.reference as string | undefined;
    if (!reference) return unreachable;
    if (UNREACHED.includes(error?.cause?.code)) {
      await db.query("UPDATE subscription_payments SET status = 'failed', settled_at = now() WHERE reference = $1 AND status = 'pending'", [reference]);
      return unreachable;
    }
    return {
      status: 504,
      body: {
        code: 'PAYMENT_UNCERTAIN',
        reference,
        error: "FlexPaie n'a pas répondu à temps. Si une demande apparaît sur votre téléphone, validez-la : elle sera prise en compte. Ne payez pas une deuxième fois.",
      },
    };
  } catch (e) {
    logger.error(e, '[FLEXPAIE] Suivi du paiement sans réponse impossible');
    return unreachable;
  }
}

/**
 * Payments whose callback was lost: checked again when the billing page is opened. Bounded in time, so that
 * the page opens even when FlexPaie does not answer.
 */
export async function settleForgottenPayments(companyId: string, settle: (reference: string) => Promise<string>, waitMs = 6000): Promise<void> {
  const open = await db.query(
    `SELECT reference FROM subscription_payments
      WHERE company_id = $1 AND status = 'pending' AND order_number IS NOT NULL AND created_at > now() - interval '7 days'
      ORDER BY created_at DESC LIMIT 3`,
    [companyId],
  );
  if (!open.rows.length) return;
  const all = Promise.all(open.rows.map((p) =>
    settle(p.reference).catch((error) => logger.error(error, '[FLEXPAIE] Nouvelle vérification impossible'))));
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([all, new Promise((resolve) => { timer = setTimeout(resolve, waitMs); })]);
  clearTimeout(timer);
}
