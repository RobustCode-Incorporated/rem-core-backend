import { Request, Response } from 'express';
import { db } from '../config/db';
import { createLogger } from '../config/logger';
import { randomBytes } from 'crypto';
import { HttpError, withTransaction } from '../config/transaction';
import { runOnce } from '../services/idempotency.service';
import {
  SaleLine, canBeInvoiced, documentCurrencySql, getInvoice, issueIfPossible, issueInvoice, loadCompany, loadProductLine, priceSale, saveSale,
} from '../services/invoice.service';

import { CREDITS_JOIN, NET_AMOUNT, createCreditNote, parseCreditNote } from '../services/creditNote.service';

const logger = createLogger();

/**
 * Logique de décrémentation intelligente (Hub-and-Spoke)
 */
const updateInventory = async (client: any, productId: string, quantity: number, user: any, companyId: string) => {
  if (user.role === 'STAFF') {
    // Décrémentation du stock revendeur
    await client.query(
      `UPDATE public.reseller_stocks 
       SET quantity = quantity - $1 
       WHERE reseller_id = $2 AND product_id = $3`,
      [quantity, user.id, productId]
    );
  } else {
    // Décrémentation du stock central Admin
    await client.query(
      `UPDATE public.products 
       SET stock_quantity = stock_quantity - $1 
       WHERE id = $2 AND company_id = $3`,
      [quantity, productId, companyId]
    );
  }
};

/** Internal reference of a document (the legal number is invoice_number, given when the invoice is issued). */
const reference = (prefix: string) => `${prefix}-${Date.now().toString().slice(-6)}${randomBytes(2).toString('hex').toUpperCase()}`;

const text = (value: unknown, max: number): string | null => {
  const t = typeof value === 'string' ? value.trim().slice(0, max) : '';
  return t || null;
};
const taxId = (value: unknown) => text(value, 40)?.toUpperCase() ?? null;

function sendError(res: Response, error: any, fallback: string) {
  // The till reads `message`, the other screens read `error`.
  const known = error instanceof HttpError;
  const message = known ? error.message : fallback;
  res.status(known ? error.status : 500).json({ success: false, message, error: message, ...(known && error.code ? { code: error.code } : {}) });
}

