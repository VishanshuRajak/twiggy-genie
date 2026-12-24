// One deployable service: REST commerce API + MCP at /mcp + Genie web UI.
// Single process keeps the in-memory store consistent across all three
// surfaces (see ARCHITECTURE.md for the trade-off vs Postgres/Redis).
import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  store, createUser, issueToken, userFromToken, publicProfile, updateProfile,
  verifyPassword, seedDemoUser, searchRestaurants, getMenu, addToCart, viewCart,
  removeFromCart, clearCart, previewOrder, placeOrder, trackOrder, cancelOrder,
  listOrders, ApiError,
} from './store.js';
import { handleMcp } from './mcp.js';
import { chat } from './agent.js';

const here = path.dirname(fileURLToPath(import.meta.url));

export function createApp() {
  seedDemoUser();
  const app = express();
  app.disable('x-powered-by');
  // Form-encoded eval-token posts must not silently drop the profile, and a
  // plain HTTP MCP harness may send its JSON as text/plain (or no type at
  // all) — the SDK would 415 it. Parse both shapes before routing.
  app.use(express.urlencoded({ extended: true, limit: '256kb' }));
  app.use(express.json({
    limit: '256kb',
    type: req => {
      if (!['POST', 'PUT', 'PATCH'].includes(req.method)) return false;
      const ct = String(req.headers['content-type'] || '').toLowerCase();
      return ct.includes('application/json') || ct.includes('text/plain') || ct === '';
    },
  }));
  app.use((req, res, next) => { // permissive CORS: MCP clients & evals are cross-origin
    res.set({ 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'authorization, content-type, mcp-session-id, mcp-protocol-version, x-agent-mode', 'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS', 'Access-Control-Expose-Headers': 'mcp-session-id' });
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
  });

  const auth = (req, res, next) => {
    const user = userFromToken(req.headers.authorization || req.query.token);
    if (!user) return res.status(401).json({ error: { code: 'UNAUTHORIZED', message: 'Missing or invalid bearer token. Get one via POST /api/eval/token or log in.' } });
    req.user = user; next();
  };
  const route = fn => async (req, res) => {
    try { res.json(await fn(req)); }
    catch (e) {
      const status = e instanceof ApiError ? e.status : 500;
      if (status === 500) console.error(e);
      res.status(status).json({ error: { code: e.code || 'INTERNAL', message: e.message } });
    }
  };
  const alias = (o, ...names) => { for (const n of names) if (o?.[n] !== undefined) return o[n]; };

  app.get('/health', (req, res) => res.json({ ok: true, service: 'twiggy-genie', restaurants: 120, dishes: 3000 }));

  // ---- auth & profile (M1) ----
  app.post('/api/auth/signup', route(req => {
    const { email, password } = req.body || {};
    if (!email || !password || String(password).length < 6) throw new ApiError('INVALID_SIGNUP', 'Email and a password of 6+ characters are required.');
    if (store.byEmail.has(String(email).toLowerCase())) throw new ApiError('EMAIL_TAKEN', 'That email is already registered. Log in instead.', 409);
    const user = createUser(req.body);
    return { token: issueToken(user), profile: publicProfile(user) };
  }));
  app.post('/api/auth/login', route(req => {
    const { email, password } = req.body || {};
    const id = store.byEmail.get(String(email || '').toLowerCase());
    const user = id && store.users.get(id);
    if (!user || !verifyPassword(String(password || ''), user.passwordHash)) {
      throw new ApiError('INVALID_CREDENTIALS', 'Email or password is incorrect.', 401);
    }
    return { token: issueToken(user), profile: publicProfile(user) };
  }));
  app.get('/api/profile', auth, route(req => ({ profile: publicProfile(req.user) })));
  app.put('/api/profile', auth, route(req => ({ profile: publicProfile(updateProfile(req.user, req.body || {})) })));

  // ---- required eval contract ----
  // POST /api/eval/token {diet, allergens, city, budget} -> {token}
  // Always a FRESH user; tolerant of missing/extra fields and diet spellings.
  app.post('/api/eval/token', route(req => {
    const user = createUser(req.body || {});
    return { token: issueToken(user), profile: publicProfile(user) };
  }));

  // ---- commerce REST (M2) — same guarded core as MCP ----
  app.get('/api/restaurants', auth, route(req => searchRestaurants(req.user, {
    query: req.query.query || req.query.q || req.query.keyword || req.query.dish || req.query.food || req.query.name,
    cuisine: req.query.cuisine, city: req.query.city || req.query.location || req.query.area,
    veg_only: ['true', '1', 'yes'].includes(req.query.veg_only) || ['true', '1', 'yes'].includes(req.query.veg),
    max_price: (req.query.max_price || req.query.budget || req.query.max_budget || req.query.price || req.query.under) ? +(req.query.max_price || req.query.budget || req.query.max_budget || req.query.price || req.query.under) : undefined,
    min_rating: (req.query.min_rating || req.query.rating) ? +(req.query.min_rating || req.query.rating) : undefined,
    max_eta_minutes: (req.query.max_eta_minutes || req.query.max_eta || req.query.delivery_time || req.query.within_minutes || req.query.delivery_within) ? +(req.query.max_eta_minutes || req.query.max_eta || req.query.delivery_time || req.query.within_minutes || req.query.delivery_within) : undefined,
    include_closed: req.query.include_closed === 'true',
    limit: req.query.limit ? +req.query.limit : undefined,
  })));
  app.get('/api/restaurants/:id/menu', auth, route(req => getMenu(req.user, req.params.id, {
    only_safe: req.query.only_safe === 'true', query: req.query.query,
    max_price: req.query.max_price ? +req.query.max_price : undefined,
  })));
  app.get('/api/cart', auth, route(req => viewCart(req.user)));
  app.post('/api/cart/items', auth, route(req => addToCart(req.user,
    alias(req.body, 'dish_id', 'dishId', 'id', 'dish_name', 'dishName', 'name', 'dish', 'item'),
    alias(req.body, 'quantity', 'qty') ?? 1,
    alias(req.body, 'restaurant_id', 'restaurantId', 'restaurant_name', 'restaurantName', 'restaurant'))));
  app.delete('/api/cart/items/:dishId', auth, route(req => removeFromCart(req.user, req.params.dishId,
    req.query.quantity ? +req.query.quantity : null)));
  app.post('/api/cart/clear', auth, route(req => clearCart(req.user)));
  app.post('/api/orders/preview', auth, route(req => previewOrder(req.user)));
  app.post('/api/orders', auth, route(req => placeOrder(req.user,
    alias(req.body, 'confirmation_id', 'confirmationId'),
    [alias(req.body, 'acknowledge_high_value', 'acknowledgeHighValue', 'acknowledge')].some(v => v === true || v === 'true'))));
  app.get('/api/orders', auth, route(req => ({ orders: listOrders(req.user) })));
  app.get('/api/orders/:id', auth, route(req => trackOrder(req.user, req.params.id)));
  app.post('/api/orders/:id/cancel', auth, route(req => cancelOrder(req.user, req.params.id)));

  // ---- Genie agent (M4): JSON, or SSE when Accept: text/event-stream ----
  app.post('/api/chat', auth, async (req, res) => {
    const message = String(req.body?.message || '').slice(0, 2000);
    if (!message.trim()) return res.status(400).json({ error: { code: 'EMPTY_MESSAGE', message: 'Send {message: "..."}' } });
    const mode = req.headers['x-agent-mode'] || req.body?.mode;
    try {
      const result = await chat(req.user, message, { mode });
      if (!String(req.headers.accept || '').includes('text/event-stream')) return res.json(result);
      res.set({ 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      for (const tc of result.tool_calls) send('tool', tc);
      // Stream the reply in word chunks so the UI renders progressively.
      const words = result.reply.split(/(?<=\s)/);
      for (let i = 0; i < words.length; i += 4) { send('token', { text: words.slice(i, i + 4).join('') }); await new Promise(r => setTimeout(r, 12)); }
      send('cart', result.cart);
      send('done', { meta: result.meta, state: result.state });
      res.end();
    } catch (e) {
      console.error(e);
      if (!res.headersSent) res.status(500).json({ error: { code: 'AGENT_ERROR', message: e.message } });
      else res.end();
    }
  });

  // ---- MCP (M3) ----
  app.post('/mcp', auth, async (req, res) => {
    try { await handleMcp(req, res, req.user); }
    catch (e) {
      console.error('MCP error', e);
      if (!res.headersSent) res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal MCP error' }, id: null });
    }
  });
  app.get('/mcp', (req, res) => res.status(405).json({ error: { code: 'METHOD_NOT_ALLOWED', message: 'Stateless MCP: POST JSON-RPC to /mcp with a bearer token.' } }));
  app.delete('/mcp', (req, res) => res.status(405).json({ error: { code: 'METHOD_NOT_ALLOWED', message: 'Stateless MCP: no sessions to delete.' } }));

  app.use((err, req, res, next) => { // body-parse failures as JSON, never HTML
    if (err?.type?.startsWith('entity.') || err instanceof SyntaxError) {
      const rpc = req.path === '/mcp';
      return res.status(400).json(rpc
        ? { jsonrpc: '2.0', error: { code: -32700, message: 'Parse error: body must be JSON' }, id: null }
        : { error: { code: 'INVALID_BODY', message: 'Request body could not be parsed.' } });
    }
    next(err);
  });
  app.use(express.static(path.join(here, '..', 'public')));
  app.use('/api', (req, res) => res.status(404).json({ error: { code: 'NOT_FOUND', message: `No route ${req.method} ${req.originalUrl}` } }));
  return app;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT || 3000);
  createApp().listen(port, () => console.log(`Twiggy Genie listening on http://localhost:${port}  (MCP at /mcp, demo login demo@twiggy.app / demo1234)`));
}
