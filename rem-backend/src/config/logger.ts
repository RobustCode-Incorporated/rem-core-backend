import pino from 'pino';

// One place to build the logger.
// - Render / local: pretty output through the 'pino-pretty' transport (as before).
// - Vercel: plain JSON on stdout. A pino transport runs in a worker thread and loads
//   'pino-pretty' by name at runtime, which the function bundle does not include
//   (and a worker thread can outlive a frozen function). Vercel's log viewer reads JSON.
export function createLogger() {
  if (process.env.VERCEL) return pino();
  return pino({ transport: { target: 'pino-pretty' } });
}
