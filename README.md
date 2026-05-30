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
- ADSBDB enrichment for registration, aircraft type/model, airline, and route data when available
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
ADSBDB_ENABLED=true
```

ADSBDB enrichment is enabled by default. Set `ADSBDB_ENABLED=false` to use only OpenSky plus local manual caches.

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
  -d '{"registration":"OY-JYA","aircraftType":"B738","aircraftModel":"Boeing 737-8KN","registeredOwner":"Sunclass Airlines","confidence":0.98}'
```

Add route and flight-specific identity for a known flight/date:

```bash
curl -X POST http://localhost:3000/api/cache/flight \
  -H 'Content-Type: application/json' \
  -d '{"flightNumber":"EXS42KH","date":"2026-05-30","departure":"LCA - Larnaca","destination":"BHX - Birmingham","departureAirport":{"iata":"LCA","icao":"LCLK","name":"Larnaca International Airport","country":"Cyprus"},"destinationAirport":{"iata":"BHX","icao":"EGBB","name":"Birmingham Airport","country":"United Kingdom"},"airline":"Jet2.com Limited (Channel Express)","airlineIcao":"EXS","airlineIata":"LS","aircraftType":"B738","aircraftModel":"Boeing 737-800","registeredOwner":"Jet2.com Limited","marketedFlightNumber":"LS1270","operatingFlightNumber":"Jet2 1270","confidence":0.96,"source":"manual/flightaware-observed"}'
```

## Honest data boundary

OpenSky live state vectors do not reliably contain registration, aircraft type, or live departure/destination. v3 does not fake this. These fields are filled only from ADSBDB or local cache/provider enrichment; otherwise the app keeps them unknown and shows historical OpenSky context separately.
