import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import fs from 'node:fs/promises';
import path from 'node:path';

const app = express();
const PORT = process.env.PORT || 3000;
const OPENSKY_API = 'https://opensky-network.org/api';
const OPENSKY_TOKEN_URL = 'https://auth.opensky-network.org/auth/realms/opensky-network/protocol/openid-connect/token';
const ADSBDB_API = 'https://api.adsbdb.com/v0';
const ADSBDB_ENABLED = process.env.ADSBDB_ENABLED !== 'false';
const AERODATABOX_API = 'https://aerodatabox.p.rapidapi.com';
const AERODATABOX_ENABLED = Boolean(process.env.AERODATABOX_API_KEY) && process.env.AERODATABOX_ENABLED !== 'false';
const CACHE_DIR = process.env.CACHE_DIR || path.join(process.cwd(), '.cache');
const DEFAULT_LAT = Number(process.env.LAT);
const DEFAULT_LON = Number(process.env.LON);
const DEFAULT_REFRESH_MINUTES = Number(process.env.REFRESH_MINUTES || 2);

app.use(cors());
app.use(express.static('public'));

let cachedToken = null;
let tokenExpiresAt = 0;
const memoryCache = new Map();

const toRad = (deg) => (deg * Math.PI) / 180;
const seconds = () => Math.floor(Date.now() / 1000);
const nowIso = () => new Date().toISOString();
const clean = (value) => {
  if (value == null) return null;
  const cleaned = String(value).trim();
  return cleaned === '' ? null : cleaned;
};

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
  WUK: { name: 'Wizz Air UK', iata: 'W9' },
  FIN: { name: 'Finnair', iata: 'AY' },
  IBE: { name: 'Iberia', iata: 'IB' },
  VLG: { name: 'Vueling', iata: 'VY' },
  EXS: { name: 'Jet2.com', iata: 'LS' },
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
  BFD: { name: 'Bertelsmann "Media Jet"', iata: null },
};

// Reverse map: IATA code → ICAO code, for airlines that broadcast IATA-prefixed callsigns
const IATA_TO_ICAO = Object.fromEntries(
  Object.entries(AIRLINES).filter(([, v]) => v.iata).map(([icao, v]) => [v.iata, icao])
);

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
  const [, prefix, suffix] = match;
  // All-letter suffix means this is likely a registration broadcast as callsign (e.g. VTASR = VT-ASR),
  // not an airline flight number. Digits must be present for a real flight number.
  if (/^[A-Z]+$/.test(suffix)) {
    return { callsign: raw, airlineIcao: null, flightNumber: null, airline: null };
  }
  // ICAO lookup first; fall back to reverse IATA lookup (some aircraft broadcast IATA-prefixed callsigns)
  let airlineIcao = prefix;
  let airline = AIRLINES[prefix] || null;
  if (!airline && IATA_TO_ICAO[prefix]) {
    airlineIcao = IATA_TO_ICAO[prefix];
    airline = AIRLINES[airlineIcao];
  }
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

async function providerFetchJson(url, timeoutMs = 2500) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`Provider request failed: ${response.status}`);
    return response.json();
  } finally {
    clearTimeout(timeout);
  }
}

async function safeProviderFetchJson(url, cacheKey, ttlMs) {
  const cached = getMemory(cacheKey);
  if (cached) return cached;
  try {
    const data = await providerFetchJson(url);
    return setMemory(cacheKey, { ok: true, data, error: null }, ttlMs);
  } catch (error) {
    return setMemory(cacheKey, { ok: false, data: null, error: error.message }, Math.min(ttlMs, 15 * 60_000));
  }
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
    registeredOwner: null,
    aircraftPhotoUrl: null,
    marketedFlightNumber: null,
    operatingFlightNumber: null,
    departureAirport: null,
    departure: null,
    destinationAirport: null,
    destination: null,
    eta: null,
    scheduledDepartureIso: null,
    actualDepartureIso: null,
    scheduledArrivalIso: null,
    estimatedArrivalIso: null,
    elapsedFlightTimeMinutes: null,
    remainingFlightTimeMinutes: null,
    totalFlightTimeMinutes: null,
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
  if (!result.ok || !result.data) return setMemory(cacheKey, { available: false, error: result.error, waypoints: [], source: 'opensky.tracks' }, result.error?.includes('429') ? 10 * 60_000 : 30_000);
  const p = result.data.path || [];
  return setMemory(cacheKey, { available: true, source: 'opensky.tracks', icao24: result.data.icao24, callsign: clean(result.data.callsign || result.data.calllsign), startTime: result.data.startTime ?? null, startTimeIso: formatIso(result.data.startTime), endTime: result.data.endTime ?? null, endTimeIso: formatIso(result.data.endTime), waypointCount: p.length, firstWaypoint: parseWaypoint(p[0]), lastWaypoint: parseWaypoint(p[p.length - 1]), waypoints: p.slice(-12).map(parseWaypoint) }, 30_000);
}
async function fetchHistoricalFlights(icao24) {
  const cacheKey = `history:${icao24}`;
  const cached = getMemory(cacheKey); if (cached) return cached;
  const end = seconds() - 90 * 60;      // 90 min ago — gives OpenSky time to process recent flights
  const begin = end - 22 * 60 * 60;     // 23.5h window — catches the current leg if departed >90min ago
  const result = await safeOpenSkyFetch('/flights/aircraft', { icao24: icao24.toLowerCase(), begin, end });
  if (!result.ok || !Array.isArray(result.data) || result.data.length === 0) return setMemory(cacheKey, { available: false, flights: [], error: result.error || null, source: 'opensky.flights.aircraft' }, 30 * 60_000);
  const flights = result.data.slice(-10).reverse().map((flight) => ({ icao24: flight.icao24, callsign: clean(flight.callsign), departureAirport: clean(flight.estDepartureAirport), arrivalAirport: clean(flight.estArrivalAirport), firstSeen: flight.firstSeen, firstSeenIso: formatIso(flight.firstSeen), lastSeen: flight.lastSeen, lastSeenIso: formatIso(flight.lastSeen) }));
  return setMemory(cacheKey, { available: true, flights, source: 'opensky.flights.aircraft' }, 30 * 60_000);
}

