/**
 * Lettura dei due file dei prezzi carburante del MIMIT (dati aperti IODL 2.0) e divisione in zone.
 * Modulo puro (niente rete né disco): lo usano build.mjs e src/lib/__tests__/fuelPrices.ts.
 */

const TILE = 0.5
const MAX_AGE_DAYS = 30

const FUELS = { Benzina: 'b', Gasolio: 'g', GPL: 'l', Metano: 'm' }
const PLANT_TYPES = new Set(['Stradale', 'Autostradale', 'Altro'])
// pezzi di dominio infilati nei nomi con una «|» in più (es. «STOIL | gestori.prezzibenzina.it»)
const DOMAIN = /^[a-z0-9-]+(\.[a-z0-9-]+)*\.(it|com|net|org|eu)$/i
const DAY_MS = 86_400_000

/** Testo dai byte: UTF-8 se valido, altrimenti windows-1252 (vecchi export). */
export function decodeText(bytes) {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return new TextDecoder('windows-1252').decode(bytes)
  }
}

/** Spazi e tabulazioni ridotti a uno, via le virgolette. */
function cleanText(s) {
  return String(s ?? '').replace(/["“”]/g, '').replace(/\s+/g, ' ').trim()
}

/** Nome della zona di 0,5° che contiene il punto (es. «44.5_11.0»). */
function tileKey(lat, lon) {
  return `${(Math.floor(lat / TILE) * TILE).toFixed(1)}_${(Math.floor(lon / TILE) * TILE).toFixed(1)}`
}

const round = (x, d) => Number(x.toFixed(d))
const num = (s) => Number(String(s).trim().replace(',', '.'))

/** Righe del file e data della prima riga «Estrazione del AAAA-MM-GG»; controlla l'intestazione attesa. */
function splitFile(text, header) {
  const lines = text.split(/\r?\n/)
  const m = /Estrazione del (\d{4}-\d{2}-\d{2})/.exec(lines[0] ?? '')
  const extracted = m ? m[1] : null
  const head = (lines[extracted ? 1 : 0] ?? '').split('|').map((h) => h.trim())
  if (head.join('|') !== header.join('|')) throw new Error(`intestazione inattesa: ${head.join('|')}`)
  return { extracted, rows: lines.slice(extracted ? 2 : 1).filter((l) => l.trim()) }
}

const STATION_HEADER = ['idImpianto', 'Gestore', 'Bandiera', 'Tipo Impianto', 'Nome Impianto', 'Indirizzo', 'Comune', 'Provincia', 'Latitudine', 'Longitudine']
const PRICE_HEADER = ['idImpianto', 'descCarburante', 'prezzo', 'isSelf', 'dtComu']

/**
 * Anagrafica degli impianti. Alcuni nomi contengono una «|» in più: le colonne si contano dai due capi
 * (id in testa, comune/provincia/lat/lon in fondo) e il tipo d'impianto fa da segnaposto in mezzo.
 */
function parseStations(text) {
  const { extracted, rows } = splitFile(text, STATION_HEADER)
  const stations = new Map()
  for (const row of rows) {
    const f = row.split('|')
    const n = f.length
    if (n < 10) continue
    let typeAt = 3
    if (n > 10) {
      typeAt = -1
      for (let i = 3; i <= n - 6; i++) if (PLANT_TYPES.has(f[i].trim())) { typeAt = i; break }
      if (typeAt < 0) continue
    }
    // in autostrada i quad non possono andare
    if (f[typeAt].trim() === 'Autostradale') continue
    const id = Number(f[0].trim())
    const lat = num(f[n - 2]), lon = num(f[n - 1])
    if (!Number.isInteger(id) || id <= 0) continue
    if (!(lat >= 35 && lat <= 48 && lon >= 6 && lon <= 19)) continue
    const nameParts = f.slice(typeAt + 1, n - 5).map(cleanText).filter((p) => p && !DOMAIN.test(p))
    stations.set(id, {
      id,
      name: nameParts.join(' '),
      brand: cleanText(f[typeAt - 1]),
      address: cleanText(f[n - 5]),
      town: cleanText(f[n - 4]),
      province: cleanText(f[n - 3]),
      lat: round(lat, 5),
      lon: round(lon, 5),
    })
  }
  return { extracted, stations }
}

/** «27/11/2026 13:30:19» → «2026-11-27 13:30:19», ordinabile come testo (null se non valida). */
function isoDateTime(s) {
  const m = /^(\d{2})\/(\d{2})\/(\d{4})(?: (\d{2}:\d{2}:\d{2}))?/.exec(String(s).trim())
  return m ? `${m[3]}-${m[2]}-${m[1]} ${m[4] ?? '00:00:00'}` : null
}

/**
 * Prezzi dei soli carburanti base, per impianto: { b|g|l|m: [self, servito] } più la data più recente.
 * Si scartano prezzi assurdi e quelli comunicati più di MAX_AGE_DAYS giorni prima dell'estrazione;
 * se lo stesso prezzo compare più volte vince la comunicazione più recente.
 */
function parsePrices(text) {
  const { extracted, rows } = splitFile(text, PRICE_HEADER)
  const limit = extracted ? Date.parse(extracted) - MAX_AGE_DAYS * DAY_MS : -Infinity
  const prices = new Map()
  for (const row of rows) {
    const f = row.split('|')
    if (f.length !== 5) continue
    const key = FUELS[cleanText(f[1])]
    if (!key) continue
    const id = Number(f[0].trim())
    const price = num(f[2])
    // colonna nella coppia [self, servito]: isSelf 1 = self, 0 = servito
    const col = { 1: 0, 0: 1 }[f[3].trim()]
    const when = isoDateTime(f[4])
    if (!Number.isInteger(id) || col === undefined || !when || !(price >= 0.3 && price <= 5)) continue
    if (Date.parse(when.slice(0, 10)) < limit) continue
    let p = prices.get(id)
    if (!p) prices.set(id, (p = { fuels: {}, when: {} }))
    const slot = key + col
    if (p.when[slot] > when) continue
    p.when[slot] = when
    ;(p.fuels[key] ??= [null, null])[col] = round(price, 3)
  }
  const out = new Map()
  for (const [id, p] of prices) out.set(id, { fuels: p.fuels, updated: Object.values(p.when).sort().at(-1).slice(0, 10) })
  return { extracted, prices: out }
}

/**
 * Incrocia anagrafica e prezzi e divide gli impianti in zone di TILE gradi.
 * Restituisce { extracted, count, tiles: { "44.5_11.0": [[id, nome, bandiera, indirizzo, comune, provincia, lat, lon, prezzi, aggiornato], …] } }.
 */
export function buildZones(stationsText, pricesText) {
  const { extracted: stationsDate, stations } = parseStations(stationsText)
  const { extracted: pricesDate, prices } = parsePrices(pricesText)
  const extracted = pricesDate ?? stationsDate
  const tiles = {}
  let count = 0
  for (const id of [...stations.keys()].sort((a, b) => a - b)) {
    const p = prices.get(id)
    if (!p) continue
    const s = stations.get(id)
    ;(tiles[tileKey(s.lat, s.lon)] ??= []).push([s.id, s.name, s.brand, s.address, s.town, s.province, s.lat, s.lon, p.fuels, p.updated])
    count++
  }
  return { extracted, count, tiles }
}
