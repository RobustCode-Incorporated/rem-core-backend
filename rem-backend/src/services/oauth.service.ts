// Google and Microsoft sign-in (OpenID Connect, authorization code flow).
// The id_token comes straight from the provider's token endpoint over TLS, with our
// client secret, so its claims are trusted after the iss/aud/exp/nonce checks below
// (OpenID Connect Core 3.1.3.7). No extra dependency is needed.

export type OAuthProvider = 'google' | 'microsoft';

export interface OAuthProfile {
  provider: OAuthProvider;
  subject: string;
  email: string | null;
  // True only when the provider vouches that this person owns the address.
  // Only a verified address may be linked to an existing REM account.
  emailVerified: boolean;
  firstName: string;
  lastName: string;
}

interface ProviderConfig {
  clientId: string;
  clientSecret: string;
  authorizeUrl: string;
  tokenUrl: string;
  scope: string;
}

const MICROSOFT_TENANT = () => process.env.MICROSOFT_TENANT || 'common';

export function isProvider(value: string): value is OAuthProvider {
  return value === 'google' || value === 'microsoft';
}

export function providerConfig(provider: OAuthProvider): ProviderConfig | null {
  if (provider === 'google') {
    const clientId = process.env.GOOGLE_CLIENT_ID;
    const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
    if (!clientId || !clientSecret) return null;
    return {
      clientId,
      clientSecret,
      authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
      tokenUrl: 'https://oauth2.googleapis.com/token',
      scope: 'openid email profile',
    };
  }
  const clientId = process.env.MICROSOFT_CLIENT_ID;
  const clientSecret = process.env.MICROSOFT_CLIENT_SECRET;
  if (!clientId || !clientSecret) return null;
  const base = `https://login.microsoftonline.com/${MICROSOFT_TENANT()}/oauth2/v2.0`;
  return {
    clientId,
    clientSecret,
    authorizeUrl: `${base}/authorize`,
    tokenUrl: `${base}/token`,
    scope: 'openid email profile',
  };
}

// Public address of this API, used for the redirect URI registered at Google/Microsoft.
export function apiPublicUrl(): string {
  return (process.env.API_PUBLIC_URL || 'https://rem-core-backend.onrender.com').replace(/\/$/, '');
}

export function redirectUri(provider: OAuthProvider): string {
  return `${apiPublicUrl()}/api/auth/oauth/${provider}/callback`;
}

export function authorizeUrl(provider: OAuthProvider, config: ProviderConfig, state: string, nonce: string): string {
  const params = new URLSearchParams({
    client_id: config.clientId,
    redirect_uri: redirectUri(provider),
    response_type: 'code',
    scope: config.scope,
    state,
    nonce,
    prompt: 'select_account',
  });
  return `${config.authorizeUrl}?${params.toString()}`;
}

function decodeJwtPayload(jwt: string): Record<string, any> {
  const parts = jwt.split('.');
  if (parts.length !== 3) throw new Error('id_token malformé');
  return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
}

// Tenant of personal Microsoft accounts (outlook.com, hotmail.com, live.com…).
export const MSA_CONSUMER_TENANT = '9188040d-6c67-4c5b-b112-36a304b66dad';

function checkIssuer(provider: OAuthProvider, claims: Record<string, any>): boolean {
  if (provider === 'google') {
    return claims.iss === 'https://accounts.google.com' || claims.iss === 'accounts.google.com';
  }
  // Multi-tenant Microsoft: the issuer names the user's own tenant.
  return typeof claims.tid === 'string' && claims.iss === `https://login.microsoftonline.com/${claims.tid}/v2.0`;
}

export function profileFromIdToken(
  provider: OAuthProvider,
  idToken: string,
  clientId: string,
  expectedNonce: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): OAuthProfile {
  const claims = decodeJwtPayload(idToken);
  const audOk = Array.isArray(claims.aud) ? claims.aud.includes(clientId) : claims.aud === clientId;
  if (!audOk) throw new Error('id_token: audience invalide');
  if (!checkIssuer(provider, claims)) throw new Error('id_token: émetteur invalide');
  if (typeof claims.exp !== 'number' || claims.exp < nowSeconds - 60) throw new Error('id_token expiré');
  if (claims.nonce !== expectedNonce) throw new Error('id_token: nonce invalide');
  if (!claims.sub) throw new Error('id_token sans sujet');

  let email: string | null = null;
  let emailVerified = false;
  if (provider === 'google') {
    email = claims.email || null;
    emailVerified = claims.email_verified === true;
  } else {
    // Microsoft's "email" claim is not proof of ownership (nOAuth). For work and
    // school accounts it counts as verified only with the optional claim xms_edov
    // ("email domain owner verified"), which Entra emits for Entra ID users only.
    // Personal Microsoft accounts live in the consumer tenant, where the e-mail is
    // the account's own sign-in alias, verified by Microsoft at creation.
    email = claims.email || claims.preferred_username || null;
    const edov = claims.xms_edov === true || claims.xms_edov === '1' || claims.xms_edov === 1;
    emailVerified = Boolean(claims.email) && (edov || claims.tid === MSA_CONSUMER_TENANT);
  }

  const fullName: string = claims.name || '';
  const firstName = claims.given_name || fullName.split(' ')[0] || '';
  const lastName = claims.family_name || fullName.split(' ').slice(1).join(' ') || '';

  return {
    provider,
    subject: String(claims.sub),
    email: email ? String(email).trim().toLowerCase() : null,
    emailVerified,
    firstName,
    lastName,
  };
}

export async function exchangeCode(provider: OAuthProvider, config: ProviderConfig, code: string): Promise<string> {
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: redirectUri(provider),
    client_id: config.clientId,
    client_secret: config.clientSecret,
  });
  const response = await fetch(config.tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body,
  });
  const data: any = await response.json().catch(() => ({}));
  if (!response.ok || !data.id_token) {
    throw new Error(`Échange du code refusé par ${provider} (${response.status} ${data.error || ''})`);
  }
  return data.id_token as string;
}
