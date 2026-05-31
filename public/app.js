const $ = (id) => document.getElementById(id);

let appConfig = { location: null, defaultRadiusKm: 180, defaultRefreshMinutes: 2 };
let activeLocation = null;
let activeLocationSource = null;
let refreshTimer = null;

async function loadConfig() {
  try {
    const response = await fetch('/api/config');
    if (!response.ok) throw new Error('Config unavailable');
    appConfig = await response.json();
    if (appConfig.defaultRadiusKm) $('radius').value = appConfig.defaultRadiusKm;
    if (appConfig.defaultRefreshMinutes) $('refreshMinutes').value = appConfig.defaultRefreshMinutes;
    if (appConfig.location) {
      $('status').textContent = `Ready. Using configured location ${appConfig.location.lat.toFixed(4)}, ${appConfig.location.lon.toFixed(4)}.`;
    }
  } catch {
    $('status').textContent = 'Ready.';
  }
}

async function findClosestPlane(location, source) {
  try {
    activeLocation = location;
    activeLocationSource = source;
    $('status').textContent = `Scanning nearby airspace from ${source} location...`;
    const params = new URLSearchParams({
      lat: location.lat,
      lon: location.lon,
      radiusKm: $('radius').value || 180,
      track: 'true',
      history: 'true'
    });

    const response = await fetch(`/api/closest-plane?${params}`);
    const data = await response.json();
    if (!response.ok) throw new Error(data.detail || data.error || 'Request failed');

    if (!data.closest) {
      $('status').textContent = `No airborne aircraft found within ${data.searchedRadiusKm} km.`;
      $('card').classList.add('hidden');
      return;
    }

    renderPlane(data.closest, data);
    $('status').textContent = `Found ${data.count} airborne aircraft near ${data.searchLocation.lat.toFixed(4)}, ${data.searchLocation.lon.toFixed(4)}. Showing the closest.`;
    scheduleRefresh();
  } catch (error) {
    $('status').textContent = `Error: ${error.message}`;
  }
}

function scheduleRefresh() {
  if (refreshTimer) clearTimeout(refreshTimer);
  const minutes = Math.max(1, Number($('refreshMinutes').value || 2));
  refreshTimer = setTimeout(() => {
    if (activeLocation) findClosestPlane(activeLocation, activeLocationSource || 'configured');
  }, minutes * 60_000);
}

$('refreshMinutes').addEventListener('change', scheduleRefresh);

$('findPlane').addEventListener('click', () => {
  if (appConfig.location) {
    findClosestPlane(appConfig.location, 'configured');
    return;
  }

  $('status').textContent = 'Getting your location...';

  navigator.geolocation.getCurrentPosition(
    ({ coords }) => findClosestPlane({ lat: coords.latitude, lon: coords.longitude }, 'browser'),
    (error) => {
      $('status').textContent = `Location blocked or unavailable: ${error.message}`;
    },
    { enableHighAccuracy: true, timeout: 10000 }
  );
});

loadConfig();

function dash(value) {
  return value == null || value === '' ? '-' : value;
}

function fmtTime(iso) {
  return iso ? new Date(iso).toLocaleString() : '-';
}

function fmtTimeWithSched(actual, scheduled) {
  if (actual) return scheduled ? `${fmtTime(actual)} (sched ${fmtTime(scheduled)})` : fmtTime(actual);
  if (scheduled) return `sched ${fmtTime(scheduled)}`;
  return '-';
}

function fmtDuration(minutes) {
  if (minutes == null || Number.isNaN(Number(minutes))) return null;
  const total = Math.max(0, Math.round(Number(minutes)));
  const hours = Math.floor(total / 60);
  const mins = total % 60;
  return hours ? `${hours}h ${String(mins).padStart(2, '0')}m` : `${mins}m`;
}

function fmtAirport(airport, fallback) {
  if (!airport) return fallback || 'Unknown';
  const code = airport.iata || airport.icao;
  return [code, airport.name].filter(Boolean).join(' - ') || fallback || 'Unknown';
}

