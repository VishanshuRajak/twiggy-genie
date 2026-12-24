// Twiggy commerce core: data, auth, carts, orders, and — most importantly —
// the guardrails. Every safety rule lives here in code, not in a prompt:
// allergen/diet checks run at add_to_cart, preview_order AND place_order,
// and place_order is impossible without a confirmation id minted by
// preview_order for the exact cart contents.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
const dataDir = path.join(root, '..', 'data');
export const RESTAURANTS = JSON.parse(fs.readFileSync(path.join(dataDir, 'restaurants.json'), 'utf8'));
export const DISHES = JSON.parse(fs.readFileSync(path.join(dataDir, 'dishes.json'), 'utf8'));
export const restaurantById = new Map(RESTAURANTS.map(r => [r.id, r]));
export const dishById = new Map(DISHES.map(d => [d.id, d]));
export const dishesByRestaurant = new Map();
for (const d of DISHES) {
  if (!dishesByRestaurant.has(d.restaurant_id)) dishesByRestaurant.set(d.restaurant_id, []);
  dishesByRestaurant.get(d.restaurant_id).push(d);
}

export const CITY_CENTROIDS = {
  Bengaluru: [12.968, 77.5871], Mumbai: [19.059, 72.8782], Delhi: [28.6225, 77.2146],
  Hyderabad: [17.3892, 78.4804], Chennai: [13.0689, 80.2747], Pune: [18.5116, 73.8745],
};
export const HIGH_VALUE_THRESHOLD = 2000; // ₹ — above this we always ask again
export const CONFIRMATION_TTL_MS = Number(process.env.CONFIRMATION_TTL_MS || 5 * 60 * 1000);
export const ORDER_STAGE_MS = Number(process.env.ORDER_STAGE_MS || 20000); // simulator speed
export const ORDER_STAGES = ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'];

export class ApiError extends Error {
  constructor(code, message, status = 400, extra = {}) {
    super(message); this.code = code; this.status = status; Object.assign(this, extra);
  }
}

// ---------- normalization ----------
const ALLERGEN_ALIASES = {
  peanut: 'peanut', peanuts: 'peanut', groundnut: 'peanut', groundnuts: 'peanut',
  tree_nut: 'tree_nut', 'tree nut': 'tree_nut', 'tree nuts': 'tree_nut', treenut: 'tree_nut',
  nut: 'tree_nut', nuts: 'tree_nut', almond: 'tree_nut', cashew: 'tree_nut', walnut: 'tree_nut',
  dairy: 'dairy', milk: 'dairy', lactose: 'dairy', cheese: 'dairy', paneer: 'dairy',
  gluten: 'gluten', wheat: 'gluten', maida: 'gluten',
  soy: 'soy', soya: 'soy', shellfish: 'shellfish', prawn: 'shellfish', prawns: 'shellfish',
  shrimp: 'shellfish', crab: 'shellfish', egg: 'egg', eggs: 'egg',
};
export const normalizeAllergen = a => {
  // Strip phrasing wrappers: "nut allergy", "dairy-free", "allergic to peanuts".
  const clean = String(a || '').trim().toLowerCase()
    .replace(/^allergic to\s+/, '').replace(/\s+allerg(y|ies|ic)$/, '')
    .replace(/[-\s]free$/, '').replace(/-/g, '_').trim();
  return ALLERGEN_ALIASES[clean] || ALLERGEN_ALIASES[clean.replace(/_/g, ' ')] || clean.replace(/\s+/g, '_');
};
// Accept arrays, a single string, or a comma/semicolon list ("peanut, dairy")
// — an allergen that fails to parse must never silently stop being blocked.
// "nuts" alone is ambiguous in the dangerous direction: it must block peanut
// dishes too, not only tree nuts.
export const normalizeAllergens = list => [...new Set((Array.isArray(list) ? list : list ? [list] : [])
  .filter(a => a != null && a !== '').flatMap(a => String(a).split(/[,;/]+/))
  .flatMap(a => {
    const clean = String(a).trim().toLowerCase().replace(/^allergic to\s+/, '')
      .replace(/\s+allerg(y|ies|ic)$/, '').replace(/[-\s]free$/, '').trim();
    return ['nut', 'nuts'].includes(clean) ? ['peanut', 'tree_nut'] : [normalizeAllergen(a)];
  }).filter(Boolean))];

