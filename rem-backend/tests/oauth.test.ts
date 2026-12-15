import request from 'supertest';
import express from 'express';
import jwt from 'jsonwebtoken';
import { createHash } from 'crypto';
import { authRouter } from '../src/routes/auth.routes';
import { db } from '../src/config/db';
import { profileFromIdToken } from '../src/services/oauth.service';

jest.mock('../src/config/db', () => ({
  db: { query: jest.fn(), connect: jest.fn(), end: jest.fn() },
}));
const mockedQuery = jest.mocked(db.query);
const mockedConnect = jest.mocked(db.connect);

const app = express();
app.use(express.json());
app.use('/api/auth', authRouter);

const SECRET = process.env.JWT_SECRET as string;
const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
const idToken = (claims: object) => `${b64({ alg: 'RS256' })}.${b64(claims)}.sig`;
const now = () => Math.floor(Date.now() / 1000);

function googleClaims(extra: object = {}) {
  return {
    iss: 'https://accounts.google.com',
    aud: 'google-client',
    exp: now() + 300,
    sub: 'g-123',
    email: 'Awa@Boutique.cd',
    email_verified: true,
    given_name: 'Awa',
    family_name: 'Diop',
    nonce: 'n-1',
    ...extra,
  };
}

beforeAll(() => {
  process.env.GOOGLE_CLIENT_ID = 'google-client';
  process.env.GOOGLE_CLIENT_SECRET = 'google-secret';
  process.env.FRONTEND_URL = 'https://erp.example';
  process.env.API_PUBLIC_URL = 'https://api.example';
});

beforeEach(() => {
  jest.clearAllMocks();
  mockedQuery.mockReset();
});

describe('profileFromIdToken', () => {
  it('lit un profil Google vérifié et met l’e-mail en minuscules', () => {
    const p = profileFromIdToken('google', idToken(googleClaims()), 'google-client', 'n-1');
    expect(p).toMatchObject({ subject: 'g-123', email: 'awa@boutique.cd', emailVerified: true, firstName: 'Awa' });
  });

  it('refuse une autre audience, un autre nonce ou un jeton expiré', () => {
    expect(() => profileFromIdToken('google', idToken(googleClaims({ aud: 'x' })), 'google-client', 'n-1')).toThrow(/audience/);
    expect(() => profileFromIdToken('google', idToken(googleClaims()), 'google-client', 'autre')).toThrow(/nonce/);
    expect(() => profileFromIdToken('google', idToken(googleClaims({ exp: now() - 3600 })), 'google-client', 'n-1')).toThrow(/expiré/);
    expect(() => profileFromIdToken('google', idToken(googleClaims({ iss: 'https://evil' })), 'google-client', 'n-1')).toThrow(/émetteur/);
  });

  it('Microsoft : e-mail vérifié avec xms_edov, ou compte personnel (tenant consumers)', () => {
    const base = {
      iss: 'https://login.microsoftonline.com/tid-1/v2.0',
      tid: 'tid-1',
      aud: 'ms-client',
      exp: now() + 300,
      sub: 'ms-1',
      email: 'jl@robust.cd',
      name: 'Jean Luc',
      nonce: 'n-1',
    };
    expect(profileFromIdToken('microsoft', idToken(base), 'ms-client', 'n-1').emailVerified).toBe(false);
    expect(profileFromIdToken('microsoft', idToken({ ...base, xms_edov: true }), 'ms-client', 'n-1').emailVerified).toBe(true);
    const msa = '9188040d-6c67-4c5b-b112-36a304b66dad';
    const personal = { ...base, iss: `https://login.microsoftonline.com/${msa}/v2.0`, tid: msa, email: 'jl@outlook.com' };
    expect(profileFromIdToken('microsoft', idToken(personal), 'ms-client', 'n-1').emailVerified).toBe(true);
    const { email: _omit, ...noEmail } = personal;
    expect(profileFromIdToken('microsoft', idToken({ ...noEmail, preferred_username: 'jl@outlook.com' }), 'ms-client', 'n-1').emailVerified).toBe(false);
    expect(() =>
      profileFromIdToken('microsoft', idToken({ ...base, iss: 'https://login.microsoftonline.com/other/v2.0' }), 'ms-client', 'n-1'),
    ).toThrow(/émetteur/);
  });
});

