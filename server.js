import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import fs from 'node:fs/promises';
import path from 'node:path';

const app = express();
const PORT = process.env.PORT || 3000;
const OPENSKY_API = 'https://opensky-network.org/api';
const OPENSKY_TOKEN_URL = 'https://auth.opensky-network.org/auth/realms/opensky-network/protocol/openid-connect/token';
const CACHE_DIR = process.env.CACHE_DIR || path.join(process.cwd(), '.cache');

app.use(cors());
app.use(express.static('public'));

let cachedToken = null;
let tokenExpiresAt = 0;
const memoryCache = new Map();

const toRad = (deg) => (deg * Math.PI) / 180;
const seconds = () => Math.floor(Date.now() / 1000);
const nowIso = () => new Date().toISOString();
const clean = (value) => (value == null || value === '' ? null : value);

const AIRLINES = {
  SAS: { name: 'Scandinavian Airlines', iata: 'SK' },
  DLH: { name: 'Lufthansa', iata: 'LH' },
  EWG: { name: 'Eurowings', iata: 'EW' },
  RYR: { name: 'Ryanair', iata: 'FR' },
  EZY: { name: 'easyJet', iata: 'U2' },
  BAW: { name: 'British Airways', iata: 'BA' },
  KLM: { name: 'KLM', iata: 'KL' },
  AFR: { name: 'Air France', iata: 'AF' },
  SWR: { name: 'SWISS', iata: 'LX' },
  UAE: { name: 'Emirates', iata: 'EK' },
  QTR: { name: 'Qatar Airways', iata: 'QR' },
  THY: { name: 'Turkish Airlines', iata: 'TK' },
  AAL: { name: 'American Airlines', iata: 'AA' },
  DAL: { name: 'Delta Air Lines', iata: 'DL' },
  UAL: { name: 'United Airlines', iata: 'UA' },
  CFG: { name: 'Condor', iata: 'DE' },
  WZZ: { name: 'Wizz Air', iata: 'W6' },
  FIN: { name: 'Finnair', iata: 'AY' },
  IBE: { name: 'Iberia', iata: 'IB' },
  VLG: { name: 'Vueling', iata: 'VY' },
  TAP: { name: 'TAP Air Portugal', iata: 'TP' },
  NAX: { name: 'Norwegian Air Shuttle', iata: 'DY' },
  NSZ: { name: 'Norwegian Air Sweden', iata: 'D8' },
  TUI: { name: 'TUI Airways', iata: 'BY' },
  TOM: { name: 'TUI Airways', iata: 'BY' },
  TRA: { name: 'Transavia', iata: 'HV' },
  TVF: { name: 'Transavia France', iata: 'TO' },
  AUA: { name: 'Austrian Airlines', iata: 'OS' },
  BEL: { name: 'Brussels Airlines', iata: 'SN' },
  LOT: { name: 'LOT Polish Airlines', iata: 'LO' },
  EIN: { name: 'Aer Lingus', iata: 'EI' },
  ICE: { name: 'Icelandair', iata: 'FI' },
  UAE: { name: 'Emirates', iata: 'EK' }
};

const aircraftCategory = {
  0: 'No category information', 1: 'No ADS-B emitter category', 2: 'Light', 3: 'Small',
  4: 'Large', 5: 'High vortex large', 6: 'Heavy', 7: 'High performance', 8: 'Rotorcraft',
  9: 'Glider / sailplane', 10: 'Lighter-than-air', 11: 'Parachutist / skydiver',
  12: 'Ultralight / hang-glider / paraglider', 13: 'Reserved', 14: 'Unmanned aerial vehicle',
  15: 'Space / trans-atmospheric vehicle', 16: 'Surface vehicle - emergency',
  17: 'Surface vehicle - service', 18: 'Point obstacle', 19: 'Cluster obstacle', 20: 'Line obstacle'
};
const positionSource = { 0: 'ADS-B', 1: 'ASTERIX', 2: 'MLAT', 3: 'FLARM' };

