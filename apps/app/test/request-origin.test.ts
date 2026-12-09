import { describe, expect, it } from 'vitest'
import { countryLabel, describeUserAgent, looksAutomated } from '../src/lib/request-origin.ts'

const MAC_CHROME =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
const IPHONE_SAFARI =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1'
const WINDOWS_EDGE =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0'

describe('opphavet til en forespørsel', () => {
  it('viser landet på norsk med flagg', () => {
    expect(countryLabel('NO')).toBe('🇳🇴 Norge')
    expect(countryLabel('SE')).toBe('🇸🇪 Sverige')
    expect(countryLabel('T1')).toBe('Tor-nettverket')
  })

  it('beskriver nettleser og system', () => {
    expect(describeUserAgent(MAC_CHROME)).toBe('Chrome på macOS')
    expect(describeUserAgent(IPHONE_SAFARI)).toBe('Safari på iOS')
    expect(describeUserAgent(WINDOWS_EDGE)).toBe('Edge på Windows')
    expect(describeUserAgent('curl/8.7.1')).toBe('curl')
  })

  it('merker verktøy og skript', () => {
    expect(looksAutomated(MAC_CHROME)).toBe(false)
    expect(looksAutomated(IPHONE_SAFARI)).toBe(false)
    expect(looksAutomated('curl/8.7.1')).toBe(true)
    expect(looksAutomated('python-requests/2.32')).toBe(true)
    expect(looksAutomated(null)).toBe(true)
  })
})
