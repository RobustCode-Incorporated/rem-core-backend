import { Router, json } from 'express';
import { requireAuth } from '../middlewares/auth.middleware';
import { refuseClosedCompany } from '../middlewares/subscription.middleware';
import { getLegalSettings, updateLegalSettings, updateProductVatRate } from '../controllers/company.controller';

const router = Router();

// Mounted before the global express.json(): a logo does not fit in its 100 kB limit.
// Authentication comes first, so nobody anonymous can post the larger body.
router.use(requireAuth, refuseClosedCompany, json({ limit: '600kb' }));

router.get('/legal', getLegalSettings);
router.put('/legal', updateLegalSettings);
router.patch('/products/:id/vat-rate', updateProductVatRate);

export const companyRouter = router;