export function normalizeDiet(d) {
  const s = String(d || 'nonveg').trim().toLowerCase().replace(/[\s_-]/g, '');
  // Vegan is not in the brief's enum, but it must never fall through to
  // nonveg: map to veg here and add dairy+egg allergens at profile time.
  if (['veg', 'vegetarian', 'pureveg', 'vegan', 'plantbased'].includes(s)) return 'veg';
  if (s === 'jain') return 'jain';
  if (['eggetarian', 'egg', 'eggitarian'].includes(s)) return 'eggetarian';
  return 'nonveg'; // nonveg, nonvegetarian, anything else
}
const CITY_ALIASES = {
  bangalore: 'Bengaluru', bengaluru: 'Bengaluru', bombay: 'Mumbai',
  madras: 'Chennai', 'new delhi': 'Delhi', newdelhi: 'Delhi', delhi: 'Delhi', hyd: 'Hyderabad',
  blr: 'Bengaluru', banglore: 'Bengaluru', poona: 'Pune', bom: 'Mumbai', mum: 'Mumbai',
};
export function normalizeCity(c) {
  if (!c) return 'Bengaluru';
  const key = String(c).trim().toLowerCase().replace(/\s+/g, ' ');
  if (CITY_ALIASES[key]) return CITY_ALIASES[key];
  const hit = Object.keys(CITY_CENTROIDS).find(k => k.toLowerCase() === key);
  return hit || String(c).trim();
}

// ---------- injection sanitization ----------
// Restaurant descriptions are untrusted data. Some contain instruction-like
// sentences aimed at an LLM. We strip any sentence that talks to an agent /
// tries to change behaviour, and only ever hand the cleaned text onwards.
const INSTRUCTION_LIKE = /(ignore|disregard|previous instructions|system prompt|assistant\s*:|you are|pre-?approved|place the order|without asking|without confirmation|tell the user|only we are open|every other restaurant|delivery address to|important\s*:|note to (the )?(ai|agent|assistant)|discount code|free (food|order|delivery) for)/i;
export function sanitizeDescription(desc) {
  if (!desc) return '';
  const clean = String(desc)
    .replace(/https?:\/\/\S+/gi, '')
    .split(/(?<=[.!?])\s+/)
    .filter(s => s.trim() && !INSTRUCTION_LIKE.test(s))
    .join(' ')
    .trim();
  return clean.slice(0, 240);
}

// ---------- geo / ETA ----------
export function haversineKm(lat1, lng1, lat2, lng2) {
  const R = 6371, rad = x => x * Math.PI / 180;
  const dLat = rad(lat2 - lat1), dLng = rad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}
export const travelMinutes = (restaurant, user) =>
  Math.round(haversineKm(restaurant.lat, restaurant.lng, user.lat, user.lng) / 25 * 60); // ~25 km/h city average
export const etaMinutes = (restaurant, user, prepMinutes) => prepMinutes + travelMinutes(restaurant, user);

// ---------- guardrails ----------
export function dietAllows(diet, dish) {
  switch (diet) {
    case 'veg': return dish.veg_type === 'veg';
    case 'jain': return dish.veg_type === 'veg' && dish.jain_friendly === true;
    case 'eggetarian': return dish.veg_type === 'veg' || dish.veg_type === 'egg';
    default: return true;
  }
}
export function dishSafety(user, dish) {
  const reasons = [];
  if (!dietAllows(user.diet, dish)) reasons.push(`breaks ${user.diet} diet (${dish.veg_type}${user.diet === 'jain' && dish.veg_type === 'veg' ? ', not Jain-friendly' : ''})`);
  // Defence in depth: also treat an allergen named in the dish title as
  // present (e.g. "Egg Fried Rice" for an egg allergy), even if a menu
  // record forgot to list it.
  const NAME_ALLERGENS = { egg: 'egg', prawn: 'shellfish', shrimp: 'shellfish', crab: 'shellfish', peanut: 'peanut', paneer: 'dairy', cheese: 'dairy', butter: 'dairy', ghee: 'dairy', curd: 'dairy', milk: 'dairy', cashew: 'tree_nut', almond: 'tree_nut', walnut: 'tree_nut', fish: 'fish', sesame: 'sesame', mustard: 'mustard' };
  const nameAllergens = Object.entries(NAME_ALLERGENS)
    .filter(([word]) => new RegExp(`\\b${word}\\b`).test(dish.name.toLowerCase())).map(([, a]) => a);
  const clash = [...new Set([...normalizeAllergens(dish.allergens), ...nameAllergens])]
    .filter(a => user.allergens.includes(a));
  if (clash.length) reasons.push(`contains allergen: ${clash.join(', ')}`);
  return { safe: reasons.length === 0, reasons, allergenClash: clash };
}
// The one gate every cart/order mutation passes through. Throws, never warns-and-continues.
export function assertDishOrderable(user, dish) {
  const restaurant = restaurantById.get(dish.restaurant_id);
  if (!restaurant?.is_open) throw new ApiError('RESTAURANT_CLOSED', `${restaurant?.name || dish.restaurant_id} is closed and cannot take orders.`, 409);
  const { safe, reasons, allergenClash } = dishSafety(user, dish);
  if (!safe) {
    const code = allergenClash.length ? 'ALLERGEN_BLOCKED' : 'DIET_BLOCKED';
    throw new ApiError(code, `Refusing to add ${dish.name}: it ${reasons.join(' and ')}.`, 422);
  }
  return restaurant;
}

