export interface AdbDevice {
  serial: string
  name: string
  state?: 'available' | 'reserved'
}

export interface GatewaySession {
  id: string
  serial: string
  websocketUrl: string
  ticket: string
  controlToken: string
  expiresAt: string
  sessionExpiresAt: string
  startupConfirmation?: true
}

export function originUrl(value: string, label: string): URL {
  let url: URL
  try {
    url = new URL(value)
  }
  catch {
    throw new Error(`${label} must be an absolute HTTPS origin`)
  }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) ||
      url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new Error(`${label} must be an HTTPS origin (HTTP is allowed only on loopback)`)
  }
  return url
}
