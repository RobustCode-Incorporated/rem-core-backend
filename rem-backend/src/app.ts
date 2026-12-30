import express, { Request, Response, NextFunction } from 'express';
import cors from 'cors'; 
import { createLogger } from './config/logger';
import { db } from './config/db';
import { jwtSecret } from './config/jwt';

// Refuse to start without a real signing secret.
jwtSecret();
import { salesRouter } from './routes/sales.routes';
import { authRouter } from './routes/auth.routes';
import { resellerRouter } from './routes/reseller.routes';
import analyticsRoutes from './routes/analytics.routes';
import { stockRouter } from './routes/stock.routes';
import { routeRouter } from './routes/route.routes';
import { billingRouter } from './routes/billing.routes';
import { internalFinanceCreditsRouter } from './routes/internalFinanceCredits.routes';
import { companyRouter } from './routes/company.routes';
import { fiscalRouter } from './routes/fiscal.routes';
import { CREDITS_JOIN, NET_AMOUNT } from './services/creditNote.service';
import { parseRate } from './services/companyLegal.service';
import { runOnce } from './services/idempotency.service';
import { recordInitialStock } from './services/stock.service';
import { HttpError } from './config/transaction';
import { flexpaieWebhook } from './controllers/flexpaie.controller';

// Import des contrôleurs Stripe
import { createCheckoutSession, handleStripeWebhook } from './controllers/stripe.controller';
import { deleteCompany } from './controllers/company-deletion.controller';

// IMPORT MIDDLEWARE D'AUTHENTIFICATION HARMONISÉ
import { requireAuth } from './middlewares/auth.middleware'; 
import { refuseClosedCompany, requireActiveCompany } from './middlewares/subscription.middleware';

const logger = createLogger();
const app = express();
// Render and Vercel sit behind a proxy: needed to know the request came over HTTPS (Secure cookie).
app.set('trust proxy', 1);

// Configuration CORS stricte pour la production REM
app.use(cors({
  origin: [
    'https://rem-core-frontend.vercel.app',
    'https://rem-core-frontend-robust-codes-projects.vercel.app',
    'https://erp.robust-code.com',
    'http://localhost:5173'
  ],
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Idempotency-Key', 'Stripe-Signature'],
  credentials: true,
  optionsSuccessStatus: 200
}));

app.options('*', cors());

// RÈGLE D'OR STRIPE : La route Webhook doit intercepter le RAW body.
// Elle se place donc impérativement AVANT app.use(express.json())
app.post('/api/webhooks/stripe', express.raw({ type: 'application/json' }), handleStripeWebhook);
// Toutes les routes définies après cette ligne intercepteront du JSON standard
app.use('/api/company', companyRouter); // Identité légale et TVA (corps JSON plus grand : logo)
app.use(express.json());

app.use((req: Request, res: Response, next: NextFunction) => {
  logger.info({ method: req.method, url: req.url }, 'Requête HTTP entrante');
  next();
});

// API interne REM Finance → ERP (serveur à serveur, secret FINANCE_METER_SECRET, sans session ni CORS utile).
app.use('/api/internal/finance-credits', internalFinanceCreditsRouter);

// Aiguillage des modules applicatifs
// Données métier : réservées aux entreprises dont l'accès est ouvert (402 sinon).
app.use(['/api/sales', '/api/resellers', '/api/analytics', '/api/products'], requireActiveCompany);
app.use('/api/sales', salesRouter); 
app.use('/api/products', stockRouter); // Entrées, corrections et historique du stock central
app.use('/api/auth', authRouter);
app.use('/api/resellers', resellerRouter);
app.use('/api/analytics', analyticsRoutes);
app.use('/api/fiscal', fiscalRouter); // Clôtures, journal, archives
app.use('/api/route', routeRouter);
app.use('/api/billing', billingRouter); // Abonnements FlexPaie (RDC : mobile money + carte)
// Callback FlexPaie : public, le paiement n'est appliqué qu'après vérification auprès de FlexPaie.
app.post('/api/webhooks/flexpaie', flexpaieWebhook); // Proxy OSRM pour les itinéraires logistiques (globe gods-eye-view)

// 💳 Routes de Facturation & Abonnements Stripe sécurisées
// L'injection de requireAuth permet d'alimenter correctement req.user pour le contrôleur !
app.post('/api/stripe/checkout', requireAuth, refuseClosedCompany, createCheckoutSession);
app.delete('/api/stripe/cancel-account', requireAuth, deleteCompany);

