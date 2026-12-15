import jwt from 'jsonwebtoken';
import { db } from '../config/db';
import { jwtSecret } from '../config/jwt';
import { refreshFlexpaieAccess } from './subscription.service';

// The session that every sign-in method returns: e-mail + password, Google, Microsoft.
// One shape, so the frontend stores it the same way whatever the method.
export async function buildSession(user: {
  id: string;
  company_id: string;
  role: string;
  email: string;
  first_name: string | null;
}) {
  await refreshFlexpaieAccess(user.company_id);

  const companyResult = await db.query(
    'SELECT plan_type, is_premium, currency FROM companies WHERE id = $1',
    [user.company_id],
  );
  const companyData = companyResult.rows[0] || {};

  let resellerId = null;
  if (user.role === 'RESELLER') {
    const resellerData = await db.query('SELECT id FROM resellers WHERE email = $1', [user.email]);
    if (resellerData.rowCount && resellerData.rowCount > 0) {
      resellerId = resellerData.rows[0].id;
    }
  }

  const token = jwt.sign(
    { id: user.id, companyId: user.company_id, role: user.role, email: user.email },
    jwtSecret(),
    { expiresIn: '90d' },
  );

  return {
    token,
    user: {
      id: user.id,
      resellerId,
      firstName: user.first_name,
      companyId: user.company_id,
      role: user.role,
    },
    company: {
      plan_type: companyData.plan_type || 'entrée',
      is_premium: companyData.is_premium || false,
      currency: companyData.currency || 'USD',
    },
  };
}
