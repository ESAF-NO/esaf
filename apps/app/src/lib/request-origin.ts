/**
 * Visning av hvor en forespørsel om tilgang kom fra (se `RequestOrigin` i
 * @esaf/core): land og nettleser i ord admin forstår.
 */

/** Cloudflares kode for Tor-nettverket. */
export const TOR = 'T1'

/** Landet på norsk med flagg, for eksempel «🇳🇴 Norge». */
export function countryLabel(code: string): string {
  if (code === TOR) return 'Tor-nettverket'
  let name = code
  try {
    name = new Intl.DisplayNames(['nb'], { type: 'region' }).of(code) ?? code
  } catch {
    // Ukjent kode: vis den som den er.
  }
  const flag = /^[A-Z]{2}$/.test(code)
    ? String.fromCodePoint(...[...code].map((c) => 0x1f1e6 + c.charCodeAt(0) - 65))
    : ''
  return flag ? `${flag} ${name}` : name
}

const browsers: [RegExp, string][] = [
  [/Edg\//, 'Edge'],
  [/OPR\/|Opera/, 'Opera'],
  [/SamsungBrowser\//, 'Samsung Internet'],
  [/Firefox\/|FxiOS\//, 'Firefox'],
  [/Chrome\/|CriOS\//, 'Chrome'],
  [/Safari\//, 'Safari'],
]

const systems: [RegExp, string][] = [
  [/iPhone|iPad|iPod/, 'iOS'],
  [/Android/, 'Android'],
  [/Mac OS X|Macintosh/, 'macOS'],
  [/Windows/, 'Windows'],
  [/CrOS/, 'ChromeOS'],
  [/Linux/, 'Linux'],
]

/**
 * Nettleser og system i korte ord, som «Chrome på macOS». Verktøy uten nettleser
 * (curl, skript) vises med navnet sitt, for de er verdt å legge merke til.
 */
export function describeUserAgent(ua: string): string {
  const browser = browsers.find(([re]) => re.test(ua))?.[1]
  const system = systems.find(([re]) => re.test(ua))?.[1]
  if (browser && system) return `${browser} på ${system}`
  if (browser || system) return (browser ?? system)!
  return ua.split(/[\s/]/)[0] || 'Ukjent'
}

/** Ser User-Agent ut som et verktøy eller skript, ikke en vanlig nettleser? */
export function looksAutomated(ua: string | null): boolean {
  if (!ua) return true
  return (
    !browsers.some(([re]) => re.test(ua)) ||
    /curl|wget|python|node-fetch|axios|Go-http|okhttp|HeadlessChrome|bot|spider/i.test(ua)
  )
}