// Récupération du catalogue produits
app.get('/api/products', requireAuth, async (req: Request, res: Response): Promise<void> => {
  // The company comes from the token only; a company_id in the query is ignored.
  const companyId = (req as any).user.companyId as string;

  try {
    const result = await db.query(
      'SELECT id, name, purchase_price, selling_price, stock_quantity, min_stock_alert, currency, vat_rate, created_at FROM products WHERE company_id = $1 ORDER BY name ASC', 
      [companyId]
    );
    res.status(200).json(result.rows);
  } catch (error) {
    logger.error(error, 'Erreur lors de la récupération des produits');
    res.status(500).json({ error: 'Erreur serveur.' });
  }
});

// Création d'un produit
app.post('/api/products', requireAuth, async (req: Request, res: Response): Promise<void> => {
  // The catalogue and the central stock belong to the administrator: a reseller asks for a restock instead.
  if ((req as any).user.role !== 'ADMIN') {
    res.status(403).json({ error: "Seul l'administrateur ajoute des produits au catalogue.", code: 'FORBIDDEN' });
    return;
  }
  const { name, purchasePrice, sellingPrice, stockQuantity, minStockAlert, currency, vatRate } = req.body;
  const company_id = (req as any).user.companyId as string;
  // Empty = VAT rate of the company.
  const vat = vatRate === undefined || vatRate === null || vatRate === '' ? null : parseRate(vatRate);
  if (vat === null && vatRate !== undefined && vatRate !== null && vatRate !== '') {
    res.status(400).json({ error: 'Taux de TVA invalide.' });
    return;
  }
  const isNumber = (v: unknown) => v !== '' && v !== null && Number.isFinite(Number(v)) && Number(v) >= 0;
  if (typeof name !== 'string' || !name.trim() || !isNumber(purchasePrice) || !isNumber(sellingPrice)) {
    res.status(400).json({ error: 'Indiquez le nom du produit, son prix d’achat et son prix de vente.' });
    return;
  }

  // Whole units; empty = none yet.
  if (stockQuantity !== undefined && stockQuantity !== null && !(isNumber(stockQuantity) && Number.isInteger(Number(stockQuantity)))) {
    res.status(400).json({ error: 'Quantité en stock invalide.' });
    return;
  }

  try {
    const { status, body } = await runOnce(req, 'products', async (client) => {
      const product = (await client.query(
      `INSERT INTO products (name, purchase_price, selling_price, stock_quantity, min_stock_alert, currency, company_id, vat_rate) 
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
      [name, purchasePrice, sellingPrice, stockQuantity, minStockAlert, currency, company_id, vat]
      )).rows[0];
      await recordInitialStock(client, company_id, product.id, product.stock_quantity ?? 0, (req as any).user.id);
      return { status: 201, body: product };
    });
    res.status(status).json(body);
  } catch (error) {
    if (error instanceof HttpError) {
      res.status(error.status).json({ error: error.message, code: error.code });
      return;
    }
    logger.error(error, 'Erreur lors de la création du produit');
    res.status(500).json({ error: 'Erreur interne lors de la création.' });
  }
});

// Récupération des ventes
app.get('/api/sales', requireAuth, async (req: Request, res: Response): Promise<void> => {
  const companyId = (req as any).user.companyId as string;

  try {
    const result = await db.query(
      `SELECT d.id, d.client_id, d.type, d.number, d.status, ${NET_AMOUNT} AS total_amount, d.created_at
         FROM documents d ${CREDITS_JOIN} WHERE d.company_id = $1 ORDER BY d.created_at DESC`,
      [companyId]
    );
    res.status(200).json(result.rows);
  } catch (error) {
    logger.error(error, 'Erreur lors de la récupération des ventes');
    res.status(500).json({ error: 'Erreur serveur.' });
  }
});

app.get('/health', async (req: Request, res: Response) => {
  try {
    await db.query('SELECT NOW()');
    res.status(200).json({ status: 'UP', database: 'CONNECTED' });
  } catch (error) {
    res.status(500).json({ status: 'DOWN', error: 'Database connection failed' });
  }
});

// 🛡️ GESTIONNAIRE D'ERREURS GLOBAL (Anti-fausses erreurs CORS)
app.use((err: any, req: Request, res: Response, next: NextFunction) => {
  logger.error(err, '❌ [CRASH INTERNE SERVEUR]');
  res.status(500).json({ 
    error: 'Une erreur interne est survenue sur le serveur.',
    message: err.message 
  });
});

// Render / local (`npm start` = node dist/app.js) : ce fichier est lancé directement, il écoute un port.
// Vercel (et les tests) : le fichier est importé ; l'app exportée par défaut sert de fonction,
// sans app.listen.
if (require.main === module && !process.env.VERCEL) {
  const PORT = process.env.PORT || 3000;
  app.listen(PORT, () => {
    logger.info(`Le REM Core tourne sur le port ${PORT} et écoute le Webhook Stripe.`);
  });
}

export default app;
