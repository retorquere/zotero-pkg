#!/usr/bin/env node

import Chalk from 'chalk'
import { copyFile, readdir, readFile, stat, unlink, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import Path from 'node:path'

import { run } from './staging.js'

const amber = Chalk.hex('#FFB000')

const BASE_URL = 'https://zotero.retorque.re/file/apt-package-archive/'
const CONCURRENCY = 3

function banner(s, c = '*') {
  console.log('\n\n')
  const msg = `${c.repeat(3)} ${s} ${c.repeat(3)}`
  console.log(Chalk.bgBlack(amber(c.repeat(msg.length))))
  console.log(Chalk.bgBlack(amber(msg)))
  console.log(Chalk.bgBlack(amber(c.repeat(msg.length))))
}

function humanReadable(size) {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB']
  while (size >= 1024 && units[1]) {
    size /= 1024
    units.shift()
  }
  return `${size.toFixed(1)} ${units[0]}`
}

async function warmOne(name) {
  const url = `${BASE_URL}${encodeURIComponent(name)}`

  // A cheap HEAD first: if Cloudflare already has the file, there is no need to download it.
  const check = await fetch(url, { method: 'HEAD' })
  if (check.status === 404) return { status: 'not published (HTTP 404)' }
  if (!check.ok) return { status: `HTTP ${check.status}` }

  const cached = check.headers.get('cf-cache-status') ?? '(none)'
  const age = check.headers.get('age')
  if (cached === 'HIT' || cached === 'STALE' || cached === 'REVALIDATED') {
    return { status: `${cached}${age ? ` (age ${age}s)` : ''}` }
  }

  // Stream and drain the body so Cloudflare populates its cache even when HEAD is not cached for .deb files.
  const warm = await fetch(url)
  if (warm.body) {
    for await (const _chunk of warm.body) {
      // discard
    }
  }
  if (!warm.ok) return { status: `HTTP ${warm.status}` }
  const warmedFrom = warm.headers.get('cf-cache-status') ?? '(none)'

  // Confirm with a lightweight HEAD check
  const confirm = await fetch(url, { method: 'HEAD' })
  const now = confirm.headers.get('cf-cache-status') ?? '(none)'
  const confirmAge = confirm.headers.get('age')

  return { status: `${warmedFrom === now ? now : `${warmedFrom} → ${now}`}${confirmAge ? ` (age ${confirmAge}s)` : ''}` }
}

async function warmAll(names) {
  const statuses = new Map()
  let index = 0

  async function worker() {
    while (index < names.length) {
      const name = names[index++]
      try {
        const { status } = await warmOne(name)
        console.log(`${name}: ${status}`)
        statuses.set(name, status)
      }
      catch (err) {
        statuses.set(name, `error (${err.message})`)
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, names.length) }, worker))
  return statuses
}

async function main() {
  const repo = Path.resolve('apt')
  if (!existsSync(repo)) {
    console.log('no apt directory found; nothing to warm or index')
    return
  }
  process.chdir(repo)

  banner('warming CDN cache', '=')
  const files = (await readdir('.')).filter(f => !f.match(/^index\./))
  const stats = new Map()
  for (const name of files.sort()) {
    const s = await stat(name)
    if (s.isFile()) stats.set(name, s)
  }

  const debs = [...stats.keys()].filter(name => name.endsWith('.deb'))
  if (!debs.length) {
    console.log('no .deb files found; skipping index build')
    return
  }
  const cache = await warmAll(debs)

  banner('building index', '=')
  await copyFile('../README.css', 'index.css')
  const readme = await readFile('../README.md', 'utf8')

  let md = `% Zotero packages for Debian-based systems\n${readme}\n\n`
  md += '| File name | Size | CDN cache |\n| --------- | ---- | --------- |\n'

  for (const [name, s] of stats) {
    md += `| [${name}](${encodeURIComponent(name)}) | ${humanReadable(s.size)} | ${cache.get(name) ?? '-'} |\n`
  }

  await writeFile('index.md', md)
  run('pandoc', ['--standalone', '--css=index.css', '-i', 'index.md', '-o', 'index.html'])
  await unlink('index.md')
}

main().catch(err => {
  console.error(err)
  process.exit(1)
})