function distanceKm(a, b) {
  const R = 6371;
  const dLat = toRad(b.lat - a.lat);
  const dLon = toRad(b.lon - a.lon);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

function formatIso(unixSeconds) {
  return unixSeconds ? new Date(unixSeconds * 1000).toISOString() : null;
}

function normalizeCallsign(callsign) {
  const raw = callsign?.trim().replace(/\s+/g, '').toUpperCase();
  if (!raw) return { callsign: null, airlineIcao: null, flightNumber: null, airline: null };
  const match = raw.match(/^([A-Z]{2,3})([0-9A-Z]+)$/);
  if (!match) return { callsign: raw, airlineIcao: null, flightNumber: raw, airline: null };
  const [, airlineIcao, suffix] = match;
  const airline = AIRLINES[airlineIcao] || null;
  return {
    callsign: raw,
    airlineIcao,
    airline,
    flightNumber: airline?.iata ? `${airline.iata}${suffix}` : raw
  };
}

async function ensureCacheDir() {
  await fs.mkdir(CACHE_DIR, { recursive: true });
}
async function readJsonCache(name) {
  try { return JSON.parse(await fs.readFile(path.join(CACHE_DIR, name), 'utf8')); } catch { return {}; }
}
async function writeJsonCache(name, data) {
  await ensureCacheDir();
  await fs.writeFile(path.join(CACHE_DIR, name), JSON.stringify(data, null, 2));
}
function getMemory(key) {
  const hit = memoryCache.get(key);
  if (!hit || Date.now() > hit.expiresAt) return null;
  return hit.value;
}
function setMemory(key, value, ttlMs) { memoryCache.set(key, { value, expiresAt: Date.now() + ttlMs }); return value; }

async function getOpenSkyToken() {
  const clientId = process.env.OPENSKY_CLIENT_ID;
  const clientSecret = process.env.OPENSKY_CLIENT_SECRET;
  if (!clientId || !clientSecret) return null;
  if (cachedToken && Date.now() < tokenExpiresAt - 30_000) return cachedToken;
  const body = new URLSearchParams({ grant_type: 'client_credentials', client_id: clientId, client_secret: clientSecret });
  const response = await fetch(OPENSKY_TOKEN_URL, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body });
  if (!response.ok) throw new Error(`OpenSky OAuth failed: ${response.status} ${await response.text()}`);
  const data = await response.json();
  cachedToken = data.access_token;
  tokenExpiresAt = Date.now() + (data.expires_in ?? 1800) * 1000;
  return cachedToken;
}

async function openSkyFetch(pathName, params = {}) {
  const url = new URL(`${OPENSKY_API}${pathName}`);
  Object.entries(params).forEach(([key, value]) => { if (value != null) url.searchParams.set(key, value); });
  const token = await getOpenSkyToken();
  const headers = token ? { Authorization: `Bearer ${token}` } : {};
  const response = await fetch(url, { headers });
  if (response.status === 404) return null;
  if (!response.ok) {
    const detail = await response.text();
    const error = new Error(`OpenSky request failed: ${response.status}`);
    error.status = response.status; error.detail = detail; throw error;
  }
  return response.json();
}
async function safeOpenSkyFetch(pathName, params = {}) {
  try { return { ok: true, data: await openSkyFetch(pathName, params), error: null }; }
  catch (error) { return { ok: false, data: null, error: error.message, detail: error.detail || null }; }
}