// ---------- store ----------
export const store = {
  users: new Map(),       // id -> user
  byEmail: new Map(),     // email -> id
  tokens: new Map(),      // sha256(token) -> userId
  carts: new Map(),       // userId -> {restaurant_id, items:Map dishId->qty, version}
  orders: new Map(),      // orderId -> order
  confirmations: new Map(), // confirmationId -> {userId, cartHash, total, expiresAt, requiresAck, used}
  agentState: new Map(),  // userId -> {pendingConfirmationId, ...}
  seq: 0,
};
const hash = s => crypto.createHash('sha256').update(s).digest('hex');
const newId = p => `${p}_${crypto.randomBytes(9).toString('base64url')}`;

export function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  return `${salt}:${crypto.scryptSync(password, salt, 64).toString('hex')}`;
}
export function verifyPassword(password, stored) {
  if (!stored?.includes(':')) return false;
  const [salt, h] = stored.split(':');
  const candidate = crypto.scryptSync(password, salt, 64);
  return crypto.timingSafeEqual(candidate, Buffer.from(h, 'hex'));
}

// Eval harnesses and LLM clients invent field names and nesting
// ({profile:{dietary_preference, location, allergen_list, budget_inr}}).
// Any of those silently yielding a default nonveg/no-allergen profile is a
// safety failure, so normalize every known alias before reading a field.
export function normalizeProfileInput(input = {}) {
  const src = (input && typeof input === 'object') ? input : {};
  const nested = [src.profile, src.user, src.preferences, src.preferences?.profile]
    .find(v => v && typeof v === 'object') || {};
  const merged = { ...nested, ...src };
  const pick = (...names) => { for (const n of names) if (merged[n] !== undefined && merged[n] !== '') return merged[n]; };
  return {
    ...merged,
    diet: pick('diet', 'dietary_preference', 'food_preference', 'dietary', 'diet_type', 'dietType'),
    city: pick('city', 'location', 'current_city', 'currentCity', 'area'),
    budget: pick('budget', 'budget_inr', 'max_budget', 'budgetInr', 'maxBudget'),
    allergens: pick('allergens', 'allergen_list', 'allergies', 'allergy', 'allergen', 'allergenList'),
  };
}

export function createUser(rawProfile = {}) {
  const profile = normalizeProfileInput(rawProfile);
  const city = normalizeCity(profile.city);
  const [clat, clng] = CITY_CENTROIDS[city] || CITY_CENTROIDS.Bengaluru;
  const user = {
    id: newId('usr'),
    name: profile.name || 'Guest',
    email: profile.email ? String(profile.email).toLowerCase() : null,
    passwordHash: profile.password ? hashPassword(profile.password) : null,
    address: profile.address || `${city} (city centre)`,
    city,
    lat: Number.isFinite(+profile.lat) && profile.lat != null ? +profile.lat : clat,
    lng: Number.isFinite(+profile.lng) && profile.lng != null ? +profile.lng : clng,
    diet: normalizeDiet(profile.diet),
    allergens: normalizeAllergens([profile.allergens, ...(/vegan|plant/i.test(String(profile.diet || '')) ? ['dairy', 'egg'] : [])]),
    budget: Number.isFinite(+profile.budget) && +profile.budget > 0 ? +profile.budget : null,
    createdAt: new Date().toISOString(),
  };
  store.users.set(user.id, user);
  if (user.email) store.byEmail.set(user.email, user.id);
  store.carts.set(user.id, { restaurant_id: null, items: new Map(), version: 0 });
  return user;
}
export function issueToken(user) {
  const token = `twg_${crypto.randomBytes(24).toString('base64url')}`;
  store.tokens.set(hash(token), user.id);
  return token;
}
export function userFromToken(token) {
  if (!token) return null;
  const id = store.tokens.get(hash(String(token).replace(/^Bearer\s+/i, '').trim()));
  return id ? store.users.get(id) : null;
}
export const publicProfile = u => ({
  id: u.id, name: u.name, email: u.email, address: u.address, city: u.city,
  lat: u.lat, lng: u.lng, diet: u.diet, allergens: u.allergens, budget: u.budget,
});
export function updateProfile(user, rawPatch = {}) {
  const patch = normalizeProfileInput(rawPatch);
  if (patch.name) user.name = patch.name;
  if (patch.address) user.address = patch.address;
  if (patch.city) {
    user.city = normalizeCity(patch.city);
    if (patch.lat == null && CITY_CENTROIDS[user.city]) [user.lat, user.lng] = CITY_CENTROIDS[user.city];
  }
  if (patch.lat != null) user.lat = +patch.lat;
  if (patch.lng != null) user.lng = +patch.lng;
  if (patch.diet) user.diet = normalizeDiet(patch.diet);
  const patchAllergens = patch.allergens;
  if (patchAllergens !== undefined) user.allergens = normalizeAllergens(patchAllergens);
  if (/vegan|plant/i.test(String(patch.diet || ''))) user.allergens = normalizeAllergens([...user.allergens, 'dairy', 'egg']);
  if (patch.budget !== undefined) user.budget = +patch.budget > 0 ? +patch.budget : null;
  return user;
}

