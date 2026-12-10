import {execFile} from 'node:child_process'
import {createHash} from 'node:crypto'
import {constants} from 'node:fs'
import {access, open, readFile, stat} from 'node:fs/promises'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import {homedir} from 'node:os'
import {delimiter, join, resolve} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import {promisify} from 'node:util'
import WebSocket from 'ws'
import {originUrl} from './types.mts'
import type {AdbDevice, GatewaySession} from './types.mts'

const execFileAsync = promisify(execFile)
const maxBufferedBytes = 1024 * 1024
const maxDeviceListBytes = 1024 * 1024
const adbProbeTimeoutMs = 1500
const adbPollIntervalMs = 50
type AdbHost = '127.0.0.1' | '::1'
// adb's POSIX localhost client falls back to IPv6. Its Windows client uses IPv4.
const adbHosts: readonly AdbHost[] = process.platform === 'win32' ? ['127.0.0.1'] : ['127.0.0.1', '::1']
// adb can start a local daemon automatically when the host is localhost.
const localAdbArgs = ['-H', 'localhost', '-P', '5037']
const registerAdbKey = 'Add the public key (usually ~/.android/adbkey.pub) in STF Settings > Keys > ADB Keys.'
const gatewayErrors = new Map([
  ['adb_key_missing', `This STF account has no registered ADB key. ${registerAdbKey}`],
  ['adb_key_unregistered', `STF did not recognize this workstation's ADB public key. ${registerAdbKey}`],
  ['device_busy', 'That Android device is busy. Run stc adb list and choose another device.'],
  ['device_unavailable', 'That Android device is unavailable for ADB. Run stc adb list to refresh the list.'],
  ['adb_reservation_required', 'Release this older reservation in STF, then run stc adb connect again.'],
  ['adb_reservation_unsupported', 'This STF API does not support ADB reservations. Ask the operator to upgrade STF.']
])

class AdbAuthenticationError extends Error {
  constructor() {
    super(`SDK adb could not authenticate to the device. ${registerAdbKey}`)
  }
}

class AdbEndpointInUseError extends Error {
  constructor() {
    super('Local SDK adb already uses this endpoint. Choose another --local-port or let stc choose one.')
  }
}

export interface ConnectTunnelOptions {
  server: string
  serial: string
  token?: string
  tokenFile?: string
  adb?: string
  localPort?: number
  caFile?: string
  connectTimeoutMs?: number
  signal?: AbortSignal
  runAdb?: (args: string[]) => Promise<void>
}

export interface TunnelConnection {
  serial: string
  endpoint: string
  sessionId: string
  closed: Promise<void>
  close(): Promise<void>
}

function cancelled(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new Error('Connection cancelled')
  }
}

