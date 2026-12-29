import { Router } from 'express';
import { validateRestock, getDocumentItems } from '../controllers/restock.controller';
import { 
  createSalesDocument, 
  createClient, 
  updateDocumentStatus, 
  syncOfflineDocument,
  getSalesDocuments,
  processRetailCheckout,
  getDocumentInvoice,
  issueDocumentInvoice
} from '../controllers/sales.controller';
import {
  createDocumentCreditNote, getCreditNoteDocument, getCreditNoteRegister, previewDocumentCreditNote
} from '../controllers/creditNotes.controller';
import { 
  getResellersLiveLocation, 
  getResellerPerformance,
  updateResellerLocation // 👈 AJOUTÉ : Importation de la méthode de mise à jour GPS
} from '../controllers/resellers.controller'; 
import { requireAuth } from '../middlewares/auth.middleware'; 
import { idempotencyMiddleware } from '../middlewares/idempotency.middleware'; 

const router = Router();

/**
 * @route   GET /api/sales/resellers-location
 * @desc    Extraction cartographique synchrone multi-critères des revendeurs (Nom, Email, Dépôt, Tél)
 * @access  Protégé (Requiert une session active et un Token JWT valide)
 */
router.get('/resellers-location', requireAuth, getResellersLiveLocation);

/**
 * @route   GET /api/sales/resellers/:id/performance
 * @desc    Tableau de bord financier agrégé et analytique d'un revendeur ciblé (Performance Pro)
 * @access  Public / Dev (Idéal pour l'intégration de la Sidebar Frontend)
 */
router.get('/resellers/:id/performance', requireAuth, getResellerPerformance);

/**
 * @route   GET /api/sales/documents
 * @desc    Liste des documents de vente avec pagination, filtres et recherche dynamique
 * @access  Protégé (Requiert une session active et un Token JWT valide)
 */
router.get('/documents', requireAuth, getSalesDocuments); 

/**
 * @route   GET /api/sales/documents/:id/items
 * @desc    Extraction exhaustive des lignes d'articles associées à un document commercial (Vente ou Restock)
 * @access  Protégé (Requiert une session active et un Token JWT valide)
 */
router.get('/documents/:id/items', requireAuth, getDocumentItems);

/**
 * @route   GET /api/sales/documents/:id/invoice
 * @desc    Données d'impression : identité de l'entreprise, client, lignes, TVA (figées si la facture est émise)
 * @access  Protégé (l'entreprise du jeton ; un revendeur ne lit que ses ventes)
 */
router.get('/documents/:id/invoice', requireAuth, getDocumentInvoice);

/**
 * @route   POST /api/sales/documents/:id/invoice
 * @desc    Émet la facture d'une vente déjà enregistrée (numéro suivant, total inchangé)
 * @access  Administrateur
 */
router.post('/documents/:id/invoice', requireAuth, issueDocumentInvoice);

/**
 * @route   POST /api/sales/documents/:id/credit-notes
 * @desc    Émet une facture d'avoir, totale ou partielle, sur une facture émise. En-tête X-Idempotency-Key obligatoire.
 *          Corps : { mode: 'full' | 'quantity' | 'discount', lines: [{ id, quantity | amount }], restock, reason }
 * @access  Administrateur
 */
router.post('/documents/:id/credit-notes', requireAuth, createDocumentCreditNote);

/**
 * @route   POST /api/sales/documents/:id/credit-notes/preview
 * @desc    Montants exacts de l'avoir demandé, sans rien enregistrer
 * @access  Administrateur
 */
router.post('/documents/:id/credit-notes/preview', requireAuth, previewDocumentCreditNote);

/**
 * @route   GET /api/sales/credit-notes?from&to&search&page&limit&all
 * @desc    Registre des avoirs, dans l'ordre des numéros, avec totaux par devise (all=true : toute la période, pour l'export)
 * @access  Protégé (l'entreprise du jeton ; un revendeur ne lit que les avoirs de ses ventes)
 */
router.get('/credit-notes', requireAuth, getCreditNoteRegister);

/**
 * @route   GET /api/sales/credit-notes/:id
 * @desc    Données d'impression de l'avoir (figées)
 * @access  Protégé (comme le registre)
 */
router.get('/credit-notes/:id', requireAuth, getCreditNoteDocument);

/**
 * @route   POST /api/sales/documents
 * @desc    Création d'un devis ou d'une facture multi-tenant sécurisée
 * @access  Protégé (Requiert une session active et un Token JWT valide)
 */
router.post('/documents', requireAuth, createSalesDocument);

/**
 * @route   POST /api/sales/clients
 * @desc    Création d'un client rattaché à l'entreprise (Multi-tenant)
 * @access  Protégé (Requiert une session active et un Token JWT valide)
 */
router.post('/clients', requireAuth, createClient);

/**
 * @route   POST /api/sales/retail-checkout
 * @desc    Encaissement direct et déduction de stock immédiate depuis la caisse QuickSale.vue
 * @access  Protégé (Requiert une session active et un Token JWT valide)
 */
router.post('/retail-checkout', requireAuth, processRetailCheckout);

/**
 * @route   PATCH /api/sales/documents/:id/status
 * @desc    Encaisser ou changer le statut d'un document commercial
 * @access  Protégé (Requiert une session active et un Token JWT valide)
 */
router.patch('/documents/:id/status', requireAuth, updateDocumentStatus);

/**
 * @route   POST /api/sales/sync
 * @desc    Synchronisation Offline-First depuis l'application mobile (Gère l'idempotence)
 * @access  Protégé (Requiert Token JWT valide + clé d'idempotence X-Idempotency-Key dans les headers)
 */
router.post('/sync', requireAuth, idempotencyMiddleware, syncOfflineDocument);

/**
 * @route   PUT /api/sales/restock/validate/:id
 * @desc    Validation admin : Valide le paiement et gère le transfert croisé de stocks
 * @access  Protégé (Requiert une session active et un Token JWT valide)
 */
router.put('/restock/validate/:id', requireAuth, validateRestock);

/**
 * @route   PUT /api/sales/documents/:id
 * @desc    Mise à jour globale ou forçage du statut d'un document commercial
 * @access  Public / Back-office
 */
router.put('/documents/:id', requireAuth, updateDocumentStatus);

/**
 * @route   PATCH /api/sales/resellers/:id/location
 * @desc    Mise à jour en temps réel des coordonnées géographiques (Latitude / Longitude) d'un revendeur
 * @access  Protégé (Requiert une session active et un Token JWT valide)
 */
router.patch('/resellers/:id/location', requireAuth, updateResellerLocation); // 👈 SÉCURISÉ : Déclaration de la route de synchro GPS

export const salesRouter = router;