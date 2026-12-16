import { Pool } from 'pg';
import dotenv from 'dotenv';
import { attachDatabasePool } from '@vercel/functions';
import { createLogger } from './logger';

dotenv.config();

const logger = createLogger();

const onVercel = Boolean(process.env.VERCEL);
const envInt = (name: string, fallback: number) => {
  const n = Number(process.env[name]);
  return Number.isInteger(n) && n > 0 ? n : fallback;
};

// Initialisation du pool de connexion vers Neon.tech
// Sur Vercel, chaque instance de fonction a son propre pool : peu de connexions,
// libérées vite, et de préférence la chaîne Neon « -pooler » (PgBouncer).
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: {
    rejectUnauthorized: true, // Requis pour les connexions sécurisées Neon
  },
  max: envInt('PG_POOL_MAX', onVercel ? 3 : 10),
  idleTimeoutMillis: envInt('PG_IDLE_TIMEOUT_MS', onVercel ? 5_000 : 10_000),
  connectionTimeoutMillis: envInt('PG_CONNECT_TIMEOUT_MS', onVercel ? 10_000 : 0), // 0 = défaut pg (Render inchangé)
});

// Fluid compute : garde l'instance en vie le temps de fermer les connexions
// inactives avant sa suspension (sans effet hors Vercel).
if (onVercel) attachDatabasePool(pool);

pool.on('connect', () => {
  logger.info('[DATABASE] Nouvelle connexion établie avec Neon PostgreSQL');
});

pool.on('error', (err) => {
  // Correction Pino : L'objet d'erreur doit impérativement être le premier argument
  logger.error(err, '[DATABASE] Erreur inattendue sur le pool de connexion');
});

export const db = {
  query: (text: string, params?: any[]) => {
    // Parameters carry password hashes and personal data: log the statement only.
    logger.info({ sql: text }, '[SQL EXECUTION]');
    return pool.query(text, params);
  },
  // Exportation de la méthode connect pour supporter les transactions (ex: ventes/stocks)
  connect: () => pool.connect(),
  // Ajout de la méthode de fermeture pour nettoyer les processus Jest
  end: () => {
    logger.info('[DATABASE] Fermeture du pool de connexion');
    return pool.end();
  }
};