import { Request, Response } from 'express';
import { db } from '../config/db';
import { withTransaction } from '../config/transaction';
import { documentCurrencySql } from '../services/invoice.service';
import { CREDITS_JOIN, NET_AMOUNT } from '../services/creditNote.service';
import bcrypt from 'bcrypt';

/**
 * @desc    Création transactionnelle d'un revendeur et de ses accès
 */
export const createResellerWithAccess = async (req: Request, res: Response): Promise<void> => {
  const { firstName, lastName, email, password, phone, deposit_name } = req.body;
  // The company is the caller's own, from the token, never from the request.
  const company_id = (req as any).user?.companyId;
  if ((req as any).user?.role !== 'ADMIN') {
    res.status(403).json({ success: false, message: "Seul un administrateur peut créer un revendeur." });
    return;
  }

  if (!firstName || !lastName || !email || !password || !company_id) {
    res.status(400).json({ success: false, message: "Champs obligatoires manquants." });
    return;
  }

  try {
    const saltRounds = 10;
    const passwordHash = await bcrypt.hash(password, saltRounds);

    const userId = await withTransaction(async (client) => {
      const created = await client.query(
        `INSERT INTO public.users (company_id, first_name, last_name, email, password_hash, role, is_active)
         VALUES ($1, $2, $3, $4, $5, 'STAFF', true) RETURNING id`,
        [company_id, firstName, lastName, email, passwordHash]
      );
      const id = created.rows[0].id as string;
      await client.query(
        `INSERT INTO public.resellers (id, company_id, name, email, phone, deposit_name, password_hash)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [id, company_id, `${firstName} ${lastName}`, email, phone, deposit_name, passwordHash]
      );
      return id;
    });
    res.status(201).json({ success: true, message: "Revendeur créé avec succès.", userId });

  } catch (error: any) {
    if (error?.code === '23505') {
      res.status(409).json({ success: false, code: 'EMAIL_TAKEN', message: 'Cet e-mail est déjà utilisé.' });
      return;
    }
    console.error("❌ [CONTROLLER ERROR] createResellerWithAccess :", error);
    res.status(500).json({ success: false, message: "Erreur lors de la création." });
  }
};

/**
 * @desc    Extraction cartographique synchrone
 */
export const getResellersLiveLocation = async (req: Request, res: Response): Promise<void> => {
  const companyId = (req as any).user?.companyId;
  try {
    const result = await db.query(
      `SELECT id, name, email, phone, deposit_name, latitude, longitude 
       FROM public.resellers WHERE company_id = $1`,
      [companyId]
    );
    res.status(200).json({ success: true, data: result.rows });
  } catch (error: any) {
    res.status(500).json({ success: false, error: "Erreur lors de la récupération." });
  }
};

export const updateResellerLocation = async (req: Request, res: Response): Promise<void> => {
  const { id } = req.params; // Récupère l'UUID envoyé dans l'URL par le Front-end
  const { latitude, longitude } = req.body; // Récupère les coordonnées du payload JSON

  try {
    // Validation de sécurité sur le payload
    if (latitude === undefined || longitude === undefined) {
      res.status(400).json({ success: false, error: "Coordonnées GPS manquantes." });
      return;
    }

    // Exécution SQL Directe sur votre table public.resellers
    const result = await db.query(
      `UPDATE public.resellers 
       SET latitude = $1, longitude = $2 
       WHERE id = $3 AND company_id = $4
       RETURNING id, name, deposit_name, latitude, longitude`,
      [latitude, longitude, id, (req as any).user?.companyId]
    );

    // Si l'UUID n'existe pas dans la table
    if (result.rows.length === 0) {
      res.status(404).json({ success: false, error: "Revendeur introuvable." });
      return;
    }

    // Réponse de succès attendue par le GeolocationModule.vue
    res.status(200).json({ 
      success: true, 
      message: "Localisation mise à jour avec succès.",
      data: result.rows[0] 
    });

  } catch (error: any) {
    console.error("❌ [REM ENGINE ERROR] :", error);
    res.status(500).json({ success: false, error: "Erreur lors de la mise à jour de la position." });
  }
};

/**
 * @desc    Tableau de bord financier et opérationnel agrégé du revendeur
 */
export const getResellerPerformance = async (req: Request, res: Response): Promise<void> => {
  const resellerId = req.params.id;
  const companyId = (req as any).user?.companyId;
  try {
    const resellerRes = await db.query(
      `SELECT id, name, deposit_name FROM public.resellers WHERE id = $1 AND company_id = $2`,
      [resellerId, companyId]
    );

    if (resellerRes.rows.length === 0) {
      res.status(404).json({ success: false, message: "Revendeur introuvable." });
      return;
    }

    // 🛠️ CORRECTION : Suppression du filtre exclusif 'FACTURE' pour inclure les 'RESTOCK_REQUEST' 
    // et capture dynamique des états 'DRAFT' (commandes en cours)
    const financialsQuery = `
      SELECT 
        d.type,
        d.status,
        ${documentCurrencySql} AS currency,
        SUM(${NET_AMOUNT})::float as total_revenue, 
        COUNT(*) FILTER (WHERE cr.credited = 0 OR ${NET_AMOUNT} > 0)::int as total_invoices
      FROM public.documents d
      JOIN public.companies co ON co.id = d.company_id
      ${CREDITS_JOIN}
      WHERE d.reseller_id = $1 AND d.company_id = $2
      GROUP BY 1, 2, 3
    `;
    const financialsRes = await db.query(financialsQuery, [resellerId, companyId]);

    const topProductsQuery = `
      SELECT p.name as product_name, (SUM(di.quantity) - COALESCE(SUM(c.quantity), 0))::int as units_sold
      FROM public.document_items di
      LEFT JOIN (SELECT document_item_id, SUM(quantity) AS quantity FROM public.credit_note_items GROUP BY 1) c ON c.document_item_id = di.id
      JOIN public.products p ON di.product_id = p.id
      JOIN public.documents d ON di.document_id = d.id
      WHERE d.reseller_id = $1 AND d.company_id = $2
      GROUP BY p.name ORDER BY units_sold DESC LIMIT 3
    `;
    const topProductsRes = await db.query(topProductsQuery, [resellerId, companyId]);

    res.status(200).json({
      success: true,
      reseller: resellerRes.rows[0],
      analytics: {
        financials: financialsRes.rows,
        topProducts: topProductsRes.rows
      }
    });
  } catch (error: any) {
    res.status(500).json({ success: false, message: "Erreur serveur." });
  }
};

/**
 * @desc    Récupération du stock avec indicateurs pour Donuts de Stock Optimal
 * @route   GET /api/resellers/me/stock
 */
export const getMyStock = async (req: Request, res: Response): Promise<void> => {
  const user = (req as any).user; 
  
  if (!user || !user.id) {
    res.status(401).json({ success: false, message: "Non autorisé." });
    return;
  }

  try {
    // The till reads this list. An administrator sells from the central depot; every other account has its own.
    const query = user.role === 'ADMIN' ? `
      SELECT id, stock_quantity AS quantity, min_stock_alert AS min_threshold, id AS product_id, name AS product_name,
             selling_price, currency
      FROM public.products
      WHERE company_id = $1
      ORDER BY name
    ` : `
      SELECT 
        rs.id,
        rs.quantity,
        rs.min_threshold,
        rs.product_id,
        p.name as product_name,
        p.selling_price,
        p.currency
      FROM public.reseller_stocks rs
      JOIN public.products p ON rs.product_id = p.id
      WHERE rs.reseller_id = $1
    `;
    
    const result = await db.query(query, [user.role === 'ADMIN' ? user.companyId : user.id]);
    
    // 🛠️ CORRECTION : Calcul et injection des données pour les donuts de stock optimal par marchandise
    const formattedData = result.rows.map(row => {
      const currentStock = row.quantity || 0;
      const minThreshold = row.min_threshold || 10;
      
      // Règle de la Software Factory : Le stock optimal est défini à 3x le seuil minimal
      const optimalThreshold = minThreshold * 3;
      
      // Calcul du pourcentage pour le Donut
      const percentage = optimalThreshold > 0 
        ? Math.min(Math.round((currentStock / optimalThreshold) * 100), 100)
        : 0;

      // Définition de la couleur/état de la marchandise
      let stockStatus = 'WARNING';
      if (currentStock <= minThreshold) {
        stockStatus = 'CRITICAL';
      } else if (currentStock >= optimalThreshold) {
        stockStatus = 'OPTIMAL';
      }

      return {
        id: row.id,
        quantity: currentStock,
        min_threshold: minThreshold,
        optimal_threshold: optimalThreshold, // 👈 Requis pour le Donut
        percentage: percentage,             // 👈 Requis pour le Donut
        stock_status: stockStatus,           // 👈 Requis pour le Donut (CRITICAL, WARNING, OPTIMAL)
        product_id: row.product_id,
        selling_price: row.selling_price,
        currency: row.currency,
        products: { 
          name: row.product_name 
        } 
      };
    });

    res.status(200).json(formattedData);
  } catch (error) {
    console.error("❌ [CONTROLLER ERROR] getMyStock :", error);
    res.status(500).json({ error: "Erreur lors du chargement de l'inventaire." });
  }
};