import { Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import { randomUUID } from 'crypto';
import { db } from '../config/db';
import { createLogger } from '../config/logger';
import { LEGAL_COLUMNS } from '../services/companyLegal.service';
import { creditMarket, financeCreditLinks, getStatus, isMetered } from '../services/financeCredits.service';

const logger = createLogger();

// REM Finance ADR-008. A one-minute token that opens REM Finance (foa.robust-code.com)
// already signed in, in the same company. Signed with ERP_SSO_SECRET, shared with
// REM Finance and different from JWT_SECRET; there is no fallback.
const MIN_SECRET_LENGTH = 32;
const FINANCE_URL = process.env.FINANCE_URL || 'https://foa.robust-code.com';

export const createFinanceHandoff = async (req: Request, res: Response): Promise<void> => {
  const secret = process.env.ERP_SSO_SECRET;
  if (!secret || secret.length < MIN_SECRET_LENGTH) {
    res.status(503).json({ error: "REM Finance n'est pas encore relié à cet ERP." });
    return;
  }
  const session = (req as any).user;
  const result = await db.query(
    `SELECT u.id, u.email, u.first_name, u.last_name, u.role, c.id AS company_id, c.name AS company_name,
            c.country, c.currency, ${LEGAL_COLUMNS.map((x) => `c.${x}`).join(', ')}
       FROM users u JOIN companies c ON c.id = u.company_id
      WHERE u.id = $1 AND u.company_id = $2`,
    [session?.id, session?.companyId],
  );
  const user = result.rows[0];
  if (!user) {
    res.status(401).json({ error: 'Session invalide.' });
    return;
  }
  if (user.role === 'RESELLER') {
    res.status(403).json({ error: "REM Finance est réservé à l'équipe de l'entreprise." });
    return;
  }

  // Opened from REM Finance to link a company that signed up there (REM Finance ADR-009).
  // The value is REM Finance's own signed state, given back to it inside the token.
  const linkState = req.body?.linkState;
  if (linkState !== undefined && (typeof linkState !== 'string' || !linkState || linkState.length > 500)) {
    res.status(400).json({ error: 'Demande de liaison invalide.' });
    return;
  }
  if (linkState && user.role !== 'ADMIN') {
    res.status(403).json({ code: 'ADMIN_ONLY', error: "Seul l'administrateur peut relier l'entreprise à REM Finance." });
    return;
  }

  // DRC companies pay REM Finance with prepaid credits: no credit left, no entry. Euro
  // companies always enter: they keep reading their data, and paid actions stop.
  const metered = isMetered(user);
  if (metered && creditMarket(user) === 'CD' && !linkState) {
    try {
      const status = await getStatus(user.company_id);
      if (!status || status.balance <= 0) {
        res.status(402).json({
          error: 'FINANCE_CREDITS_EXHAUSTED',
          message: 'Vos jetons REM Finance sont épuisés.',
          billingUrl: financeCreditLinks().billingUrl,
        });
        return;
      }
    } catch (error) {
      logger.error(error, '[FINANCE-CREDITS] Solde illisible pour le lien REM Finance');
      res.status(500).json({ error: 'Erreur serveur.' });
      return;
    }
  }

  const token = jwt.sign(
    {
      email: user.email,
      name: [user.first_name, user.last_name].filter(Boolean).join(' '),
      role: user.role,
      // Country and currency as they are in the ERP: REM Finance chooses the books of a new
      // company with them. Left out when empty; older versions of REM Finance ignore them.
      company: {
        id: user.company_id,
        name: user.company_name,
        ...(user.country ? { country: user.country } : {}),
        ...(user.currency ? { currency: user.currency } : {}),
        ...(user.legal_country ? { legal_country: user.legal_country } : {}),
      },
      // Extra claim: REM Finance can show the credit counter only where it applies.
      metered,
      ...(linkState ? { link_state: linkState } : {}),
    },
    secret,
    {
      algorithm: 'HS256',
      expiresIn: 60,
      issuer: 'rem-erp',
      audience: 'rem-finance',
      subject: String(user.id),
      jwtid: randomUUID(),
    },
  );
  res.status(200).json({ url: `${FINANCE_URL}/sso/erp${linkState ? '/link' : ''}#token=${token}` });
};
