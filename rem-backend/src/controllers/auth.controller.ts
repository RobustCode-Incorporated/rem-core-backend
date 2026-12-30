import { Request, Response } from 'express';
import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import { db } from '../config/db';
import { createLogger } from '../config/logger';
import { jwtSecret } from '../config/jwt';
import { buildSession } from '../services/session.service';
import { refreshFlexpaieAccess } from '../services/subscription.service';
import { withTransaction } from '../config/transaction';
import { countryCode } from '../services/country.service';

const logger = createLogger();
const SALT_ROUNDS = 12;

// --- LOGIQUE INITIALE : ENREGISTREMENT ADMIN ---
export const registerCompanyAndUser = async (req: Request, res: Response): Promise<void> => {
  const { currency, acceptedConfidentialityAgreement } = req.body || {};
  const [companyName, country, firstName, lastName, email] = ['companyName', 'country', 'firstName', 'lastName', 'email']
    .map((k) => (typeof req.body?.[k] === 'string' ? req.body[k].trim() : ''));
  const password = typeof req.body?.password === 'string' ? req.body.password : '';

  if (acceptedConfidentialityAgreement !== true) {
    res.status(400).json({ error: "L'acceptation de l'engagement de confidentialité est obligatoire." });
    return;
  }
  if (!companyName || !country || !firstName || !lastName || !email || !password) {
    res.status(400).json({ error: "Remplissez tous les champs : entreprise, pays, prénom, nom, e-mail et mot de passe." });
    return;
  }

  try {
    const checkUser = await db.query('SELECT id FROM users WHERE email = $1', [email]);
    if (checkUser.rowCount && checkUser.rowCount > 0) {
      res.status(400).json({ error: 'Cet e-mail est déjà utilisé.' });
      return;
    }

    const passwordHash = await bcrypt.hash(password, SALT_ROUNDS);
    const { user, companyId } = await withTransaction(async (client) => {
      const company = await client.query(
        'INSERT INTO companies (name, country, currency) VALUES ($1, $2, $3) RETURNING id',
        [companyName, countryCode(country) ?? country, currency || 'USD']
      );
      const created = await client.query(
        'INSERT INTO users (company_id, first_name, last_name, email, password_hash, role) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id, email, role',
        [company.rows[0].id, firstName, lastName, email, passwordHash, 'ADMIN']
      );
      return { user: created.rows[0], companyId: company.rows[0].id as string };
    });

    const token = jwt.sign(
      { id: user.id, companyId, role: user.role, email: user.email }, 
      jwtSecret(), 
      { expiresIn: '90d' }
    );

    res.status(201).json({ message: 'Compte créé avec succès', token });

  } catch (error: any) {
    // Sent twice at the same moment: the second one meets the unique e-mail.
    if (error?.code === '23505') {
      res.status(400).json({ error: 'Cet e-mail est déjà utilisé.' });
      return;
    }
    logger.error(error, '[AUTH ERROR] Échec transactionnel');
    res.status(500).json({ error: 'Erreur interne lors de la création.' });
  }
};

// --- LOGIQUE MISE À JOUR : LOGIN GÉNÉRIQUE ---
export const loginUser = async (req: Request, res: Response): Promise<void> => {
  const { email, password } = req.body;

  try {
    const userResult = await db.query('SELECT * FROM users WHERE email = $1 LIMIT 1', [email]);
    if (userResult.rowCount === 0) {
      res.status(401).json({ message: 'Identifiants incorrects.' });
      return;
    }

    const user = userResult.rows[0];
    // Accounts created with Google or Microsoft have no password.
    if (!user.password_hash) {
      res.status(401).json({ message: 'Ce compte se connecte avec Google ou Microsoft.' });
      return;
    }
    const isPasswordValid = await bcrypt.compare(password, user.password_hash);
    
    if (!isPasswordValid) {
      res.status(401).json({ message: 'Identifiants incorrects.' });
      return;
    }

    res.status(200).json(await buildSession(user));
  } catch (error) {
    logger.error(error, '[AUTH ERROR] Échec lors du login');
    res.status(500).json({ message: 'Erreur serveur.' });
  }
};

// --- AJOUT : RÉCUPÉRATION DES INFOS DE L'ENTREPRISE (ESSAI / PLAN) ---
export const getCompanyById = async (req: Request, res: Response): Promise<void> => {
  const { id } = req.params;
  // A member reads only the company of their own token.
  if (id !== (req as any).user?.companyId) {
    res.status(404).json({ error: 'Entreprise introuvable.' });
    return;
  }

  try {
    await refreshFlexpaieAccess(id);
    const companyQuery = await db.query(
      'SELECT id, name, country, plan_type, chosen_plan, is_premium, currency, trial_ends_at, billing_provider, paid_until FROM companies WHERE id = $1',
      [id]
    );

    if (companyQuery.rowCount === 0) {
      res.status(404).json({ error: 'Entreprise introuvable.' });
      return;
    }

    // On renvoie directement l'objet de l'entreprise
    res.status(200).json(companyQuery.rows[0]);
  } catch (error) {
    logger.error(error, '[COMPANY FETCH ERROR] Échec de la récupération des données de l\'entreprise');
    res.status(500).json({ error: 'Erreur serveur.' });
  }
};
