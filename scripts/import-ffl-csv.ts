/**
 * One-time script to import an ATF FFL CSV file directly into Supabase
 * with correct zero-padded FFL numbers.
 * 
 * Usage: npx tsx scripts/import-ffl-csv.ts "path/to/file.csv"
 */

import { createClient } from '@supabase/supabase-js'
import * as fs from 'fs'

// Load env vars from .env.local
const envPath = '.env.local'
if (fs.existsSync(envPath)) {
  const envContent = fs.readFileSync(envPath, 'utf-8')
  for (const line of envContent.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const eqIdx = trimmed.indexOf('=')
    if (eqIdx === -1) continue
    const key = trimmed.slice(0, eqIdx).trim()
    const value = trimmed.slice(eqIdx + 1).trim()
    if (!process.env[key]) {
      process.env[key] = value
    }
  }
}

const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL!
const SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY!

if (!SUPABASE_URL || !SERVICE_ROLE_KEY) {
  console.error('Missing NEXT_PUBLIC_SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY in .env.local')
  process.exit(1)
}

const supabase = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, {
  auth: { autoRefreshToken: false, persistSession: false },
})

const BATCH_SIZE = 500

// License type descriptions
const LICENSE_TYPES: Record<string, string> = {
  '01': 'Dealer in Firearms',
  '02': 'Pawnbroker in Firearms',
  '03': 'Collector of Curios and Relics',
  '06': 'Manufacturer of Ammunition',
  '07': 'Manufacturer of Firearms',
  '08': 'Importer of Firearms',
  '09': 'Dealer in Destructive Devices',
  '10': 'Manufacturer of Destructive Devices',
  '11': 'Importer of Destructive Devices',
}

function padSegment(value: string, width: number): string {
  const cleaned = value.trim()
  if (!cleaned) return ''.padStart(width, '0')
  return cleaned.padStart(width, '0')
}

function parseCSVLine(line: string): string[] {
  const fields: string[] = []
  let current = ''
  let inQuotes = false

  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (inQuotes) {
      if (ch === '"') {
        if (i + 1 < line.length && line[i + 1] === '"') {
          current += '"'
          i++ // skip escaped quote
        } else {
          inQuotes = false
        }
      } else {
        current += ch
      }
    } else {
      if (ch === '"') {
        inQuotes = true
      } else if (ch === ',') {
        fields.push(current.trim())
        current = ''
      } else {
        current += ch
      }
    }
  }
  fields.push(current.trim())
  return fields
}

