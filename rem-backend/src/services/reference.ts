import { randomBytes } from 'crypto';

/** Internal reference of a document (the legal number is invoice_number, given when the invoice is issued). */
export const reference = (prefix: string) => `${prefix}-${Date.now().toString().slice(-6)}${randomBytes(2).toString('hex').toUpperCase()}`;

/** Restock requests are sent by many resellers at once: 48 random bits, two numbers never meet in practice. */
export const restockReference = () => `RESTOCK-${randomBytes(6).toString('hex').toUpperCase()}`;
