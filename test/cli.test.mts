import assert from 'node:assert/strict'
import {execFile} from 'node:child_process'
import {readFile} from 'node:fs/promises'
import {join} from 'node:path'
import {describe, it} from 'node:test'
import {fileURLToPath} from 'node:url'
import {promisify, stripVTControlCharacters} from 'node:util'
import {main} from '../src/cli.mts'
import type {ConnectTunnelOptions, listAdbDevices as listDevices} from '../src/client.mts'

const execFileAsync = promisify(execFile)
const packagePath = fileURLToPath(new URL('..', import.meta.url))
const stc = join(packagePath, 'src', 'stc.mts')
const secret = 'namespace-test-token-must-not-appear'
// Some supported Node versions warn when these subprocess tests run the TypeScript sources.
const disableTypeStrippingWarning = '--disable-warning=ExperimentalWarning'

async function command(entry: string, args: string[]) {
  try {
    const result = await execFileAsync(process.execPath, [disableTypeStrippingWarning, entry, ...args], {
      timeout: 5000,
      env: {...process.env, STF_ACCESS_TOKEN: secret},
      maxBuffer: 131072
    })
    return {...result, code: 0}
  }
  catch (error) {
    const result = error as Error & {code: number, stdout: string, stderr: string}
    if (typeof result.code !== 'number') throw error
    return {stdout: result.stdout, stderr: result.stderr, code: result.code}
  }
}

