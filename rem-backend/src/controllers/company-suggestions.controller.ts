import { Request, Response } from 'express';
import { createLogger } from '../config/logger';
import { SUGGESTION_COUNTRIES, suggestCompanies } from '../services/company-registry/suggest';
import type { RegistryCountry } from '../services/company-registry/sources';

const logger = createLogger();

/**
 * GET /api/company-suggestions?country=BE|CD&q=…
 * Public (used before the account exists). At most 8 suggestions.
 */
export const getCompanySuggestions = async (req: Request, res: Response): Promise<void> => {
  const country = String(req.query.country ?? '').trim().toUpperCase();
  const q = String(req.query.q ?? '').trim();

  if (!SUGGESTION_COUNTRIES.includes(country as RegistryCountry)) {
    res.status(400).json({ error: 'Pays non pris en charge pour les suggestions (BE ou CD).' });
    return;
  }
  if (q.length < 2) {
    res.status(400).json({ error: 'Saisissez au moins 2 caractères.' });
    return;
  }
  if (q.length > 80) {
    res.status(400).json({ error: 'Recherche trop longue (80 caractères maximum).' });
    return;
  }

  try {
    const suggestions = await suggestCompanies(country as RegistryCountry, q);
    // Short cache: the browser keeps it 1 min, the Vercel CDN 5 min (same URL = same answer).
    res.setHeader('Cache-Control', 'public, max-age=60, s-maxage=300');
    res.status(200).json(suggestions);
  } catch (error) {
    logger.error(error, '[COMPANY SUGGESTIONS] Échec de la recherche');
    res.status(500).json({ error: 'Suggestions indisponibles pour le moment.' });
  }
};
