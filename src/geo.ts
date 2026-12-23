export type Point = { lat: number; lng: number };

export function distanceM(a: Point, b: Point): number {
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLng = (b.lng - a.lng) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * 6_371_000 * Math.asin(Math.min(1, Math.sqrt(h)));
}

const ROAD_FACTOR = 1.3; // streets are longer than the straight line
const SPEED_MPS = 6; // about 22 km/h, a city two-wheeler including signals

export const travelS = (a: Point, b: Point) => (distanceM(a, b) * ROAD_FACTOR) / SPEED_MPS;