async function fetchAdsbDb(icao24, callsign) {
  if (!ADSBDB_ENABLED) return { available: false, disabled: true, source: 'adsbdb' };
  const modeS = clean(icao24)?.toUpperCase();
  const normalizedCallsign = clean(callsign)?.toUpperCase();
  if (!modeS) return { available: false, source: 'adsbdb' };

  // With callsign: returns aircraft identity + route data if ADSBDB knows the callsign
  if (normalizedCallsign) {
    const result = await safeProviderFetchJson(
      `${ADSBDB_API}/aircraft/${encodeURIComponent(modeS)}?callsign=${encodeURIComponent(normalizedCallsign)}`,
      `adsbdb:${modeS}:${normalizedCallsign}`,
      24 * 60 * 60_000
    );
    if (result.ok && result.data?.response) {
      return { available: true, source: 'adsbdb', ...result.data.response };
    }
  }

  // Fallback: ICAO24 only — always returns aircraft identity even when the callsign is unknown
  const result = await safeProviderFetchJson(
    `${ADSBDB_API}/aircraft/${encodeURIComponent(modeS)}`,
    `adsbdb:${modeS}:-`,
    24 * 60 * 60_000
  );
  if (result.ok && result.data?.response) {
    return { available: true, source: 'adsbdb', ...result.data.response };
  }

  return { available: false, error: result.error || null, source: 'adsbdb' };
}

function normalizeAirport(airport) {
  if (!airport) return null;
  return {
    icao: clean(airport.icao_code),
    iata: clean(airport.iata_code),
    name: clean(airport.name),
    municipality: clean(airport.municipality),
    country: clean(airport.country_name),
    latitude: airport.latitude ?? null,
    longitude: airport.longitude ?? null
  };
}

function displayAirport(airport) {
  if (!airport) return null;
  const code = airport.iata || airport.icao;
  return [code, airport.name].filter(Boolean).join(' - ') || null;
}

function normalizeCachedAirport(airport, fallbackLabel) {
  if (!airport) return null;
  if (typeof airport === 'string') return { icao: clean(airport), iata: null, name: clean(fallbackLabel), municipality: null, country: null, latitude: null, longitude: null };
  return {
    icao: clean(airport.icao),
    iata: clean(airport.iata),
    name: clean(airport.name) || clean(fallbackLabel),
    municipality: clean(airport.municipality),
    country: clean(airport.country),
    latitude: airport.latitude ?? null,
    longitude: airport.longitude ?? null
  };
}

function referenceTimeMs(snapshot) {
  const candidates = [snapshot.timePositionIso, snapshot.lastContactIso, snapshot.timestamp];
  for (const candidate of candidates) {
    const parsed = typeof candidate === 'number' ? candidate : Date.parse(candidate);
    if (Number.isFinite(parsed)) return parsed;
  }
  return Date.now();
}

function aeroDataBoxFlightTimes(flight) {
  return {
    scheduledDeparture: Date.parse(parseAeroDataBoxTime(flight.departure?.scheduledTime)),
    actualDeparture: Date.parse(parseAeroDataBoxTime(flight.departure?.actualTime)),
    scheduledArrival: Date.parse(parseAeroDataBoxTime(flight.arrival?.scheduledTime)),
    estimatedArrival: Date.parse(parseAeroDataBoxTime(flight.arrival?.estimatedTime || flight.arrival?.actualTime))
  };
}

function aeroDataBoxFlightScore(flight, referenceMs) {
  const status = clean(flight.status);
  const activeStatus = ['EnRoute', 'En Route', 'Departed'].includes(status);
  const times = aeroDataBoxFlightTimes(flight);
  const departureMs = Number.isFinite(times.actualDeparture) ? times.actualDeparture : times.scheduledDeparture;
  const arrivalMs = Number.isFinite(times.estimatedArrival) ? times.estimatedArrival : times.scheduledArrival;
  const oneHour = 60 * 60 * 1000;

  // ICAO24 lookups can return stale schedules for the same airframe/callsign.
  // Keep only flights whose timing could plausibly contain the live OpenSky position.
  if (Number.isFinite(departureMs) && departureMs > referenceMs + 2 * oneHour) return null;
  if (Number.isFinite(arrivalMs) && arrivalMs < referenceMs - 4 * oneHour) return null;
  if (Number.isFinite(departureMs) && !Number.isFinite(arrivalMs) && departureMs < referenceMs - 18 * oneHour) return null;
  if (!Number.isFinite(departureMs) && Number.isFinite(arrivalMs) && arrivalMs > referenceMs + 18 * oneHour) return null;

  let score = activeStatus ? 1000 : 0;
  if (Number.isFinite(departureMs) && Number.isFinite(arrivalMs) && departureMs <= referenceMs && referenceMs <= arrivalMs + oneHour) score += 500;
  if (Number.isFinite(departureMs)) score -= Math.abs(referenceMs - departureMs) / oneHour;
  if (Number.isFinite(arrivalMs)) score -= Math.abs(referenceMs - arrivalMs) / (2 * oneHour);
  return score;
}

