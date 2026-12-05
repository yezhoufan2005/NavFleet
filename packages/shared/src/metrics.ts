/**
 * Formatting for vehicle metrics whose precision must be identical everywhere a reading is shown.
 *
 * Shared precision prevents one charge sample from reading as two different numbers in
 * live chips and low-battery messages. Both the backend rule engine and the frontend use
 * this DOM-free formatter.
 */

/** SOC is shown to one decimal — the resolution the telemetry actually carries (`15.5`). */
export const SOC_PRECISION = 1;

/** Round to `precision` decimals, dropping a trailing zero so `15.0` reads `15`, not `15.0`. */
const roundTo = (value: number, precision: number): number => {
  const factor = 10 ** precision;
  return Math.round(value * factor) / factor;
};

/**
 * State-of-charge as a percentage string — one decimal, trailing zero dropped (`15.5%`, `82%`),
 * `--` when there is no reading. The one spelling of soc: every chip and the low-battery message
 * route through it, so one vehicle never reads two different numbers on two surfaces.
 */
export const formatSoc = (soc: unknown): string => {
  if (soc === null || soc === undefined || soc === "") {
    return "--";
  }
  const numeric = Number(soc);
  return Number.isFinite(numeric) ? `${roundTo(numeric, SOC_PRECISION)}%` : "--";
};
