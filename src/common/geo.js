const EARTH_RADIUS_KM = 6371;
const ROAD_TORTUOSITY_FACTOR = 1.35;
const DEFAULT_SPEED_KMH = 25;
const MIN_SPEED_KMH = 10;
const MAX_SPEED_KMH = 45;
const PICKUP_HANDOFF_MINUTES = 2;

function toRad(deg) {
  return (deg * Math.PI) / 180;
}

export function haversineKm(lat1, lng1, lat2, lng2) {
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/**
 * Computes a sensible ETA in minutes based on current order status and rider location.
 */
export function calculateEtaMinutes({
  status,
  riderLat,
  riderLng,
  restaurantLat,
  restaurantLng,
  deliveryLat,
  deliveryLng,
  speedKmh,
}) {
  if (status === 'DELIVERED' || status === 'CANCELLED') {
    return 0;
  }

  const effectiveSpeed =
    typeof speedKmh === 'number' && Number.isFinite(speedKmh) && speedKmh > 0
      ? Math.min(MAX_SPEED_KMH, Math.max(MIN_SPEED_KMH, speedKmh))
      : DEFAULT_SPEED_KMH;

  const hasRider = typeof riderLat === 'number' && typeof riderLng === 'number';
  const hasRestaurant = typeof restaurantLat === 'number' && typeof restaurantLng === 'number';
  const hasDelivery = typeof deliveryLat === 'number' && typeof deliveryLng === 'number';

  if (status === 'PICKED_UP' && hasRider && hasDelivery) {
    const roadKm = haversineKm(riderLat, riderLng, deliveryLat, deliveryLng) * ROAD_TORTUOSITY_FACTOR;
    return Math.max(1, Math.round((roadKm / effectiveSpeed) * 60));
  }

  if (status === 'READY' && hasRider && hasRestaurant && hasDelivery) {
    const leg1Km = haversineKm(riderLat, riderLng, restaurantLat, restaurantLng) * ROAD_TORTUOSITY_FACTOR;
    const leg2Km = haversineKm(restaurantLat, restaurantLng, deliveryLat, deliveryLng) * ROAD_TORTUOSITY_FACTOR;
    const travelMin = ((leg1Km + leg2Km) / effectiveSpeed) * 60;
    return Math.max(2, Math.round(travelMin + PICKUP_HANDOFF_MINUTES));
  }

  // Fallback before rider is assigned: restaurant -> customer + prep/dispatch buffer
  if (hasRestaurant && hasDelivery) {
    const roadKm = haversineKm(restaurantLat, restaurantLng, deliveryLat, deliveryLng) * ROAD_TORTUOSITY_FACTOR;
    const travelMin = (roadKm / effectiveSpeed) * 60;
    const prepBuffer = status === 'PLACED' ? 15 : status === 'ACCEPTED' ? 10 : 5;
    return Math.max(3, Math.round(travelMin + prepBuffer));
  }

  return null;
}
