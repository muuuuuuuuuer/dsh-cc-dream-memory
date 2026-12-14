// The one place the plugin writes a warning.
export function warn(scope, error) {
  try {
    // eslint-disable-next-line no-console
    console.warn(`[cc-memory] ${scope}:`, error?.message ?? error);
  } catch {
    // stderr may be unavailable
  }
}