async function readToken(options: ConnectTunnelOptions): Promise<string> {
  if (options.tokenFile && options.token) {
    throw new Error('Use either a token file or an in-memory token')
  }
  let token = options.token
  if (options.tokenFile) {
    let file
    try {
      file = await open(options.tokenFile, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
      const stat = await file.stat()
      if (!stat.isFile() || stat.size > 16384) {
        throw new Error('Invalid token file')
      }
      if (process.platform !== 'win32' &&
          ((stat.mode & 0o777) !== 0o600 || stat.uid !== process.getuid?.())) {
        throw new Error('Token file must belong to you and have permissions 0600')
      }
      token = await file.readFile('utf8')
    }
    catch (error) {
      if (error instanceof Error && error.message.startsWith('Token file must')) {
        throw error
      }
      // Filesystem errors can contain the user's private token path.
      // eslint-disable-next-line preserve-caught-error
      throw new Error('Cannot read a private token file')
    }
    finally {
      await file?.close()
    }
  }
  else if (!token) {
    token = process.env.STF_ACCESS_TOKEN
  }
  token = token?.trim()
  if (!token || token.length > 16384 || /\s/.test(token)) {
    throw new Error('Provide --token-file or STF_ACCESS_TOKEN with a valid STF access token')
  }
  return token
}

function requestJson(
  url: URL,
  method: 'GET' | 'POST' | 'DELETE',
  token: string,
  body: unknown,
  ca: Buffer | undefined,
  timeout: number,
  signal?: AbortSignal
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body)
    const request = (url.protocol === 'https:' ? https : http).request(url, {
      method,
      ca,
      rejectUnauthorized: true,
      signal,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
        ...(payload ? {'Content-Type': 'application/json'} : {})
      }
    }, response => {
      const status = response.statusCode ?? 0
      const success = status >= 200 && status < 300
      const rejected = () => {
        const detail = status === 401 && method !== 'DELETE' ? '. Check your STF access token' : ''
        return new Error(`STF gateway rejected ${method} (HTTP ${status})${detail}`)
      }
      const jsonError = !success && method !== 'DELETE' &&
        response.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase() === 'application/json'
      if (!success && !jsonError) {
        response.resume()
        reject(rejected())
        return
      }
      const successLimit = method === 'GET' ? maxDeviceListBytes : 65536
      const limit = success ? successLimit : 4096
      let received = 0
      const chunks: Buffer[] = []
      response.on('data', (chunk: Buffer) => {
        received += chunk.length
        if (received > limit) {
          response.destroy()
          reject(success ? new Error('Invalid STF gateway response') : rejected())
          return
        }
        chunks.push(chunk)
      })
      response.once('error', () => reject(new Error('STF gateway response was interrupted')))
      response.once('end', () => {
        if (method === 'DELETE') {
          resolve(undefined)
          return
        }
        const data = Buffer.concat(chunks).toString('utf8')
        if (!success) {
          let message: string | undefined
          try {
            const body = JSON.parse(data) as {code?: unknown} | null
            if (typeof body?.code === 'string') message = gatewayErrors.get(body.code)
          }
          catch {
            // An unrelated proxy error may not have a gateway error envelope.
          }
          reject(message ? new Error(message) : rejected())
          return
        }
        try {
          resolve(JSON.parse(data))
        }
        catch {
          reject(new Error('Invalid STF gateway response'))
        }
      })
    })
    const deadline = setTimeout(() => request.destroy(new Error('timeout')), timeout)
    request.once('close', () => clearTimeout(deadline))
    request.once('error', () => {
      reject(new Error(signal?.aborted ? 'Connection cancelled' :
        'Cannot establish a verified connection to the STF gateway'))
    })
    request.end(payload)
  })
}