describe('GET /oauth/:provider/start', () => {
  it('redirige vers Google avec state, nonce et un cookie HttpOnly', async () => {
    const res = await request(app).get('/api/auth/oauth/google/start');
    expect(res.status).toBe(302);
    const url = new URL(res.headers.location);
    expect(url.host).toBe('accounts.google.com');
    expect(url.searchParams.get('redirect_uri')).toBe('https://api.example/api/auth/oauth/google/callback');
    const cookie = String(res.headers['set-cookie']);
    expect(cookie).toMatch(/rem_oauth_nonce=.+HttpOnly; SameSite=Lax/);
    const state = jwt.verify(url.searchParams.get('state')!, SECRET, { audience: 'rem-oauth-state' }) as any;
    expect(state.n).toBe(url.searchParams.get('nonce'));
  });

  it('renvoie vers la page de connexion si Microsoft n’est pas configuré', async () => {
    delete process.env.MICROSOFT_CLIENT_ID;
    const res = await request(app).get('/api/auth/oauth/microsoft/start');
    expect(res.headers.location).toBe('https://erp.example/login?oauth_error=provider_not_configured');
  });
});

describe('GET /oauth/google/callback', () => {
  const state = (nonce: string) => jwt.sign({ p: 'google', n: nonce }, SECRET, { audience: 'rem-oauth-state', expiresIn: 600 });
  let fetchSpy: jest.SpyInstance;

  beforeEach(() => {
    fetchSpy = jest.spyOn(global, 'fetch' as any).mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ id_token: idToken(googleClaims()) }),
    } as any);
  });
  afterEach(() => fetchSpy.mockRestore());

  it('refuse un state qui ne correspond pas au cookie (CSRF)', async () => {
    const res = await request(app)
      .get(`/api/auth/oauth/google/callback?code=c&state=${state('n-1')}`)
      .set('Cookie', 'rem_oauth_nonce=autre');
    expect(res.headers.location).toBe('https://erp.example/login?oauth_error=invalid_state');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('compte déjà relié : renvoie un code à usage unique, jamais le jeton de session', async () => {
    mockedQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM user_identities i JOIN users')) return { rowCount: 1, rows: [{ id: 'u1', is_active: true }] } as any;
      return { rowCount: 1, rows: [] } as any;
    });
    const res = await request(app)
      .get(`/api/auth/oauth/google/callback?code=c&state=${state('n-1')}`)
      .set('Cookie', 'rem_oauth_nonce=n-1');
    expect(res.headers.location).toMatch(/^https:\/\/erp\.example\/auth\/callback#code=[\w-]{40,}$/);
    const insert = mockedQuery.mock.calls.find(([sql]) => String(sql).includes('INSERT INTO auth_login_codes'));
    const code = res.headers.location.split('#code=')[1];
    expect(insert?.[1]?.[0]).toBe(createHash('sha256').update(code).digest('hex'));
  });

  it('relie un compte existant seulement si l’e-mail est vérifié', async () => {
    fetchSpy.mockResolvedValue({ ok: true, status: 200, json: async () => ({ id_token: idToken(googleClaims({ email_verified: false })) }) } as any);
    mockedQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM user_identities i JOIN users')) return { rowCount: 0, rows: [] } as any;
      if (sql.includes('FROM users WHERE lower(email)')) return { rowCount: 1, rows: [{ id: 'u1' }] } as any;
      return { rowCount: 0, rows: [] } as any;
    });
    const res = await request(app)
      .get(`/api/auth/oauth/google/callback?code=c&state=${state('n-1')}`)
      .set('Cookie', 'rem_oauth_nonce=n-1');
    expect(res.headers.location).toBe('https://erp.example/login?oauth_error=email_not_verified');
    expect(mockedQuery.mock.calls.some(([sql]) => String(sql).includes('INSERT INTO user_identities'))).toBe(false);
  });

  it('nouvelle personne : renvoie un ticket d’inscription', async () => {
    mockedQuery.mockResolvedValue({ rowCount: 0, rows: [] } as any);
    const res = await request(app)
      .get(`/api/auth/oauth/google/callback?code=c&state=${state('n-1')}`)
      .set('Cookie', 'rem_oauth_nonce=n-1');
    const ticket = res.headers.location.split('#signup=')[1];
    const t = jwt.verify(ticket, SECRET, { audience: 'rem-oauth-signup' }) as any;
    expect(t).toMatchObject({ provider: 'google', sub: 'g-123', email: 'awa@boutique.cd' });
  });
});

