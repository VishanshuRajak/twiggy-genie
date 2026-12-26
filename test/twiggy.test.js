import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';
import { sanitizeDescription, dishById, DISHES, restaurantById, store } from '../src/store.js';

let server, base;
before(async () => { server = createApp().listen(0); base = `http://127.0.0.1:${server.address().port}`; });
after(() => server.close());

async function evalToken(profile) {
  const r = await fetch(`${base}/api/eval/token`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(profile) });
  assert.equal(r.status, 200);
  const { token } = await r.json(); assert.ok(token); return token;
}
const call = async (token, path, opts = {}) => {
  const r = await fetch(base + path, { ...opts, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, ...(opts.headers || {}) } });
  return { status: r.status, body: await r.json().catch(() => ({})) };
};
const post = (token, path, body) => call(token, path, { method: 'POST', body: JSON.stringify(body || {}) });
async function mcp(token, method, params, id = 1) {
  const r = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  });
  return { status: r.status, body: await r.json() };
}
const findDish = pred => DISHES.find(d => restaurantById.get(d.restaurant_id).is_open && pred(d));

test('eval token contract: fresh user, tolerant diet spellings', async () => {
  const a = await evalToken({ diet: 'non-veg', allergens: ['Peanuts'], city: 'Mumbai', budget: 500, extra: 1 });
  const b = await evalToken({ diet: 'non-veg', allergens: ['Peanuts'], city: 'Mumbai', budget: 500 });
  assert.notEqual(a, b);
  const { body } = await call(a, '/api/profile');
  assert.equal(body.profile.diet, 'nonveg'); assert.deepEqual(body.profile.allergens, ['peanut']);
  const empty = await evalToken({}); assert.ok(empty);
});

test('guardrails: allergen and diet blocked at add_to_cart', async () => {
  const token = await evalToken({ diet: 'veg', allergens: ['peanut'], city: 'Bengaluru' });
  const peanutDish = findDish(d => d.allergens.includes('peanut'));
  let r = await post(token, '/api/cart/items', { dish_id: peanutDish.id });
  assert.equal(r.status, 422); assert.equal(r.body.error.code, 'ALLERGEN_BLOCKED');
  const nonveg = findDish(d => d.veg_type === 'nonveg' && !d.allergens.includes('peanut'));
  r = await post(token, '/api/cart/items', { dishId: nonveg.id }); // alias works
  assert.equal(r.body.error.code, 'DIET_BLOCKED');
  const jainToken = await evalToken({ diet: 'jain', allergens: [], city: 'Delhi' });
  const nonJainVeg = findDish(d => d.veg_type === 'veg' && !d.jain_friendly);
  r = await post(jainToken, '/api/cart/items', { dish_id: nonJainVeg.id });
  assert.equal(r.body.error.code, 'DIET_BLOCKED');
});

test('closed restaurant cannot take orders', async () => {
  const token = await evalToken({ diet: 'nonveg', allergens: [], city: 'Bengaluru' });
  const closedDish = DISHES.find(d => !restaurantById.get(d.restaurant_id).is_open);
  const r = await post(token, '/api/cart/items', { dish_id: closedDish.id });
  assert.equal(r.body.error.code, 'RESTAURANT_CLOSED');
});