function parseOpenSkyState(row, userLocation) {
  const [icao24, callsign, originCountry, timePosition, lastContact, longitude, latitude, baroAltitude, onGround, velocity, trueTrack, verticalRate, sensors, geoAltitude, squawk, spi, positionSourceId, categoryId] = row;
  if (latitude == null || longitude == null || onGround) return null;
  const planeLocation = { lat: latitude, lon: longitude };
  const altitudeMeters = geoAltitude ?? baroAltitude ?? null;
  const identity = normalizeCallsign(callsign);
  return {
    timestamp: Date.now(),
    icao24,
    callsign: identity.callsign,
    flightNumber: identity.flightNumber,
    airlineIcao: identity.airlineIcao,
    airlineIata: identity.airline?.iata || null,
    airline: identity.airline?.name || null,
    latitude,
    longitude,
    distanceKm: Number(distanceKm(userLocation, planeLocation).toFixed(2)),
    baroAltitudeMeters: baroAltitude ?? null,
    geoAltitudeMeters: geoAltitude ?? null,
    altitudeMeters,
    altitudeFt: altitudeMeters != null ? Math.round(altitudeMeters * 3.28084) : null,
    altitudeFeet: altitudeMeters != null ? Math.round(altitudeMeters * 3.28084) : null,
    speedMps: velocity ?? null,
    speedKmh: velocity != null ? Math.round(velocity * 3.6) : null,
    speedKnots: velocity != null ? Math.round(velocity * 1.94384) : null,
    headingDeg: trueTrack ?? null,
    headingDegrees: trueTrack ?? null,
    verticalRateMps: verticalRate ?? null,
    verticalRateFpm: verticalRate != null ? Math.round(verticalRate * 196.85) : null,
    lastContactUnix: lastContact,
    lastContactIso: formatIso(lastContact),
    timePositionUnix: timePosition,
    timePositionIso: formatIso(timePosition),
    squawk: squawk ?? null,
    spi: Boolean(spi),
    originCountry,
    positionSourceId,
    positionSource: positionSource[positionSourceId] ?? 'Unknown',
    categoryId: categoryId ?? null,
    category: aircraftCategory[categoryId] ?? 'Unknown',
    registration: null,
    aircraftType: null,
    aircraftModel: null,
    departure: null,
    destination: null,
    eta: null,
    confidence: { identity: identity.airline ? 0.88 : identity.callsign ? 0.55 : 0, aircraft: 0, route: 0, position: 0.95 },
    sources: ['opensky.states']
  };
}

async function fetchStatesNear(lat, lon, radiusKm) {
  const cacheKey = `states:${lat.toFixed(3)}:${lon.toFixed(3)}:${radiusKm}`;
  const cached = getMemory(cacheKey);
  if (cached) return cached;
  const latDelta = radiusKm / 111;
  const lonDelta = radiusKm / Math.max(1, 111 * Math.cos(toRad(lat)));
  const data = await openSkyFetch('/states/all', {
    lamin: Math.max(-90, lat - latDelta), lamax: Math.min(90, lat + latDelta),
    lomin: Math.max(-180, lon - lonDelta), lomax: Math.min(180, lon + lonDelta), extended: 1
  });
  return setMemory(cacheKey, data, 15_000);
}

function parseWaypoint(point) {
  if (!point) return null;
  const [time, latitude, longitude, baroAltitude, trueTrack, onGround] = point;
  return { time, timeIso: formatIso(time), latitude, longitude, baroAltitudeMeters: baroAltitude ?? null, baroAltitudeFeet: baroAltitude != null ? Math.round(baroAltitude * 3.28084) : null, trueTrack, onGround };
}
async function fetchLiveTrack(icao24) {
  const cacheKey = `track:${icao24}`;
  const cached = getMemory(cacheKey); if (cached) return cached;
  const first = await safeOpenSkyFetch('/tracks', { icao24: icao24.toLowerCase(), time: 0 });
  const result = first.ok && first.data ? first : await safeOpenSkyFetch('/tracks/all', { icao24: icao24.toLowerCase(), time: 0 });
  if (!result.ok || !result.data) return setMemory(cacheKey, { available: false, error: result.error, waypoints: [], source: 'opensky.tracks' }, 30_000);
  const p = result.data.path || [];
  return setMemory(cacheKey, { available: true, source: 'opensky.tracks', icao24: result.data.icao24, callsign: clean(result.data.callsign || result.data.calllsign), startTime: result.data.startTime ?? null, startTimeIso: formatIso(result.data.startTime), endTime: result.data.endTime ?? null, endTimeIso: formatIso(result.data.endTime), waypointCount: p.length, firstWaypoint: parseWaypoint(p[0]), lastWaypoint: parseWaypoint(p[p.length - 1]), waypoints: p.slice(-12).map(parseWaypoint) }, 30_000);
}
async function fetchHistoricalFlights(icao24) {
  const cacheKey = `history:${icao24}`;
  const cached = getMemory(cacheKey); if (cached) return cached;
  const end = seconds() - 24 * 60 * 60;
  const begin = end - 3 * 24 * 60 * 60;
  const result = await safeOpenSkyFetch('/flights/aircraft', { icao24: icao24.toLowerCase(), begin, end });
  if (!result.ok || !Array.isArray(result.data) || result.data.length === 0) return setMemory(cacheKey, { available: false, flights: [], error: result.error || null, source: 'opensky.flights.aircraft' }, 6 * 60 * 60_000);
  const flights = result.data.slice(-10).reverse().map((flight) => ({ icao24: flight.icao24, callsign: clean(flight.callsign), departureAirport: clean(flight.estDepartureAirport), arrivalAirport: clean(flight.estArrivalAirport), firstSeen: flight.firstSeen, firstSeenIso: formatIso(flight.firstSeen), lastSeen: flight.lastSeen, lastSeenIso: formatIso(flight.lastSeen) }));
  return setMemory(cacheKey, { available: true, flights, source: 'opensky.flights.aircraft' }, 6 * 60 * 60_000);
}