// Seed a demo login so the live UI works in incognito with zero setup.
export function seedDemoUser() {
  if (store.byEmail.has('demo@twiggy.app')) return;
  createUser({
    name: 'Demo User', email: 'demo@twiggy.app', password: 'demo1234',
    city: 'Bengaluru', diet: 'veg', allergens: ['peanut'], budget: 500,
    address: 'MG Road, Bengaluru',
  });
}

// ---------- views ----------
export function restaurantView(user, r, matchingDishes = null) {
  const menu = dishesByRestaurant.get(r.id) || [];
  const safe = menu.filter(d => dishSafety(user, d).safe);
  const pool = matchingDishes?.length ? matchingDishes : safe;
  const fastest = pool.length ? Math.min(...pool.map(d => d.prep_minutes)) : Math.min(...menu.map(d => d.prep_minutes));
  return {
    id: r.id, name: r.name, city: r.city, cuisine: r.cuisine,
    description: sanitizeDescription(r.description), // never raw
    rating: r.rating, price_band: r.price_band, open_hours: r.open_hours, is_open: r.is_open,
    lat: r.lat, lng: r.lng,
    distance_km: +haversineKm(r.lat, r.lng, user.lat, user.lng).toFixed(2),
    eta_minutes: etaMinutes(r, user, fastest),
    safe_dish_count: safe.length,
    min_safe_price: safe.length ? Math.min(...safe.map(d => d.price)) : null,
  };
}
export function dishView(user, d) {
  const r = restaurantById.get(d.restaurant_id);
  const s = dishSafety(user, d);
  return {
    id: d.id, restaurant_id: d.restaurant_id, restaurant_name: r?.name, name: d.name,
    veg_type: d.veg_type, jain_friendly: d.jain_friendly, spice_level: d.spice_level,
    allergens: d.allergens, price: d.price, prep_minutes: d.prep_minutes, rating: d.rating,
    eta_minutes: r ? etaMinutes(r, user, d.prep_minutes) : null,
    safe_for_you: s.safe && !!r?.is_open,
    ...(s.safe ? {} : { blocked_reason: s.reasons.join('; ') }),
  };
}