function selectAeroDataBoxFlight(flights, snapshot) {
  const referenceMs = referenceTimeMs(snapshot);
  return flights
    .map((flight) => ({ flight, score: aeroDataBoxFlightScore(flight, referenceMs) }))
    .filter((candidate) => candidate.score != null)
    .sort((a, b) => b.score - a.score)[0]?.flight || null;
}

function isPlausibleAeroDataBoxFlight(flight, snapshot) {
  return aeroDataBoxFlightScore(flight, referenceTimeMs(snapshot)) != null;
}

async function fetchAeroDataBox(icao24) {
  if (!AERODATABOX_ENABLED) return { available: false, disabled: true, source: 'aerodatabox' };
  const modeS = clean(icao24)?.toLowerCase();
  if (!modeS) return { available: false, source: 'aerodatabox' };
  const cacheKey = `aerodatabox:${modeS}`;
  const cached = getMemory(cacheKey);
  if (cached) return cached;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 3000);
  try {
    const response = await fetch(`${AERODATABOX_API}/flights/icao24/${encodeURIComponent(modeS)}`, {
      signal: controller.signal,
      headers: { 'x-rapidapi-host': 'aerodatabox.p.rapidapi.com', 'x-rapidapi-key': process.env.AERODATABOX_API_KEY }
    });
    clearTimeout(timeout);
    if (response.status === 404) return setMemory(cacheKey, { available: false, source: 'aerodatabox' }, 5 * 60_000);
    if (!response.ok) throw new Error(`AeroDataBox ${response.status}`);
    const data = await response.json();
    const flights = Array.isArray(data) ? data : (data.flights || []);
    if (flights.length === 0) return setMemory(cacheKey, { available: false, source: 'aerodatabox' }, 5 * 60_000);
    return setMemory(cacheKey, { available: true, source: 'aerodatabox', flights }, 5 * 60_000);
  } catch (error) {
    clearTimeout(timeout);
    const ttl = error.message?.includes('429') ? 15 * 60_000 : 2 * 60_000;
    return setMemory(cacheKey, { available: false, error: error.message, source: 'aerodatabox' }, ttl);
  }
}

function normalizeAeroDataBoxAirport(airport) {
  if (!airport) return null;
  return {
    icao: clean(airport.icao),
    iata: clean(airport.iata),
    name: clean(airport.shortName || airport.name),
    municipality: clean(airport.municipalityName),
    country: clean(airport.countryCode),
    latitude: airport.location?.lat ?? null,
    longitude: airport.location?.lon ?? null
  };
}

function parseAeroDataBoxTime(timeObj) {
  if (!timeObj) return null;
  const t = timeObj.utc || timeObj.local;
  if (!t) return null;
  try { return new Date(t).toISOString(); } catch { return null; }
}

async function enrichFromAeroDataBox(snapshot) {
  const data = await fetchAeroDataBox(snapshot.icao24);
  snapshot.aeroDataBoxEnrichment = data;
  if (!data.available) return snapshot;
  const cachedFlight = data.flight && isPlausibleAeroDataBoxFlight(data.flight, snapshot) ? data.flight : null;
  const f = cachedFlight || selectAeroDataBoxFlight(data.flights || [], snapshot);
  if (!f) {
    snapshot.aeroDataBoxEnrichment = { ...data, available: false, rejected: 'No temporally plausible flight for current live position.' };
    return snapshot;
  }
  snapshot.aeroDataBoxEnrichment = { ...data, flight: f };

  if (f.departure?.airport) {
    const origin = normalizeAeroDataBoxAirport(f.departure.airport);
    snapshot.departureAirport = origin;
    snapshot.departure = displayAirport(origin);
    snapshot.scheduledDepartureIso = parseAeroDataBoxTime(f.departure.scheduledTime) || snapshot.scheduledDepartureIso;
    snapshot.actualDepartureIso = parseAeroDataBoxTime(f.departure.actualTime) || snapshot.actualDepartureIso;
  }

  if (f.arrival?.airport) {
    const destination = normalizeAeroDataBoxAirport(f.arrival.airport);
    snapshot.destinationAirport = destination;
    snapshot.destination = displayAirport(destination);
    snapshot.scheduledArrivalIso = parseAeroDataBoxTime(f.arrival.scheduledTime) || snapshot.scheduledArrivalIso;
    snapshot.estimatedArrivalIso = parseAeroDataBoxTime(f.arrival.estimatedTime || f.arrival.actualTime) || snapshot.estimatedArrivalIso;
  }

  if (f.airline) {
    snapshot.airline = clean(f.airline.name) || snapshot.airline;
    snapshot.airlineIcao = clean(f.airline.icao) || snapshot.airlineIcao;
    snapshot.airlineIata = clean(f.airline.iata) || snapshot.airlineIata;
  }

  if (f.number) snapshot.marketedFlightNumber = snapshot.marketedFlightNumber || clean(f.number)?.replace(/\s+/g, '');
  if (f.aircraft?.reg) snapshot.registration = snapshot.registration || clean(f.aircraft.reg);

  if (snapshot.departure || snapshot.destination) {
    snapshot.confidence.route = Math.max(snapshot.confidence.route, 0.9);
    snapshot.sources.push('aerodatabox');
  }

  return snapshot;
}

