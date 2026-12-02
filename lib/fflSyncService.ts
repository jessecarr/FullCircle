import { createAdminClient } from './supabase/api'
import { FFLContact, FFLSyncResult } from './fflTypes'
import { downloadAndParseATFDatabase, parseATFExcelBuffer } from './atfParser'

const BATCH_SIZE = 500 // Number of records to upsert at once

export class FFLSyncService {
  private onProgress?: (message: string, progress: number) => void

  constructor(onProgress?: (message: string, progress: number) => void) {
    this.onProgress = onProgress
  }

  private reportProgress(message: string, progress: number) {
    console.log(`[FFL Sync] ${message} (${progress}%)`)
    this.onProgress?.(message, progress)
  }

  // Sync from ATF website download
  async syncFromATFWebsite(): Promise<FFLSyncResult> {
    this.reportProgress('Downloading ATF FFL database...', 5)
    
    const parseResult = await downloadAndParseATFDatabase()
    
    if (!parseResult.success) {
      return {
        success: false,
        added: 0,
        updated: 0,
        unchanged: 0,
        errors: parseResult.errors,
        totalProcessed: 0,
        syncedAt: new Date().toISOString()
      }
    }

    return this.syncContacts(parseResult.contacts)
  }

  // Sync from uploaded file buffer
  async syncFromUploadedFile(buffer: ArrayBuffer): Promise<FFLSyncResult> {
    this.reportProgress('Parsing uploaded FFL file...', 5)
    
    const parseResult = parseATFExcelBuffer(buffer)
    
    if (!parseResult.success) {
      return {
        success: false,
        added: 0,
        updated: 0,
        unchanged: 0,
        errors: parseResult.errors,
        totalProcessed: 0,
        syncedAt: new Date().toISOString()
      }
    }

    return this.syncContacts(parseResult.contacts)
  }

  // Core sync logic - upsert contacts to Supabase
  private async syncContacts(contacts: FFLContact[]): Promise<FFLSyncResult> {
    const errors: string[] = []
    let added = 0
    let updated = 0
    let unchanged = 0
    const totalContacts = contacts.length

    this.reportProgress(`Processing ${totalContacts} FFL contacts...`, 10)

    // Process in batches
    for (let i = 0; i < totalContacts; i += BATCH_SIZE) {
      const batch = contacts.slice(i, i + BATCH_SIZE)
      const progress = Math.round(10 + (i / totalContacts) * 85)
      
      this.reportProgress(`Processing batch ${Math.floor(i / BATCH_SIZE) + 1}...`, progress)

      try {
        // Prepare records for upsert
        const records = batch.map(contact => ({
          license_number: contact.license_number,
          license_name: contact.license_name,
          trade_name: contact.trade_name,
          premise_address: contact.premise_address,
          premise_city: contact.premise_city,
          premise_state: contact.premise_state,
          premise_zip: contact.premise_zip,
          phone: contact.phone,
          license_type: contact.license_type,
          license_expires: contact.license_expires,
          business_type: contact.business_type,
          last_synced_at: new Date().toISOString(),
          updated_at: new Date().toISOString()
        }))

        // Upsert batch - update on conflict with license_number
        // Use supabaseAdmin to bypass RLS for bulk import
        const supabaseAdmin = createAdminClient()
        const { data, error } = await supabaseAdmin
          .from('ffl_contacts')
          .upsert(records, {
            onConflict: 'license_number',
            ignoreDuplicates: false
          })
          .select()

        if (error) {
          errors.push(`Batch ${Math.floor(i / BATCH_SIZE) + 1}: ${error.message}`)
        } else {
          // Count results (upsert doesn't distinguish between insert/update)
          added += batch.length
        }

      } catch (batchError) {
        errors.push(`Batch ${Math.floor(i / BATCH_SIZE) + 1}: ${(batchError as Error).message}`)
      }
    }

    this.reportProgress('Sync completed!', 100)

    return {
      success: errors.length === 0,
      added,
      updated,
      unchanged,
      errors,
      totalProcessed: totalContacts,
      syncedAt: new Date().toISOString()
    }
  }

  // Get sync statistics
  async getSyncStats(): Promise<{
    totalRecords: number
    lastSyncedAt: string | null
    oldestRecord: string | null
    newestRecord: string | null
  }> {
    const supabaseAdmin = createAdminClient()
    const { count } = await supabaseAdmin
      .from('ffl_contacts')
      .select('*', { count: 'exact', head: true })

    const { data: lastSynced } = await supabaseAdmin
      .from('ffl_contacts')
      .select('last_synced_at')
      .order('last_synced_at', { ascending: false })
      .limit(1)
      .single()

    const { data: oldest } = await supabaseAdmin
      .from('ffl_contacts')
      .select('created_at')
      .order('created_at', { ascending: true })
      .limit(1)
      .single()

    const { data: newest } = await supabaseAdmin
      .from('ffl_contacts')
      .select('created_at')
      .order('created_at', { ascending: false })
      .limit(1)
      .single()

    return {
      totalRecords: count || 0,
      lastSyncedAt: lastSynced?.last_synced_at || null,
      oldestRecord: oldest?.created_at || null,
      newestRecord: newest?.created_at || null
    }
  }
}