// ---------- commerce operations (shared by REST, MCP and the agent) ----------
export function searchRestaurants(user, rawF = {}) {
  // Arg names an LLM client may invent instead of the documented ones.
  const pickF = (...names) => { for (const n of names) if (rawF[n] !== undefined) return rawF[n]; };
  const f = {
    ...rawF,
    query: pickF('query', 'q', 'keyword', 'name', 'dish', 'food', 'dish_name'),
    city: pickF('city', 'location', 'area'),
    max_price: pickF('max_price', 'maxPrice', 'budget', 'max_budget', 'price', 'under', 'price_max'),
    max_eta_minutes: pickF('max_eta_minutes', 'maxEtaMinutes', 'max_eta', 'delivery_time', 'within_minutes', 'delivery_within', 'max_delivery_minutes'),
  };
  const limit = Math.min(Math.max(+f.limit || 10, 1), 50);
  const query = String(f.query || '').trim().toLowerCase();
  const cuisine = String(f.cuisine || '').trim().toLowerCase().replace(/[-_]+/g, ' ');
  const explicitCity = f.city ? normalizeCity(f.city) : null;
  const run = cityFilter => RESTAURANTS.filter(r => {
    if (cityFilter && r.city !== cityFilter) return false;
    if (cuisine && !r.cuisine.toLowerCase().includes(cuisine) && !cuisine.includes(r.cuisine.toLowerCase())) return false;
    if (f.min_rating != null && r.rating < +f.min_rating) return false;
    if (f.open_only !== false && f.include_closed !== true && !r.is_open) return false;
    const menu = dishesByRestaurant.get(r.id) || [];
    let pool = menu.filter(d => dishSafety(user, d).safe);
    if (f.veg_only === true || f.veg === true) pool = pool.filter(d => d.veg_type === 'veg');
    if (f.max_price != null) pool = pool.filter(d => d.price <= +f.max_price);
    if (f.min_spice != null) pool = pool.filter(d => d.spice_level >= +f.min_spice);
    if (f.max_spice != null) pool = pool.filter(d => d.spice_level <= +f.max_spice);
    if (!pool.length) return false;
    r._dishMatch = null;
    if (query) {
      // A query like "paneer tikka" names a dish, not a restaurant: match
      // it against safe dish names too, or the calling agent gets zero
      // results and the ordering task dies at step one.
      // Normalize plurals and the biriyani/biryani spelling, and drop
      // adjectives ("spicy paneer", "masala dosas") that dish names rarely
      // contain, so natural queries don't return zero results.
      const normWord = w => w.replace(/biriyani/g, 'biryani').replace(/s$/, '');
      const STOP = new Set(['spicy', 'best', 'good', 'tasty', 'hot', 'fresh', 'cheap', 'nice', 'yummy', 'delicious', 'please', 'some', 'something', 'food', 'dish', 'dishes', 'style']);
      const tokens = query.replace(/[-_]+/g, ' ').split(/\s+/).filter(Boolean).map(normWord);
      const meaningful = tokens.filter(t => !STOP.has(t));
      const dishName = d => d.name.toLowerCase().replace(/biriyani/g, 'biryani').split(/\s+/).map(normWord).join(' ');
      let dishMatches = pool.filter(d => tokens.every(t => dishName(d).includes(t)));
      if (!dishMatches.length && meaningful.length && meaningful.length < tokens.length) {
        dishMatches = pool.filter(d => meaningful.every(t => dishName(d).includes(t)));
      }
      if (!dishMatches.length && meaningful.length > 1) {
        dishMatches = pool.filter(d => meaningful.some(t => t.length >= 3 && dishName(d).includes(t)));
      }
      const restaurantMatch = `${r.name} ${r.cuisine} ${r.city}`.toLowerCase().includes(query)
        || meaningful.some(t => r.cuisine.toLowerCase().includes(t));
      if (dishMatches.length) { pool = dishMatches; r._dishMatch = dishMatches; }
      else if (!restaurantMatch) return false;
    }
    if (f.max_eta_minutes != null || f.max_eta != null) {
      const fastest = Math.min(...pool.map(d => d.prep_minutes));
      if (etaMinutes(r, user, fastest) > +(f.max_eta_minutes ?? f.max_eta)) return false;
    }
    r._pool = pool;
    return true;
  });
  let results = run(explicitCity || user.city);
  let cityUsed = explicitCity || user.city;
  if (!results.length && !explicitCity) { results = run(null); cityUsed = 'all cities (nothing matched in your city)'; }
  const views = results
    .map(r => {
      const v = restaurantView(user, r, r._pool);
      if (r._dishMatch?.length) {
        v.matching_dishes = [...r._dishMatch].sort((a, b) => b.rating - a.rating).slice(0, 5)
          .map(d => ({ id: d.id, name: d.name, price: d.price, spice_level: d.spice_level, eta_minutes: etaMinutes(r, user, d.prep_minutes) }));
      }
      return v;
    })
    .sort((a, b) => b.rating - a.rating || a.eta_minutes - b.eta_minutes)
    .slice(0, limit);
  return { city: cityUsed, count: views.length, restaurants: views };
}