function setOptionalImage(id, url) {
  const img = $(id);
  if (!url) {
    img.classList.add('hidden');
    img.removeAttribute('src');
    return;
  }
  img.src = url;
  img.classList.remove('hidden');
}

function renderPhotoLinks(links) {
  const container = $('photoLinks');
  container.innerHTML = '';
  if (!links?.length) {
    const note = document.createElement('span');
    note.textContent = 'No exact registration photo source available.';
    container.appendChild(note);
    return;
  }
  for (const link of links || []) {
    const anchor = document.createElement('a');
    anchor.href = link.url;
    anchor.target = '_blank';
    anchor.rel = 'noopener noreferrer';
    anchor.textContent = link.label;
    container.appendChild(anchor);
  }
}

function renderPlane(plane, meta) {
  const publicData = plane.public || {};
  const itinerary = plane.itinerary || {};
  const track = plane.liveTrack || {};
  const history = plane.historicalFlights || {};
  const bestHistory = history.flights?.[0];

  $('card').classList.remove('hidden');
  $('flight').textContent = publicData.flightNumber || plane.flightNumber || itinerary.flightNumber || plane.callsign || 'Unknown';
  $('distance').textContent = plane.distanceKm;
  $('departure').textContent = fmtAirport(publicData.departureAirport, publicData.departure);
  $('destination').textContent = fmtAirport(publicData.destinationAirport, publicData.destination);
  $('remainingFlightTime').textContent = fmtDuration(publicData.remainingFlightTimeMinutes) || '-';
  $('airline').textContent = publicData.airline || 'Unknown airline';
  $('registration').textContent = dash(publicData.registration);
  $('aircraftType').textContent = dash(publicData.aircraftType);
  $('aircraftModel').textContent = dash(publicData.aircraftModel);
  $('altitude').textContent = publicData.altitudeFt ? `${publicData.altitudeFt.toLocaleString()} ft` : '-';
  $('speed').textContent = publicData.speedKnots ? `${publicData.speedKnots} kt / ${publicData.speedKmh} km/h` : '-';
  $('verticalRate').textContent = publicData.verticalRateFpm != null ? `${publicData.verticalRateFpm.toLocaleString()} ft/min` : '-';
  $('lastContact').textContent = fmtTime(publicData.lastContactIso || plane.lastContactIso);
  $('heading').textContent = track.lastWaypoint?.trueTrack != null ? Math.round(track.lastWaypoint.trueTrack) + '°' : '-';
  setOptionalImage('airlineLogo', publicData.airlineLogoUrl);
  setOptionalImage('aircraftPhoto', publicData.aircraftPhotoUrl);
  renderPhotoLinks(publicData.aircraftPhotoLinks);

  renderTrack(track);

  $('snapshotJson').textContent = JSON.stringify(plane, null, 2);
  $('fineprint').textContent = `${publicData.note || itinerary.note || ''} Authenticated OpenSky: ${meta.authenticated ? 'yes' : 'no'}. ADSBDB enrichment: ${meta.providers?.adsbdb ? 'yes' : 'no'}. Generated ${new Date(meta.generatedAt).toLocaleString()}.`;
}

function renderTrack(track) {
  const list = $('waypoints');
  list.innerHTML = '';

  if (!track.available) {
    $('trackSummary').textContent = track.error ? `No live track available: ${track.error}` : 'No live track available.';
    return;
  }

  $('trackSummary').textContent = `${track.waypointCount} waypoints. Track window: ${fmtTime(track.startTimeIso)} → ${fmtTime(track.endTimeIso)}.`;

  for (const point of track.waypoints || []) {
    const li = document.createElement('li');
    li.textContent = `${fmtTime(point.timeIso)} · ${point.latitude?.toFixed(4)}, ${point.longitude?.toFixed(4)} · ${point.baroAltitudeFeet ? point.baroAltitudeFeet.toLocaleString() + ' ft' : 'alt unknown'} · ${point.trueTrack != null ? Math.round(point.trueTrack) + '°' : 'heading unknown'}`;
    list.appendChild(li);
  }
}
