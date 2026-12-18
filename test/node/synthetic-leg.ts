// Deterministic road-like synthetic leg for sizing tests: invented coordinates, no real data.
// A heading random walk (persistent turns, occasional sharp corners) with ~46 m steps.
export function syntheticLeg(n = 12_000, stepM = 46): { lat: number; lon: number }[] {
  let seed = 12345;
  const rnd = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const gauss = () => Math.sqrt(-2 * Math.log(1 - rnd())) * Math.cos(2 * Math.PI * rnd());
  const target = 0.6; // overall bearing, radians from east towards north
  let heading = target;
  let lat = 41.0;
  let lon = -82.0;
  const out = [{ lat, lon }];
  for (let i = 1; i < n; i++) {
    heading += (target - heading) * 0.01 + gauss() * 0.05 + (rnd() < 0.004 ? gauss() * 0.8 : 0);
    lat += (Math.sin(heading) * stepM) / 111_195;
    lon += (Math.cos(heading) * stepM) / (111_195 * Math.cos((lat * Math.PI) / 180));
    out.push({ lat, lon });
  }
  return out;
}
