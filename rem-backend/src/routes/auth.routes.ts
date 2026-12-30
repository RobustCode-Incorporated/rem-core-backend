import { Router } from 'express';
import { registerCompanyAndUser, loginUser, getCompanyById } from '../controllers/auth.controller'; 
import { requireAuth } from '../middlewares/auth.middleware'; 
import { refuseClosedCompany } from '../middlewares/subscription.middleware';
import { createFinanceHandoff } from '../controllers/finance.controller';
import {
  completeOAuthSignup,
  exchangeLoginCode,
  oauthCallback,
  readSignupTicket,
  startOAuth,
} from '../controllers/oauth.controller';
import { deleteCompany } from '../controllers/company-deletion.controller';

const router = Router();

/**
 * @route   POST /api/auth/register
 * @access  Public
 */
router.post('/register', registerCompanyAndUser);

/**
 * @route   POST /api/auth/login
 * @access  Public
 */
router.post('/login', loginUser); 

/**
 * Connexion Google / Microsoft (OpenID Connect)
 * @route   GET  /api/auth/oauth/:provider/start      (provider = google | microsoft)
 * @route   GET  /api/auth/oauth/:provider/callback
 * @route   POST /api/auth/oauth/exchange             code à usage unique → session
 * @route   POST /api/auth/oauth/signup-ticket        lit le ticket d'inscription
 * @route   POST /api/auth/oauth/complete-signup      ticket + entreprise → compte
 * @access  Public
 */
router.get('/oauth/:provider/start', startOAuth);
router.get('/oauth/:provider/callback', oauthCallback);
router.post('/oauth/exchange', exchangeLoginCode);
router.post('/oauth/signup-ticket', readSignupTicket);
router.post('/oauth/complete-signup', completeOAuthSignup);

/**
 * @route   GET /api/auth/companies/:id
 * @access  Protégé
 */
// Another company's id goes straight to the handler, which answers 404 without reading the database.
router.get('/companies/:id', requireAuth, (req, res, next) =>
  (req.params.id === (req as any).user.companyId ? refuseClosedCompany(req, res, next) : next()), getCompanyById);

/**
 * @route   POST /api/auth/finance-handoff
 * @desc    Lien d'une minute vers REM Finance, connecté dans la même entreprise
 * @access  Protégé
 */
router.post('/finance-handoff', requireAuth, createFinanceHandoff);

/**
 * @route   DELETE /api/auth/companies/danger-delete
 * @desc    Purge absolue et définitive de l'espace PME (Multi-tenant)
 * @access  Administrateur
 */
router.delete('/companies/danger-delete', requireAuth, deleteCompany);

export const authRouter = router;