// Search FFL contacts in database
export async function searchFFLContacts(
  query: string,
  options: {
    searchType?: 'ffl' | 'name' | 'both'
    limit?: number
    state?: string
  } = {}
): Promise<FFLContact[]> {
  const { searchType = 'both', limit = 20, state } = options
  const trimmedQuery = query.trim().toUpperCase()

  if (!trimmedQuery) {
    return []
  }

  // Use admin client to bypass RLS for searches
  const supabaseAdmin = createAdminClient()
  let queryBuilder = supabaseAdmin
    .from('ffl_contacts')
    .select('*')

  // --- Classify the query ---
  const hasDash = trimmedQuery.includes('-')
  const isAllAlpha = /^[A-Z\s]+$/.test(trimmedQuery)
  // Alphanumeric-only (no dashes): could be a compact FFL like "16600258" or "166003017F00258"
  const isCompactAlphaNum = !hasDash && /^[A-Z0-9]+$/.test(trimmedQuery)
  // Pure digits (no dashes, no letters): partial FFL segment match like "02333"
  const isPureDigits = /^\d+$/.test(trimmedQuery)

  if (searchType === 'ffl') {
    // Explicit FFL search — always search license_number
    queryBuilder = queryBuilder.ilike('license_number', `%${trimmedQuery}%`)
  } else if (searchType === 'name') {
    // Explicit name search
    queryBuilder = queryBuilder.or(
      `license_name.ilike.%${trimmedQuery}%,trade_name.ilike.%${trimmedQuery}%`
    )
  } else {
    // searchType === 'both': auto-detect

    if (isAllAlpha) {
      // Pure letters → definitely a name search
      queryBuilder = queryBuilder.or(
        `license_name.ilike.%${trimmedQuery}%,trade_name.ilike.%${trimmedQuery}%`
      )
    } else if (hasDash) {
      // Has dashes → treat as FFL number pattern
      const parts = trimmedQuery.split('-')

      if (parts.length === 3) {
        // Shorthand format: R-DD-SSSSS
        const [region, district, sequence] = parts
        const regionPadded = region.padStart(1, '0')
        const districtPadded = district.padStart(2, '0')
        const sequencePadded = sequence.padStart(5, '0')
        const pattern = `${regionPadded}-${districtPadded}-%-%-%-${sequencePadded}`
        queryBuilder = queryBuilder.ilike('license_number', pattern)
      } else if (parts.length === 6) {
        // Full format: R-DD-CCC-TT-EE-SSSSS
        const padded = [
          parts[0].padStart(1, '0'),
          parts[1].padStart(2, '0'),
          parts[2].padStart(3, '0'),
          parts[3].padStart(2, '0'),
          parts[4].padStart(2, '0'),
          parts[5].padStart(5, '0'),
        ].join('-')
        queryBuilder = queryBuilder.ilike('license_number', `${padded}%`)
      } else {
        // Other dashed input → partial license_number match
        queryBuilder = queryBuilder.ilike('license_number', `%${trimmedQuery}%`)
      }
    } else if (isCompactAlphaNum) {
      // No dashes, alphanumeric — could be compact FFL or partial match
      // Shorthand compact: 8 chars → R DD SSSSS  (1+2+5)
      // Full compact: 15 chars max → R DD CCC TT EE SSSSS (1+2+3+2+2+5)
      if (isPureDigits && trimmedQuery.length === 8) {
        // e.g. "16600258" → region=1, district=66, sequence=00258
        const region = trimmedQuery.slice(0, 1).padStart(1, '0')
        const district = trimmedQuery.slice(1, 3).padStart(2, '0')
        const sequence = trimmedQuery.slice(3, 8).padStart(5, '0')
        const pattern = `${region}-${district}-%-%-%-${sequence}`
        queryBuilder = queryBuilder.ilike('license_number', pattern)
      } else if (trimmedQuery.length === 15) {
        // e.g. "166003017F00258" → R=1 DD=66 CCC=003 TT=01 EE=7F SSSSS=00258
        const region = trimmedQuery.slice(0, 1).padStart(1, '0')
        const district = trimmedQuery.slice(1, 3).padStart(2, '0')
        const county = trimmedQuery.slice(3, 6).padStart(3, '0')
        const licType = trimmedQuery.slice(6, 8).padStart(2, '0')
        const expiration = trimmedQuery.slice(8, 10).padStart(2, '0')
        const sequence = trimmedQuery.slice(10, 15).padStart(5, '0')
        const full = `${region}-${district}-${county}-${licType}-${expiration}-${sequence}`
        queryBuilder = queryBuilder.ilike('license_number', `${full}%`)
      } else {
        // Partial alphanumeric — search both license_number and names
        queryBuilder = queryBuilder.or(
          `license_number.ilike.%${trimmedQuery}%,license_name.ilike.%${trimmedQuery}%,trade_name.ilike.%${trimmedQuery}%`
        )
      }
    } else {
      // Fallback: search everything
      queryBuilder = queryBuilder.or(
        `license_number.ilike.%${trimmedQuery}%,license_name.ilike.%${trimmedQuery}%,trade_name.ilike.%${trimmedQuery}%`
      )
    }
  }

  // Filter by state if provided
  if (state) {
    queryBuilder = queryBuilder.eq('premise_state', state.toUpperCase())
  }

  // Order by name and limit results
  queryBuilder = queryBuilder
    .order('license_name', { ascending: true })
    .limit(limit)

  const { data, error } = await queryBuilder

  if (error) {
    console.error('FFL search error:', error)
    return []
  }

  return data || []
}

// Get a single FFL by license number
export async function getFFLByLicenseNumber(licenseNumber: string): Promise<FFLContact | null> {
  // Use admin client to bypass RLS
  const supabaseAdmin = createAdminClient()
  const { data, error } = await supabaseAdmin
    .from('ffl_contacts')
    .select('*')
    .eq('license_number', licenseNumber.toUpperCase().trim())
    .single()

  if (error || !data) {
    return null
  }

  return data
}
