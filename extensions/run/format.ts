// Adapted from pi-visor 0.2.3; MIT, see ../../LICENSE.visor.
export function truncateArg(value: unknown, max = 60): string {
  const s = String(value ?? "");
  return s.length <= max ? s : s.slice(0, max - 1) + "…";
}