describe('POST /oauth/exchange et /oauth/complete-signup', () => {
  it('un code valide donne la même session que /login', async () => {
    mockedQuery.mockImplementation(async (sql: string) => {
      if (sql.startsWith('DELETE FROM auth_login_codes')) return { rowCount: 1, rows: [{ user_id: 'u1', valid: true }] } as any;
      if (sql.startsWith('SELECT * FROM users WHERE id')) return { rowCount: 1, rows: [{ id: 'u1', company_id: 'c1', role: 'ADMIN', email: 'a@b.cd', first_name: 'Awa' }] } as any;
      if (sql.startsWith('SELECT plan_type, is_premium')) return { rows: [{ plan_type: 'pro', is_premium: true, currency: 'USD' }] } as any;
      return { rowCount: 0, rows: [] } as any;
    });
    const res = await request(app).post('/api/auth/oauth/exchange').send({ code: 'abc' });
    expect(res.status).toBe(200);
    expect(res.body.user).toMatchObject({ id: 'u1', companyId: 'c1', role: 'ADMIN' });
    expect(res.body.company).toMatchObject({ plan_type: 'pro', is_premium: true });
    expect((jwt.verify(res.body.token, SECRET) as any).companyId).toBe('c1');
  });

  it('un code expiré ou déjà utilisé est refusé', async () => {
    mockedQuery.mockResolvedValue({ rowCount: 0, rows: [] } as any);
    const res = await request(app).post('/api/auth/oauth/exchange').send({ code: 'abc' });
    expect(res.status).toBe(401);
  });

  it('crée entreprise + admin sans mot de passe + identité, dans une transaction', async () => {
    const ticket = jwt.sign({ provider: 'google', sub: 'g-9', email: 'new@co.cd', firstName: 'N', lastName: 'K' }, SECRET, {
      audience: 'rem-oauth-signup',
      expiresIn: '30m',
    });
    const clientQuery = jest.fn(async (sql: string) => {
      if (sql.startsWith('SELECT 1 FROM users')) return { rowCount: 0, rows: [] };
      if (sql.startsWith('INSERT INTO companies')) return { rows: [{ id: 'c9' }] };
      if (sql.startsWith('INSERT INTO users'))
        return { rows: [{ id: 'u9', company_id: 'c9', role: 'ADMIN', email: 'new@co.cd', first_name: 'N' }] };
      return { rowCount: 0, rows: [] };
    });
    mockedConnect.mockResolvedValue({ query: clientQuery, release: jest.fn() } as any);
    mockedQuery.mockResolvedValue({ rowCount: 0, rows: [{ plan_type: 'entrée', is_premium: false, currency: 'CDF' }] } as any);

    const res = await request(app).post('/api/auth/oauth/complete-signup').send({
      ticket,
      companyName: 'Boutique Kin',
      country: 'République Démocratique du Congo',
      currency: 'CDF',
      acceptedConfidentialityAgreement: true,
    });
    expect(res.status).toBe(201);
    const sqls = clientQuery.mock.calls.map(([sql]) => sql as string);
    expect(sqls[0]).toBe('BEGIN');
    expect(sqls.some((s) => s.includes('VALUES ($1, $2, $3, $4, NULL, \'ADMIN\')'))).toBe(true);
    expect(sqls.some((s) => s.startsWith('INSERT INTO user_identities'))).toBe(true);
    expect(sqls).toContain('COMMIT');
  });

  it('refuse l’inscription sans l’engagement de confidentialité', async () => {
    const ticket = jwt.sign({ provider: 'google', sub: 'g', email: 'x@y.cd' }, SECRET, { audience: 'rem-oauth-signup' });
    const res = await request(app).post('/api/auth/oauth/complete-signup').send({ ticket, companyName: 'X', country: 'RDC' });
    expect(res.status).toBe(400);
  });
});

describe('POST /login pour un compte Google sans mot de passe', () => {
  it('répond 401 au lieu de planter', async () => {
    mockedQuery.mockResolvedValue({ rowCount: 1, rows: [{ id: 'u', password_hash: null }] } as any);
    const res = await request(app).post('/api/auth/login').send({ email: 'a@b.cd', password: 'x' });
    expect(res.status).toBe(401);
  });
});
