// Placeholder until the CLI moves here from DeviceFarmer/stf#1193. It only
// knows --version and --help, which is enough to check that the published
// package installs and runs.
import {readFile} from 'node:fs/promises'

const usage = `Usage: stc [--help] [--version]

The STF command-line client. Commands are on their way.
`

// One level up from src/ in a checkout and from dist/ in the installed package.
async function version(): Promise<string> {
  const metadata = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  return String(metadata.version)
}

export async function main(argv: string[]): Promise<void> {
  if (!argv.length || (argv.length === 1 && (argv[0] === '--help' || argv[0] === '-h'))) {
    process.stdout.write(usage)
    return
  }
  if (argv.length === 1 && argv[0] === '--version') {
    process.stdout.write(`${await version()}\n`)
    return
  }
  throw new Error('Unknown command. Run stc --help for usage.')
}

export function reportError(error: unknown): void {
  process.stderr.write(`stc: ${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
}