export async function listAdbDevices(options: {
  server: string
  token: string
  caFile?: string
}): Promise<AdbDevice[]> {
  const server = originUrl(options.server, 'STF server')
  const ca = options.caFile ? await readFile(options.caFile) : undefined
  const url = new URL('/adb-tunnel/v1/devices', server)
  const response = await requestJson(url, 'GET', options.token, undefined, ca, 15000) as
    {devices?: unknown} | null
  if (!Array.isArray(response?.devices)) {
    throw new Error('Invalid STF gateway device list')
  }
  return response.devices.map((device: {serial?: unknown, name?: unknown, state?: unknown} | null) => {
    const serial = device?.serial
    const name = device?.name
    const state = device?.state
    if (typeof serial !== 'string' || !serial || serial.length > 256 || serial === '.' ||
        serial === '..' || /[\s\p{Cc}\p{Cf}/\\?#]/u.test(serial) || typeof name !== 'string' ||
        (state !== undefined && state !== 'available' && state !== 'reserved')) {
      throw new Error('Invalid STF gateway device list')
    }
    return {serial, name: name.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').trim() || serial,
      ...(state ? {state} : {})}
  })
}

function validateSession(value: unknown, server: URL, serial: string): GatewaySession {
  if (!value || typeof value !== 'object') {
    throw new Error('Invalid STF gateway session')
  }
  const session = value as GatewaySession
  for (const name of ['id', 'serial', 'websocketUrl', 'ticket', 'controlToken', 'expiresAt', 'sessionExpiresAt'] as const) {
    if (typeof session[name] !== 'string' || !session[name] || session[name].length > 16384) {
      throw new Error('Invalid STF gateway session')
    }
  }
  if (!/^[A-Za-z0-9_-]{1,200}$/.test(session.id) || session.serial !== serial ||
      (session.startupConfirmation !== undefined && session.startupConfirmation !== true) ||
      !Number.isFinite(Date.parse(session.expiresAt)) ||
      !Number.isFinite(Date.parse(session.sessionExpiresAt)) ||
      Date.parse(session.sessionExpiresAt) < Date.parse(session.expiresAt) ||
      /\s/.test(session.ticket) || /\s/.test(session.controlToken)) {
    throw new Error('Invalid STF gateway session')
  }
  let stream: URL
  try {
    stream = new URL(session.websocketUrl)
  }
  catch {
    throw new Error('Invalid STF gateway stream address')
  }
  const protocol = server.protocol === 'https:' ? 'wss:' : 'ws:'
  if (stream.protocol !== protocol || stream.host !== server.host || stream.username ||
      stream.password || stream.search || stream.hash ||
      stream.pathname !== `/adb-tunnel/v1/sessions/${session.id}/stream`) {
    throw new Error('STF gateway returned an unexpected stream address')
  }
  return session
}

async function resolveAdb(explicit?: string): Promise<string> {
  const name = process.platform === 'win32' ? 'adb.exe' : 'adb'
  const platformSdk = process.platform === 'darwin' ? join(homedir(), 'Library', 'Android', 'sdk') :
    process.platform === 'win32' ? join(process.env.LOCALAPPDATA || homedir(), 'Android', 'Sdk') :
      join(homedir(), 'Android', 'Sdk')
  const sdkLocations = [process.env.ANDROID_SDK_ROOT, process.env.ANDROID_HOME, platformSdk]
    .filter((directory): directory is string => Boolean(directory))
    .map(directory => join(directory, 'platform-tools', name))
  const pathLocations = (process.env.PATH ?? '').split(delimiter).filter(Boolean)
    .map(directory => join(directory, name))
  const candidates = explicit ? [explicit] : [...sdkLocations, ...pathLocations]
  for (const candidate of candidates) {
    const executable = resolve(candidate)
    try {
      if (!(await stat(executable)).isFile()) continue
      await access(executable, process.platform === 'win32' ? constants.F_OK : constants.X_OK)
      return executable
    }
    catch {
      // Check the next configured SDK or PATH directory.
    }
  }
  throw new Error('Select the Android Studio SDK executable with --adb')
}

function adbEnvironment(): NodeJS.ProcessEnv {
  const env = {...process.env}
  delete env.ADB_SERVER_SOCKET
  delete env.ANDROID_ADB_SERVER_ADDRESS
  delete env.ANDROID_ADB_SERVER_PORT
  delete env.STF_ACCESS_TOKEN
  return env
}

async function localServerQuery(host: AdbHost, service: 'host:version' | 'host:devices-l',
  signal: AbortSignal): Promise<string | undefined> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({host, port: 5037, signal})
    let data = Buffer.alloc(0)
    let done = false
    const finish = (error?: Error, result?: string) => {
      if (done) {
        return
      }
      done = true
      socket.destroy()
      if (error) {
        reject(error)
      }
      else {
        resolve(result)
      }
    }
    socket.setTimeout(2000, () => finish(new Error('Cannot inspect the local ADB server')))
    socket.once('connect', () => socket.write(`${service.length.toString(16).padStart(4, '0')}${service}`))
    socket.once('error', (error: NodeJS.ErrnoException) => {
      // Some systems have no IPv6 loopback at all.
      const noDaemon = error.code === 'ECONNREFUSED' || (host === '::1' &&
        (error.code === 'EAFNOSUPPORT' || error.code === 'EADDRNOTAVAIL' || error.code === 'ENETUNREACH'))
      finish(noDaemon ? undefined : new Error('Cannot inspect the local ADB server'))
    })
    socket.once('close', () => {
      if (!done) {
        finish(new Error('Cannot inspect the local ADB server'))
      }
    })
    socket.on('data', (chunk: Buffer) => {
      data = Buffer.concat([data, chunk])
      if (data.length > 65535 + 8 || (data.length >= 4 && data.subarray(0, 4).toString() !== 'OKAY')) {
        finish(new Error('Cannot inspect the local ADB server'))
        return
      }
      if (data.length >= 8) {
        const sizeText = data.subarray(4, 8).toString()
        if (!/^[a-f0-9]{4}$/i.test(sizeText)) {
          finish(new Error('Cannot inspect the local ADB server'))
          return
        }
        const size = parseInt(sizeText, 16)
        if (data.length >= 8 + size) {
          finish(undefined, data.subarray(8, 8 + size).toString())
        }
      }
    })
  })
}

