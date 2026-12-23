import { Router } from 'express';
import { getCompanySuggestions } from '../controllers/company-suggestions.controller';
import { rateLimit } from '../middlewares/rate-limit.middleware';

const envInt = (name: string, fallback: number) => {
  const n = Number(process.env[name]);
  return Number.isInteger(n) && n > 0 ? n : fallback;
};

export const suggestionsRateLimit = rateLimit({
  windowMs: 60_000,
  max: () => envInt('COMPANY_SUGGESTIONS_RATE_PER_MIN', 120),
  message: 'Trop de recherches. Réessayez dans un instant.',
});

const router = Router();

/**
 * @route   GET /api/company-suggestions?country=BE|CD&q=…
 * @desc    Suggestions de noms d'entreprise (registres officiels) pendant l'inscription
 * @access  Public, limité par IP
 */
router.get('/', suggestionsRateLimit, getCompanySuggestions);

export const companySuggestionsRouter = router;
