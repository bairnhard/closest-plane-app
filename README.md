# Closest Plane App v3

A local aircraft data-collection app. The browser UI is intentionally still simple; v3 focuses on the backend data pipeline.

## What v3 adds

- Canonical `AircraftSnapshot` object
- `/api/nearby-aircraft` for enriched nearby aircraft snapshots
- `/api/closest-plane` preserved for the existing UI
- `/api/interesting-aircraft` for ranked aircraft worth showing later on a wall display
- `/api/aircraft/:icao24/details` for deeper track/history inspection
- Callsign normalization, e.g. `SAS790 -> SK790`
- Airline ICAO/IATA/name mapping for common carriers
- Live OpenSky state-vector collection with `extended=1`
- Live track collection
- Historical OpenSky route context where available
- Memory cache for short-lived API calls
- Local JSON caches for slow-changing aircraft identity and flight route overrides
- Manual cache endpoints for enrichment when you know the truth from another source

## Run

```bash
npm install
npm start
```

Open `http://localhost:3000` and allow browser location access.

## Optional OpenSky OAuth

Create an OpenSky API client, then add these to `.env`:

```bash
OPENSKY_CLIENT_ID=your_client_id
OPENSKY_CLIENT_SECRET=your_client_secret
PORT=3000
CACHE_DIR=.cache
```

## Key endpoints

```bash
GET /api/nearby-aircraft?lat=48.1&lon=11.6&radiusKm=120&limit=10
GET /api/closest-plane?lat=48.1&lon=11.6&radiusKm=120
GET /api/interesting-aircraft?lat=48.1&lon=11.6&radiusKm=120&limit=10
GET /api/aircraft/45ab21/details
```

## Manual enrichment endpoints

Add aircraft identity:

```bash
curl -X POST http://localhost:3000/api/cache/aircraft/45ab21 \
  -H 'Content-Type: application/json' \
  -d '{"registration":"OY-JYA","aircraftType":"B738","aircraftModel":"Boeing 737-8KN","confidence":0.98}'
```

Add route for a known flight/date:

```bash
curl -X POST http://localhost:3000/api/cache/flight \
  -H 'Content-Type: application/json' \
  -d '{"flightNumber":"SK790","date":"2026-05-30","departure":"OLB","destination":"CPH","confidence":0.98,"source":"manual/fr24-observed"}'
```

## Honest data boundary

OpenSky live state vectors do not reliably contain live departure/destination. v3 does not fake this. Route fields are filled only from cache/provider enrichment; otherwise the app keeps them unknown and shows historical OpenSky context separately.