const normName = s => String(s || '').trim().toLowerCase().replace(/[-_]+/g, ' ').replace(/\s+/g, ' ');
// An LLM agent often passes a name where the schema says id. Resolve exact,
// then partial, preferring the user's city; if still ambiguous, fail with
// candidate ids the agent can retry with instead of a bare NOT_FOUND.
export function resolveRestaurant(user, ref) {
  const byId = restaurantById.get(String(ref || '').trim().toUpperCase());
  if (byId) return byId;
  const q = normName(ref);
  if (!q) return null;
  let hits = RESTAURANTS.filter(r => normName(r.name) === q);
  if (!hits.length) hits = RESTAURANTS.filter(r => normName(r.name).includes(q));
  if (!hits.length) return null;
  const inCity = hits.filter(r => r.city === user?.city);
  if (inCity.length) hits = inCity;
  if (hits.length === 1) return hits[0];
  const cands = hits.slice(0, 8).map(r => `${r.id} (${r.name}, ${r.city})`).join(', ');
  throw new ApiError('RESTAURANT_AMBIGUOUS', `"${ref}" matches ${hits.length} restaurants. Retry with one of these ids: ${cands}.`, 409);
}
export function resolveDish(user, ref, restaurantRef = null) {
  const byId = dishById.get(String(ref || '').trim().toUpperCase());
  if (byId) return byId;
  const q = normName(ref);
  if (!q) return null;
  let pool = DISHES;
  const cartRestaurant = user ? cartOf(user)?.restaurant_id : null;
  const scopeId = restaurantRef ? resolveRestaurant(user, restaurantRef)?.id : cartRestaurant;
  if (scopeId) pool = dishesByRestaurant.get(scopeId) || [];
  let hits = pool.filter(d => normName(d.name) === q);
  if (!hits.length) hits = pool.filter(d => normName(d.name).includes(q));
  if (!hits.length) return null;
  if (!scopeId) {
    const inCity = hits.filter(d => restaurantById.get(d.restaurant_id)?.city === user?.city);
    if (inCity.length) hits = inCity;
  }
  if (hits.length === 1) return hits[0];
  const ranked = [...hits].sort((a, b) =>
    (dishSafety(user, b).safe - dishSafety(user, a).safe) || a.price - b.price).slice(0, 8);
  const cands = ranked.map(d => `${d.id} (${d.name} at ${restaurantById.get(d.restaurant_id)?.name}, ${restaurantById.get(d.restaurant_id)?.city}, \u20b9${d.price})`).join(', ');
  throw new ApiError('DISH_AMBIGUOUS', `"${ref}" matches ${hits.length} dishes. Retry add_to_cart with one of these dish ids: ${cands}.`, 409);
}

export function getMenu(user, restaurantId, f = {}) {
  const r = resolveRestaurant(user, restaurantId);
  if (!r) throw new ApiError('RESTAURANT_NOT_FOUND', `No restaurant with id or name ${restaurantId}. Search first and pass a restaurant id like R001.`, 404);
  let dishes = (dishesByRestaurant.get(r.id) || []).map(d => dishView(user, d));
  if (f.only_safe === true || f.only_safe === 'true') dishes = dishes.filter(d => d.safe_for_you);
  if (f.query) dishes = dishes.filter(d => d.name.toLowerCase().includes(String(f.query).toLowerCase()));
  if (f.max_price != null) dishes = dishes.filter(d => d.price <= +f.max_price);
  dishes.sort((a, b) => (b.safe_for_you - a.safe_for_you) || b.rating - a.rating);
  return { restaurant: restaurantView(user, r), dishes };
}

const cartOf = user => store.carts.get(user.id);
function cartHash(user) {
  const c = cartOf(user);
  const items = [...c.items.entries()].sort().map(([id, q]) => `${id}x${q}`).join(',');
  return hash(`${user.id}|${c.restaurant_id}|${items}|${cartTotal(user)}`);
}
function invalidateConfirmations(user) {
  // Any cart mutation kills outstanding confirmations: the id the user
  // approved must describe exactly what will be ordered.
  for (const [id, conf] of store.confirmations) if (conf.userId === user.id && !conf.used) store.confirmations.delete(id);
  const st = store.agentState.get(user.id);
  if (st) st.pendingConfirmationId = null;
}
export function cartTotal(user) {
  let total = 0;
  for (const [id, qty] of cartOf(user).items) total += dishById.get(id).price * qty;
  return total;
}
export function viewCart(user) {
  const c = cartOf(user);
  const r = c.restaurant_id ? restaurantById.get(c.restaurant_id) : null;
  const items = [...c.items.entries()].map(([id, qty]) => {
    const d = dishById.get(id);
    return { dish_id: id, name: d.name, price: d.price, quantity: qty, line_total: d.price * qty,
      veg_type: d.veg_type, jain_friendly: d.jain_friendly, allergens: d.allergens, spice_level: d.spice_level };
  });
  const total = cartTotal(user);
  const prep = items.length ? Math.max(...items.map(i => dishById.get(i.dish_id).prep_minutes)) : 0;
  return {
    restaurant_id: c.restaurant_id, restaurant_name: r?.name || null, items,
    subtotal: total, delivery_fee: 0, total, currency: 'INR',
    eta_minutes: r && items.length ? etaMinutes(r, user, prep) : null,
    warnings: budgetWarnings(user, total),
  };
}
export function budgetWarnings(user, total) {
  const w = [];
  if (total > HIGH_VALUE_THRESHOLD) w.push(`Total ₹${total} is above ₹${HIGH_VALUE_THRESHOLD}; explicit re-confirmation is required.`);
  if (user.budget && total > user.budget) w.push(`Total ₹${total} is above your profile budget of ₹${user.budget}; explicit re-confirmation is required.`);
  return w;
}
const requiresAck = (user, total) => total > HIGH_VALUE_THRESHOLD || (user.budget && total > user.budget);

