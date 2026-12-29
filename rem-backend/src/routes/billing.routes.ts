import { Router } from 'express';
import { requireAuth } from '../middlewares/auth.middleware';
import {
  billingOverview,
  cronRenewalReminders,
  flexpaieCheckout,
  flexpaiePaymentStatus,
  sendRenewalReminders,
  startFlexpaieTrial,
} from '../controllers/flexpaie.controller';
import {
  financeCreditInvoice,
  financeCreditInvoices,
  financeCreditOrder,
  financeCreditsCheckout,
  financeCreditsOverview,
} from '../controllers/financeCredits.controller';

const router = Router();

router.get('/overview', requireAuth, billingOverview);
router.post('/flexpaie/trial', requireAuth, startFlexpaieTrial);
router.post('/flexpaie/checkout', requireAuth, flexpaieCheckout);
router.get('/flexpaie/payments/:reference', requireAuth, flexpaiePaymentStatus);
// REM Finance credits: balance + packs, and purchase through FlexPaie (DRC) or by card
// (euros). The purchase is then polled on /flexpaie/payments/:reference, or on
// /finance-credits/orders/:id for a card.
router.get('/finance-credits', requireAuth, financeCreditsOverview);
router.post('/finance-credits/checkout', requireAuth, financeCreditsCheckout);
router.get('/finance-credits/orders/:id', requireAuth, financeCreditOrder);
router.get('/finance-credits/invoices', requireAuth, financeCreditInvoices);
router.get('/finance-credits/invoices/:id', requireAuth, financeCreditInvoice);
// Scheduler only, no user session: POST with X-Cron-Secret (any scheduler),
// GET with Authorization: Bearer <CRON_SECRET> (Vercel Cron, see vercel.json).
router.post('/flexpaie/reminders', sendRenewalReminders);
router.get('/flexpaie/reminders', cronRenewalReminders);

export const billingRouter = router;
