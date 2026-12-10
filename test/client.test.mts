import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {once} from 'node:events'
import {chmod, mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import http from 'node:http'
import https from 'node:https'
import {createRequire, syncBuiltinESMExports} from 'node:module'
import net from 'node:net'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {after, before, describe, it, type TestContext} from 'node:test'
import WebSocket, {WebSocketServer} from 'ws'
import {connectTunnel, listAdbDevices} from '../src/client.mts'
import type {ConnectTunnelOptions, TunnelConnection} from '../src/client.mts'

const accessToken = 'test-access-secret-unique'
const streamTicket = 'test-stream-secret-unique'
const controlToken = 'test-control-secret-unique'
let directory: string

before(async () => {
  directory = await mkdtemp(join(tmpdir(), 'stf-tunnel-client-'))
  for (const name of ['valid', 'mismatch']) {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
      '-subj', '/CN=STF tunnel test',
      '-addext', `subjectAltName=${name === 'valid' ? 'IP:127.0.0.1' : 'DNS:wrong.invalid'}`,
      '-keyout', join(directory, `${name}.key`), '-out', join(directory, `${name}.pem`)],
    {stdio: 'ignore'})
  }
})

after(async () => {
  await rm(directory, {recursive: true, force: true})
})

async function waitUntil(predicate: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 3000
  while (!(await predicate())) {
    if (Date.now() >= deadline) {
      throw new Error('Test condition timed out')
    }
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

async function fixture(options: {
  tls?: 'valid' | 'mismatch'
  redirect?: boolean
  streamUrl?: (origin: string) => string
  onStream?: (stream: WebSocket) => void
  autoPong?: boolean
  ticketMs?: number
  sessionMs?: number
  gatewayClockOffsetMs?: number
  deviceList?: unknown
  sessionError?: {status: number, payload: unknown}
  expectedFingerprints?: string[]
  startupConfirmation?: true
  startupError?: boolean
} = {}) {
  const calls: Array<{method: string, url: string, authorization: string}> = []
  const sockets: net.Socket[] = []
  const streams = new WebSocketServer({noServer: true, autoPong: options.autoPong ?? true})
  const adbCalls: string[][] = []
  const received: Buffer[] = []
  const localReceived: Buffer[] = []
  let origin = ''
  let streamReady = false
  let sessionDeadline = 0
  let local: net.Socket | undefined
  const handler: http.RequestListener = (request, response) => {
    calls.push({method: request.method!, url: request.url!,
      authorization: request.headers.authorization ?? ''})
    if (request.method === 'DELETE') {
      response.writeHead(204).end()
      return
    }
    if (options.redirect) {
      response.writeHead(307, {Location: `https://unexpected.invalid/?token=${accessToken}`}).end()
      return
    }
    if (request.method === 'GET') {
      response.writeHead(200, {'Content-Type': 'application/json'}).end(JSON.stringify(options.deviceList))
      return
    }
    if (request.url === '/adb-tunnel/v1/sessions/session1/ready') {
      assert.equal(request.headers.authorization, `Bearer ${controlToken}`)
      assert.equal(streamReady, true)
      assert.ok(adbCalls.some(args => args[4] === 'connect'))
      response.writeHead(options.startupError ? 409 : 200, {'Content-Type': 'application/json'})
        .end(JSON.stringify({ready: !options.startupError}))
      return
    }
    let body = ''
    request.on('data', chunk => { body += chunk })
    request.on('end', () => {
      assert.deepEqual(JSON.parse(body), {serial: 'PHONE', startupConfirmation: true,
        ...(options.expectedFingerprints ? {adbKeyFingerprints: options.expectedFingerprints} : {})})
      if (options.sessionError) {
        response.writeHead(options.sessionError.status, {'Content-Type': 'application/json'})
          .end(JSON.stringify(options.sessionError.payload))
        return
      }
      const websocketUrl = options.streamUrl ? options.streamUrl(origin) :
        `${origin.replace(/^http/, 'ws')}/adb-tunnel/v1/sessions/session1/stream`
      const sessionMs = options.sessionMs ?? 3600000
      const gatewayNow = Date.now() + (options.gatewayClockOffsetMs ?? 0)
      sessionDeadline = performance.now() + sessionMs
      response.writeHead(200, {'Content-Type': 'application/json'}).end(JSON.stringify({
        id: 'session1', serial: 'PHONE', websocketUrl, ticket: streamTicket,
        controlToken, expiresAt: new Date(gatewayNow + (options.ticketMs ?? 60000)).toISOString(),
        sessionExpiresAt: new Date(gatewayNow + sessionMs).toISOString(),
        ...(options.startupConfirmation ? {startupConfirmation: true} : {})
      }))
    })
  }
  const server = options.tls ? https.createServer({
    key: await readFile(join(directory, `${options.tls}.key`)),
    cert: await readFile(join(directory, `${options.tls}.pem`))
  }, handler) : http.createServer(handler)
  server.on('connection', socket => sockets.push(socket))
  server.on('upgrade', (request, socket, head) => {
    assert.equal(request.url, '/adb-tunnel/v1/sessions/session1/stream')
    assert.equal(request.headers.authorization, `Bearer ${streamTicket}`)
    streams.handleUpgrade(request, socket, head, stream => {
      streams.emit('connection', stream)
    })
  })
  streams.on('connection', stream => {
    streamReady = true
    const deadline = setTimeout(() => stream.close(), Math.max(0, sessionDeadline - performance.now()))
    stream.once('close', () => clearTimeout(deadline))
    stream.on('message', (data, binary) => {
      assert.equal(binary, true)
      received.push(Buffer.from(data as Buffer))
      stream.send(data, {binary: true})
    })
    options.onStream?.(stream)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  origin = `${options.tls ? 'https' : 'http'}://127.0.0.1:${(server.address() as net.AddressInfo).port}`
  const runAdb = async (args: string[]) => {
    adbCalls.push(args)
    assert.deepEqual(args.slice(0, 4), ['-H', 'localhost', '-P', '5037'])
    if (args[4] === 'connect') {
      assert.equal(streamReady, true, 'WebSocket must be ready before SDK adb connect')
      local = net.createConnection({host: '127.0.0.1', port: Number(args[5]!.split(':')[1])})
      sockets.push(local)
      local.on('data', (chunk: Buffer) => localReceived.push(chunk))
      local.on('error', () => {})
      await once(local, 'connect')
    }
  }
  const clientOptions: ConnectTunnelOptions = {
    server: origin, serial: 'PHONE', token: accessToken, runAdb, connectTimeoutMs: 3000
  }
  return {
    calls, adbCalls, received, localReceived, streams, clientOptions,
    get local() { return local! },
    async close(tunnel?: TunnelConnection) {
      await tunnel?.close()
      for (const stream of streams.clients) {
        stream.terminate()
      }
      for (const socket of sockets) {
        socket.destroy()
      }
      await new Promise<void>(resolve => streams.close(() => resolve()))
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  }
}

async function writeSdk(parent: string, connectResult: 'connected' | 'already connected' = 'connected') {
  const adb = join(parent, 'adb')
  await writeFile(adb, `#!/bin/sh
if [ "$1" = version ]; then
  printf 'version\\n' >> "$0.calls"
  printf 'Android Debug Bridge version 1.0.41\\n'
else
  printf '%s\\n' "$2" >> "$0.hosts"
  printf '%s %s\\n' "$5" "$6" >> "$0.calls"
  if [ "$5" = connect ]; then
    printf '${connectResult} to %s\\n' "$6"
  fi
fi
`, {mode: 0o700})
  return adb
}

function mockAdbServer(t: TestContext, devices: () => string | Promise<string>,
  {host = '127.0.0.1', version = '0029'} = {}) {
  const createConnection = net.createConnection
  t.mock.method(net, 'createConnection', (...args: unknown[]) => {
    const address = args[0] as net.NetConnectOpts | undefined
    if (!address || !('port' in address) || address.port !== 5037) {
      return Reflect.apply(createConnection, net, args)
    }
    const socket = new net.Socket()
    if (address.host !== host) {
      process.nextTick(() => socket.emit('error', Object.assign(new Error('fixture'), {code: 'ECONNREFUSED'})))
      return socket
    }
    t.mock.method(socket, 'write', (request: string) => {
      const service = request.slice(4)
      assert.equal(parseInt(request.slice(0, 4), 16), service.length)
      assert.ok(service === 'host:version' || service === 'host:devices-l')
      void Promise.resolve(service === 'host:version' ? version : devices()).then(payload => {
        const size = Buffer.byteLength(payload).toString(16).padStart(4, '0')
        socket.emit('data', Buffer.from(`OKAY${size}${payload}`))
      }, error => socket.emit('error', error))
      return true
    })
    process.nextTick(() => socket.emit('connect'))
    return socket
  })
}

describe('STF ADB device list client', () => {
  it('handles device lists larger than 64 KiB with a bounded response size', async () => {
    const devices = Array.from({length: 1600}, (_, index) => ({
      serial: `PHONE-${index}`, name: 'Android development device', state: 'available'
    }))
    assert.ok(Buffer.byteLength(JSON.stringify(devices)) > 65536)
    const server = await fixture({deviceList: {devices}})
    const oversized = await fixture({deviceList: {devices, extra: ' '.repeat(1024 * 1024)}})
    try {
      assert.deepEqual(await listAdbDevices({server: server.clientOptions.server, token: accessToken}), devices)
      await assert.rejects(listAdbDevices({server: oversized.clientOptions.server, token: accessToken}),
        /Invalid STF gateway response/)
    }
    finally {
      await Promise.all([server.close(), oversized.close()])
    }
  })

  it('uses verified HTTPS and emits only printable device details', async () => {
    const server = await fixture({tls: 'valid', deviceList: {devices: [
      {serial: 'PHONE', name: 'Galaxy\nFold\x1b', ignoredToken: accessToken, state: 'available'},
      {serial: 'OLD-PHONE', name: 'Legacy phone'}
    ]}})
    try {
      const options = {server: server.clientOptions.server, token: accessToken}
      await assert.rejects(listAdbDevices(options), /verified connection/)
      assert.deepEqual(server.calls, [])
      const devices = await listAdbDevices({...options, caFile: join(directory, 'valid.pem')})
      assert.deepEqual(devices, [
        {serial: 'PHONE', name: 'Galaxy Fold', state: 'available'},
        {serial: 'OLD-PHONE', name: 'Legacy phone'}
      ])
      assert.deepEqual(server.calls, [{method: 'GET', url: '/adb-tunnel/v1/devices',
        authorization: `Bearer ${accessToken}`}])
      assert.deepEqual(server.adbCalls, [])
    }
    finally {
      await server.close()
    }
  })

  it('rejects redirects and malformed serials without including secret response values', async () => {
    const redirected = await fixture({redirect: true})
    const malformed = await fixture({deviceList: {devices: [{serial: 'serial\tspoof', name: accessToken}]}})
    try {
      for (const [server, error] of [[redirected, /HTTP 307/],
        [malformed, /Invalid STF gateway device list/]] as const) {
        await assert.rejects(listAdbDevices({server: server.clientOptions.server, token: accessToken}),
          failure => {
            assert.match((failure as Error).message, error)
            assert.doesNotMatch((failure as Error).message, new RegExp(accessToken))
            return true
          })
        assert.equal(server.calls.length, 1)
      }
    }
    finally {
      await Promise.all([redirected.close(), malformed.close()])
    }
  })
})

describe('STF ADB tunnel client', () => {
  it('finds adb in PATH after unusable SDK paths and prefers valid SDK or explicit paths',
    {skip: process.platform === 'win32'}, async t => {
      const home = await mkdtemp(join(directory, 'sdk-path-'))
      const pathAdb = await writeSdk(home)
      const installedSdk = join(home, 'sdk')
      const sdkBin = join(installedSdk, 'platform-tools')
      await mkdir(sdkBin, {recursive: true})
      const sdkAdb = await writeSdk(sdkBin)
      const server = await fixture({sessionError: {status: 409, payload: {code: 'device_busy'}}})
      const login = {server: server.clientOptions.server, token: accessToken, serial: 'PHONE'}
      const previous = {...process.env}
      const os = createRequire(import.meta.url)('node:os') as typeof import('node:os')
      const homedir = t.mock.method(os, 'homedir', () => home)
      syncBuiltinESMExports()
      mockAdbServer(t, () => '')
      try {
        process.env.PATH = home
        process.env.ANDROID_SDK_ROOT = join(home, 'missing-sdk')
        delete process.env.ANDROID_HOME
        await assert.rejects(connectTunnel(login), /Android device is busy/)
        assert.equal(await readFile(`${pathAdb}.calls`, 'utf8'), 'version\n')

        process.env.ANDROID_HOME = installedSdk
        await assert.rejects(connectTunnel(login), /Android device is busy/)
        assert.equal(await readFile(`${sdkAdb}.calls`, 'utf8'), 'version\n')
        await assert.rejects(connectTunnel({...login, adb: pathAdb}), /Android device is busy/)
        assert.equal(await readFile(`${pathAdb}.calls`, 'utf8'), 'version\nversion\n')
        await assert.rejects(connectTunnel({...login, adb: join(home, 'missing-adb')}), /Select the Android Studio SDK/)
        assert.equal(server.calls.length, 3)
      }
      finally {
        for (const key of ['PATH', 'ANDROID_SDK_ROOT', 'ANDROID_HOME']) {
          if (previous[key] === undefined) delete process.env[key]
          else process.env[key] = previous[key]
        }
        homedir.mock.restore()
        syncBuiltinESMExports()
        await server.close()
      }
    })

  it('leaves a pre-existing endpoint alone when the SDK daemon already lists it',
    {skip: process.platform === 'win32'}, async t => {
      const probe = net.createServer().listen(0, '127.0.0.1')
      await once(probe, 'listening')
      const {port} = probe.address() as net.AddressInfo
      await new Promise<void>(resolve => probe.close(() => resolve()))
      const server = await fixture({startupConfirmation: true})
      const adb = await writeSdk(await mkdtemp(join(directory, 'sdk-existing-')))
      mockAdbServer(t, () => `127.0.0.1:${port}\tdevice transport_id:7\n`)
      try {
        await assert.rejects(connectTunnel({server: server.clientOptions.server, serial: 'PHONE', token: accessToken,
          adb, localPort: port}), /Local SDK adb already uses this endpoint/)
        assert.equal(await readFile(`${adb}.calls`, 'utf8'), 'version\n')
        assert.deepEqual(server.calls.map(call => call.method), ['POST', 'DELETE'])
      }
      finally {
        await server.close()
      }
    })

  it('does not disconnect an endpoint taken between preflight and the SDK connect',
    {skip: process.platform === 'win32'}, async t => {
      const server = await fixture({startupConfirmation: true})
      const adb = await writeSdk(await mkdtemp(join(directory, 'sdk-racing-')), 'already connected')
      mockAdbServer(t, async () => {
        const calls = await readFile(`${adb}.calls`, 'utf8')
        const endpoint = /^connect (127\.0\.0\.1:\d+)$/m.exec(calls)?.[1]
        return endpoint ? `${endpoint}\tdevice transport_id:7\n` : ''
      })
      try {
        await assert.rejects(connectTunnel({server: server.clientOptions.server, serial: 'PHONE', token: accessToken,
          adb}), /Local SDK adb already uses this endpoint/)
        assert.match(await readFile(`${adb}.calls`, 'utf8'), /^version\nconnect 127\.0\.0\.1:\d+\n$/)
        assert.deepEqual(server.calls.map(call => call.method), ['POST', 'DELETE'])
      }
      finally {
        await server.close()
      }
    })

  const transports = [
    {label: 'unchanged ID', initialId: 7, finalId: 7, disconnect: true, host: '127.0.0.1'},
    {label: 'replaced ID', initialId: 7, finalId: 8, disconnect: false, host: '127.0.0.1'},
    {label: 'older SDK without an ID', initialId: undefined, finalId: undefined, disconnect: true, host: '127.0.0.1'},
    {label: 'IPv6-only daemon', initialId: 7, finalId: 7, disconnect: true, host: '::1'},
  ]
  for (const transport of transports) {
    it(`cleans up the SDK endpoint with ${transport.label}`,
      {skip: process.platform === 'win32'}, async t => {
        const server = await fixture()
        const adb = await writeSdk(await mkdtemp(join(directory, 'sdk-transport-')))
        let currentTransportId = transport.initialId
        let local: net.Socket | undefined
        mockAdbServer(t, async () => {
          const commands = await readFile(`${adb}.calls`, 'utf8')
          const port = /^connect 127\.0\.0\.1:(\d+)$/m.exec(commands)?.[1]
          if (!port || local?.destroyed) return ''
          if (!local) {
            local = net.createConnection({host: '127.0.0.1', port: Number(port)})
            local.on('error', () => {})
            await once(local, 'connect')
          }
          const id = currentTransportId === undefined ? '' : ` transport_id:${currentTransportId}`
          return `127.0.0.1:${port}\tdevice${id}\n`
        }, {host: transport.host})
        let tunnel: TunnelConnection | undefined
        try {
          tunnel = await connectTunnel({server: server.clientOptions.server, serial: 'PHONE', token: accessToken, adb})
          currentTransportId = transport.finalId
          const disconnected = once(local!, 'close')
          await tunnel.close()
          await disconnected
          const commands = (await readFile(`${adb}.calls`, 'utf8')).trimEnd().split('\n')
          assert.deepEqual(commands, ['version', `connect ${tunnel.endpoint}`,
            ...(transport.disconnect ? [`disconnect ${tunnel.endpoint}`] : [])])
          const hosts = (await readFile(`${adb}.hosts`, 'utf8')).trimEnd().split('\n')
          assert.deepEqual(hosts, Array(transport.disconnect ? 2 : 1).fill(transport.host === '::1' ? '[::1]' : transport.host))
        }
        finally {
          local?.destroy()
          await server.close(tunnel)
        }
      })
  }

  it('checks the version of an IPv6-only SDK daemon before opening a gateway session',
    {skip: process.platform === 'win32'}, async t => {
      const server = await fixture()
      const adb = await writeSdk(await mkdtemp(join(directory, 'sdk-ipv6-version-')))
      mockAdbServer(t, () => '', {host: '::1', version: '0028'})
      try {
        await assert.rejects(connectTunnel({server: server.clientOptions.server, serial: 'PHONE', token: accessToken,
          adb}), /ADB server version differs/)
        assert.deepEqual(server.calls, [])
        assert.equal(await readFile(`${adb}.calls`, 'utf8'), 'version\n')
      }
      finally {
        await server.close()
      }
    })

  for (const lateAccept of [false, true]) {
    it(`clears a transport published after the first cleanup probe (late socket accept: ${lateAccept})`,
      {skip: process.platform === 'win32'}, async t => {
        const server = await fixture()
        const adb = join(await mkdtemp(join(directory, 'sdk-connect-timeout-')), 'adb')
        await writeFile(adb, `#!/bin/sh
if [ "$1" = version ]; then
  printf 'Android Debug Bridge version 1.0.41\\n'
elif [ "$5" = connect ]; then
  printf '%s\\n' "$6" > "$0.transport"
  exec sleep 15
elif [ "$5" = disconnect ]; then
  rm "$0.transport"
  printf '%s\\n' "$6" > "$0.disconnected"
fi
`, {mode: 0o700})
        const readTransport = () => readFile(`${adb}.transport`, 'utf8').then(value => value.trim(), () => '')
        let cleanupProbes = 0
        mockAdbServer(t, async () => {
          const endpoint = await readTransport()
          if (!endpoint || ++cleanupProbes === 1) return ''
          return `${endpoint}\toffline transport_id:7\n`
        })
        const controller = new AbortController()
        const interrupted = assert.rejects(connectTunnel({server: server.clientOptions.server, serial: 'PHONE',
          token: accessToken, adb, connectTimeoutMs: 2000, signal: controller.signal}),
        lateAccept ? /cancelled|could not connect/ : /ADB tunnel connection timed out/)
        void interrupted.catch(() => {})
        let endpoint = ''
        let local: net.Socket | undefined
        try {
          await waitUntil(async () => {
            endpoint = await readTransport()
            return endpoint !== ''
          })
          const port = Number(endpoint.split(':')[1])
          if (lateAccept) {
            const emit = net.Server.prototype.emit
            t.mock.method(net.Server.prototype, 'emit', function(this: net.Server, event: string, ...args: unknown[]) {
              if (event === 'connection' && (this.address() as net.AddressInfo)?.port === port) controller.abort()
              return Reflect.apply(emit, this, [event, ...args])
            })
          }
          local = net.createConnection({host: '127.0.0.1', port})
          local.on('error', () => {})
          await once(local, 'connect')
          if (!lateAccept) {
            local.write('ADB transport registered')
            await waitUntil(() => server.received.length > 0)
          }
          await interrupted
          assert.equal(controller.signal.aborted, lateAccept)
          assert.equal(cleanupProbes, 2)
          assert.equal(await readTransport(), '')
          assert.equal((await readFile(`${adb}.disconnected`, 'utf8')).trim(), endpoint)
          assert.deepEqual(server.calls.map(call => call.method), ['POST', 'DELETE'])
        }
        finally {
          local?.destroy()
          await server.close()
        }
      })
  }

  it('confirms startup only after the SDK connects, with the session control credential', async () => {
    const server = await fixture({startupConfirmation: true})
    let tunnel: TunnelConnection | undefined
    try {
      tunnel = await connectTunnel(server.clientOptions)
      assert.deepEqual(server.calls.map(({method, url}) => [method, url]), [
        ['POST', '/adb-tunnel/v1/sessions'], ['POST', '/adb-tunnel/v1/sessions/session1/ready']
      ])
    }
    finally {
      await server.close(tunnel)
    }
  })

  it('closes the tunnel when the startup acknowledgement fails', async () => {
    const server = await fixture({startupConfirmation: true, startupError: true})
    try {
      await assert.rejects(connectTunnel(server.clientOptions), /HTTP 409/)
      assert.equal(server.calls.at(-1)?.method, 'DELETE')
      assert.equal(server.adbCalls.at(-1)?.[4], 'disconnect')
    }
    finally {
      await server.close()
    }
  })

  it('uses fixed diagnostics for gateway key errors and hides unknown response details', async () => {
    for (const [code, message] of [
      ['adb_key_missing', /no registered ADB key.*Settings.*ADB Keys/],
      ['adb_key_unregistered', /did not recognize.*ADB public key.*Settings.*ADB Keys/],
      ['device_busy', /Android device is busy/],
      ['device_unavailable', /Android device is unavailable/],
      ['adb_reservation_required', /release this older reservation.*adb connect again/i],
      ['adb_reservation_unsupported', /ask the operator to upgrade STF/i],
      ['unrecognized', /HTTP 409/]
    ] as const) {
      const server = await fixture({sessionError: {status: 409, payload: {code, error: accessToken}}})
      try {
        await assert.rejects(connectTunnel(server.clientOptions), (error: Error) => {
          assert.match(error.message, message)
          assert.doesNotMatch(error.message, new RegExp(accessToken))
          return true
        })
        assert.deepEqual(server.adbCalls, [])
        assert.equal(server.calls.length, 1)
      }
      finally {
        await server.close()
      }
    }
  })

  it('submits only an identified public fingerprint and explains an SDK authentication failure',
    {skip: process.platform === 'win32'}, async t => {
      const home = await mkdtemp(join(directory, 'sdk-home-'))
      const adb = join(home, 'adb')
      await mkdir(join(home, '.android'))
      const key = Buffer.alloc(524)
      key.writeUInt32LE(64)
      const fingerprint = createHash('md5').update(key).digest('hex').match(/../g)!.join(':')
      await writeFile(join(home, '.android', 'adbkey.pub'), `${key.toString('base64')} user@local\n`)
      await writeFile(adb, `#!/bin/sh
if [ "$1" = version ]; then
  printf 'Android Debug Bridge version 1.0.41\\n'
elif [ "$5" = connect ]; then
  if [ "$2" != localhost ]; then
    printf '* cannot start server on remote host\\n' >&2
    exit 1
  fi
  printf 'failed to authenticate to %s\\n' "$6"
  printf '%s\\n' ${accessToken} >&2
fi
`, {mode: 0o700})
      const server = await fixture({expectedFingerprints: [fingerprint]})
      const os = createRequire(import.meta.url)('node:os') as typeof import('node:os')
      const homedir = t.mock.method(os, 'homedir', () => home)
      syncBuiltinESMExports()
      const createConnection = net.createConnection
      t.mock.method(net, 'createConnection', (...args: unknown[]) => {
        const address = args[0] as net.NetConnectOpts | undefined
        if (address && 'port' in address && address.port === 5037) {
          const socket = new net.Socket()
          process.nextTick(() => socket.emit('error', Object.assign(new Error('fixture'), {
            code: 'ECONNREFUSED'
          })))
          return socket
        }
        return Reflect.apply(createConnection, net, args)
      })
      try {
        await assert.rejects(connectTunnel({server: server.clientOptions.server, serial: 'PHONE',
          token: accessToken, adb, connectTimeoutMs: 3000}), (error: Error) => {
          assert.match(error.message, /could not authenticate.*Settings.*ADB Keys/)
          assert.doesNotMatch(error.message, new RegExp(accessToken))
          return true
        })
        assert.equal(server.calls.at(-1)?.method, 'DELETE')
      }
      finally {
        homedir.mock.restore()
        syncBuiltinESMExports()
        await server.close()
      }
    })

  it('opens the verified stream before binding and cancels an unfinished bind promptly', async t => {
    const server = await fixture()
    const controller = new AbortController()
    const listen = net.Server.prototype.listen
    let bound = false
    t.mock.method(net.Server.prototype, 'listen', function(this: net.Server, ...args: unknown[]) {
      assert.equal(server.streams.clients.size, 1, 'stream must be ready before exposing localhost')
      bound = true
      const result = Reflect.apply(listen, this, args)
      controller.abort()
      return result
    })
    try {
      const started = Date.now()
      await assert.rejects(connectTunnel({...server.clientOptions, signal: controller.signal}),
        /Connection cancelled/)
      assert.equal(bound, true)
      assert.ok(Date.now() - started < 1500, 'abort must not wait for the bind timeout')
      assert.equal(server.adbCalls.length, 0)
      assert.equal(server.calls.at(-1)?.method, 'DELETE')
    }
    finally {
      t.mock.restoreAll()
      await server.close()
    }
  })

  it('settles an interrupted connect before issuing its independent cleanup disconnect', async () => {
    const server = await fixture()
    const controller = new AbortController()
    const original = server.clientOptions.runAdb!
    let connectSettled = false
    try {
      await assert.rejects(connectTunnel({...server.clientOptions, signal: controller.signal,
        runAdb: async args => {
          if (args[4] === 'connect') {
            await original(args)
            controller.abort()
            await new Promise(resolve => setTimeout(resolve, 40))
            connectSettled = true
            throw new Error('The SDK connect child was cancelled')
          }
          assert.equal(connectSettled, true, 'cleanup must not race an outstanding connect')
          await original(args)
        }}), /cancelled|could not connect/)
      assert.deepEqual(server.adbCalls.map(args => args[4]), ['connect', 'disconnect'])
      assert.equal(server.calls.at(-1)?.method, 'DELETE')
    }
    finally {
      await server.close()
    }
  })

  it('keeps an attached stream after ticket expiry until the gateway closes it', async () => {
    const server = await fixture({ticketMs: 80, sessionMs: 220})
    let tunnel: TunnelConnection | undefined
    try {
      tunnel = await connectTunnel(server.clientOptions)
      let ended = false
      void tunnel.closed.then(() => { ended = true }, () => { ended = true })
      const expiry = assert.rejects(tunnel.closed, /stream closed/)
      await new Promise(resolve => setTimeout(resolve, 110))
      assert.equal(ended, false, 'one-use ticket expiry must not end an attached ADB session')
      await expiry
    }
    finally {
      await server.close(tunnel)
    }
  })

  it('streams until the gateway deadline when the client clock runs ahead', async () => {
    const server = await fixture({gatewayClockOffsetMs: -120000, ticketMs: 80, sessionMs: 350})
    let tunnel: TunnelConnection | undefined
    try {
      tunnel = await connectTunnel(server.clientOptions)
      const expiry = assert.rejects(tunnel.closed, /stream closed/)
      const packet = Buffer.from([0, 255, 0])
      server.local.write(packet)
      await waitUntil(() => server.localReceived.length > 0)
      assert.deepEqual(Buffer.concat(server.localReceived), packet)
      await expiry
      assert.equal(server.calls.at(-1)?.method, 'DELETE')
    }
    finally {
      await server.close(tunnel)
    }
  })

  it('keeps an idle tunnel open while the gateway answers heartbeat pings', {timeout: 5000}, async t => {
    t.mock.timers.enable({apis: ['setTimeout']})
    const server = await fixture()
    let tunnel: TunnelConnection | undefined
    try {
      tunnel = await connectTunnel(server.clientOptions)
      const stream = [...server.streams.clients][0]!
      for (let probe = 0; probe < 4; probe++) {
        const ping = once(stream, 'ping')
        t.mock.timers.tick(10000)
        await ping
        // A server ping follows the automatic pong and confirms it was read.
        const reply = once(stream, 'pong')
        const marker = Buffer.from([probe])
        stream.ping(marker)
        const [pong] = await reply
        assert.deepEqual(pong, marker)
      }
      await tunnel.close()
      await tunnel.closed
    }
    finally {
      await server.close(tunnel)
    }
  })

  it('cleans up an idle tunnel when the gateway stops answering heartbeat pings', {timeout: 5000}, async t => {
    t.mock.timers.enable({apis: ['setTimeout']})
    const server = await fixture({autoPong: false})
    let tunnel: TunnelConnection | undefined
    try {
      tunnel = await connectTunnel(server.clientOptions)
      const stream = [...server.streams.clients][0]!
      const ping = once(stream, 'ping')
      t.mock.timers.tick(10000)
      await ping
      const closed = assert.rejects(tunnel.closed, /STF tunnel heartbeat timed out/)
      t.mock.timers.tick(30000)
      await closed
      assert.deepEqual(server.adbCalls.map(args => args[4]), ['connect', 'disconnect'])
      assert.deepEqual(server.calls.map(call => call.method), ['POST', 'DELETE'])
    }
    finally {
      await server.close(tunnel)
    }
  })

  it('transfers binary data through one loopback connection and cleans up only its session', async () => {
    const server = await fixture()
    let tunnel: TunnelConnection | undefined
    try {
      tunnel = await connectTunnel(server.clientOptions)
      assert.match(tunnel.endpoint, /^127\.0\.0\.1:\d+$/)
      assert.equal(tunnel.serial, 'PHONE')
      const packet = Buffer.from([0, 255, 0, 128, 0, 1, 13, 10])
      server.local.write(packet)
      await waitUntil(() => server.localReceived.length > 0)
      assert.deepEqual(Buffer.concat(server.received), packet)
      assert.deepEqual(Buffer.concat(server.localReceived), packet)
      const port = Number(tunnel.endpoint.split(':')[1])
      const duplicate = net.createServer()
      try {
        duplicate.listen(port, '127.0.0.1')
        await assert.rejects(once(duplicate, 'listening'), {code: 'EADDRINUSE'})
      }
      finally {
        duplicate.close()
      }
      const extra = net.createConnection({host: '127.0.0.1',
        port})
      await new Promise<void>(resolve => {
        extra.on('error', () => {})
        extra.once('close', () => resolve())
      })
      assert.equal(extra.bytesRead, 0)
      await tunnel.close()
      await tunnel.closed
      assert.deepEqual(server.adbCalls.map(args => args.slice(4)), [
        ['connect', tunnel.endpoint], ['disconnect', tunnel.endpoint]
      ])
      assert.deepEqual(server.calls, [
        {method: 'POST', url: '/adb-tunnel/v1/sessions', authorization: `Bearer ${accessToken}`},
        {method: 'DELETE', url: '/adb-tunnel/v1/sessions/session1',
          authorization: `Bearer ${controlToken}`}
      ])
    }
    finally {
      await server.close(tunnel)
    }
  })

  it('buffers the gateway greeting until SDK adb opens its local connection', async () => {
    const greeting = Buffer.from([67, 78, 88, 78, 0, 255])
    const server = await fixture({onStream: stream => stream.send(greeting, {binary: true})})
    let tunnel: TunnelConnection | undefined
    try {
      tunnel = await connectTunnel(server.clientOptions)
      await waitUntil(() => server.localReceived.length > 0)
      assert.deepEqual(Buffer.concat(server.localReceived), greeting)
    }
    finally {
      await server.close(tunnel)
    }
  })

  it('fails closed on lease/stream loss and does not reacquire a device automatically', async () => {
    const server = await fixture()
    let tunnel: TunnelConnection | undefined
    try {
      tunnel = await connectTunnel(server.clientOptions)
      for (const stream of server.streams.clients) {
        stream.close(1008, `${accessToken} ${streamTicket} ${controlToken}`)
      }
      await assert.rejects(tunnel.closed, error => {
        assert.match((error as Error).message, /closed/)
        assert.doesNotMatch((error as Error).message,
          new RegExp(`${accessToken}|${streamTicket}|${controlToken}`))
        return true
      })
      assert.equal(server.calls.filter(call => call.method === 'POST').length, 1)
      assert.equal(server.adbCalls.filter(args => args[4] === 'disconnect').length, 1)
    }
    finally {
      await server.close(tunnel)
    }
  })

  it('accepts a custom CA while preserving TLS verification for API and WebSocket', async () => {
    const server = await fixture({tls: 'valid'})
    let tunnel: TunnelConnection | undefined
    try {
      tunnel = await connectTunnel({...server.clientOptions, caFile: join(directory, 'valid.pem')})
      server.local.write(Buffer.from('tls roundtrip'))
      await waitUntil(() => server.localReceived.length > 0)
      assert.equal(Buffer.concat(server.localReceived).toString(), 'tls roundtrip')
    }
    finally {
      await server.close(tunnel)
    }
  })

  it('rejects an untrusted TLS certificate before sending a token', async () => {
    const server = await fixture({tls: 'valid'})
    try {
      await assert.rejects(connectTunnel(server.clientOptions), /verified connection/)
      assert.equal(server.calls.length, 0)
      assert.equal(server.adbCalls.length, 0)
    }
    finally {
      await server.close()
    }
  })

  it('rejects a hostname mismatch even when the certificate is trusted', async () => {
    const server = await fixture({tls: 'mismatch'})
    try {
      await assert.rejects(connectTunnel({...server.clientOptions,
        caFile: join(directory, 'mismatch.pem')}), /verified connection/)
      assert.equal(server.calls.length, 0)
      assert.equal(server.adbCalls.length, 0)
    }
    finally {
      await server.close()
    }
  })

  it('rejects HTTP redirects without following or exposing a token-bearing location', async () => {
    const server = await fixture({redirect: true})
    try {
      await assert.rejects(connectTunnel(server.clientOptions), error => {
        assert.match((error as Error).message, /HTTP 307/)
        assert.doesNotMatch((error as Error).message, new RegExp(accessToken))
        return true
      })
      assert.equal(server.calls.length, 1)
      assert.equal(server.adbCalls.length, 0)
    }
    finally {
      await server.close()
    }
  })

  it('rejects a cross-origin or token-bearing WebSocket URL before SDK adb', async () => {
    for (const streamUrl of [
      () => 'wss://unexpected.invalid/adb-tunnel/v1/sessions/session1/stream',
      (origin: string) => `${origin.replace(/^http/, 'ws')}` +
        `/adb-tunnel/v1/sessions/session1/stream?ticket=${streamTicket}`
    ]) {
      const server = await fixture({streamUrl})
      try {
        await assert.rejects(connectTunnel(server.clientOptions), error => {
          assert.match((error as Error).message, /unexpected stream address/)
          assert.doesNotMatch((error as Error).message, new RegExp(streamTicket))
          return true
        })
        assert.equal(server.adbCalls.length, 0)
      }
      finally {
        await server.close()
      }
    }
  })

  it('requires a private POSIX token file and reads it without passing it to adb', async () => {
    const server = await fixture()
    const tokenFile = join(directory, 'access-token')
    let tunnel: TunnelConnection | undefined
    try {
      await writeFile(tokenFile, `${accessToken}\n`, {mode: 0o600})
      const options = {...server.clientOptions, tokenFile}
      delete options.token
      if (process.platform !== 'win32') {
        await chmod(tokenFile, 0o644)
        await assert.rejects(connectTunnel(options), /permissions 0600/)
        assert.equal(server.calls.length, 0)
        await chmod(tokenFile, 0o600)
      }
      tunnel = await connectTunnel(options)
      assert.doesNotMatch(JSON.stringify(server.adbCalls), new RegExp(accessToken))
    }
    finally {
      await server.close(tunnel)
    }
  })

  it('rejects insecure remote origins and URL credentials, paths, queries, and fragments', async () => {
    for (const server of [
      'http://stf.example.test', 'https://user:password@stf.example.test',
      'https://stf.example.test/path', 'https://stf.example.test?token=secret',
      'https://stf.example.test#secret'
    ]) {
      await assert.rejects(connectTunnel({server, serial: 'PHONE', token: accessToken,
        runAdb: async () => { throw new Error('Must not invoke adb') }}), /HTTPS origin/)
    }
  })

  it('cleans up an SDK connection failure without exposing subprocess output', async () => {
    const server = await fixture()
    try {
      await assert.rejects(connectTunnel({...server.clientOptions, runAdb: async args => {
        server.adbCalls.push(args)
        if (args[4] === 'connect') {
          throw new Error(`Synthetic SDK failure: ${accessToken} ${streamTicket}`)
        }
      }}), error => {
        assert.match((error as Error).message, /SDK adb could not connect/)
        assert.doesNotMatch((error as Error).message, new RegExp(`${accessToken}|${streamTicket}`))
        return true
      })
      assert.equal(server.calls.at(-1)?.method, 'DELETE')
      assert.equal(server.adbCalls.at(-1)?.[4], 'disconnect')
    }
    finally {
      await server.close()
    }
  })
})
