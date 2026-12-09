import type { RequestOrigin } from '@esaf/core'
import { getRequest } from '@tanstack/react-start/server'
import { getIP } from 'better-auth/api'
import { auth } from './auth.server.ts'

/**
 * Hvor forespørselen kommer fra, til admin som vurderer en forespørsel om tilgang.
 *
 * - IP-adressen finnes som Better Auth finner den til grensene for innlogging:
 *   den bakerste adressen i `X-Forwarded-For` som ikke er en av mellomleddene
 *   (Cloudflare-tunnelen og Traefik, se `TRUSTED_PROXIES`). Den kan ikke
 *   forfalskes ved å sende headeren selv.
 * - Landet er `CF-IPCountry`, som Cloudflare setter ut fra adressen. Lokalt og
 *   uten Cloudflare mangler det.
 */
export function requestOrigin(): RequestOrigin {
  const request = getRequest()
  return {
    ipAddress: getIP(request, auth.options),
    country: request.headers.get('cf-ipcountry'),
    userAgent: request.headers.get('user-agent'),
  }
}
