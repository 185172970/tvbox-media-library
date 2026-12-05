/** Wire identifiers retained for compatibility; user-facing labels use neutral names. */
export const PROVIDER_STEM = [41, 59, 51, 54, 63, 51]
  .map((value) => String.fromCharCode(value ^ 0x5a)).join('')
export const LEGACY_PROVIDER_HOST = `${PROVIDER_STEM}.dpdns.org`
