#!/usr/bin/env node
/**
 * Scarica i prezzi dei carburanti del giorno (MIMIT, dati aperti IODL 2.0) e scrive i file che legge l'app:
 *   <cartella>/index.json            { v, extracted, tiles: ["44.0_11.0", …] }
 *   <cartella>/t/<lat0>_<lon0>.json  { v, extracted, s: [[id, nome, bandiera, indirizzo, comune, prov, lat, lon, prezzi, agg], …] }
 * Uso: node scripts/fuel-prices/build.mjs [cartella]   (predefinita: fuel)
 * Se qualcosa non torna esce con errore e la cartella resta com'era.
 */
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { buildZones, decodeText } from './parse.mjs'

const SOURCE = 'https://www.mimit.gov.it/images/exportCSV/'
const MIN_STATIONS = 10_000
const TRIES = 3

async function download(name) {
  for (let i = 1; ; i++) {
    try {
      const res = await fetch(SOURCE + name, { headers: { 'user-agent': 'fuel-prices-bot/1.0' }, signal: AbortSignal.timeout(90_000) })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      return decodeText(new Uint8Array(await res.arrayBuffer()))
    } catch (e) {
      if (i >= TRIES) throw new Error(`${name}: ${e.message}`)
      await new Promise((r) => setTimeout(r, i * 10_000))
    }
  }
}

const out = path.resolve(process.argv[2] ?? 'fuel')
const [stationsText, pricesText] = await Promise.all([download('anagrafica_impianti_attivi.csv'), download('prezzo_alle_8.csv')])
const { extracted, count, tiles } = buildZones(stationsText, pricesText)
if (!extracted) throw new Error("manca la data dell'estrazione")
if (count < MIN_STATIONS) throw new Error(`solo ${count} impianti con prezzo (minimo ${MIN_STATIONS}): non pubblico`)

// si scrive in una cartella a parte e si scambia alla fine: mai dati a metà
const tmp = `${out}.nuovo`
await rm(tmp, { recursive: true, force: true })
await mkdir(path.join(tmp, 't'), { recursive: true })
const keys = Object.keys(tiles).sort()
for (const key of keys) await writeFile(path.join(tmp, 't', `${key}.json`), JSON.stringify({ v: 1, extracted, s: tiles[key] }))
await writeFile(path.join(tmp, 'index.json'), JSON.stringify({ v: 1, extracted, tiles: keys }))
await rm(out, { recursive: true, force: true })
await rename(tmp, out)
console.log(`Prezzi del ${extracted}: ${count} impianti in ${keys.length} zone`)
