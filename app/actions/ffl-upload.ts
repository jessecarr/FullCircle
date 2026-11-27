'use server'

import { createApiClient, createAdminClient } from '@/lib/supabase/api'
import { FFLSyncService } from '@/lib/fflSyncService'

const MAX_FILE_SIZE = 50 * 1024 * 1024 // 50MB
const ALLOWED_EXTENSIONS = ['.xlsx', '.xls', '.csv']

export interface FFLUploadResult {
  success: boolean
  totalProcessed: number
  syncedAt: string
  added: number
  updated: number
  unchanged: number
  errors: string[]
}

export async function uploadFFLFile(formData: FormData): Promise<FFLUploadResult> {
  const failResult = (errorMsg: string): FFLUploadResult => ({
    success: false,
    totalProcessed: 0,
    syncedAt: new Date().toISOString(),
    added: 0,
    updated: 0,
    unchanged: 0,
    errors: [errorMsg],
  })

  try {
    // Auth check
    const supabase = await createApiClient()
    const { data: { user }, error: authError } = await supabase.auth.getUser()

    if (authError || !user) {
      return failResult('Unauthorized')
    }

    const file = formData.get('file') as File
    if (!file) {
      return failResult('No file provided')
    }

    // Server-side file validation
    if (file.size > MAX_FILE_SIZE) {
      return failResult('File size exceeds 50MB limit')
    }

    const extension = '.' + file.name.split('.').pop()?.toLowerCase()
    if (!ALLOWED_EXTENSIONS.includes(extension)) {
      return failResult(`Invalid file type. Allowed: ${ALLOWED_EXTENSIONS.join(', ')}`)
    }

    const buffer = await file.arrayBuffer()
    const syncService = new FFLSyncService()
    const result = await syncService.syncFromUploadedFile(buffer)

    // Log audit event
    try {
      const supabaseAdmin = createAdminClient()
      await supabaseAdmin.from('audit_logs').insert({
        action: 'ffl_upload_success',
        resource_type: 'ffl_contacts',
        details: {
          file_name: file.name,
          file_size: file.size,
          records_processed: result.totalProcessed,
          added: result.added,
          updated: result.updated,
          user_id: user.id,
        },
        ip_address: 'server-action',
        user_agent: 'server-action',
      })
    } catch (auditError) {
      console.error('Failed to log audit event:', auditError)
    }

    return {
      success: result.success,
      totalProcessed: result.totalProcessed,
      syncedAt: result.syncedAt,
      added: result.added,
      updated: result.updated,
      unchanged: result.unchanged,
      errors: result.errors,
    }
  } catch (error) {
    console.error('FFL upload error:', error)
    const message = error instanceof Error ? error.message : String(error)
    return failResult(message)
  }
}
