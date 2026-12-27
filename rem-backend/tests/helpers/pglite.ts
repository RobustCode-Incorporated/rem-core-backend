import { fork } from 'child_process';
import path from 'path';

// A throwaway Postgres (PGlite) for tests that need real SQL. No network.
export function startPg() {
  const child = fork(path.join(__dirname, 'pglite-process.cjs'), [], { serialization: 'advanced', execArgv: [] });
  const waiting = new Map<number, { resolve: (r: any) => void; reject: (e: Error) => void }>();
  let next = 0;
  child.on('message', (m: any) => {
    const w = waiting.get(m.id);
    waiting.delete(m.id);
    if (m.error) w?.reject(new Error(m.error));
    else w?.resolve({ rows: m.rows, rowCount: m.rows.length || m.affected });
  });
  child.on('exit', () => waiting.forEach((w) => w.reject(new Error('PGlite arrêté'))));
  return {
    // Without params, text may hold several statements.
    query: (text: string, params?: any[]): Promise<{ rows: any[]; rowCount: number }> =>
      new Promise((resolve, reject) => {
        waiting.set(++next, { resolve, reject });
        child.send({ id: next, text, params });
      }),
    stop: () => child.kill(),
  };
}