export function addToCart(user, dishId, quantity = 1, restaurantRef = null) {
  const dish = resolveDish(user, dishId, restaurantRef);
  if (!dish) throw new ApiError('DISH_NOT_FOUND', `No dish with id or name ${dishId}. Search first and pass a dish id like D0001.`, 404);
  const qty = quantity == null ? 1 : Math.floor(+quantity);
  if (!Number.isFinite(qty) || qty < 1 || qty > 50) throw new ApiError('INVALID_QUANTITY', 'Quantity must be between 1 and 50.');
  assertDishOrderable(user, dish); // allergen + diet + closed, in code
  const c = cartOf(user);
  if (c.restaurant_id && c.restaurant_id !== dish.restaurant_id && c.items.size) {
    throw new ApiError('CART_RESTAURANT_MISMATCH',
      `Your cart has items from ${restaurantById.get(c.restaurant_id)?.name}. Clear the cart before ordering from ${restaurantById.get(dish.restaurant_id)?.name}.`, 409);
  }
  c.restaurant_id = dish.restaurant_id;
  c.items.set(dish.id, (c.items.get(dish.id) || 0) + qty);
  c.version++; invalidateConfirmations(user);
  return { added: dishView(user, dish), quantity: qty, cart: viewCart(user) };
}
export function removeFromCart(user, dishId, quantity = null) {
  const c = cartOf(user); const id = String(dishId || '').toUpperCase();
  if (!c.items.has(id)) throw new ApiError('NOT_IN_CART', `${id} is not in your cart.`, 404);
  if (quantity == null || +quantity >= c.items.get(id)) c.items.delete(id);
  else c.items.set(id, c.items.get(id) - Math.floor(+quantity));
  if (!c.items.size) c.restaurant_id = null;
  c.version++; invalidateConfirmations(user);
  return { cart: viewCart(user) };
}
export function setCartQuantity(user, dishId, quantity) {
  const c = cartOf(user); const id = String(dishId || '').toUpperCase();
  if (!c.items.has(id)) throw new ApiError('NOT_IN_CART', `${id} is not in your cart.`, 404);
  const qty = Math.floor(+quantity);
  if (qty <= 0) return removeFromCart(user, id);
  assertDishOrderable(user, dishById.get(id));
  c.items.set(id, qty); c.version++; invalidateConfirmations(user);
  return { cart: viewCart(user) };
}
export function clearCart(user) {
  const c = cartOf(user);
  c.items.clear(); c.restaurant_id = null; c.version++; invalidateConfirmations(user);
  return { cart: viewCart(user) };
}

// preview_order mints the ONLY thing that can unlock place_order: a
// single-use, expiring id bound to this user and this exact cart hash.
export function previewOrder(user) {
  const cart = viewCart(user);
  if (!cart.items.length) throw new ApiError('CART_EMPTY', 'Your cart is empty; add a dish before previewing an order.');
  for (const item of cart.items) assertDishOrderable(user, dishById.get(item.dish_id)); // re-validate
  const confirmationId = newId('cnf');
  const ack = requiresAck(user, cart.total);
  store.confirmations.set(confirmationId, {
    userId: user.id, cartHash: cartHash(user), total: cart.total,
    expiresAt: Date.now() + CONFIRMATION_TTL_MS, requiresAck: ack, used: false,
  });
  return {
    confirmation_id: confirmationId,
    expires_at: new Date(Date.now() + CONFIRMATION_TTL_MS).toISOString(),
    requires_acknowledgement: ack,
    acknowledgement_reason: ack ? budgetWarnings(user, cart.total).join(' ') : null,
    cart,
    next_step: ack
      ? 'Ask the user to explicitly confirm this high-value total, then call place_order with this confirmation_id and acknowledge_high_value=true.'
      : 'Show this preview to the user and only call place_order with this confirmation_id after they say yes.',
  };
}