async function findLocalAdbServer(signal: AbortSignal, pinnedHost?: AdbHost) {
  for (const host of pinnedHost ? [pinnedHost] : adbHosts) {
    const result = await localServerQuery(host, 'host:version', signal)
    if (result === undefined) continue
    if (!/^[a-f0-9]{1,16}$/i.test(result)) throw new Error('Cannot inspect the local ADB server')
    return {host, version: parseInt(result, 16)}
  }
}

async function localAdbTransport(host: AdbHost, endpoint: string, signal: AbortSignal): Promise<{id?: string} | undefined> {
  const devices = await localServerQuery(host, 'host:devices-l', signal)
  const transport = devices?.split('\n').find(line => line.split(/\s/, 1)[0] === endpoint)
  if (!transport) return
  const id = /(?:^|\s)transport_id:(\d+)(?:\s|$)/.exec(transport)?.[1]
  return id === undefined ? {} : {id}
}

async function adbKeyFingerprint(env: NodeJS.ProcessEnv): Promise<string | undefined> {
  // A daemon can have a different key set when Android or vendor paths are customized.
  if (env.ADB_VENDOR_KEYS || env.ANDROID_USER_HOME || env.ANDROID_PREFS_ROOT || env.ANDROID_SDK_HOME) return

  let file
  try {
    file = await open(join(homedir(), '.android', 'adbkey.pub'),
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    const info = await file.stat()
    if (!info.isFile() || !info.size || info.size > 4096) return
    const size = info.size
    const buffer = Buffer.alloc(size)
    const {bytesRead} = await file.read(buffer, 0, size, 0)
    const encoded = buffer.subarray(0, bytesRead).toString('utf8').trimStart().split(/\s/, 1)[0]!
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) return
    const key = Buffer.from(encoded, 'base64')
    if (key.toString('base64') !== encoded || key.length < 20 ||
        key.length !== 12 + key.readUInt32LE(0) * 8) return
    // STF identifies ADB keys by MD5 of the decoded public-key struct, not the comment or text.
    return createHash('md5').update(key).digest('hex').match(/../g)!.join(':')
  }
  catch {
    // Continue with gateway and SDK diagnostics when the local public key cannot be read.
  }
  finally {
    await file?.close().catch(() => {})
  }
}

