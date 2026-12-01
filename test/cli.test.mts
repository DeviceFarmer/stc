import assert from 'node:assert/strict'
import {execFile} from 'node:child_process'
import {readFile} from 'node:fs/promises'
import {it} from 'node:test'
import {fileURLToPath} from 'node:url'
import {promisify} from 'node:util'

const run = promisify(execFile)
const stc = fileURLToPath(new URL('../src/stc.mts', import.meta.url))

it('prints the package version', async () => {
  const metadata = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  const {stdout} = await run(process.execPath, [stc, '--version'])
  assert.equal(stdout, `${metadata.version}\n`)
})

it('prints usage without arguments', async () => {
  const {stdout} = await run(process.execPath, [stc])
  assert.match(stdout, /^Usage: stc /)
})

it('fails on an unknown command', async () => {
  await assert.rejects(run(process.execPath, [stc, 'nope']), (error: {code: number, stderr: string}) => {
    assert.equal(error.code, 1)
    assert.match(error.stderr, /Unknown command/)
    return true
  })
})
