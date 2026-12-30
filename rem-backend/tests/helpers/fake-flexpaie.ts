import { createServer, IncomingMessage, Server } from 'http';
import { AddressInfo } from 'net';

type Mode = 'accept' | 'refuse' | 'hang' | 'cut' | 'no-order' | 'html';

/** A local stand-in for the FlexPaie gateway: no test ever contacts the real one. */
export class FakeFlexpaie {
  mode: Mode = 'accept';
  requests: any[] = [];
  checks = 0;
  /** What the gateway knows, by order number. Status: 0 paid, 1 failed, 2 pending. */
  orders = new Map<string, any>();
  private server!: Server;

  async start(port = 0): Promise<string> {
    this.server = createServer(async (req, res) => {
      const json = (body: unknown) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(body)); };
      if (req.method === 'GET') {
        this.checks += 1;
        const order = this.orders.get(decodeURIComponent(String(req.url).split('/').pop() || ''));
        json(order ? { code: '0', transaction: order } : { code: '1', message: 'Introuvable' });
        return;
      }
      const body = JSON.parse(await read(req));
      this.requests.push(body);
      if (this.mode === 'refuse') return json({ code: '1', message: 'Solde insuffisant' });
      if (this.mode === 'html') return void res.end('<html>502</html>');
      const orderNumber = `ORD${this.requests.length}`;
      this.orders.set(orderNumber, { reference: body.reference, amount: body.amount, currency: body.currency, status: '2', channel: 'mpesa' });
      if (this.mode === 'hang') return; // received, never answered
      if (this.mode === 'cut') return void res.destroy();
      if (this.mode === 'no-order') return json({ code: '0', message: 'ok' });
      json({ code: '0', message: 'ok', orderNumber, url: body.type === '2' ? `https://card.example/${orderNumber}` : undefined });
    });
    await new Promise<void>((resolve) => this.server.listen(port, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  set(order: string, change: object) { this.orders.set(order, { ...this.orders.get(order), ...change }); }
  async stop() { this.server.closeAllConnections(); await new Promise((resolve) => this.server.close(resolve)); }
}

async function read(req: IncomingMessage): Promise<string> {
  let text = '';
  for await (const chunk of req) text += chunk;
  return text;
}