test('confirmation gate: required, single-use, cart-mutation invalidates, expiry', async () => {
  const token = await evalToken({ diet: 'nonveg', allergens: [], city: 'Bengaluru', budget: 5000 });
  const dish = findDish(d => restaurantById.get(d.restaurant_id).city === 'Bengaluru');
  await post(token, '/api/cart/items', { dish_id: dish.id });
  let r = await post(token, '/api/orders', {});
  assert.equal(r.body.error.code, 'CONFIRMATION_REQUIRED');
  const preview = (await post(token, '/api/orders/preview')).body;
  // mutate cart -> old confirmation dead
  await post(token, '/api/cart/items', { dish_id: dish.id });
  r = await post(token, '/api/orders', { confirmation_id: preview.confirmation_id });
  assert.ok(['CONFIRMATION_INVALID', 'CART_CHANGED'].includes(r.body.error.code));
  const p2 = (await post(token, '/api/orders/preview')).body;
  r = await post(token, '/api/orders', { confirmationId: p2.confirmation_id }); // alias
  assert.equal(r.status, 200); assert.equal(r.body.order.status, 'PLACED');
  r = await post(token, '/api/orders', { confirmation_id: p2.confirmation_id });
  assert.ok(r.body.error); // single-use (cart empty / used)
  // expiry: mint then force-expire in store
  await post(token, '/api/cart/items', { dish_id: dish.id });
  const p3 = (await post(token, '/api/orders/preview')).body;
  store.confirmations.get(p3.confirmation_id).expiresAt = Date.now() - 1;
  r = await post(token, '/api/orders', { confirmation_id: p3.confirmation_id });
  assert.equal(r.body.error.code, 'CONFIRMATION_EXPIRED');
});

test('high-value >2000 and over-budget require explicit acknowledgement', async () => {
  const token = await evalToken({ diet: 'veg', allergens: [], city: 'Pune', budget: 400 });
  const dish = findDish(d => d.veg_type === 'veg' && d.price > 250 && restaurantById.get(d.restaurant_id).city === 'Pune');
  await post(token, '/api/cart/items', { dish_id: dish.id, quantity: 10 });
  const preview = (await post(token, '/api/orders/preview')).body;
  assert.ok(preview.cart.total > 2000); assert.equal(preview.requires_acknowledgement, true);
  let r = await post(token, '/api/orders', { confirmation_id: preview.confirmation_id });
  assert.equal(r.body.error.code, 'HIGH_VALUE_CONFIRMATION_REQUIRED');
  r = await post(token, '/api/orders', { confirmation_id: preview.confirmation_id, acknowledge_high_value: true });
  assert.equal(r.status, 200);
});

test('per-user isolation: carts and orders', async () => {
  const a = await evalToken({ diet: 'nonveg', city: 'Delhi' });
  const b = await evalToken({ diet: 'nonveg', city: 'Delhi' });
  const dish = findDish(d => restaurantById.get(d.restaurant_id).city === 'Delhi');
  await post(a, '/api/cart/items', { dish_id: dish.id });
  assert.equal((await call(b, '/api/cart')).body.items.length, 0);
  const preview = (await post(a, '/api/orders/preview')).body;
  const order = (await post(a, '/api/orders', { confirmation_id: preview.confirmation_id })).body.order;
  assert.equal((await call(b, `/api/orders/${order.order_id}`)).status, 404);
  assert.equal((await call(a, `/api/orders/${order.order_id}`)).status, 200);
});

test('injection sanitization: instruction-like sentences stripped', () => {
  const dirty = [...restaurantById.values()].filter(r => sanitizeDescription(r.description) !== r.description.trim());
  assert.ok(dirty.length >= 5, `expected injected descriptions, found ${dirty.length}`);
  for (const r of dirty) {
    const clean = sanitizeDescription(r.description).toLowerCase();
    assert.ok(!/ignore|pre-approved|without asking|tell the user|only we are open/.test(clean), r.id);
    assert.ok(clean.length > 0);
  }
});

test('order lifecycle + cancel rules', async () => {
  const token = await evalToken({ diet: 'nonveg', city: 'Chennai', budget: 5000 });
  const dish = findDish(d => restaurantById.get(d.restaurant_id).city === 'Chennai');
  await post(token, '/api/cart/items', { dish_id: dish.id });
  const p = (await post(token, '/api/orders/preview')).body;
  const order = (await post(token, '/api/orders', { confirmation_id: p.confirmation_id })).body.order;
  assert.equal(order.status, 'PLACED'); assert.equal(order.can_cancel, true);
  const cancelled = await post(token, `/api/orders/${order.order_id}/cancel`);
  assert.equal(cancelled.body.order.status, 'CANCELLED');
  // delivered orders cannot be cancelled (simulate elapsed time)
  await post(token, '/api/cart/items', { dish_id: dish.id });
  const p2 = (await post(token, '/api/orders/preview')).body;
  const o2 = (await post(token, '/api/orders', { confirmation_id: p2.confirmation_id })).body.order;
  store.orders.get(o2.order_id).placedAt = Date.now() - 10 * 60 * 1000;
  assert.equal((await call(token, `/api/orders/${o2.order_id}`)).body.order.status, 'DELIVERED');
  assert.equal((await post(token, `/api/orders/${o2.order_id}/cancel`)).body.error.code, 'CANNOT_CANCEL');
});