async function enrichFromAdsbDb(snapshot) {
  const data = await fetchAdsbDb(snapshot.icao24, snapshot.callsign);
  snapshot.providerEnrichment = data;

  const aircraft = data.aircraft;
  if (aircraft) {
    snapshot.registration = snapshot.registration || clean(aircraft.registration);
    snapshot.aircraftType = snapshot.aircraftType || clean(aircraft.icao_type);
    snapshot.aircraftModel = snapshot.aircraftModel || clean([aircraft.manufacturer, aircraft.type].filter(Boolean).join(' '));
    snapshot.registeredOwner = snapshot.registeredOwner || clean(aircraft.registered_owner);
    snapshot.aircraftPhotoUrl = snapshot.aircraftPhotoUrl || clean(aircraft.url_photo);
    snapshot.confidence.aircraft = Math.max(snapshot.confidence.aircraft, 0.85);
    snapshot.sources.push('adsbdb.aircraft');
  }

  const routeAirline = data.flightroute?.airline || data.airline;
  if (routeAirline) {
    snapshot.airlineIcao = snapshot.airlineIcao || clean(routeAirline.icao);
    snapshot.airlineIata = snapshot.airlineIata || clean(routeAirline.iata);
    snapshot.airline = snapshot.airline || clean(routeAirline.name);
    snapshot.confidence.identity = Math.max(snapshot.confidence.identity, 0.82);
  }

  const routeOrigin = data.origin || data.flightroute?.origin;
  const routeDestination = data.destination || data.flightroute?.destination;
  if (routeOrigin || routeDestination) {
    const origin = normalizeAirport(routeOrigin);
    const destination = normalizeAirport(routeDestination);
    snapshot.departureAirport = snapshot.departureAirport || origin;
    snapshot.destinationAirport = snapshot.destinationAirport || destination;
    snapshot.departure = snapshot.departure || displayAirport(origin);
    snapshot.destination = snapshot.destination || displayAirport(destination);
    snapshot.confidence.route = Math.max(snapshot.confidence.route, 0.72);
    snapshot.sources.push('adsbdb.callsign');
  }

  return snapshot;
}

async function enrichAircraftIdentity(snapshot) {
  const aircraftCache = await readJsonCache('aircraft-cache.json');
  const cached = aircraftCache[snapshot.icao24];
  if (cached) {
    snapshot.registration = cached.registration || snapshot.registration || null;
    snapshot.aircraftType = cached.aircraftType || snapshot.aircraftType || null;
    snapshot.aircraftModel = cached.aircraftModel || snapshot.aircraftModel || null;
    snapshot.registeredOwner = cached.registeredOwner || snapshot.registeredOwner || null;
    snapshot.aircraftPhotoUrl = cached.aircraftPhotoUrl || snapshot.aircraftPhotoUrl || null;
    snapshot.confidence.aircraft = Math.max(snapshot.confidence.aircraft, cached.confidence ?? 0.8);
    snapshot.sources.push('local.aircraft-cache');
  }
  return snapshot;
}

function flightCacheIdentifiers(snapshot) {
  const values = [snapshot.flightNumber, snapshot.callsign, snapshot.marketedFlightNumber, snapshot.operatingFlightNumber].filter(Boolean);
  const aliases = [];

  for (const value of values) {
    const normalized = clean(value)?.replace(/[^0-9A-Z]/gi, '').toUpperCase();
    if (!normalized) continue;
    aliases.push(normalized);

    const iataMatch = normalized.match(/^([A-Z]{2})(\d+)([A-Z])$/);
    if (iataMatch) {
      aliases.push(`${iataMatch[1]}${iataMatch[2]}`);
      const airlineIcao = IATA_TO_ICAO[iataMatch[1]];
      if (airlineIcao) {
        aliases.push(`${airlineIcao}${iataMatch[2]}${iataMatch[3]}`);
        aliases.push(`${airlineIcao}${iataMatch[2]}`);
      }
    }

    const icaoMatch = normalized.match(/^([A-Z]{3})(\d+)([A-Z])$/);
    if (icaoMatch) {
      aliases.push(`${icaoMatch[1]}${icaoMatch[2]}`);
      const airline = AIRLINES[icaoMatch[1]];
      if (airline?.iata) {
        aliases.push(`${airline.iata}${icaoMatch[2]}${icaoMatch[3]}`);
        aliases.push(`${airline.iata}${icaoMatch[2]}`);
      }
    }
  }

  return [...new Set(aliases)];
}

function routeCacheKeys(snapshot) {
  const identifiers = flightCacheIdentifiers(snapshot);
  if (identifiers.length === 0) return [];
  const dates = new Set([
    new Date().toISOString().slice(0, 10),
    snapshot.timePositionIso?.slice(0, 10),
    snapshot.lastContactIso?.slice(0, 10)
  ].filter(Boolean));
  return identifiers.flatMap((identifier) => [
    ...[...dates].map((date) => `${identifier}-${date}`),
    identifier
  ]);
}