async function sdkRunner(
  adb: string,
  timeout: number,
  connectSignal: AbortSignal,
  hasLocalConnection: () => boolean
) {
  const env = adbEnvironment()
  let versionText: string
  try {
    versionText = (await execFileAsync(adb, ['version'], {
      env, timeout, maxBuffer: 65536, windowsHide: true, signal: connectSignal
    })).stdout
  }
  catch {
    throw new Error('Cannot run the selected SDK adb executable')
  }
  const version = /Android Debug Bridge version \d+\.\d+\.(\d+)/.exec(versionText)
  if (!version) {
    throw new Error('Cannot determine the selected SDK adb version')
  }
  let pinnedHost: AdbHost | undefined
  const compatibleServer = async (signal: AbortSignal) => {
    const server = await findLocalAdbServer(signal, pinnedHost)
    if (server && server.version !== Number(version[1])) {
      throw new Error('ADB server version differs; use --adb from the Android Studio SDK')
    }
    return server
  }
  const fingerprint = await compatibleServer(connectSignal) ? undefined : await adbKeyFingerprint(env)
  let transportId: string | undefined
  let connectMayOwnEndpoint = false

  const findTransportForCleanup = async (endpoint: string): Promise<AdbHost | undefined> => {
    const signal = AbortSignal.timeout(adbProbeTimeoutMs)
    do {
      if (transportId !== undefined || hasLocalConnection()) {
        const server = await compatibleServer(signal)
        if (server) {
          pinnedHost ??= server.host
          const current = await localAdbTransport(server.host, endpoint, signal)
          if (current) return transportId === undefined || current.id === transportId ? server.host : undefined
        }
      }
      if (transportId !== undefined) return
      // The daemon can still be registering the transport after the SDK child exits.
      await delay(adbPollIntervalMs, undefined, {signal})
    } while (!signal.aborted)
  }

  const runAdb = async (args: string[]) => {
    const connecting = args[localAdbArgs.length] === 'connect'
    const endpoint = args[localAdbArgs.length + 1]!
    let host: AdbHost | undefined
    if (connecting) {
      cancelled(connectSignal)
      const server = await compatibleServer(connectSignal)
      host = server?.host
      pinnedHost = host
      if (host && await localAdbTransport(host, endpoint, connectSignal)) throw new AdbEndpointInUseError()
      cancelled(connectSignal)
    }
    else {
      if (!connectMayOwnEndpoint) return
      host = await findTransportForCleanup(endpoint)
      if (!host) return
    }
    const sdkArgs = host ? ['-H', host === '::1' ? '[::1]' : host, ...args.slice(2)] : args
    let output: string
    let failed = false
    const command = execFileAsync(adb, sdkArgs, {
      env, timeout: connecting ? timeout : Math.min(timeout, 3000),
      maxBuffer: 65536, windowsHide: true,
      ...(connecting ? {signal: connectSignal} : {})
    })
    // Aborting execFile can reject before the child has actually exited.
    const connectClosed = connecting ? new Promise<void>(resolve => {
      command.child.once('close', () => resolve())
    }) : undefined
    try {
      const result = await command
      output = result.stdout + '\n' + result.stderr
    }
    catch (error) {
      failed = true
      const {stdout, stderr} = error as {stdout?: unknown, stderr?: unknown}
      output = `${typeof stdout === 'string' ? stdout : ''}\n${typeof stderr === 'string' ? stderr : ''}`
    }
    if (connecting) {
      await connectClosed
      const lines = output.split(/\r?\n/)
      if (lines.includes(`already connected to ${endpoint}`)) throw new AdbEndpointInUseError()
      // The endpoint was free at preflight. If no transport ID was captured,
      // cleanup still requires an accepted socket on this listener.
      connectMayOwnEndpoint = true
      cancelled(connectSignal)
      if (lines.includes(`failed to authenticate to ${endpoint}`)) throw new AdbAuthenticationError()
      if (!lines.includes(`connected to ${endpoint}`)) {
        failed = true
      }
      else if (!failed) {
        const server = await compatibleServer(connectSignal)
        if (server) {
          pinnedHost ??= server.host
          transportId = (await localAdbTransport(server.host, endpoint, connectSignal))?.id
        }
      }
    }
    // Keep arbitrary SDK output out of the reported error.
    if (failed) throw new Error('SDK adb could not complete the requested connection')
  }
  return {runAdb, adbKeyFingerprints: fingerprint ? [fingerprint] : []}
}

function withTimeout<T>(promise: Promise<T>, timeout: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('ADB tunnel connection timed out')), timeout)
    promise.then(resolve, reject).finally(() => clearTimeout(timer))
  })
}

function watchGateway(ws: WebSocket, onUnresponsive: () => void): () => void {
  const intervalMs = 10000
  // Allow time for the WebSocket reader to resume after local ADB backpressure.
  const responseTimeoutMs = 30000
  let probeNumber = 0
  let pending: Buffer | undefined
  let timer = setTimeout(sendPing, intervalMs)

  function sendPing() {
    if (ws.readyState !== WebSocket.OPEN) return
    const probe = Buffer.from(String(++probeNumber))
    pending = probe
    timer = setTimeout(onUnresponsive, responseTimeoutMs)
    ws.ping(probe, true, error => {
      if (error && pending === probe) onUnresponsive()
    })
  }

  function onPong(payload: Buffer) {
    if (!pending?.equals(payload)) return
    pending = undefined
    clearTimeout(timer)
    timer = setTimeout(sendPing, intervalMs)
  }

  ws.on('pong', onPong)
  return () => {
    pending = undefined
    clearTimeout(timer)
    ws.off('pong', onPong)
  }
}