async function enrichAircraftIdentity(snapshot) {
  const aircraftCache = await readJsonCache('aircraft-cache.json');
  const cached = aircraftCache[snapshot.icao24];
  if (cached) {
    snapshot.registration = cached.registration || null;
    snapshot.aircraftType = cached.aircraftType || null;
    snapshot.aircraftModel = cached.aircraftModel || null;
    snapshot.confidence.aircraft = cached.confidence ?? 0.8;
    snapshot.sources.push('local.aircraft-cache');
  }
  return snapshot;
}

async function enrichRoute(snapshot, historicalFlights) {
  const flightCache = await readJsonCache('flight-cache.json');
  const today = new Date().toISOString().slice(0, 10);
  const key = snapshot.flightNumber ? `${snapshot.flightNumber}-${today}` : null;
  if (key && flightCache[key]) {
    const hit = flightCache[key];
    snapshot.departure = hit.departure || null;
    snapshot.destination = hit.destination || null;
    snapshot.eta = hit.eta || null;
    snapshot.confidence.route = hit.confidence ?? 0.9;
    snapshot.sources.push('local.flight-cache');
    return snapshot;
  }
  const best = historicalFlights?.flights?.find((f) => f.departureAirport && f.arrivalAirport);
  if (best) {
    snapshot.historicalRoute = { departure: best.departureAirport, destination: best.arrivalAirport, firstSeenIso: best.firstSeenIso, lastSeenIso: best.lastSeenIso };
    snapshot.confidence.route = Math.max(snapshot.confidence.route, 0.35);
    snapshot.sources.push('opensky.flights.aircraft');
  }
  return snapshot;
}

function interestingScore(plane) {
  let score = 100 - Math.min(100, plane.distanceKm);
  if (plane.callsign) score += 20;
  if (plane.airline) score += 15;
  if (plane.flightNumber) score += 10;
  if (plane.departure && plane.destination) score += 30;
  if (plane.category && plane.category !== 'No category information') score += 5;
  return Number(score.toFixed(2));
}

async function buildSnapshot(raw, options = {}) {
  const [track, history] = await Promise.all([
    options.track === false ? Promise.resolve({ available: false, waypoints: [] }) : fetchLiveTrack(raw.icao24),
    options.history === false ? Promise.resolve({ available: false, flights: [] }) : fetchHistoricalFlights(raw.icao24)
  ]);
  let snapshot = { ...raw, liveTrack: track, historicalFlights: history };
  snapshot = await enrichAircraftIdentity(snapshot);
  snapshot = await enrichRoute(snapshot, history);
  snapshot.itinerary = {
    flightNumber: snapshot.flightNumber || snapshot.callsign,
    airline: snapshot.airline,
    departure: snapshot.departure,
    destination: snapshot.destination,
    historicalDeparture: snapshot.historicalRoute?.departure || null,
    historicalDestination: snapshot.historicalRoute?.destination || null,
    confidence: snapshot.confidence.route,
    note: snapshot.departure && snapshot.destination ? 'Route came from enrichment cache/provider.' : 'Live OpenSky data does not reliably include departure/destination. Showing historical context when available.'
  };
  snapshot.interestingScore = interestingScore(snapshot);
  return snapshot;
}

async function getNearbySnapshots(req) {
  const lat = Number(req.query.lat); const lon = Number(req.query.lon);
  const radiusKm = Math.min(Number(req.query.radiusKm || 180), 500);
  const limit = Math.min(Number(req.query.limit || 10), 25);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) throw Object.assign(new Error('Provide numeric lat and lon query params.'), { status: 400 });
  const data = await fetchStatesNear(lat, lon, radiusKm);
  const userLocation = { lat, lon };
  const raw = (data?.states || []).map((row) => parseOpenSkyState(row, userLocation)).filter(Boolean).sort((a, b) => a.distanceKm - b.distanceKm);
  const top = raw.slice(0, limit);
  const snapshots = await Promise.all(top.map((plane) => buildSnapshot(plane, { track: req.query.track !== 'false', history: req.query.history !== 'false' })));
  return { snapshots, raw, radiusKm };
}