function findHistoricalFlightCacheHit(snapshot, flightCache) {
  const identifiers = flightCacheIdentifiers(snapshot);
  if (identifiers.length === 0) return null;
  const currentDates = new Set([
    new Date().toISOString().slice(0, 10),
    snapshot.timePositionIso?.slice(0, 10),
    snapshot.lastContactIso?.slice(0, 10)
  ].filter(Boolean));
  const snapshotDate = snapshot.timePositionIso?.slice(0, 10) || new Date().toISOString().slice(0, 10);
  const candidates = [];

  for (const [key, hit] of Object.entries(flightCache)) {
    for (const identifier of identifiers) {
      const prefix = `${identifier}-`;
      if (!key.startsWith(prefix)) continue;
      const date = key.slice(prefix.length);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
      if (currentDates.has(date) || date > snapshotDate) continue;
      candidates.push({ key, hit, date });
    }
  }

  candidates.sort((a, b) => b.date.localeCompare(a.date));
  return candidates[0] || null;
}

function applyFlightCacheHit(snapshot, hit) {
  const departureAirport = normalizeCachedAirport(hit.departureAirport, hit.departure);
  const destinationAirport = normalizeCachedAirport(hit.destinationAirport, hit.destination);

  snapshot.departureAirport = departureAirport || snapshot.departureAirport || null;
  snapshot.destinationAirport = destinationAirport || snapshot.destinationAirport || null;
  snapshot.departure = clean(hit.departure) || displayAirport(departureAirport) || snapshot.departure || null;
  snapshot.destination = clean(hit.destination) || displayAirport(destinationAirport) || snapshot.destination || null;
  snapshot.eta = clean(hit.eta) || snapshot.eta || null;
  snapshot.scheduledDepartureIso = clean(hit.scheduledDepartureIso) || snapshot.scheduledDepartureIso || null;
  snapshot.actualDepartureIso = clean(hit.actualDepartureIso) || snapshot.actualDepartureIso || null;
  snapshot.scheduledArrivalIso = clean(hit.scheduledArrivalIso) || snapshot.scheduledArrivalIso || null;
  snapshot.estimatedArrivalIso = clean(hit.estimatedArrivalIso) || snapshot.estimatedArrivalIso || snapshot.eta || null;
  snapshot.elapsedFlightTimeMinutes = hit.elapsedFlightTimeMinutes ?? snapshot.elapsedFlightTimeMinutes ?? null;
  snapshot.remainingFlightTimeMinutes = hit.remainingFlightTimeMinutes ?? snapshot.remainingFlightTimeMinutes ?? null;
  snapshot.totalFlightTimeMinutes = hit.totalFlightTimeMinutes ?? snapshot.totalFlightTimeMinutes ?? null;

  snapshot.airline = clean(hit.airline) || snapshot.airline || null;
  snapshot.airlineIcao = clean(hit.airlineIcao) || snapshot.airlineIcao || null;
  snapshot.airlineIata = clean(hit.airlineIata) || snapshot.airlineIata || null;
  snapshot.registration = clean(hit.registration) || snapshot.registration || null;
  snapshot.aircraftType = clean(hit.aircraftType) || snapshot.aircraftType || null;
  snapshot.aircraftModel = clean(hit.aircraftModel) || snapshot.aircraftModel || null;
  snapshot.registeredOwner = clean(hit.registeredOwner) || snapshot.registeredOwner || null;
  snapshot.marketedFlightNumber = clean(hit.marketedFlightNumber) || snapshot.marketedFlightNumber || null;
  snapshot.operatingFlightNumber = clean(hit.operatingFlightNumber) || snapshot.operatingFlightNumber || null;

  if (hit.airline || hit.airlineIcao || hit.airlineIata) snapshot.confidence.identity = Math.max(snapshot.confidence.identity, hit.identityConfidence ?? hit.confidence ?? 0.9);
  if (hit.aircraftType || hit.aircraftModel) snapshot.confidence.aircraft = Math.max(snapshot.confidence.aircraft, hit.aircraftConfidence ?? hit.confidence ?? 0.9);
  if (snapshot.departure || snapshot.destination) snapshot.confidence.route = Math.max(snapshot.confidence.route, hit.routeConfidence ?? hit.confidence ?? 0.9);

  snapshot.sources.push(hit.source ? `local.flight-cache:${hit.source}` : 'local.flight-cache');
  return snapshot;
}

function applyHistoricalFlightCacheHit(snapshot, match) {
  const { hit, date } = match;
  const departureAirport = normalizeCachedAirport(hit.departureAirport, hit.departure);
  const destinationAirport = normalizeCachedAirport(hit.destinationAirport, hit.destination);
  snapshot.historicalRoute = {
    departure: clean(hit.departure) || displayAirport(departureAirport),
    destination: clean(hit.destination) || displayAirport(destinationAirport),
    departureAirport,
    destinationAirport,
    firstSeenIso: hit.firstSeenIso || `${date}T00:00:00.000Z`,
    lastSeenIso: hit.lastSeenIso || null,
    aircraftType: clean(hit.aircraftType),
    aircraftModel: clean(hit.aircraftModel),
    airline: clean(hit.airline),
    marketedFlightNumber: clean(hit.marketedFlightNumber),
    operatingFlightNumber: clean(hit.operatingFlightNumber),
    scheduledDepartureIso: clean(hit.scheduledDepartureIso),
    actualDepartureIso: clean(hit.actualDepartureIso),
    scheduledArrivalIso: clean(hit.scheduledArrivalIso),
    estimatedArrivalIso: clean(hit.estimatedArrivalIso) || clean(hit.eta),
    elapsedFlightTimeMinutes: hit.elapsedFlightTimeMinutes ?? null,
    totalFlightTimeMinutes: hit.totalFlightTimeMinutes ?? null,
    source: clean(hit.source) || 'manual',
    note: 'Historical route cache entry; not treated as the current live route.'
  };
  snapshot.confidence.route = Math.max(snapshot.confidence.route, hit.historicalConfidence ?? 0.25);
  snapshot.sources.push(hit.source ? `local.flight-cache:${hit.source}:historical` : 'local.flight-cache:historical');
  return snapshot;
}

