import { Router } from 'express';
import { requireActiveCompany } from '../middlewares/subscription.middleware';
import {
  createArchive, createClosings, cronClosings, getAuditLog, getClosingById, getClosings, getCurrentPeriod, verify,
} from '../controllers/fiscal.controller';

const router = Router();

// Scheduler only, no user session (CRON_SECRET, see vercel.json).
router.get('/closings/run', cronClosings);
router.post('/closings/run', cronClosings);

// Administrator of the company in the token.
router.use(requireActiveCompany);
router.get('/closings', getClosings);
router.post('/closings', createClosings);
router.get('/closings/current', getCurrentPeriod);
router.get('/closings/:id', getClosingById);
router.get('/audit', getAuditLog);
router.get('/verify', verify);
router.post('/archive', createArchive);

export const fiscalRouter = router;