// ==========================================
// NEW: ENCAISSEMENT DIRECT CAISSE / VENTE AU DÉTAIL (QuickSale)
// ==========================================
export const processRetailCheckout = async (req: Request, res: Response): Promise<void> => {
  const user = (req as any).user; // Le revendeur connecté (STAFF)
  // The company comes from the token only; client.company_id in the body is ignored.
  const companyId = user.companyId as string;
  const { client: buyer, items } = req.body;
  const name = text(buyer?.name, 255);

  if (!name || !Array.isArray(items) || items.length === 0) {
    res.status(400).json({ success: false, message: "Données de vente incomplètes." });
    return;
  }
  const customer = {
    name, phone: text(buyer.phone, 50), email: text(buyer.email, 255), address: text(buyer.address, 500), tax_id: taxId(buyer.tax_id),
  };

  logger.info({ resellerId: user.id, companyId }, `[REM CAISSE] Début de transaction vente directe au détail.`);

  try {
    const { status, body: sale } = await runOnce(req, 'sales.retail-checkout', async (client) => {
      const company = await loadCompany(client, companyId);

      // 1. Client existant de cette entreprise (même nom, et même n° fiscal s'il est donné), sinon création
      const known = await client.query(
        `SELECT id FROM public.clients
          WHERE name = $1 AND company_id = $2 AND ($3::text IS NULL OR tax_id IS NULL OR tax_id = $3)
          ORDER BY (tax_id IS NOT DISTINCT FROM $3::text) DESC, created_at LIMIT 1`,
        [name, companyId, customer.tax_id]
      );
      let clientId: string;
      if (known.rows.length > 0) {
        clientId = known.rows[0].id;
        // Only fill what was empty: the till does not overwrite a customer record.
        await client.query(
          `UPDATE public.clients SET phone = COALESCE(NULLIF(phone, ''), $2), email = COALESCE(NULLIF(email, ''), $3),
                  address = COALESCE(NULLIF(address, ''), $4), tax_id = COALESCE(tax_id, $5) WHERE id = $1`,
          [clientId, customer.phone, customer.email, customer.address, customer.tax_id]
        );
      } else {
        const created = await client.query(
          `INSERT INTO public.clients (company_id, name, phone, email, address, tax_id)
           VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
          [companyId, name, customer.phone, customer.email, customer.address, customer.tax_id]
        );
        clientId = created.rows[0].id;
      }

      // 2. Déduction du stock du revendeur. Toujours dans le même ordre de produits :
      // deux ventes simultanées ne peuvent pas se bloquer mutuellement.
      const lines: SaleLine[] = [];
      for (const item of [...items].sort((a, b) => String(a?.product_id).localeCompare(String(b?.product_id)))) {
        const line = await loadProductLine(client, companyId, item?.product_id, item?.quantity);
        const stock = await client.query(
          `UPDATE public.reseller_stocks SET quantity = quantity - $1, updated_at = NOW()
            WHERE reseller_id = $2 AND product_id = $3 AND quantity >= $1`,
          [line.quantity, user.id, line.productId]
        );
        if (!stock.rowCount) throw new HttpError(409, `Stock insuffisant au dépôt : ${line.name}.`);
        lines.push(line);
      }

      // 3. Vente payée immédiatement, montants figés, puis facture si l'identité légale est complète
      const priced = priceSale(lines, company, 'SALE');
      const docNumber = reference('CASH');
      const docRes = await client.query(
        `INSERT INTO public.documents (company_id, reseller_id, client_id, type, number, status, total_amount)
         VALUES ($1, $2, $3, 'SALE', $4, 'PAID', $5) RETURNING id`,
        [companyId, user.id, clientId, docNumber, priced.total]
      );
      const documentId = docRes.rows[0].id as string;
      await saveSale(client, documentId, lines, priced, company);
      const invoice = await issueIfPossible(client, companyId, documentId, customer);
      return { status: 201, body: { documentId, totalAmount: priced.total, currency: priced.currency, invoiceNumber: invoice.invoiceNumber ?? null } };
    });

    logger.info({ documentId: sale.documentId }, `[REM CAISSE SUCCESS] Vente au détail encaissée et stock déduit.`);
    res.status(status).json({ success: true, message: "Vente encaissée avec succès", ...sale });
  } catch (error: any) {
    logger.error(error, `[REM CAISSE ERROR] Échec de la vente au détail.`);
    sendError(res, error, "Erreur lors du traitement de la vente.");
  }
};

// ==========================================
// 1. CRÉATION DE DOCUMENTS COMMERCIAUX (Strictement au selling_price)
// ==========================================
export const createSalesDocument = async (req: Request, res: Response): Promise<void> => {
  const { clientId, type, items, status } = req.body;
  const user = (req as any).user; 
  // The company comes from the token only.
  const companyId = user?.companyId;

  logger.info({ type, companyId, userId: user?.id }, `[REM SALES] Début de création de document. Nombre d'articles: ${items?.length}`);

  if (typeof type !== 'string' || !Array.isArray(items) || items.length === 0) {
    res.status(400).json({ error: 'Type ou articles manquants.' });
    return;
  }

  try {
    const { status: httpStatus, body: created } = await runOnce(req, 'sales.documents', async (client) => {
      const company = await loadCompany(client, companyId);

      // A customer or reseller of another company does not exist here.
      if (clientId) {
        const c = await client.query('SELECT id FROM public.clients WHERE id = $1 AND company_id = $2', [clientId, companyId]);
        if (!c.rows.length) throw new HttpError(404, 'Client introuvable.');
      }
      const finalResellerId = user?.role === 'STAFF' ? user.id : (req.body.reseller_id || null);
      if (finalResellerId && user?.role !== 'STAFF') {
        const r = await client.query('SELECT id FROM public.resellers WHERE id = $1 AND company_id = $2', [finalResellerId, companyId]);
        if (!r.rows.length) throw new HttpError(404, 'Revendeur introuvable.');
      }

      const lines: SaleLine[] = [];
      const pid = (item: any) => String(item?.product_id || item?.productId || '');
      for (const item of [...items].sort((a, b) => pid(a).localeCompare(pid(b)))) {
        if (!pid(item)) throw new HttpError(400, "ID de produit manquant dans la requête");
        lines.push(await loadProductLine(client, companyId, pid(item), item.quantity ?? 1));
      }
      const priced = priceSale(lines, company, type);

      const prefix = type === 'QUOTE' ? 'DEVIS' : type === 'RESTOCK_REQUEST' ? 'RESTOCK' : 'FACT';
      const docRes = await client.query(
        `INSERT INTO documents (company_id, client_id, type, number, status, total_amount, reseller_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
        [companyId, clientId || null, type, reference(prefix), status, priced.total, finalResellerId]
      );
      const docId = docRes.rows[0].id as string;
      await saveSale(client, docId, lines, priced, company);

      if (status === 'PAID') {
        for (const line of lines) await updateInventory(client, line.productId, line.quantity, user, companyId);
      }
      const invoice = status === 'PAID' && canBeInvoiced(type) ? await issueIfPossible(client, companyId, docId) : null;
      return {
        status: 201,
        body: { documentId: docId, totalAmount: Number(priced.total), currency: priced.currency, invoiceNumber: invoice?.invoiceNumber ?? null },
      };
    });

    logger.info({ docId: created.documentId }, "[REM SALES SUCCESS] Document créé avec succès au selling_price");
    res.status(httpStatus).json({ message: 'Document enregistré avec succès', ...created });
  } catch (error: any) {
    logger.error(error, '[REM SALES ERROR] Échec de la transaction');
    sendError(res, error, 'Erreur lors du calcul ou de la transaction.');
  }
};

// ==========================================
// 2. CRÉATION DE CLIENTS - AVEC ADRESSE
// ==========================================
export const createClient = async (req: Request, res: Response): Promise<void> => {
  const { name, email, phone, address } = req.body;
  const companyId = (req as any).user?.companyId;

  if (!name || name.trim() === '') {
    res.status(400).json({ error: 'Le nom du client est obligatoire.' });
    return;
  }

  try {
    const clientQuery = `
      INSERT INTO clients (company_id, name, email, phone, address, tax_id, created_at)
      VALUES ($1, $2, $3, $4, $5, $6, NOW())
      RETURNING id, company_id, name, email, phone, address, tax_id, created_at;
    `;
    
    const result = await db.query(clientQuery, [companyId, name, email || null, phone || null, address || null, taxId(req.body.tax_id)]);
    res.status(201).json({ message: 'Client créé avec succès', client: result.rows[0] });
  } catch (error: any) {
    if (error.code === '23505') {
       res.status(409).json({ error: 'Un client avec cet identifiant ou email existe déjà.' });
       return;
    }
    res.status(500).json({ error: 'Erreur fatale lors de la création du client.' });
  }
};

// ==========================================
// 3. ENCAISSEMENT ET MISE À JOUR DU STATUT (ADMIN / CENTRAL)
// ==========================================
export const updateDocumentStatus = async (req: Request, res: Response): Promise<void> => {
  const { id } = req.params;
  const { status: newStatus } = req.body; 
  const user = (req as any).user; 
  const companyId = user?.companyId;

  if (user?.role === 'STAFF') {
    res.status(403).json({ success: false, error: "Action non autorisée. Seule l'administration peut modifier ce statut." });
    return;
  }

  if (!['DRAFT', 'SENT', 'PAID', 'CANCELLED'].includes(newStatus)) {
    res.status(400).json({ error: 'Statut inconnu.' });
    return;
  }

  try {
    const result = await withTransaction(async (client) => {
      const docQuery = `SELECT type, status, reseller_id, invoice_number, to_char(invoice_date, 'DD/MM/YYYY') AS invoice_day FROM documents WHERE id = $1 AND company_id = $2 FOR UPDATE`;
      const docRes = await client.query(docQuery, [id, companyId]);

      if (docRes.rows.length === 0) throw new HttpError(404, 'Document introuvable.');

      const { type, status: oldStatus, reseller_id: resellerId, invoice_number: invoiced, invoice_day: invoiceDay } = docRes.rows[0];

      if (oldStatus === newStatus) throw new HttpError(400, 'Même statut demandé.');
      // An issued invoice can only be paid, or corrected by a credit note.
      if (invoiced && (oldStatus === 'CANCELLED' || !['PAID', 'CANCELLED'].includes(newStatus))) {
        throw new HttpError(409, 'Une facture émise ne peut plus revenir en arrière.');
      }

      // "Cancelling" an issued invoice issues a credit note for all that is left of it, and puts the goods
      // back in stock as this route always did. The invoice itself does not change, not even its status.
      if (invoiced && newStatus === 'CANCELLED') {
        const input = parseCreditNote({
          mode: 'full', restock: oldStatus === 'PAID',
          reason: text(req.body.reason, 500) ?? `Annulation de la facture ${invoiced} du ${invoiceDay}`,
        });
        const note = await createCreditNote(client, user, id, input);
        return { invoiceNumber: invoiced, creditNoteId: note.id, creditNoteNumber: note.number };
      }

      // What was credited before the payment is neither delivered nor due.
      const itemsQuery = `
        SELECT di.product_id, (di.quantity - COALESCE((SELECT SUM(ci.quantity) FROM credit_note_items ci WHERE ci.document_item_id = di.id), 0))::int AS quantity
          FROM document_items di WHERE di.document_id = $1 ORDER BY di.product_id`;
      const itemsRes = await client.query(itemsQuery, [id]);
      if (invoiced && !itemsRes.rows.some((i) => i.quantity > 0)) {
        throw new HttpError(409, 'Cette facture est entièrement créditée : rien ne reste à payer.', 'ALREADY_CREDITED');
      }

      if (oldStatus === 'DRAFT' && newStatus === 'PAID') {
        if (type === 'RESTOCK_REQUEST') {
          for (const item of itemsRes.rows) {
            if (!item.product_id) continue;
            await client.query(`UPDATE public.products SET stock_quantity = stock_quantity - $1 WHERE id = $2 AND company_id = $3`, [item.quantity, item.product_id, companyId]);
            if (resellerId) {
              await client.query(`
                INSERT INTO public.reseller_stocks (reseller_id, product_id, quantity)
                VALUES ($1, $2, $3) ON CONFLICT (reseller_id, product_id) 
                DO UPDATE SET quantity = public.reseller_stocks.quantity + EXCLUDED.quantity
              `, [resellerId, item.product_id, item.quantity]);
            }
          }
        } else {
          for (const item of itemsRes.rows) {
            if (!item.product_id) continue;
            if (resellerId) {
              await client.query(`UPDATE public.reseller_stocks SET quantity = quantity - $1 WHERE reseller_id = $2 AND product_id = $3`, [item.quantity, resellerId, item.product_id]);
            } else {
              await client.query(`UPDATE public.products SET stock_quantity = stock_quantity - $1 WHERE id = $2 AND company_id = $3`, [item.quantity, item.product_id, companyId]);
            }
          }
        }
      }

      else if (oldStatus === 'PAID' && newStatus === 'CANCELLED') {
        if (type === 'RESTOCK_REQUEST') {
          for (const item of itemsRes.rows) {
            if (!item.product_id) continue;
            if (resellerId) {
              await client.query(`UPDATE public.reseller_stocks SET quantity = quantity - $1 WHERE reseller_id = $2 AND product_id = $3`, [item.quantity, resellerId, item.product_id]);
            }
            await client.query(`UPDATE public.products SET stock_quantity = stock_quantity + $1 WHERE id = $2 AND company_id = $3`, [item.quantity, item.product_id, companyId]);
          }
        } else {
          for (const item of itemsRes.rows) {
            if (!item.product_id) continue;
            if (resellerId) {
              await client.query(`UPDATE public.reseller_stocks SET quantity = quantity + $1 WHERE reseller_id = $2 AND product_id = $3`, [item.quantity, resellerId, item.product_id]);
            } else {
              await client.query(`UPDATE public.products SET stock_quantity = stock_quantity + $1 WHERE id = $2 AND company_id = $3`, [item.quantity, item.product_id, companyId]);
            }
          }
        }
      }

      await client.query(`UPDATE documents SET status = $1, updated_at = NOW() WHERE id = $2 AND company_id = $3`, [newStatus, id, companyId]);
      if (newStatus !== 'PAID' || !canBeInvoiced(type)) return { invoiceNumber: invoiced ?? null };
      return { invoiceNumber: (await issueIfPossible(client, companyId, id)).invoiceNumber ?? null };
    });

    res.status(200).json({ success: true, message: "Document mis à jour avec succès", ...result });
  } catch (error) {
    logger.error(error, '[REM STATUS ERROR]');
    sendError(res, error, 'Erreur lors du changement de statut.');
  }
};

// ==========================================
// 4. SYNCHRONISATION OFFLINE-FIRST (MOBILE)
// ==========================================
export const syncOfflineDocument = async (req: Request, res: Response): Promise<void> => {
  const { id, type, number, status, totalAmount, items } = req.body;
  const companyId = (req as any).user?.companyId;
  const done = { status: 201, body: { success: true, message: 'Synchronisé avec succès' } };

  try {
    const answer = await runOnce(req, 'sales.sync', async (client) => {
      const lines = Array.isArray(items) ? items : [];
      // An issued invoice is frozen: the phone can only report its payment. It is never cancelled or reopened from here.
      const known = (await client.query(
        `SELECT d.status, d.invoice_number, ${NET_AMOUNT} AS due, cr.credited FROM documents d ${CREDITS_JOIN}
          WHERE d.id = $1 AND d.company_id = $2 FOR UPDATE OF d`, [id, companyId])).rows[0];
      if (known?.invoice_number) {
        if (status === 'CANCELLED' && known.status !== 'CANCELLED') {
          throw new HttpError(409, "Une facture émise ne s'annule pas : émettez un avoir.", 'CREDIT_NOTE_REQUIRED');
        }
        if (status === 'PAID' && ['DRAFT', 'SENT'].includes(known.status)) {
          if (Number(known.credited) > 0 && Number(known.due) === 0) throw new HttpError(409, 'Cette facture est entièrement créditée.', 'ALREADY_CREDITED');
          await client.query("UPDATE documents SET status = 'PAID', updated_at = NOW() WHERE id = $1", [id]);
        }
        return done;
      }

      // The id comes from the phone: it must never reach a document of another company.
      const synced = await client.query(`
        INSERT INTO documents (id, company_id, type, number, status, total_amount, created_at, updated_at)
        VALUES ($1, $2, $3, $4, $5, $6, NOW(), NOW())
        ON CONFLICT (id) DO UPDATE SET status = EXCLUDED.status, updated_at = NOW(), total_amount = EXCLUDED.total_amount
        WHERE documents.company_id = EXCLUDED.company_id AND documents.invoice_number IS NULL
        RETURNING id;
      `, [id, companyId, type, number, status, Number(totalAmount)]);
      if (!synced.rows.length) throw new HttpError(409, 'Document non synchronisable.');

      // The phone resends the whole document: tax data computed earlier no longer applies.
      await client.query(
        'UPDATE documents SET net_amount = NULL, vat_amount = NULL, vat_breakdown = NULL, vat_liable = NULL, prices_include_vat = NULL WHERE id = $1',
        [id]
      );
      await client.query('DELETE FROM document_items WHERE document_id = $1;', [id]);
      for (const item of lines) {
        await client.query(`
          INSERT INTO document_items (document_id, product_id, quantity, unit_price, total_price)
          VALUES ($1, $2, $3, $4, $5);
        `, [id, item.product_id || item.productId, item.quantity, item.unit_price || item.unitPrice || 0, item.total_price || item.totalPrice || 0]);
      }
      return done;
    }, { keyIsDocument: true });
    res.status(answer.status).json(answer.body);
  } catch (error) {
    logger.error(error, '[REM SYNC ERROR]');
    sendError(res, error, 'Erreur lors de la synchronisation.');
  }
};

// ==========================================
// 5. RÉCUPÉRATION PAGINÉE ET FILTRÉE
// ==========================================
export const getSalesDocuments = async (req: Request, res: Response): Promise<void> => {
  try {
    const user = (req as any).user; 
    const companyId = user?.companyId;
    const all = req.query.all === 'true';

    if (!companyId) {
      res.status(400).json({ success: false, error: "Missing company identity" });
      return;
    }

    // On utilise `let` pour pouvoir écraser la pagination si all=true
    const page = parseInt(req.query.page as string) || 1;
    let limit = parseInt(req.query.limit as string) || 15;
    let offset = (page - 1) * limit;

    // Surcharge de la limite si on veut tout charger pour le calcul de l'historique
    if (all) {
      limit = 10000; 
      offset = 0;
    }

    const search = (req.query.search as string) || '';
    const status = (req.query.status as string) || '';

    // 1. Condition de base : l'entreprise
    let queryConditions = 'WHERE d.company_id = $1';
    const queryParams: any[] = [companyId];
    let paramIndex = 2;

    // 2. ISOLATION CRITIQUE : Si c'est un revendeur, on force le filtrage par son ID
    if (user?.role === 'STAFF') {
      queryConditions += ` AND d.reseller_id = $${paramIndex}`;
      queryParams.push(user.id);
      paramIndex++;
      logger.info({ userId: user.id }, "[REM SECURITY] Filtrage strict par revendeur appliqué.");
    }

    // 3. Autres filtres (Status, Recherche)
    if (status) {
      queryConditions += ` AND d.status = $${paramIndex}`;
      queryParams.push(status);
      paramIndex++;
    }

    if (search) {
      queryConditions += ` AND (d.number ILIKE $${paramIndex} OR d.invoice_number ILIKE $${paramIndex} OR c.name ILIKE $${paramIndex})`;
      queryParams.push(`%${search}%`);
      paramIndex++;
    }

    // total_amount is what the sale is worth after its credit notes, so that every screen that sums it is right;
    // original_amount is the amount of the document itself.
    const dataQuery = `
      SELECT d.id, d.number, d.invoice_number, d.type, d.status, ${NET_AMOUNT} AS total_amount,
             d.total_amount AS original_amount, cr.credited AS credited_amount, cr.notes AS credit_notes, ${documentCurrencySql} AS currency, d.created_at, 
             c.name as client_name, r.name as reseller_name, r.deposit_name as depot_name
      FROM documents d
      JOIN companies co ON co.id = d.company_id
      LEFT JOIN clients c ON d.client_id = c.id
      LEFT JOIN public.resellers r ON d.reseller_id = r.id
      ${CREDITS_JOIN}
      ${queryConditions} 
      ORDER BY d.created_at DESC 
      LIMIT $${paramIndex} OFFSET $${paramIndex + 1};
    `;

    const [dataResult, countResult] = await Promise.all([
      db.query(dataQuery, [...queryParams, limit, offset]),
      db.query(`SELECT COUNT(*) FROM documents d LEFT JOIN clients c ON d.client_id = c.id ${queryConditions};`, queryParams)
    ]);

    const totalItems = parseInt(countResult.rows[0].count) || 0;
    res.status(200).json({
      success: true,
      data: dataResult.rows,
      meta: { totalItems, totalPages: Math.ceil(totalItems / limit), currentPage: page, limit }
    });
  } catch (error) {
    logger.error(error, '[REM GET DOCUMENTS ERROR]');
    res.status(500).json({ success: false, error: "Internal Server Error" });
  }
};

// ==========================================
// 6. FACTURE : DONNÉES D'IMPRESSION ET ÉMISSION
// ==========================================
const isUuid = (id: string) => /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id);

export const getDocumentInvoice = async (req: Request, res: Response): Promise<void> => {
  try {
    if (!isUuid(req.params.id)) throw new HttpError(404, 'Document introuvable.');
    res.status(200).json({ success: true, data: await getInvoice((req as any).user, req.params.id) });
  } catch (error) {
    if (!(error instanceof HttpError)) logger.error(error, '[REM INVOICE ERROR]');
    sendError(res, error, 'Erreur lors de la lecture de la facture.');
  }
};

/** Issues the invoice of a sale recorded before the legal identity was complete. The total does not change. */
export const issueDocumentInvoice = async (req: Request, res: Response): Promise<void> => {
  const user = (req as any).user;
  if (user.role !== 'ADMIN') {
    res.status(403).json({ success: false, error: "Seul l'administrateur peut émettre cette facture." });
    return;
  }
  try {
    if (!isUuid(req.params.id)) throw new HttpError(404, 'Document introuvable.');
    const result = await withTransaction((client) => issueInvoice(client, user.companyId, req.params.id));
    if (!result.issued) {
      res.status(422).json({ success: false, error: "Complétez l'identité légale de l'entreprise.", missing: result.missing });
      return;
    }
    res.status(200).json({ success: true, invoiceNumber: result.invoiceNumber });
  } catch (error) {
    if (!(error instanceof HttpError)) logger.error(error, '[REM INVOICE ERROR]');
    sendError(res, error, "Erreur lors de l'émission de la facture.");
  }
};