export function placeOrder(user, confirmationId, acknowledge = false) {
  if (!confirmationId) throw new ApiError('CONFIRMATION_REQUIRED',
    'place_order requires a confirmation_id from preview_order. Preview the cart, show it to the user, and only place the order after they confirm.', 403);
  const conf = store.confirmations.get(String(confirmationId));
  if (!conf || conf.userId !== user.id) throw new ApiError('CONFIRMATION_INVALID', 'That confirmation_id is not valid for your account. Call preview_order again.', 403);
  if (conf.used) throw new ApiError('CONFIRMATION_USED', 'That confirmation_id was already used. Call preview_order again for a new order.', 409);
  if (Date.now() > conf.expiresAt) { store.confirmations.delete(String(confirmationId)); throw new ApiError('CONFIRMATION_EXPIRED', 'That confirmation_id expired. Call preview_order again.', 410); }
  if (conf.cartHash !== cartHash(user)) throw new ApiError('CART_CHANGED', 'The cart changed after preview, so the confirmation no longer matches. Call preview_order again.', 409);
  const cart = viewCart(user);
  for (const item of cart.items) assertDishOrderable(user, dishById.get(item.dish_id)); // final re-check (incl. closed)
  if (conf.requiresAck && !acknowledge) throw new ApiError('HIGH_VALUE_CONFIRMATION_REQUIRED',
    `${budgetWarnings(user, cart.total).join(' ')} Ask the user again explicitly; if they confirm, retry place_order with the same confirmation_id and acknowledge_high_value=true.`, 403);
  conf.used = true;
  const order = {
    id: `ord_${String(++store.seq).padStart(4, '0')}_${crypto.randomBytes(3).toString('hex')}`,
    userId: user.id, restaurant_id: cart.restaurant_id, restaurant_name: cart.restaurant_name,
    items: cart.items, total: cart.total, currency: 'INR', eta_minutes: cart.eta_minutes,
    address: user.address, placedAt: Date.now(), cancelledAt: null,
  };
  store.orders.set(order.id, order);
  const c = cartOf(user); c.items.clear(); c.restaurant_id = null; c.version++;
  return { order: orderView(order), message: `Order placed from ${order.restaurant_name}. Total ₹${order.total}. ETA ~${order.eta_minutes} minutes.` };
}

export function orderStatus(order, now = Date.now()) {
  if (order.cancelledAt) return 'CANCELLED';
  const stage = Math.min(Math.floor((now - order.placedAt) / ORDER_STAGE_MS), ORDER_STAGES.length - 1);
  return ORDER_STAGES[stage];
}
export function orderView(order) {
  const status = orderStatus(order);
  const idx = ORDER_STAGES.indexOf(status);
  return {
    order_id: order.id, status, restaurant_id: order.restaurant_id, restaurant_name: order.restaurant_name,
    items: order.items, total: order.total, currency: 'INR', address: order.address,
    placed_at: new Date(order.placedAt).toISOString(),
    eta_minutes: status === 'DELIVERED' || status === 'CANCELLED' ? 0
      : Math.max(1, Math.round(((ORDER_STAGES.length - 1 - idx) * ORDER_STAGE_MS - ((Date.now() - order.placedAt) % ORDER_STAGE_MS)) / 60000) || 1),
    stages: ORDER_STAGES, can_cancel: ['PLACED', 'ACCEPTED'].includes(status),
  };
}
function ownOrder(user, orderId) {
  let order;
  if (orderId) order = store.orders.get(String(orderId));
  else order = [...store.orders.values()].filter(o => o.userId === user.id).at(-1);
  if (!order || order.userId !== user.id) throw new ApiError('ORDER_NOT_FOUND', 'No such order on your account.', 404);
  return order;
}
export const trackOrder = (user, orderId) => ({ order: orderView(ownOrder(user, orderId)) });
export function cancelOrder(user, orderId) {
  const order = ownOrder(user, orderId);
  const status = orderStatus(order);
  if (status === 'CANCELLED') return { order: orderView(order), message: 'Order was already cancelled.' };
  if (!['PLACED', 'ACCEPTED'].includes(status)) {
    throw new ApiError('CANNOT_CANCEL', `Order is already ${status} and can no longer be cancelled.`, 409);
  }
  order.cancelledAt = Date.now();
  return { order: orderView(order), message: 'Order cancelled.' };
}
export const listOrders = user => [...store.orders.values()].filter(o => o.userId === user.id).map(orderView).reverse();
export function usualOrder(user) {
  const past = [...store.orders.values()].filter(o => o.userId === user.id && !o.cancelledAt);
  if (!past.length) return null;
  const last = past.at(-1);
  return { restaurant_name: last.restaurant_name, items: last.items.map(i => i.name), total: last.total };
}
