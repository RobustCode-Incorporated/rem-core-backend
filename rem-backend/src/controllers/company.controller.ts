import { Request, Response } from 'express';
import { db } from '../config/db';
import { createLogger } from '../config/logger';
import { HttpError, withTransaction } from '../config/transaction';
import {
  DEFAULT_EXEMPTION_MENTION, LEGAL_COLUMNS, SUGGESTED_RATES, guessCountry, missingLegalFields, parseLegalSettings, parseLogo, parseRate,
} from '../services/companyLegal.service';
import { loadCompany } from '../services/invoice.service';
import { COUNTRY_CODES, countryCode } from '../services/country.service';

const logger = createLogger();
const session = (req: Request) => (req as any).user as { id: string; companyId: string; role: string };

/** The company always comes from the token; only its administrator reaches these screens. */
function isAdmin(req: Request, res: Response): boolean {
  if (session(req).role === 'ADMIN') return true;
  res.status(403).json({ error: "Seul l'administrateur gère l'identité légale de l'entreprise." });
  return false;
}

async function settingsPayload(companyId: string) {
  const c = await loadCompany(db as any, companyId);
  const logo = c.legal_logo_id
    ? (await db.query('SELECT data_url FROM company_logos WHERE id = $1 AND company_id = $2', [c.legal_logo_id, companyId])).rows[0]?.data_url
    : null;
  return {
    company: { name: c.name, country: c.country, currency: c.currency, suggested_country: guessCountry(c.country), country_code: countryCode(c.country) },
    settings: { ...Object.fromEntries(LEGAL_COLUMNS.map((k) => [k, c[k] ?? null])), logo: logo || null },
    missing: missingLegalFields(c),
    rates: SUGGESTED_RATES,
    default_mentions: DEFAULT_EXEMPTION_MENTION,
  };
}

function fail(res: Response, error: unknown, label: string) {
  if (error instanceof HttpError) {
    res.status(error.status).json({ error: error.message });
    return;
  }
  logger.error(error, label);
  res.status(500).json({ error: 'Erreur serveur.' });
}

// GET /api/company/legal
export const getLegalSettings = async (req: Request, res: Response): Promise<void> => {
  if (!isAdmin(req, res)) return;
  try {
    res.json(await settingsPayload(session(req).companyId));
  } catch (error) {
    fail(res, error, '[COMPANY LEGAL] Lecture impossible');
  }
};

// PUT /api/company/legal — logo: absent = unchanged, null = removed, data URL = replaced.
export const updateLegalSettings = async (req: Request, res: Response): Promise<void> => {
  if (!isAdmin(req, res)) return;
  const { companyId } = session(req);
  // The settings now send the ISO country: the legal form (CD, BE or other) follows from it.
  const country = COUNTRY_CODES.includes(req.body?.country) ? (req.body.country as string) : null;
  const legalCountry = country && (['CD', 'BE'].includes(country) ? country : 'ZZ');
  const { values, errors } = parseLegalSettings(legalCountry ? { ...req.body, legal_country: legalCountry } : req.body);
  const logoSent = req.body?.logo !== undefined;
  const logo = req.body?.logo ? parseLogo(req.body.logo) : null;
  if (logo && 'error' in logo) errors.logo = logo.error;
  if (Object.keys(errors).length) {
    res.status(400).json({ error: 'Certains champs sont à corriger.', errors });
    return;
  }
  try {
    await withTransaction(async (client) => {
      const columns = LEGAL_COLUMNS.map((c, i) => `${c} = $${i + 2}`).join(', ');
      await client.query(`UPDATE companies SET ${columns}, updated_at = now() WHERE id = $1`, [companyId, ...LEGAL_COLUMNS.map((c) => values[c])]);
      if (country) await client.query('UPDATE companies SET country = $2 WHERE id = $1', [companyId, country]);
      if (!logoSent) return;
      let logoId: string | null = null;
      if (logo && 'dataUrl' in logo) {
        await client.query(
          'INSERT INTO company_logos (company_id, sha256, data_url) VALUES ($1, $2, $3) ON CONFLICT (company_id, sha256) DO NOTHING',
          [companyId, logo.sha256, logo.dataUrl],
        );
        logoId = (await client.query('SELECT id FROM company_logos WHERE company_id = $1 AND sha256 = $2', [companyId, logo.sha256])).rows[0].id;
      }
      await client.query('UPDATE companies SET legal_logo_id = $2 WHERE id = $1', [companyId, logoId]);
    });
    res.json(await settingsPayload(companyId));
  } catch (error) {
    fail(res, error, '[COMPANY LEGAL] Enregistrement impossible');
  }
};

// PATCH /api/company/products/:id/vat-rate — null = rate of the company. Past sales keep their own rate.
export const updateProductVatRate = async (req: Request, res: Response): Promise<void> => {
  if (!isAdmin(req, res)) return;
  const raw = req.body?.vatRate;
  const rate = raw === null || raw === '' ? null : parseRate(raw);
  if (rate === null && raw !== null && raw !== '') {
    res.status(400).json({ error: 'Taux de TVA invalide.' });
    return;
  }
  try {
    const r = await withTransaction((client) => client.query('UPDATE products SET vat_rate = $1 WHERE id = $2 AND company_id = $3 RETURNING id, vat_rate', [
      rate, req.params.id, session(req).companyId,
    ]));
    if (!r.rows[0]) throw new HttpError(404, 'Produit introuvable.');
    res.json(r.rows[0]);
  } catch (error) {
    fail(res, error, '[PRODUCT VAT] Enregistrement impossible');
  }
};