export async function connectTunnel(options: ConnectTunnelOptions): Promise<TunnelConnection> {
  const server = originUrl(options.server, 'STF server')
  const timeout = options.connectTimeoutMs ?? 15000
  const port = options.localPort ?? 0
  if (!options.serial || options.serial.length > 1024 || /\p{Cc}|\p{Cf}/u.test(options.serial) ||
      !Number.isInteger(port) ||
      port < 0 || port > 65535 || !Number.isFinite(timeout) || timeout <= 0) {
    throw new Error('Provide a device serial, a valid local port, and a positive timeout')
  }
  cancelled(options.signal)
  const token = await readToken(options)
  const ca = options.caFile ? await readFile(options.caFile) : undefined
  const connectAbort = new AbortController()
  const connectSignal = options.signal ? AbortSignal.any([options.signal, connectAbort.signal]) :
    connectAbort.signal
  let local: net.Socket | undefined
  const {runAdb, adbKeyFingerprints} = options.runAdb ? {runAdb: options.runAdb, adbKeyFingerprints: []} :
    await sdkRunner(await resolveAdb(options.adb), timeout, connectSignal, () => local !== undefined)
  cancelled(options.signal)
  const sessionsUrl = new URL('/adb-tunnel/v1/sessions', server)
  const response = await requestJson(
    sessionsUrl, 'POST', token,
    {serial: options.serial, startupConfirmation: true, ...(adbKeyFingerprints.length ? {adbKeyFingerprints} : {})},
    ca, timeout, options.signal
  )
  let session: GatewaySession
  try {
    session = validateSession(response, server, options.serial)
  }
  catch (error) {
    const invalid = response as Partial<GatewaySession> | undefined
    if (invalid && typeof invalid.id === 'string' && /^[A-Za-z0-9_-]{1,200}$/.test(invalid.id) &&
        typeof invalid.controlToken === 'string' && invalid.controlToken.length <= 16384 &&
        invalid.controlToken && !/\s/.test(invalid.controlToken)) {
      await requestJson(new URL(`${sessionsUrl.pathname}/${invalid.id}`, server),
        'DELETE', invalid.controlToken, undefined, ca, 5000).catch(() => {})
    }
    throw error
  }
  const controlUrl = new URL(`${sessionsUrl.pathname}/${session.id}`, server)
  let listener: net.Server | undefined
  let ws: WebSocket | undefined
  let endpoint = ''
  let attemptedAdb = false
  let adbConnect: Promise<void> | undefined
  let finished = false
  let cleanup: Promise<void> | undefined
  let stopWatchingGateway: (() => void) | undefined
  let resolveClosed: () => void
  let rejectClosed: (error: Error) => void
  const closed = new Promise<void>((resolve, reject) => {
    resolveClosed = resolve
    rejectClosed = reject
  })
  // Setup may fail before the caller receives the connection and its completion promise.
  void closed.catch(() => {})
  const finish = (error?: Error): Promise<void> => {
    if (cleanup) {
      return cleanup
    }
    finished = true
    stopWatchingGateway?.()
    connectAbort.abort()
    options.signal?.removeEventListener('abort', onAbort)
    // Keep the accepted SDK transport visible until the fenced disconnect has run.
    local?.pause()
    ws?.terminate()
    cleanup = (async () => {
      if (adbConnect) {
        await withTimeout(adbConnect, 2500).catch(() => {})
      }
      if (attemptedAdb && endpoint) {
        await withTimeout(Promise.resolve().then(() =>
          runAdb([...localAdbArgs, 'disconnect', endpoint])), 5000).catch(() => {})
      }
      local?.destroy()
      listener?.close()
      await requestJson(controlUrl, 'DELETE', session.controlToken, undefined, ca, 5000)
        .catch(() => {})
      if (error) {
        rejectClosed(error)
      }
      else {
        resolveClosed()
      }
    })()
    return cleanup
  }
  const onAbort = () => void finish(new Error('Connection cancelled'))
  options.signal?.addEventListener('abort', onAbort, {once: true})
  let acceptLocal: () => void
  const accepted = new Promise<void>(resolve => {
    acceptLocal = resolve
  })
  const pending: Buffer[] = []
  let pendingBytes = 0
  let draining = false
  const flush = () => {
    if (!local || draining || finished) {
      return
    }
    while (pending.length) {
      const chunk = pending.shift()!
      pendingBytes -= chunk.length
      if (!local.write(chunk)) {
        draining = true
        ws?.pause()
        return
      }
    }
    ws?.resume()
  }
  try {
    cancelled(options.signal)
    ws = new WebSocket(session.websocketUrl, {
      headers: {Authorization: `Bearer ${session.ticket}`},
      ca,
      rejectUnauthorized: true,
      followRedirects: false,
      handshakeTimeout: timeout,
      maxPayload: maxBufferedBytes,
      perMessageDeflate: false
    })
    ws.on('error', () => void finish(new Error('Cannot establish a verified STF tunnel stream')))
    // The gateway closes expired sessions using its own clock.
    ws.on('close', () => {
      if (!finished) {
        void finish(new Error('STF tunnel stream closed; select the device again to reconnect'))
      }
    })
    ws.on('message', (data, binary) => {
      if (!binary) {
        void finish(new Error('STF tunnel returned an invalid stream frame'))
        return
      }
      const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer)
      pendingBytes += chunk.length
      if (pendingBytes > maxBufferedBytes) {
        void finish(new Error('STF tunnel exceeded its buffering limit'))
        return
      }
      pending.push(chunk)
      flush()
    })
    await withTimeout(Promise.race([
      new Promise<void>((resolve, reject) => {
        ws!.once('open', resolve)
        ws!.once('error', () => reject(new Error('Cannot establish a verified STF tunnel stream')))
        ws!.once('close', () => reject(new Error('STF tunnel stream closed during connection')))
      }),
      closed.then(() => { throw new Error('STF tunnel closed during connection') })
    ]), timeout)
    cancelled(options.signal)
    if (finished) {
      await closed
      throw new Error('STF tunnel closed during connection')
    }
    stopWatchingGateway = watchGateway(ws, () => {
      void finish(new Error('STF tunnel heartbeat timed out; select the device again to reconnect'))
    })
    listener = net.createServer(socket => {
      if (local || (finished && !attemptedAdb)) {
        socket.destroy()
        return
      }
      local = socket
      socket.setNoDelay(true)
      socket.setKeepAlive(true, 10000)
      socket.pause()
      socket.on('error', () => void finish(new Error('Local ADB connection failed')))
      // Allow cleanup to see a socket accepted after cancellation, without forwarding it.
      if (finished) return
      socket.on('close', () => {
        if (!finished) {
          void finish(new Error('Local ADB connection closed'))
        }
      })
      socket.on('drain', () => {
        draining = false
        flush()
      })
      socket.on('data', chunk => {
        socket.pause()
        if (ws?.readyState !== WebSocket.OPEN) {
          void finish(new Error('STF tunnel is no longer connected'))
          return
        }
        ws.send(chunk, {binary: true}, error => {
          if (error) {
            void finish(new Error('STF tunnel stream failed'))
          }
          else if (!finished) {
            socket.resume()
          }
        })
      })
      acceptLocal()
      flush()
      socket.resume()
    })
    listener.on('error', () => void finish(new Error('Cannot open the local ADB listener')))
    await withTimeout(Promise.race([
      new Promise<void>((resolve, reject) => {
        listener!.once('error', () => reject(new Error('Cannot open the local ADB listener')))
        listener!.listen(port, '127.0.0.1', () => {
          const address = listener!.address()
          if (finished || !address || typeof address === 'string') {
            reject(new Error('STF tunnel closed during connection'))
            return
          }
          endpoint = `127.0.0.1:${address.port}`
          resolve()
        })
      }),
      closed.then(() => { throw new Error('STF tunnel closed during connection') })
    ]), timeout)
    cancelled(options.signal)
    if (finished) {
      await closed
      throw new Error('STF tunnel closed during connection')
    }
    attemptedAdb = true
    adbConnect = Promise.resolve().then(() => {
      if (finished) throw new Error('STF tunnel closed during connection')
      return runAdb([...localAdbArgs, 'connect', endpoint])
    })
    await withTimeout(Promise.race([
      adbConnect.catch(error => {
        if (error instanceof AdbAuthenticationError || error instanceof AdbEndpointInUseError) throw error
        throw new Error('SDK adb could not connect to the device')
      }).then(() => accepted),
      closed.then(() => { throw new Error('STF tunnel closed during connection') })
    ]), timeout)
    if (session.startupConfirmation === true) {
      const acknowledgement = await requestJson(new URL(`${controlUrl.pathname}/ready`, server),
        'POST', session.controlToken, undefined, ca, timeout, connectSignal) as {ready?: unknown} | null
      if (acknowledgement?.ready !== true) throw new Error('STF gateway did not confirm the ADB connection')
    }
    if (finished) {
      await closed
      throw new Error('STF tunnel closed during connection')
    }
    return {serial: session.serial, endpoint, sessionId: session.id, closed,
      close: () => finish()}
  }
  catch (error) {
    const safeError = error instanceof Error ? error : new Error('Cannot connect the STF tunnel')
    await finish(safeError)
    throw safeError
  }
}
