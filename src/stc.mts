#!/usr/bin/env node
import {main, reportError} from './cli.mts'

main(process.argv.slice(2)).catch(reportError)
