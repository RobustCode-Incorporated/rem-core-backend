import { Router } from 'express';
import { requireAuth } from '../middlewares/auth.middleware';
import {
  billingOverview,
  flexpaieCheckout,
  flexpaiePaymentStatus,
  sendRenewalReminders,
  startFlexpaieTrial,
} from '../controllers/flexpaie.controller';

const router = Router();

router.get('/overview', requireAuth, billingOverview);
router.post('/flexpaie/trial', requireAuth, startFlexpaieTrial);
router.post('/flexpaie/checkout', requireAuth, flexpaieCheckout);
router.get('/flexpaie/payments/:reference', requireAuth, flexpaiePaymentStatus);
// Scheduler only (X-Cron-Secret), no user session.
router.post('/flexpaie/reminders', sendRenewalReminders);

export const billingRouter = router;