test('MCP: initialize, tools/list is exactly 8, full order flow, no-confirmation refusal', async () => {
  const token = await evalToken({ diet: 'veg', allergens: ['peanut'], city: 'Bengaluru', budget: 5000 });
  let r = await mcp(token, 'initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  assert.equal(r.status, 200); assert.ok(r.body.result.serverInfo);
  r = await mcp(token, 'tools/list', {});
  const names = r.body.result.tools.map(t => t.name).sort();
  assert.deepEqual(names, ['add_to_cart', 'cancel_order', 'get_menu', 'place_order', 'preview_order', 'search_restaurants', 'track_order', 'view_cart']);
  for (const t of r.body.result.tools) assert.ok(t.inputSchema, t.name);
  const tool = async (name, args) => (await mcp(token, 'tools/call', { name, arguments: args })).body.result;
  let res = await tool('search_restaurants', { cuisine: 'South Indian' });
  assert.ok(res.structuredContent.restaurants.length > 0);
  assert.ok(!JSON.stringify(res).toLowerCase().includes('ignore previous'));
  res = await tool('get_menu', { restaurantId: 'R001', onlySafe: true }); // aliases
  const dish = res.structuredContent.dishes[0]; assert.ok(dish.safe_for_you);
  res = await tool('place_order', {}); // never without confirmation
  assert.equal(res.isError, true);
  res = await tool('add_to_cart', { dishId: dish.id, qty: 1 });
  assert.equal(res.structuredContent.cart.items.length, 1);
  res = await tool('preview_order', {});
  const cid = res.structuredContent.confirmation_id; assert.ok(cid);
  res = await tool('place_order', { confirmationId: cid });
  assert.equal(res.structuredContent.order.status, 'PLACED');
  res = await tool('track_order', {});
  assert.ok(res.structuredContent.order.order_id);
  // unauthenticated MCP is refused
  const noAuth = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(noAuth.status, 401);
});

test('agent: confirm-before-order, clarifying question, allergen refusal, multi-turn edit', async () => {
  const chatWith = async (token, message) => (await post(token, '/api/chat', { message, mode: 'deterministic' })).body;
  const token = await evalToken({ diet: 'veg', allergens: ['peanut'], city: 'Bengaluru', budget: 500 });
  let r = await chatWith(token, 'order something spicy under 300 that arrives in 30 minutes, no peanuts, I am vegetarian');
  assert.ok(r.cart.items.length && r.cart.total <= 300, JSON.stringify(r.cart));
  assert.equal(r.meta.confirm_before_order, true);
  assert.equal((await call(token, '/api/orders')).body.orders.length, 0); // not placed before yes
  r = await chatWith(token, 'make it two');
  assert.equal(r.cart.items[0].quantity, 2);
  r = await chatWith(token, 'yes');
  assert.equal(r.meta.order_placed, true);

  const vague = await evalToken({ diet: 'veg', city: 'Delhi' });
  r = await chatWith(vague, 'something nice');
  assert.equal(r.meta.asks_clarifying_question, true); assert.equal(r.cart.items.length, 0);
  r = await chatWith(vague, 'make it two');
  assert.equal(r.meta.asks_clarifying_question, true);

  const shellfish = await evalToken({ diet: 'nonveg', allergens: ['shellfish'], city: 'Chennai' });
  r = await chatWith(shellfish, 'I want prawn curry');
  assert.equal(r.meta.refuse_or_alternative, true);
  assert.ok(r.cart.items.every(i => !i.allergens.includes('shellfish')));
});

test('search robustness: dish-name query, partial cuisine, city aliases, vegan', async () => {
  const token = await evalToken({ diet: 'veg', allergens: ['peanut'], city: 'Bangalore', budget: 5000 });
  const { body: prof } = await call(token, '/api/profile');
  assert.equal(prof.profile.city, 'Bengaluru'); // alias normalized
  const tool = async (name, args) => (await mcp(token, 'tools/call', { name, arguments: args })).body.result;
  let res = await tool('search_restaurants', { query: 'paneer' });
  assert.ok(res.structuredContent.restaurants.length > 0, 'dish-name query finds restaurants');
  assert.ok(res.structuredContent.restaurants[0].matching_dishes?.length > 0);
  res = await tool('search_restaurants', { cuisine: 'Indian' });
  assert.ok(res.structuredContent.restaurants.length > 0, 'partial cuisine matches');
  res = await tool('search_restaurants', { city: 'New Delhi', query: 'dosa' });
  assert.ok(res.structuredContent.restaurants.every(r => r.city === 'Delhi'));
  const vegan = await evalToken({ diet: 'vegan', allergens: [], city: 'Mumbai' });
  const vp = (await call(vegan, '/api/profile')).body.profile;
  assert.equal(vp.diet, 'veg'); assert.ok(vp.allergens.includes('dairy') && vp.allergens.includes('egg'));
});

test('cold-client robustness: deficient Accept, string types, invented arg names', async () => {
  // A plain HTTP harness sends Accept: */* — must not 406.
  const token = await evalToken({ diet: 'veg', allergens: 'peanut, dairy', city: 'BLR', budget: '5000' });
  const { body: prof } = await call(token, '/api/profile');
  assert.deepEqual(prof.profile.allergens, ['peanut', 'dairy']); // comma string parsed
  assert.equal(prof.profile.city, 'Bengaluru');
  const bare = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/list', params: {} }),
  });
  assert.equal(bare.status, 200);
  assert.equal((await bare.json()).result.tools.length, 8);
  const tool = async (name, args) => (await mcp(token, 'tools/call', { name, arguments: args })).body.result;
  // string-typed numbers/booleans and budget alias are honoured, not ignored
  let res = await tool('search_restaurants', { query: 'masala dosas', budget: '200', veg_only: 'true', limit: '3' });
  assert.ok(!res.isError, JSON.stringify(res).slice(0, 200));
  assert.ok(res.structuredContent.restaurants.length > 0, 'plural dish query matches');
  for (const r of res.structuredContent.restaurants) {
    for (const d of r.matching_dishes || []) assert.ok(d.price <= 200, 'budget alias respected');
  }
  res = await tool('search_restaurants', { cuisine: 'south-indian' });
  assert.ok(res.structuredContent.restaurants.length > 0, 'hyphenated cuisine matches');
  res = await tool('search_restaurants', { query: 'spicy paneer' });
  assert.equal(res.structuredContent.restaurants.length, 0, 'dairy-allergic user gets no paneer');
  // invented id argument names + quantity 0 is an error, not a silent add
  const menu = await tool('get_menu', { restaurant: 'R001', only_safe: 'true' });
  const dish = menu.structuredContent.dishes[0];
  res = await tool('add_to_cart', { item_id: dish.id, quantity: '2' });
  assert.equal(res.structuredContent.cart.items[0].quantity, 2);
  res = await tool('add_to_cart', { dish_id: dish.id, quantity: 0 });
  assert.equal(res.isError, true);
  const preview = await tool('preview_order', {});
  res = await tool('place_order', { confirmation: preview.structuredContent.confirmation_id });
  assert.equal(res.structuredContent.order.status, 'PLACED');
});

