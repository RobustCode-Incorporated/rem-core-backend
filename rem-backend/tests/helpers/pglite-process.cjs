// PGlite loads its WebAssembly with a dynamic import, which Jest's sandbox refuses:
// it runs in its own process and answers queries over IPC.
const { PGlite } = require('@electric-sql/pglite');

const ready = PGlite.create();
process.on('message', async ({ id, text, params }) => {
  try {
    const pg = await ready;
    if (!params) {
      const results = await pg.exec(text);
      const last = results[results.length - 1];
      process.send({ id, rows: last?.rows || [], affected: last?.affectedRows || 0 });
      return;
    }
    const r = await pg.query(text, params);
    process.send({ id, rows: r.rows, affected: r.affectedRows || 0 });
  } catch (error) {
    process.send({ id, error: error.message });
  }
});
