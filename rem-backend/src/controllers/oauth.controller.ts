import { Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import { createHash, randomBytes, timingSafeEqual } from 'crypto';
import { createLogger } from '../config/logger';
import { db } from '../config/db';
import { jwtSecret } from '../config/jwt';
import { buildSession } from '../services/session.service';
import { linkCompanyToRegistry } from '../services/company-registry/link';
import {
  OAuthProfile,
  authorizeUrl,
  exchangeCode,
  isProvider,
  profileFromIdToken,
  providerConfig,
} from '../services/oauth.service';

const logger = createLogger();

// Flow:
// 1. GET  /api/auth/oauth/:provider/start     → sets a nonce cookie, redirects to Google/Microsoft
// 2. GET  /api/auth/oauth/:provider/callback  → checks state + nonce, reads the id_token, then
//      - known account  → redirects to the frontend with a one-time code (#code=…)
//      - new person     → redirects with a 30-minute sign-up ticket (#signup=…)
// 3. POST /api/auth/oauth/exchange            → one-time code → REM session (same shape as /login)
// 4. POST /api/auth/oauth/complete-signup     → ticket + company details → company, admin, session

const NONCE_COOKIE = 'rem_oauth_nonce';
const COOKIE_PATH = '/api/auth/oauth';
const STATE_AUDIENCE = 'rem-oauth-state';
const SIGNUP_AUDIENCE = 'rem-oauth-signup';
const LOGIN_CODE_TTL_SECONDS = 120;

const frontendUrl = () => (process.env.FRONTEND_URL || 'https://erp.robust-code.com').replace(/\/$/, '');
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

function readCookie(req: Request, name: string): string | null {
  const header = req.headers.cookie;
  if (!header) return null;
  for (const part of header.split(';')) {
    const [key, ...rest] = part.trim().split('=');
    if (key === name) return decodeURIComponent(rest.join('='));
  }
  return null;
}

function isHttps(req: Request): boolean {
  return req.secure || String(req.headers['x-forwarded-proto'] || '').split(',')[0] === 'https';
}

function setNonceCookie(req: Request, res: Response, value: string, maxAgeSeconds: number) {
  const parts = [
    `${NONCE_COOKIE}=${encodeURIComponent(value)}`,
    `Path=${COOKIE_PATH}`,
    `Max-Age=${maxAgeSeconds}`,
    'HttpOnly',
    'SameSite=Lax',
  ];
  if (isHttps(req)) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

function sameSecret(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function failRedirect(res: Response, reason: string) {
  res.redirect(302, `${frontendUrl()}/login?oauth_error=${encodeURIComponent(reason)}`);
}

export const startOAuth = (req: Request, res: Response): void => {
  const { provider } = req.params;
  if (!isProvider(provider)) {
    res.status(404).json({ error: 'Fournisseur inconnu.' });
    return;
  }
  const config = providerConfig(provider);
  if (!config) {
    failRedirect(res, 'provider_not_configured');
    return;
  }
  const nonce = randomBytes(24).toString('base64url');
  const state = jwt.sign({ p: provider, n: nonce }, jwtSecret(), {
    algorithm: 'HS256',
    audience: STATE_AUDIENCE,
    expiresIn: 600,
  });
  setNonceCookie(req, res, nonce, 600);
  res.redirect(302, authorizeUrl(provider, config, state, nonce));
};

async function findOrLinkUser(profile: OAuthProfile): Promise<{ user?: any; reason?: string }> {
  const linked = await db.query(
    `SELECT u.* FROM user_identities i JOIN users u ON u.id = i.user_id
      WHERE i.provider = $1 AND i.subject = $2 LIMIT 1`,
    [profile.provider, profile.subject],
  );
  if (linked.rowCount) return { user: linked.rows[0] };

  if (!profile.email) return {};
  const byEmail = await db.query('SELECT * FROM users WHERE lower(email) = $1 LIMIT 1', [profile.email]);
  if (!byEmail.rowCount) return {};

  // An address the provider does not vouch for must never open someone else's account.
  if (!profile.emailVerified) return { reason: 'email_not_verified' };

  const user = byEmail.rows[0];
  await db.query(
    `INSERT INTO user_identities (user_id, provider, subject, email) VALUES ($1, $2, $3, $4)
     ON CONFLICT (provider, subject) DO NOTHING`,
    [user.id, profile.provider, profile.subject, profile.email],
  );
  logger.info({ userId: user.id, provider: profile.provider }, '[OAUTH] Compte existant relié');
  return { user };
}

export const oauthCallback = async (req: Request, res: Response): Promise<void> => {
  const { provider } = req.params;
  const cookieNonce = readCookie(req, NONCE_COOKIE);
  setNonceCookie(req, res, '', 0); // single use, whatever happens next

  if (!isProvider(provider)) {
    res.status(404).json({ error: 'Fournisseur inconnu.' });
    return;
  }
  if (req.query.error) {
    failRedirect(res, 'cancelled');
    return;
  }
  const config = providerConfig(provider);
  const code = typeof req.query.code === 'string' ? req.query.code : '';
  const state = typeof req.query.state === 'string' ? req.query.state : '';
  if (!config || !code || !state || !cookieNonce) {
    failRedirect(res, 'invalid_request');
    return;
  }

  let nonce: string;
  try {
    const decoded = jwt.verify(state, jwtSecret(), { algorithms: ['HS256'], audience: STATE_AUDIENCE }) as any;
    if (decoded.p !== provider || !sameSecret(String(decoded.n), cookieNonce)) throw new Error('state mismatch');
    nonce = decoded.n;
  } catch {
    failRedirect(res, 'invalid_state');
    return;
  }

  try {
    const idToken = await exchangeCode(provider, config, code);
    const profile = profileFromIdToken(provider, idToken, config.clientId, nonce);
    const { user, reason } = await findOrLinkUser(profile);

    if (reason) {
      failRedirect(res, reason);
      return;
    }

    if (user) {
      if (user.is_active === false) {
        failRedirect(res, 'account_disabled');
        return;
      }
      const loginCode = randomBytes(32).toString('base64url');
      await db.query(
        `INSERT INTO auth_login_codes (code_hash, user_id, expires_at)
         VALUES ($1, $2, now() + make_interval(secs => $3))`,
        [sha256(loginCode), user.id, LOGIN_CODE_TTL_SECONDS],
      );
      res.redirect(302, `${frontendUrl()}/auth/callback#code=${loginCode}`);
      return;
    }

    if (!profile.email) {
      failRedirect(res, 'no_email');
      return;
    }
    const ticket = jwt.sign(
      {
        provider: profile.provider,
        sub: profile.subject,
        email: profile.email,
        firstName: profile.firstName,
        lastName: profile.lastName,
      },
      jwtSecret(),
      { algorithm: 'HS256', audience: SIGNUP_AUDIENCE, expiresIn: '30m' },
    );
    res.redirect(302, `${frontendUrl()}/auth/callback#signup=${ticket}`);
  } catch (error) {
    logger.error(error, `[OAUTH] Échec du retour ${provider}`);
    failRedirect(res, 'provider_error');
  }
};

export const exchangeLoginCode = async (req: Request, res: Response): Promise<void> => {
  const code = typeof req.body?.code === 'string' ? req.body.code : '';
  if (!code) {
    res.status(400).json({ error: 'Code manquant.' });
    return;
  }
  try {
    // DELETE … RETURNING: a code works once, even with two requests at the same time.
    const used = await db.query(
      `DELETE FROM auth_login_codes WHERE code_hash = $1 RETURNING user_id, expires_at > now() AS valid`,
      [sha256(code)],
    );
    if (!used.rowCount || !used.rows[0].valid) {
      res.status(401).json({ error: 'Lien de connexion expiré. Recommencez.' });
      return;
    }
    const userResult = await db.query('SELECT * FROM users WHERE id = $1', [used.rows[0].user_id]);
    if (!userResult.rowCount) {
      res.status(401).json({ error: 'Compte introuvable.' });
      return;
    }
    res.status(200).json(await buildSession(userResult.rows[0]));
  } catch (error) {
    logger.error(error, '[OAUTH] Échec de l’échange du code');
    res.status(500).json({ error: 'Erreur serveur.' });
  }
};

// Peek at a sign-up ticket so the onboarding form can greet the person by name.
export const readSignupTicket = (req: Request, res: Response): void => {
  try {
    const t = jwt.verify(String(req.body?.ticket || ''), jwtSecret(), {
      algorithms: ['HS256'],
      audience: SIGNUP_AUDIENCE,
    }) as any;
    res.json({ provider: t.provider, email: t.email, firstName: t.firstName, lastName: t.lastName });
  } catch {
    res.status(401).json({ error: 'Inscription expirée. Recommencez avec Google ou Microsoft.' });
  }
};

export const completeOAuthSignup = async (req: Request, res: Response): Promise<void> => {
  const { ticket, companyName, country, currency, acceptedConfidentialityAgreement } = req.body || {};

  let t: any;
  try {
    t = jwt.verify(String(ticket || ''), jwtSecret(), { algorithms: ['HS256'], audience: SIGNUP_AUDIENCE });
  } catch {
    res.status(401).json({ error: 'Inscription expirée. Recommencez avec Google ou Microsoft.' });
    return;
  }
  if (acceptedConfidentialityAgreement !== true) {
    res.status(400).json({ error: "L'acceptation de l'engagement de confidentialité est obligatoire." });
    return;
  }
  const name = String(companyName || '').trim();
  const countryName = String(country || '').trim();
  if (!name || !countryName) {
    res.status(400).json({ error: "Le nom de l'entreprise et le pays sont obligatoires." });
    return;
  }
  const selectedCurrency = ['USD', 'EUR', 'CDF', 'XOF'].includes(currency) ? currency : 'USD';

  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const taken = await client.query(
      `SELECT 1 FROM users WHERE lower(email) = $1
       UNION ALL SELECT 1 FROM user_identities WHERE provider = $2 AND subject = $3`,
      [t.email, t.provider, t.sub],
    );
    if (taken.rowCount) {
      await client.query('ROLLBACK');
      res.status(409).json({ error: 'Ce compte existe déjà. Connectez-vous.' });
      return;
    }
    const company = await client.query(
      'INSERT INTO companies (name, country, currency) VALUES ($1, $2, $3) RETURNING id',
      [name, countryName, selectedCurrency],
    );
    const user = await client.query(
      `INSERT INTO users (company_id, first_name, last_name, email, password_hash, role)
       VALUES ($1, $2, $3, $4, NULL, 'ADMIN') RETURNING *`,
      [company.rows[0].id, t.firstName || '', t.lastName || '', t.email],
    );
    await client.query(
      'INSERT INTO user_identities (user_id, provider, subject, email) VALUES ($1, $2, $3, $4)',
      [user.rows[0].id, t.provider, t.sub, t.email],
    );
    await client.query('COMMIT');
    logger.info({ companyId: company.rows[0].id, provider: t.provider }, '[OAUTH] Entreprise créée');
    // Suggestion picked from the official registry: keep its number (optional, best effort).
    await linkCompanyToRegistry(company.rows[0].id, req.body);
    res.status(201).json(await buildSession(user.rows[0]));
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    logger.error(error, '[OAUTH] Échec de l’inscription');
    res.status(500).json({ error: 'Erreur interne lors de la création.' });
  } finally {
    client.release();
  }
};