describe('STF CLI command namespace', () => {
  it('provides help at each public namespace level without requiring credentials or an SDK', async () => {
    for (const args of [[], ['--help'], ['auth'], ['auth', '--help'], ['auth', 'login', '--help'],
      ['auth', 'status', '--help'], ['auth', 'logout', '--help'], ['adb'], ['adb', '--help'],
      ['adb', 'list', '--help'],
      ['adb', 'connect', '--help']]) {
      const result = await command(stc, args)
      assert.equal(result.code, 0, result.stderr)
      assert.match(result.stdout, /^Usage:\s+stc /)
      assert.equal(result.stderr, '')
      assert.doesNotMatch(result.stdout, /stf utils/)
      assert.doesNotMatch(result.stdout, new RegExp(secret))
    }
  })

  it('prints the version of the installed CLI package', async () => {
    const metadata = JSON.parse(await readFile(join(packagePath, 'package.json'), 'utf8'))
    const result = await command(stc, ['--version'])
    assert.equal(result.code, 0, result.stderr)
    assert.equal(result.stdout, `${metadata.version}\n`)
  })

  it('rejects unknown namespaces, unsafe options, and missing arguments without echoing values', async () => {
    for (const args of [[secret], ['auth', secret], ['adb', secret], ['adb', 'connect'],
      ['auth', 'login'], ['auth', 'login', '--server', 'https://stf.invalid', '--token', secret],
      ['auth', 'status', '--server', secret], ['auth', 'logout', secret],
      ['adb', 'list', secret], ['adb', 'list', '--server', secret],
      ['adb', 'connect', 'PHONE', '--token-file', secret],
      ['adb', 'connect', 'PHONE', '--token', secret],
      ['adb', 'connect', 'PHONE', '--insecure', '--help'],
      ['adb', 'connect', 'PHONE', '--server', 'https://stf.invalid', '--local-port', '2.5']]) {
      const result = await command(stc, args)
      assert.equal(result.code, 1)
      assert.equal(result.stdout, '')
      assert.ok(result.stderr.length > 0)
      assert.doesNotMatch(result.stderr, new RegExp(secret))
      assert.doesNotMatch(result.stderr, /Error:|\n\s+at /)
    }
  })

  it('imports the command module without running the bin entry point', async () => {
    const {stdout, stderr} = await execFileAsync(process.execPath, [disableTypeStrippingWarning, '--input-type=module', '--eval',
      `process.argv = ['node', 'ignored', '${secret}'];
       const cli = await import(${JSON.stringify(new URL('../src/cli.mts', import.meta.url).href)});
       process.stdout.write('IMPORTED_ONLY\\n');
       await cli.main(['adb', '--help']);`], {timeout: 5000})
    assert.equal(stderr, '')
    assert.match(stdout, /^IMPORTED_ONLY\nUsage: stc adb/)
    assert.doesNotMatch(stdout, new RegExp(secret))
  })

  it('lists devices using only the saved farm and token', async t => {
    const login = {server: 'https://stf.invalid', email: 'tester@example.org', token: secret}
    const readLogin = t.mock.fn(async () => login)
    const listAdbDevices = t.mock.fn<typeof listDevices>(async () => [
      {serial: 'ANDROID-1', name: 'Galaxy Fold', state: 'available'},
      {serial: 'ANDROID-2', name: 'Pixel', state: 'reserved'},
      {serial: 'ANDROID-3', name: 'Legacy result'}
    ])
    const print = t.mock.fn<(message: string) => void>()
    await main(['adb', 'list', '--ca-file', 'fixture.pem'], {
      readLogin, listAdbDevices, print,
      async connectTunnel() {
        throw new Error('Listing must not open a tunnel')
      }
    })
    assert.equal(readLogin.mock.callCount(), 1)
    assert.deepEqual(listAdbDevices.mock.calls[0]?.arguments, [
      {server: login.server, token: secret, caFile: 'fixture.pem'}
    ])
    assert.deepEqual(print.mock.calls[0]?.arguments, [
      'SERIAL\tDEVICE\tSTATUS\nANDROID-1\tGalaxy Fold\tAvailable\n' +
      'ANDROID-2\tPixel\tReserved by you\nANDROID-3\tLegacy result\tReserved by you\n'
    ])
  })

  it('reports an empty list and tells a user without a profile to sign in', async () => {
    const output: string[] = []
    const dependencies = {
      async readLogin() {
        return {server: 'https://stf.invalid', email: 'tester@example.org', token: secret}
      },
      async listAdbDevices() {
        return []
      },
      async connectTunnel() {
        throw new Error('Listing must not open a tunnel')
      },
      print: (message: string) => {
        output.push(message)
      }
    }
    await main(['adb', 'list'], {...dependencies, stdout: {isTTY: true}})
    assert.match(output[0]!, /No devices are available for ADB/)
    await main(['adb', 'list'], dependencies)
    assert.equal(output[1], 'SERIAL\tDEVICE\tSTATUS\n')
    await assert.rejects(main(['adb', 'list'], {
      ...dependencies,
      readLogin: async () => {
        throw new Error('No STF login is saved. Run stc auth login --server URL.')
      },
      listAdbDevices: async () => {
        assert.fail('Without a login the CLI must not call the gateway')
      }
    }), /No STF login is saved.*stc auth login/)
  })

  it('aligns terminal columns by display width and styles the status after padding', async t => {
    const noColor = process.env.NO_COLOR
    delete process.env.NO_COLOR
    t.after(() => {
      if (noColor === undefined) delete process.env.NO_COLOR
      else process.env.NO_COLOR = noColor
    })
    const print = t.mock.fn<(message: string) => void>()
    const dependencies = {
      print,
      stdout: {isTTY: true, hasColors: () => true},
      async readLogin() {
        return {server: 'https://stf.invalid', email: 'tester@example.org', token: secret}
      },
      async listAdbDevices(): Promise<Awaited<ReturnType<typeof listDevices>>> {
        return [
          {serial: 'ANDROID-123', name: 'Galaxy A55 5G', state: 'available'},
          {serial: 'TAB', name: '手机 📱', state: 'reserved'},
          {serial: 'A2', name: 'Cafe\u0301', state: 'available'}
        ]
      },
      async connectTunnel() {
        throw new Error('Listing must not open a tunnel')
      }
    }
    await main(['adb', 'list'], dependencies)
    const colored = print.mock.calls[0]!.arguments[0]
    const expected = [
      'SERIAL       DEVICE         STATUS',
      'ANDROID-123  Galaxy A55 5G  Available',
      'TAB          手机 📱        Reserved by you',
      'A2           Cafe\u0301           Available'
    ].join('\n') + '\n'
    assert.equal(stripVTControlCharacters(colored), expected)
    assert.ok(colored.includes('\x1b[32mAvailable\x1b[39m'))
    assert.ok(colored.includes('\x1b[36mReserved by you\x1b[39m'))

    process.env.NO_COLOR = '1'
    await main(['adb', 'list'], dependencies)
    assert.equal(print.mock.calls[1]!.arguments[0], expected)
  })

  it('connects with Keychain by default and keeps explicit manual credentials independent', async t => {
    const login = {server: 'https://stf.invalid', email: 'tester@example.org', token: secret}
    const readLogin = t.mock.fn(async () => login)
    const connectTunnel = t.mock.fn(async (_options: ConnectTunnelOptions) => ({
      serial: 'ANDROID-1', endpoint: '127.0.0.1:5557', sessionId: 'session',
      closed: Promise.resolve(), async close() {}
    }))
    const print = t.mock.fn<(message: string) => void>()
    const dependencies = {
      readLogin, connectTunnel, print,
      async listAdbDevices() {
        throw new Error('Connecting must not list devices')
      }
    }
    await main(['adb', 'connect', 'ANDROID-1', '--local-port', '5557'], dependencies)
    await main(['adb', 'connect', 'ANDROID-1', '--server', 'https://other.invalid',
      '--token-file', 'private.txt'], dependencies)
    assert.equal(readLogin.mock.callCount(), 1)
    assert.deepEqual(connectTunnel.mock.calls.map(({arguments: [{signal, ...options}]}) => {
      assert.ok(signal instanceof AbortSignal)
      return options
    }), [
      {serial: 'ANDROID-1', server: login.server, token: secret, localPort: 5557},
      {serial: 'ANDROID-1', server: 'https://other.invalid', tokenFile: 'private.txt', localPort: 0}
    ])
    assert.match(String(print.mock.calls[0]?.arguments[0]), /Connected ANDROID-1 as 127.0.0.1:5557/)
    assert.doesNotMatch(JSON.stringify(print.mock.calls), new RegExp(secret))
  })
})
