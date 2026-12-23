/**
 * Downloads the latest KBO Open Data zip from https://kbopub.economie.fgov.be/kbo-open-data
 * with the free open-data account (env KBO_USER / KBO_PASSWORD, never committed).
 *
 * The portal is a classic form login (Spring Security, j_username / j_password) followed by a
 * file list. NOTE: written against the public login form; the list/download pages could not be
 * exercised without an account — if the portal changes, download the zip by hand and pass its path.
 */
import { createWriteStream, mkdtempSync, statfsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const BASE = 'https://kbopub.economie.fgov.be/kbo-open-data';
const FILE_RE = /KboOpenData_(\d{4})_(\d{4})_(\d{2})_(\d{2})_(Full|Update)\.zip/g;

export interface KboFile { name: string; number: number; date: string; type: 'Full' | 'Update' }

export function listKboFiles(html: string): KboFile[] {
  const seen = new Map<string, KboFile>();
  for (const m of html.matchAll(FILE_RE)) {
    seen.set(m[0], { name: m[0], number: Number(m[1]), date: `${m[2]}-${m[3]}-${m[4]}`, type: m[5] as 'Full' | 'Update' });
  }
  return [...seen.values()].sort((a, b) => a.number - b.number);
}

function cookieHeader(res: Response, jar: Map<string, string>) {
  const raw = (res.headers as any).getSetCookie?.() ?? [];
  for (const c of raw) {
    const [kv] = String(c).split(';');
    const i = kv.indexOf('=');
    if (i > 0) jar.set(kv.slice(0, i).trim(), kv.slice(i + 1).trim());
  }
  return [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
}

/** Logs in and returns the session cookie + the HTML of the file list. */
export async function kboSession(user: string, password: string): Promise<{ cookie: string; files: KboFile[] }> {
  const jar = new Map<string, string>();
  let cookie = cookieHeader(await fetch(`${BASE}/login?lang=fr`, { redirect: 'manual' }), jar);
  const login = await fetch(`${BASE}/static/j_spring_security_check`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookie },
    body: new URLSearchParams({ j_username: user, j_password: password }).toString(),
  });
  cookie = cookieHeader(login, jar);
  const location = login.headers.get('location') || '';
  if (/error|login/i.test(location) && !/affiliation/i.test(location)) throw new Error('Connexion KBO Open Data refusée (identifiants ?)');
  const list = await fetch(`${BASE}/affiliation/xml/?files`, { headers: { Cookie: cookie } });
  const html = await list.text();
  const files = listKboFiles(html);
  if (!files.length) throw new Error('Aucun fichier KboOpenData_*.zip trouvé sur la page des fichiers (portail modifié ?)');
  return { cookie, files };
}

/** Downloads one file into a new temporary folder; checks free disk space first. */
export async function downloadKboFile(cookie: string, file: KboFile, minFreeBytes = 2 * 1024 ** 3): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'kbo-'));
  const fs = statfsSync(dir);
  const free = Number(fs.bavail) * Number(fs.bsize);
  if (free < minFreeBytes) throw new Error(`Espace disque insuffisant : ${(free / 1024 ** 3).toFixed(1)} Go libres`);
  const res = await fetch(`${BASE}/affiliation/xml/files/${file.name}`, { headers: { Cookie: cookie } });
  if (!res.ok || !res.body) throw new Error(`Téléchargement ${file.name} : HTTP ${res.status}`);
  const path = join(dir, file.name);
  await pipeline(Readable.fromWeb(res.body as any), createWriteStream(path));
  return path;
}
