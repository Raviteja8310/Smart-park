export function combineCameraObservations(observations) {
  if (!observations.length) return 'unknown';
  if (observations.includes('occupied')) return 'occupied';
  if (observations.every((state) => state === 'empty')) return 'empty';
  return 'unknown';
}