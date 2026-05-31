const $ = (id) => document.getElementById(id);

$('findPlane').addEventListener('click', () => {
  $('status').textContent = 'Getting your location...';

  navigator.geolocation.getCurrentPosition(
    async ({ coords }) => {
      try {
        $('status').textContent = 'Scanning nearby airspace...';
        const params = new URLSearchParams({
          lat: coords.latitude,
          lon: coords.longitude,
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
        $('status').textContent = `Found ${data.count} airborne aircraft nearby. Showing the closest.`;
      } catch (error) {
        $('status').textContent = `Error: ${error.message}`;
      }
    },
    (error) => {
      $('status').textContent = `Location blocked or unavailable: ${error.message}`;
    },
    { enableHighAccuracy: true, timeout: 10000 }
  );
});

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

function renderPlane(plane, meta) {
  const itinerary = plane.itinerary || {};
  const track = plane.liveTrack || {};
  const history = plane.historicalFlights || {};
  const bestHistory = history.flights?.[0];

  $('card').classList.remove('hidden');
  $('flight').textContent = plane.flightNumber || itinerary.flightNumber || plane.callsign || 'Unknown';
  $('distance').textContent = plane.distanceKm;
  $('departure').textContent = fmtAirport(itinerary.departureAirport, itinerary.departure);
  $('destination').textContent = fmtAirport(itinerary.destinationAirport, itinerary.destination);
  $('departureTime').textContent = fmtTimeWithSched(itinerary.actualDepartureIso || plane.actualDepartureIso, itinerary.scheduledDepartureIso || plane.scheduledDepartureIso);
  $('arrivalTime').textContent = fmtTimeWithSched(itinerary.estimatedArrivalIso || plane.estimatedArrivalIso || plane.eta, itinerary.scheduledArrivalIso || plane.scheduledArrivalIso);
  $('flightTime').textContent = [
    fmtDuration(itinerary.remainingFlightTimeMinutes ?? plane.remainingFlightTimeMinutes) ? `${fmtDuration(itinerary.remainingFlightTimeMinutes ?? plane.remainingFlightTimeMinutes)} remaining` : null,
    fmtDuration(itinerary.elapsedFlightTimeMinutes ?? plane.elapsedFlightTimeMinutes) ? `${fmtDuration(itinerary.elapsedFlightTimeMinutes ?? plane.elapsedFlightTimeMinutes)} elapsed` : null,
    fmtDuration(itinerary.totalFlightTimeMinutes ?? plane.totalFlightTimeMinutes) ? `${fmtDuration(itinerary.totalFlightTimeMinutes ?? plane.totalFlightTimeMinutes)} total` : null
  ].filter(Boolean).join(' / ') || '-';
  $('historyRoute').textContent = bestHistory
    ? `${bestHistory.departureAirport || '?'} → ${bestHistory.arrivalAirport || '?'} (${fmtTime(bestHistory.firstSeenIso)})`
    : itinerary.historicalRoute
      ? `${itinerary.historicalRoute.departure || '?'} → ${itinerary.historicalRoute.destination || '?'} (${fmtTime(itinerary.historicalRoute.firstSeenIso)})`
      : 'None found';
  $('airlineLabel').textContent = (plane.confidence?.identity ?? 0) >= 0.8 ? 'Airline' : 'Airline (guess)';
  $('airline').textContent = plane.airline || itinerary.airline || 'Unknown';
  $('operatedAs').textContent = itinerary.operatingFlightNumber || plane.operatingFlightNumber || '-';
  $('registration').textContent = dash(plane.registration);
  $('aircraftType').textContent = dash(plane.aircraftType);
  $('aircraftModel').textContent = dash(plane.aircraftModel);
  $('registeredOwner').textContent = dash(plane.registeredOwner);
  $('icao24').textContent = dash(plane.icao24);
  $('altitude').textContent = (plane.altitudeFt || plane.altitudeFeet) ? `${(plane.altitudeFt || plane.altitudeFeet).toLocaleString()} ft` : '-';
  $('speed').textContent = plane.speedKnots ? `${plane.speedKnots} kt / ${plane.speedKmh} km/h` : '-';
  $('heading').textContent = (plane.headingDeg ?? plane.headingDegrees) != null ? `${Math.round(plane.headingDeg ?? plane.headingDegrees)}°` : '-';
  $('verticalRate').textContent = plane.verticalRateFpm != null ? `${plane.verticalRateFpm.toLocaleString()} ft/min` : '-';
  $('country').textContent = dash(plane.originCountry);
  $('category').textContent = dash(plane.category);
  $('positionSource').textContent = dash(plane.positionSource);
  $('squawk').textContent = dash(plane.squawk);
  $('lastContact').textContent = fmtTime(plane.lastContactIso);

  renderTrack(track);

  $('snapshotJson').textContent = JSON.stringify(plane, null, 2);
  $('fineprint').textContent = `${itinerary.note || ''} Authenticated OpenSky: ${meta.authenticated ? 'yes' : 'no'}. ADSBDB enrichment: ${meta.providers?.adsbdb ? 'yes' : 'no'}. Generated ${new Date(meta.generatedAt).toLocaleString()}.`;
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