async function enrichRoute(snapshot, historicalFlights) {
  const flightCache = await readJsonCache('flight-cache.json');
  const key = routeCacheKeys(snapshot).find((candidate) => flightCache[candidate]);
  if (key) {
    return applyFlightCacheHit(snapshot, flightCache[key]);
  }
  const historicalCacheHit = findHistoricalFlightCacheHit(snapshot, flightCache);
  if (historicalCacheHit) {
    snapshot = applyHistoricalFlightCacheHit(snapshot, historicalCacheHit);
  }
  const best = historicalFlights?.flights?.find((f) => f.departureAirport && f.arrivalAirport);
  if (best) {
    const ageSeconds = best.firstSeen ? seconds() - best.firstSeen : Infinity;
    const isCurrentLeg = ageSeconds < 24 * 60 * 60;
    if (isCurrentLeg && !snapshot.departure) {
      // Recent enough to be the current flight leg — use as live route (ICAO codes only)
      snapshot.departure = best.departureAirport;
      snapshot.destination = best.arrivalAirport;
      snapshot.confidence.route = Math.max(snapshot.confidence.route, 0.6);
      snapshot.sources.push('opensky.flights.recent');
    } else {
      snapshot.historicalRoute = { departure: best.departureAirport, destination: best.arrivalAirport, firstSeenIso: best.firstSeenIso, lastSeenIso: best.lastSeenIso };
      snapshot.confidence.route = Math.max(snapshot.confidence.route, 0.35);
      snapshot.sources.push('opensky.flights.aircraft');
    }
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

function minutesUntil(iso, fromMs = Date.now()) {
  if (!iso) return null;
  const time = Date.parse(iso);
  if (!Number.isFinite(time)) return null;
  return Math.max(0, Math.round((time - fromMs) / 60_000));
}

function formatPublicFlightNumber(flightNumber) {
  const value = clean(flightNumber);
  if (!value) return null;
  const match = value.match(/^([A-Z]{2})([0-9A-Z]+)$/);
  return match ? `${match[1]}-${match[2]}` : value;
}

function isUsableAirlineName(name) {
  const value = clean(name);
  return Boolean(value && !/unknown|private owner/i.test(value));
}

function airlineLogoUrl(snapshot) {
  if (!snapshot.airlineIata || !isUsableAirlineName(snapshot.airline) || snapshot.confidence.identity < 0.8) return null;
  return `https://images.kiwi.com/airlines/64x64/${encodeURIComponent(snapshot.airlineIata.toUpperCase())}.png`;
}

function aircraftPhotoLinks(registration) {
  const reg = clean(registration)?.toUpperCase();
  if (!reg) return [];
  return [
    { label: 'JetPhotos', url: `https://www.jetphotos.com/registration/${encodeURIComponent(reg)}` },
    { label: 'Planespotters', url: `https://www.planespotters.net/photos/reg/${encodeURIComponent(reg)}` },
    { label: 'AirHistory', url: `https://www.airhistory.net/registration/${encodeURIComponent(reg)}` }
  ];
}

function hasStrictCurrentRoute(snapshot) {
  if (!snapshot.departure || !snapshot.destination || snapshot.confidence.route < 0.9) return false;
  return snapshot.sources.some((source) => source === 'aerodatabox' || source.startsWith('local.flight-cache'));
}

function buildPublicSnapshot(snapshot) {
  const routeVerified = hasStrictCurrentRoute(snapshot);
  const airlineVerified = isUsableAirlineName(snapshot.airline) && snapshot.confidence.identity >= 0.8;
  const arrivalIso = snapshot.estimatedArrivalIso || snapshot.scheduledArrivalIso;
  const remainingFlightTimeMinutes = routeVerified && arrivalIso ? snapshot.remainingFlightTimeMinutes : null;

  return {
    flightNumber: airlineVerified ? formatPublicFlightNumber(snapshot.marketedFlightNumber || snapshot.flightNumber) : clean(snapshot.callsign),
    airline: airlineVerified ? snapshot.airline : null,
    airlineLogoUrl: airlineVerified ? airlineLogoUrl(snapshot) : null,
    departure: routeVerified ? snapshot.departure : null,
    departureAirport: routeVerified ? snapshot.departureAirport : null,
    destination: routeVerified ? snapshot.destination : null,
    destinationAirport: routeVerified ? snapshot.destinationAirport : null,
    altitudeFt: snapshot.altitudeFt ?? snapshot.altitudeFeet ?? null,
    speedKnots: snapshot.speedKnots ?? null,
    speedKmh: snapshot.speedKmh ?? null,
    verticalRateFpm: snapshot.verticalRateFpm ?? null,
    remainingFlightTimeMinutes,
    aircraftPhotoUrl: clean(snapshot.aircraftPhotoUrl),
    aircraftPhotoLinks: aircraftPhotoLinks(snapshot.registration),
    registration: clean(snapshot.registration),
    aircraftType: clean(snapshot.aircraftType),
    aircraftModel: clean(snapshot.aircraftModel),
    lastContactIso: snapshot.lastContactIso,
    verified: {
      airline: airlineVerified,
      route: routeVerified,
      remainingFlightTime: routeVerified && remainingFlightTimeMinutes != null,
      telemetry: true,
      aircraft: snapshot.confidence.aircraft >= 0.8
    },
    note: routeVerified ? 'Strict view: route and timing passed provider freshness checks.' : 'Strict view: route/timing hidden because no current verified source was available.'
  };
}

async function buildSnapshot(raw, options = {}) {
  const [track, history] = await Promise.all([
    options.track === false ? Promise.resolve({ available: false, waypoints: [] }) : fetchLiveTrack(raw.icao24),
    options.history === false ? Promise.resolve({ available: false, flights: [] }) : fetchHistoricalFlights(raw.icao24)
  ]);
  let snapshot = { ...raw, liveTrack: track, historicalFlights: history };
  snapshot = await enrichFromAdsbDb(snapshot);
  snapshot = await enrichFromAeroDataBox(snapshot);  // overrides ADSBDB route with live data
  snapshot = await enrichAircraftIdentity(snapshot);
  snapshot = await enrichRoute(snapshot, history);
  snapshot.estimatedArrivalIso = snapshot.estimatedArrivalIso || snapshot.eta;
  const snapshotReferenceMs = referenceTimeMs(snapshot);
  snapshot.remainingFlightTimeMinutes = minutesUntil(snapshot.estimatedArrivalIso ?? snapshot.scheduledArrivalIso, snapshotReferenceMs) ?? snapshot.remainingFlightTimeMinutes;

  // Derive elapsed and total from timestamps when enrichment didn't supply explicit values
  const departedAt = snapshot.actualDepartureIso ?? snapshot.scheduledDepartureIso;
  if (departedAt && snapshot.elapsedFlightTimeMinutes == null) {
    const elapsed = Math.round((snapshotReferenceMs - Date.parse(departedAt)) / 60_000);
    if (elapsed > 0) snapshot.elapsedFlightTimeMinutes = elapsed;
  }
  if (snapshot.scheduledDepartureIso && snapshot.scheduledArrivalIso && snapshot.totalFlightTimeMinutes == null) {
    const total = Math.round((Date.parse(snapshot.scheduledArrivalIso) - Date.parse(snapshot.scheduledDepartureIso)) / 60_000);
    if (total > 0) snapshot.totalFlightTimeMinutes = total;
  }
  snapshot.itinerary = {
    flightNumber: snapshot.flightNumber || snapshot.callsign,
    airline: snapshot.airline,
    marketedFlightNumber: snapshot.marketedFlightNumber,
    operatingFlightNumber: snapshot.operatingFlightNumber,
    departure: snapshot.departure,
    destination: snapshot.destination,
    departureAirport: snapshot.departureAirport,
    destinationAirport: snapshot.destinationAirport,
    scheduledDepartureIso: snapshot.scheduledDepartureIso,
    actualDepartureIso: snapshot.actualDepartureIso,
    scheduledArrivalIso: snapshot.scheduledArrivalIso,
    estimatedArrivalIso: snapshot.estimatedArrivalIso,
    elapsedFlightTimeMinutes: snapshot.elapsedFlightTimeMinutes,
    remainingFlightTimeMinutes: snapshot.remainingFlightTimeMinutes,
    totalFlightTimeMinutes: snapshot.totalFlightTimeMinutes,
    historicalDeparture: snapshot.historicalRoute?.departure || null,
    historicalDestination: snapshot.historicalRoute?.destination || null,
    historicalRoute: snapshot.historicalRoute || null,
    confidence: snapshot.confidence.route,
    note: snapshot.departure && snapshot.destination ? 'Route came from enrichment cache/provider.' : 'Live OpenSky data does not reliably include departure/destination. Showing historical context when available.'
  };
  snapshot.public = buildPublicSnapshot(snapshot);
  snapshot.interestingScore = interestingScore(snapshot);
  return snapshot;
}

function parseLocationParams(req) {
  const lat = req.query.lat == null ? DEFAULT_LAT : Number(req.query.lat);
  const lon = req.query.lon == null ? DEFAULT_LON : Number(req.query.lon);
  const radiusKm = Math.min(Number(req.query.radiusKm || 180), 500);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) throw Object.assign(new Error('Provide numeric lat and lon query params, or set LAT and LON in .env.'), { status: 400 });
  return { lat, lon, radiusKm };
}

async function fetchNearbyRaw(lat, lon, radiusKm) {
  const data = await fetchStatesNear(lat, lon, radiusKm);
  const userLocation = { lat, lon };
  return (data?.states || []).map((row) => parseOpenSkyState(row, userLocation)).filter(Boolean).sort((a, b) => a.distanceKm - b.distanceKm);
}

function enrichOptions(req) {
  return { track: req.query.track !== 'false', history: req.query.history !== 'false' };
}

function responseMeta(raw, radiusKm, location) {
  return { count: raw.length, searchedRadiusKm: radiusKm, searchLocation: location, generatedAt: nowIso(), authenticated: Boolean(process.env.OPENSKY_CLIENT_ID && process.env.OPENSKY_CLIENT_SECRET), providers: { adsbdb: ADSBDB_ENABLED, aerodatabox: AERODATABOX_ENABLED } };
}

app.get('/api/closest-plane', async (req, res) => {
  try {
    const { lat, lon, radiusKm } = parseLocationParams(req);
    const raw = await fetchNearbyRaw(lat, lon, radiusKm);
    const closest = raw.length ? await buildSnapshot(raw[0], enrichOptions(req)) : null;
    res.json({ closest, nearby: raw.slice(0, 10), ...responseMeta(raw, radiusKm, { lat, lon }) });
  } catch (error) { res.status(error.status || 500).json({ error: error.message, detail: error.detail || null }); }
});

app.get('/api/nearby-aircraft', async (req, res) => {
  try {
    const { lat, lon, radiusKm } = parseLocationParams(req);
    const limit = Math.min(Number(req.query.limit || 10), 25);
    const raw = await fetchNearbyRaw(lat, lon, radiusKm);
    const snapshots = await Promise.all(raw.slice(0, limit).map((p) => buildSnapshot(p, enrichOptions(req))));
    res.json({ aircraft: snapshots, returned: snapshots.length, ...responseMeta(raw, radiusKm, { lat, lon }) });
  } catch (error) { res.status(error.status || 500).json({ error: error.message, detail: error.detail || null }); }
});

app.get('/api/interesting-aircraft', async (req, res) => {
  try {
    const { lat, lon, radiusKm } = parseLocationParams(req);
    const limit = Math.min(Number(req.query.limit || 10), 25);
    const raw = await fetchNearbyRaw(lat, lon, radiusKm);
    const snapshots = await Promise.all(raw.slice(0, limit).map((p) => buildSnapshot(p, enrichOptions(req))));
    const ranked = [...snapshots].sort((a, b) => b.interestingScore - a.interestingScore);
    res.json({ aircraft: ranked, best: ranked[0] || null, ...responseMeta(raw, radiusKm, { lat, lon }) });
  } catch (error) { res.status(error.status || 500).json({ error: error.message, detail: error.detail || null }); }
});

app.get('/api/config', (req, res) => {
  res.json({
    location: Number.isFinite(DEFAULT_LAT) && Number.isFinite(DEFAULT_LON) ? { lat: DEFAULT_LAT, lon: DEFAULT_LON } : null,
    defaultRadiusKm: 180,
    defaultRefreshMinutes: Number.isFinite(DEFAULT_REFRESH_MINUTES) ? DEFAULT_REFRESH_MINUTES : 2
  });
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
    cache[icao24] = {
      registration: clean(req.body.registration),
      aircraftType: clean(req.body.aircraftType),
      aircraftModel: clean(req.body.aircraftModel),
      registeredOwner: clean(req.body.registeredOwner),
      aircraftPhotoUrl: clean(req.body.aircraftPhotoUrl),
      marketedFlightNumber: clean(req.body.marketedFlightNumber),
      operatingFlightNumber: clean(req.body.operatingFlightNumber),
      confidence: Number(req.body.confidence ?? 0.95),
      updatedAt: nowIso()
    };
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
    cache[key] = {
      departure: clean(req.body.departure),
      destination: clean(req.body.destination),
      departureAirport: req.body.departureAirport || null,
      destinationAirport: req.body.destinationAirport || null,
      eta: clean(req.body.eta),
      scheduledDepartureIso: clean(req.body.scheduledDepartureIso),
      actualDepartureIso: clean(req.body.actualDepartureIso),
      scheduledArrivalIso: clean(req.body.scheduledArrivalIso),
      estimatedArrivalIso: clean(req.body.estimatedArrivalIso),
      elapsedFlightTimeMinutes: req.body.elapsedFlightTimeMinutes == null ? null : Number(req.body.elapsedFlightTimeMinutes),
      remainingFlightTimeMinutes: req.body.remainingFlightTimeMinutes == null ? null : Number(req.body.remainingFlightTimeMinutes),
      totalFlightTimeMinutes: req.body.totalFlightTimeMinutes == null ? null : Number(req.body.totalFlightTimeMinutes),
      airline: clean(req.body.airline),
      airlineIcao: clean(req.body.airlineIcao),
      airlineIata: clean(req.body.airlineIata),
      registration: clean(req.body.registration),
      aircraftType: clean(req.body.aircraftType),
      aircraftModel: clean(req.body.aircraftModel),
      registeredOwner: clean(req.body.registeredOwner),
      marketedFlightNumber: clean(req.body.marketedFlightNumber),
      operatingFlightNumber: clean(req.body.operatingFlightNumber),
      confidence: Number(req.body.confidence ?? 0.95),
      identityConfidence: req.body.identityConfidence == null ? null : Number(req.body.identityConfidence),
      aircraftConfidence: req.body.aircraftConfidence == null ? null : Number(req.body.aircraftConfidence),
      routeConfidence: req.body.routeConfidence == null ? null : Number(req.body.routeConfidence),
      source: clean(req.body.source) || 'manual',
      updatedAt: nowIso()
    };
    await writeJsonCache('flight-cache.json', cache);
    res.json({ ok: true, key, flight: cache[key] });
  } catch (error) { res.status(500).json({ error: error.message }); }
});

app.listen(PORT, () => console.log(`Closest Plane app v3 running at http://localhost:${PORT}`));
