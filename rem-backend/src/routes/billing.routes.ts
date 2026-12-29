import { Router } from 'express';
import { requireAuth } from '../middlewares/auth.middleware';
import { refuseClosedCompany } from '../middlewares/subscription.middleware';
import {
  billingOverview,
  cronRenewalReminders,
  flexpaieCheckout,
  flexpaiePaymentStatus,
  sendRenewalReminders,
  startFlexpaieTrial,
} from '../controllers/flexpaie.controller';

const router = Router();
const member = [requireAuth, refuseClosedCompany];

router.get('/overview', member, billingOverview);
router.post('/flexpaie/trial', member, startFlexpaieTrial);
router.post('/flexpaie/checkout', member, flexpaieCheckout);
router.get('/flexpaie/payments/:reference', member, flexpaiePaymentStatus);
// Scheduler only, no user session: POST with X-Cron-Secret (any scheduler),
// GET with Authorization: Bearer <CRON_SECRET> (Vercel Cron, see vercel.json).
router.post('/flexpaie/reminders', sendRenewalReminders);
router.get('/flexpaie/reminders', cronRenewalReminders);

export const billingRouter = router;