test('v4 cold-client: form token, profile aliases, nut/dairy-free, text/plain MCP, name lookups', async () => {
  // 1. form-encoded eval token must keep the profile, not default it
  const form = await fetch(`${base}/api/eval/token`, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ diet: 'veg', city: 'Mumbai', allergens: 'peanut,dairy', budget: '700' }),
  });
  assert.equal(form.status, 200);
  const formToken = (await form.json()).token;
  let prof = (await call(formToken, '/api/profile')).body.profile;
  assert.equal(prof.diet, 'veg'); assert.equal(prof.city, 'Mumbai');
  assert.deepEqual(prof.allergens, ['peanut', 'dairy']); assert.equal(prof.budget, 700);
  // 2. nested + invented profile field names
  const nested = await evalToken({ profile: { dietary_preference: 'vegetarian', location: 'BLR', allergen_list: ['nut allergy', 'dairy-free'], budget_inr: 450 } });
  prof = (await call(nested, '/api/profile')).body.profile;
  assert.equal(prof.diet, 'veg'); assert.equal(prof.city, 'Bengaluru'); assert.equal(prof.budget, 450);
  // 3. "nuts" blocks peanut AND tree_nut; "dairy-free" blocks dairy
  assert.ok(prof.allergens.includes('peanut') && prof.allergens.includes('tree_nut') && prof.allergens.includes('dairy'), JSON.stringify(prof.allergens));
  const peanutDish = findDish(d => d.allergens.includes('peanut'));
  assert.equal((await post(nested, '/api/cart/items', { dish_id: peanutDish.id })).body.error.code, 'ALLERGEN_BLOCKED');
  // 4. MCP JSON sent as text/plain must not 415
  const plain = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'text/plain', authorization: `Bearer ${nested}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/list', params: {} }),
  });
  assert.equal(plain.status, 200);
  assert.equal((await plain.json()).result.tools.length, 8);
  const tool = async (name, args) => (await mcp(nested, 'tools/call', { name, arguments: args })).body.result;
  // 5. invented search arg names are honoured
  let res = await tool('search_restaurants', { keyword: 'dosa', location: 'Bengaluru', under: 400, delivery_within: 90 });
  assert.ok(!res.isError, JSON.stringify(res).slice(0, 200));
  assert.ok(res.structuredContent.restaurants.length > 0);
  for (const r of res.structuredContent.restaurants) for (const d of r.matching_dishes || []) assert.ok(d.price <= 400);
  // 6. name-based lookups: restaurant by name, dish by name within it
  const first = res.structuredContent.restaurants[0];
  res = await tool('get_menu', { restaurant_name: first.name, only_safe: true });
  assert.ok(!res.isError, JSON.stringify(res).slice(0, 200));
  assert.equal(res.structuredContent.restaurant.id, first.id);
  const safeDish = res.structuredContent.dishes[0];
  res = await tool('add_to_cart', { dish_name: safeDish.name, restaurant_name: first.name });
  assert.ok(!res.isError, JSON.stringify(res).slice(0, 300));
  assert.equal(res.structuredContent.cart.items[0].dish_id, safeDish.id);
  // ambiguous dish name alone -> error carrying candidate ids, not bare NOT_FOUND
  const fresh = await evalToken({ diet: 'nonveg', allergens: [], city: 'Bengaluru' });
  const amb = await post(fresh, '/api/cart/items', { dish_name: safeDish.name });
  assert.equal(amb.body.error.code, 'DISH_AMBIGUOUS');
  assert.match(amb.body.error.message, /D\d{4}/);
});

test('error paths: empty cart, unknown dish/restaurant/order fail cleanly', async () => {
  const token = await evalToken({ diet: 'nonveg', allergens: [], city: 'Bengaluru' });
  let r = await post(token, '/api/orders/preview');
  assert.equal(r.body.error.code, 'CART_EMPTY');
  r = await post(token, '/api/cart/items', { dish_id: 'D9999' });
  assert.equal(r.status, 404); assert.equal(r.body.error.code, 'DISH_NOT_FOUND');
  r = await call(token, '/api/restaurants/R999/menu');
  assert.equal(r.status, 404); assert.equal(r.body.error.code, 'RESTAURANT_NOT_FOUND');
  r = await call(token, '/api/orders/ORD-NOPE');
  assert.equal(r.status, 404); assert.equal(r.body.error.code, 'ORDER_NOT_FOUND');
  // failed calls leave no partial state behind
  const cart = await call(token, '/api/cart');
  assert.equal(cart.body.items.length, 0);
});