async function main() {
  const csvPath = process.argv[2]
  if (!csvPath) {
    console.error('Usage: npx tsx scripts/import-ffl-csv.ts "path/to/file.csv"')
    process.exit(1)
  }

  if (!fs.existsSync(csvPath)) {
    console.error(`File not found: ${csvPath}`)
    process.exit(1)
  }

  console.log(`Reading CSV: ${csvPath}`)
  const content = fs.readFileSync(csvPath, 'utf-8')
  const lines = content.split('\n').filter(l => l.trim())

  if (lines.length < 2) {
    console.error('CSV has no data rows')
    process.exit(1)
  }

  // Parse header
  const headers = parseCSVLine(lines[0]).map(h => h.toUpperCase().replace(/\s+/g, '_'))
  console.log('Headers:', headers.slice(0, 10))

  // Map header indices
  const colIdx = {
    region: headers.indexOf('LIC_REGN'),
    district: headers.indexOf('LIC_DIST'),
    county: headers.indexOf('LIC_CNTY'),
    type: headers.indexOf('LIC_TYPE'),
    expiration: headers.indexOf('LIC_XPRDTE'),
    sequence: headers.indexOf('LIC_SEQN'),
    licenseName: headers.indexOf('LICENSE_NAME'),
    businessName: headers.indexOf('BUSINESS_NAME'),
    premiseStreet: headers.indexOf('PREMISE_STREET'),
    premiseCity: headers.indexOf('PREMISE_CITY'),
    premiseState: headers.indexOf('PREMISE_STATE'),
    premiseZip: headers.indexOf('PREMISE_ZIP_CODE'),
    phone: headers.indexOf('VOICE_PHONE'),
  }

  console.log('Column indices:', colIdx)

  // Check required columns exist
  if (colIdx.region === -1 || colIdx.sequence === -1) {
    console.error('Missing required columns LIC_REGN or LIC_SEQN')
    process.exit(1)
  }

  // Parse all data rows
  const records: any[] = []
  let skipped = 0

  for (let i = 1; i < lines.length; i++) {
    const fields = parseCSVLine(lines[i])
    
    const regionRaw = fields[colIdx.region] || ''
    const districtRaw = fields[colIdx.district] || ''
    const countyRaw = fields[colIdx.county] || ''
    const typeRaw = fields[colIdx.type] || ''
    const expirationRaw = fields[colIdx.expiration] || ''
    const sequenceRaw = fields[colIdx.sequence] || ''

    if (!regionRaw || !sequenceRaw) {
      skipped++
      continue
    }

    // Pad each segment to correct width
    const region = padSegment(regionRaw, 1)
    const district = padSegment(districtRaw, 2)
    const county = padSegment(countyRaw, 3)
    const licType = padSegment(typeRaw, 2)
    const expiration = padSegment(expirationRaw, 2)
    const sequence = padSegment(sequenceRaw, 5)

    const licenseNumber = `${region}-${district}-${county}-${licType}-${expiration}-${sequence}`

    const licenseName = (fields[colIdx.licenseName] || '').toUpperCase().trim()
    const businessName = (fields[colIdx.businessName] || '').toUpperCase().trim()
    const premiseStreet = (fields[colIdx.premiseStreet] || '').toUpperCase().trim()
    const premiseCity = (fields[colIdx.premiseCity] || '').toUpperCase().trim()
    const premiseState = (fields[colIdx.premiseState] || '').toUpperCase().trim()
    const premiseZip = (fields[colIdx.premiseZip] || '').trim()
    const phone = (fields[colIdx.phone] || '').replace(/\D/g, '')

    records.push({
      license_number: licenseNumber,
      license_name: licenseName,
      trade_name: businessName,
      premise_address: premiseStreet,
      premise_city: premiseCity,
      premise_state: premiseState,
      premise_zip: premiseZip,
      phone: phone,
      license_type: licType,
      license_expires: null,
      business_type: LICENSE_TYPES[licType] || `Type ${licType}`,
      last_synced_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })
  }

  console.log(`Parsed ${records.length} records (${skipped} skipped)`)

  // Insert in batches
  let inserted = 0
  let errors = 0

  for (let i = 0; i < records.length; i += BATCH_SIZE) {
    const batch = records.slice(i, i + BATCH_SIZE)
    const batchNum = Math.floor(i / BATCH_SIZE) + 1
    const totalBatches = Math.ceil(records.length / BATCH_SIZE)

    const { error } = await supabase
      .from('ffl_contacts')
      .upsert(batch, { onConflict: 'license_number', ignoreDuplicates: false })

    if (error) {
      console.error(`Batch ${batchNum}/${totalBatches} FAILED:`, error.message)
      errors++
    } else {
      inserted += batch.length
      if (batchNum % 20 === 0 || batchNum === totalBatches) {
        console.log(`Batch ${batchNum}/${totalBatches} - ${inserted} records inserted`)
      }
    }
  }

  console.log(`\nDone! Inserted: ${inserted}, Errors: ${errors}`)

  // Verify
  const { count } = await supabase
    .from('ffl_contacts')
    .select('*', { count: 'exact', head: true })
  console.log(`Total records in ffl_contacts: ${count}`)
}

main().catch(err => {
  console.error('Fatal error:', err)
  process.exit(1)
})
