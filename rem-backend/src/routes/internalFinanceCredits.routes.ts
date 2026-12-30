import { Router } from 'express';
import {
  internalConsume,
  internalCreditStatus,
  internalRefund,
  requireFinanceMeterSecret,
} from '../controllers/financeCredits.controller';

// Server-to-server API used by REM Finance to meter its actions (see docs/FINANCE-CREDITS.md).
// No user session: Authorization: Bearer <FINANCE_METER_SECRET>.
const router = Router();

router.use(requireFinanceMeterSecret);
router.post('/consume', internalConsume);
router.post('/refund', internalRefund);
router.get('/:erpCompanyId', internalCreditStatus);

export const internalFinanceCreditsRouter = router;