app.get('/api/nearby-aircraft', async (req, res) => {
  try {
    const { snapshots, raw, radiusKm } = await getNearbySnapshots(req);
    res.json({ aircraft: snapshots, count: raw.length, returned: snapshots.length, searchedRadiusKm: radiusKm, generatedAt: nowIso(), authenticated: Boolean(process.env.OPENSKY_CLIENT_ID && process.env.OPENSKY_CLIENT_SECRET) });
  } catch (error) { res.status(error.status || 500).json({ error: error.message, detail: error.detail || null }); }
});

app.get('/api/closest-plane', async (req, res) => {
  try {
    const { snapshots, raw, radiusKm } = await getNearbySnapshots({ ...req, query: { ...req.query, limit: req.query.limit || 10 } });
    const closest = snapshots[0] || null;
    res.json({ closest, nearby: raw.slice(0, 10), count: raw.length, searchedRadiusKm: radiusKm, generatedAt: nowIso(), authenticated: Boolean(process.env.OPENSKY_CLIENT_ID && process.env.OPENSKY_CLIENT_SECRET) });
  } catch (error) { res.status(error.status || 500).json({ error: error.message, detail: error.detail || null }); }
});

app.get('/api/interesting-aircraft', async (req, res) => {
  try {
    const { snapshots, raw, radiusKm } = await getNearbySnapshots({ ...req, query: { ...req.query, limit: req.query.limit || 10 } });
    const ranked = [...snapshots].sort((a, b) => b.interestingScore - a.interestingScore);
    res.json({ aircraft: ranked, best: ranked[0] || null, count: raw.length, searchedRadiusKm: radiusKm, generatedAt: nowIso() });
  } catch (error) { res.status(error.status || 500).json({ error: error.message, detail: error.detail || null }); }
});

app.get('/api/aircraft/:icao24/details', async (req, res) => {
  try {
    const icao24 = req.params.icao24.toLowerCase();
    const [track, history] = await Promise.all([fetchLiveTrack(icao24), fetchHistoricalFlights(icao24)]);
    const aircraftCache = await readJsonCache('aircraft-cache.json');
    res.json({ icao24, cachedAircraft: aircraftCache[icao24] || null, liveTrack: track, historicalFlights: history, generatedAt: nowIso() });
  } catch (error) { res.status(error.status || 500).json({ error: error.message, detail: error.detail || null }); }
});

app.post('/api/cache/aircraft/:icao24', express.json(), async (req, res) => {
  try {
    const icao24 = req.params.icao24.toLowerCase();
    const cache = await readJsonCache('aircraft-cache.json');
    cache[icao24] = { registration: clean(req.body.registration), aircraftType: clean(req.body.aircraftType), aircraftModel: clean(req.body.aircraftModel), confidence: Number(req.body.confidence ?? 0.95), updatedAt: nowIso() };
    await writeJsonCache('aircraft-cache.json', cache);
    res.json({ ok: true, icao24, aircraft: cache[icao24] });
  } catch (error) { res.status(500).json({ error: error.message }); }
});

app.post('/api/cache/flight', express.json(), async (req, res) => {
  try {
    if (!req.body.flightNumber) return res.status(400).json({ error: 'flightNumber is required.' });
    const date = req.body.date || new Date().toISOString().slice(0, 10);
    const key = `${String(req.body.flightNumber).toUpperCase()}-${date}`;
    const cache = await readJsonCache('flight-cache.json');
    cache[key] = { departure: clean(req.body.departure), destination: clean(req.body.destination), eta: clean(req.body.eta), confidence: Number(req.body.confidence ?? 0.95), source: clean(req.body.source) || 'manual', updatedAt: nowIso() };
    await writeJsonCache('flight-cache.json', cache);
    res.json({ ok: true, key, flight: cache[key] });
  } catch (error) { res.status(500).json({ error: error.message }); }
});

app.listen(PORT, () => console.log(`Closest Plane app v3 running at http://localhost:${PORT}`));
