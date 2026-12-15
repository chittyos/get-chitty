import { WorkflowEntrypoint, WorkflowStep, WorkflowEvent } from 'cloudflare:workers'

export interface ApprovalParams {
  requestId: string
  entityType: 'user' | 'service' | 'device'
  entityData: Record<string, any>
  requestedBy: string
  approvers?: string[]
}

export interface Env {
  CHITTY_DB: any
  CHITTY_KV: KVNamespace
  CHITTY_TASKS: Queue<any>
  AGENT_ORCHESTRATOR?: Fetcher // Service binding to agent.chitty.cc
}

/**
 * Canonical ChittyID minting.
 *
 * ChittyIDs are NEVER generated locally under any circumstances. The only
 * source of a ChittyID is the canonical mint at https://id.chitty.cc/mint
 * (copy target: chittyos/chittycan src/lib/chittyid.ts). The returned ID is
 * used verbatim — never constructed, corrected, or re-checksummed locally.
 *
 * Entity-type mapping (legacy ApprovalParams type -> canonical mint code,
 * @canon: chittycanon://gov/governance#core-types — P/L/T/E/A =
 * Person/Place/Thing/Event/Authority; canonical ID format
 * VV-R-JJJ-SSSS-T-YYMM-L-CC with the entity type at segment 5):
 *   - 'user'    (legacy group U) -> 'P' (Person, natural)
 *   - 'service' (legacy group S) -> 'P' (Person, Synthetic characterization —
 *     services/agents are actors with agency; cf. chittycan's context type
 *     and chittyconnect's legacy ACTOR/CONTEXT -> Person mapping)
 *   - 'device'  (legacy group D) -> 'T' (Thing — a device is a physical thing)
 */
const CHITTY_ID_BASE_URL = 'https://id.chitty.cc'
const MINT_PATH = '/mint'
const MINT_TIMEOUT_MS = 5000

const CANONICAL_ENTITY_TYPE: Record<ApprovalParams['entityType'], string> = {
  user: 'P',
  service: 'P',
  device: 'T'
}

/**
 * Mint a ChittyID from the canonical mint for the given approval entity type.
 *
 * allowProvisional: false semantics, enforced twice:
 *   - the request body carries `allowProvisional: false`, so the mint's
 *     server-side breaker fails closed (503, no ID) instead of issuing a
 *     marked trust-0 provisional when the mint engine is unavailable;
 *   - any `fallback: true` / `provisional: true` response is rejected here
 *     regardless. A provisioned identity is persisted to KV as the record's
 *     permanent ChittyID, so it cannot be a provisional.
 *
 * Throws on: unreachable mint, non-2xx, non-JSON body, unrecognised response
 * shape, malformed (non-8-segment) ID, an entity type other than the one
 * requested, or a provisional response. The throw propagates out of the
 * workflow step, so provisioning fails visibly and nothing is persisted as
 * provisioned. No error message embeds a ChittyID.
 */
async function mintChittyId(entityType: ApprovalParams['entityType']): Promise<string> {
  const canonicalType = CANONICAL_ENTITY_TYPE[entityType]
  const url = `${CHITTY_ID_BASE_URL}${MINT_PATH}`
  const controller = new AbortController()
  const timeoutId = setTimeout(() => controller.abort(), MINT_TIMEOUT_MS)

  let result: Record<string, unknown>
  try {
    let response: Response
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ entityType: canonicalType, allowProvisional: false }),
        signal: controller.signal
      })
    } catch (error: unknown) {
      const detail = error instanceof Error ? error.message : String(error)
      throw new Error(
        `ChittyID mint unreachable (POST ${url}): ${detail}. ChittyIDs are never generated locally and no compliant fallback exists.`
      )
    }

    if (!response.ok) {
      throw new Error(
        `ChittyID mint refused the request (POST ${url} -> HTTP ${response.status}). ChittyIDs are never generated locally and no compliant fallback exists.`
      )
    }

    try {
      result = (await response.json()) as Record<string, unknown>
    } catch (error: unknown) {
      const detail = error instanceof Error ? error.message : String(error)
      throw new Error(`ChittyID mint returned a non-JSON body (POST ${url}): ${detail}.`)
    }
  } finally {
    clearTimeout(timeoutId)
  }

  // Server-side breaker: a marked trust-0 provisional that reconciles on
  // next verification. Refused here — a persisted provisioning ID cannot
  // be a provisional (allowProvisional: false).
  if (result.fallback === true || result.provisional === true) {
    const errorCode = result.errorCode !== undefined ? String(result.errorCode) : 'unknown'
    throw new Error(
      `ChittyID mint issued a provisional ID, errorCode=${errorCode}. ` +
        `Refusing it: a provisioned, persisted identity cannot be provisional.`
    )
  }

  const chittyId = result.chittyId
  if (result.success !== true || typeof chittyId !== 'string' || chittyId.length === 0) {
    throw new Error(
      `ChittyID mint returned an unrecognised response shape (POST ${url}); keys: ${Object.keys(result).join(', ')}.`
    )
  }

  const segments = chittyId.split('-')
  if (segments.length !== 8) {
    throw new Error(
      `ChittyID mint returned a malformed ID: expected 8 dash-separated segments, got ${segments.length}. The mint must be fixed.`
    )
  }

  const issuedType = segments[4]
  if (issuedType !== canonicalType) {
    throw new Error(
      `ChittyID mint issued entity type '${issuedType}', expected '${canonicalType}' for entityType '${entityType}'. ` +
        `Refusing it: the ID is not corrected client-side — the mint must be fixed ` +
        `(@canon: chittycanon://gov/governance#core-types).`
    )
  }

  return chittyId
}

/**
 * ApprovalWorkflow - Durable multi-step approval provisioning
 *
 * Steps:
 * 1. Validate request payload
 * 2. Persist initial approval request to DB
 * 3. Notify approvers (via agent.chitty.cc or direct)
 * 4. Wait for approval (with timeout)
 * 5. On approval: allocate ChittyID, generate credentials
 * 6. Persist results, write audit log
 * 7. Notify requestor of outcome
 */
export class ApprovalWorkflow extends WorkflowEntrypoint<Env, ApprovalParams> {

  async run(event: WorkflowEvent<ApprovalParams>, step: WorkflowStep) {
    const { requestId, entityType, entityData, requestedBy, approvers } = event.payload

    // Step 1: Validate request
    const validation = await step.do('validate-request', async () => {
      if (!requestId || !entityType || !entityData) {
        throw new Error('Missing required fields: requestId, entityType, entityData')
      }
      if (!['user', 'service', 'device'].includes(entityType)) {
        throw new Error(`Invalid entityType: ${entityType}`)
      }
      return { valid: true, timestamp: new Date().toISOString() }
    })

    // Step 2: Persist initial request to DB
    const dbRecord = await step.do('persist-request', async () => {
      // TODO: Use Hyperdrive binding to insert into approval_requests table
      // For now, store in KV as placeholder
      const record = {
        id: requestId,
        entityType,
        entityData,
        requestedBy,
        status: 'pending',
        createdAt: new Date().toISOString()
      }
      await this.env.CHITTY_KV.put(`approval:${requestId}`, JSON.stringify(record), { expirationTtl: 86400 * 7 })
      return record
    })

    // Step 3: Notify approvers via agent.chitty.cc (if bound)
    await step.do('notify-approvers', async () => {
      if (this.env.AGENT_ORCHESTRATOR && approvers?.length) {
        // Route through agent orchestrator to notification agent
        await this.env.AGENT_ORCHESTRATOR.fetch('https://internal/notify/approval', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            type: 'approval.requested',
            requestId,
            approvers,
            entityType,
            requestedBy
          })
        })
      }
      return { notified: approvers?.length ?? 0 }
    })

    // Step 4: Wait for approval (sleep with timeout - can be resumed by event)
    // In production, this would wait for an external signal
    await step.sleep('wait-for-approval', '1 hour')

    // Step 5: Check approval status and provision if approved
    const provisionResult = await step.do('provision-identity', async () => {
      const stored = await this.env.CHITTY_KV.get(`approval:${requestId}`)
      const record = stored ? JSON.parse(stored) : null

      if (!record) {
        return { provisioned: false, reason: 'Request not found' }
      }

      // Check if approved (in real impl, this would be set by approver action)
      if (record.status === 'approved') {
        // Mint the ChittyID from the canonical mint (id.chitty.cc). Throws
        // on any mint failure or provisional response, failing this step
        // visibly; no locally constructed ID is ever persisted.
        const chittyId = await mintChittyId(entityType)

        // Update record with provisioned identity
        record.status = 'provisioned'
        record.chittyId = chittyId
        record.provisionedAt = new Date().toISOString()
        await this.env.CHITTY_KV.put(`approval:${requestId}`, JSON.stringify(record))

        return { provisioned: true, chittyId }
      }

      return { provisioned: false, reason: `Status is ${record.status}` }
    })

    // Step 6: Write audit log
    await step.do('write-audit', async () => {
      await this.env.CHITTY_TASKS.send({
        type: 'audit.log',
        event: 'approval.workflow.completed',
        requestId,
        result: provisionResult,
        timestamp: new Date().toISOString()
      })
      return { logged: true }
    })

    // Step 7: Notify requestor of outcome
    await step.do('notify-outcome', async () => {
      if (this.env.AGENT_ORCHESTRATOR) {
        await this.env.AGENT_ORCHESTRATOR.fetch('https://internal/notify/outcome', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            type: 'approval.completed',
            requestId,
            requestedBy,
            result: provisionResult
          })
        })
      }
      return { notified: true }
    })

    return {
      requestId,
      status: provisionResult.provisioned ? 'provisioned' : 'not_provisioned',
      chittyId: provisionResult.chittyId,
      completedAt: new Date().toISOString()
    }
  }
}

export default ApprovalWorkflow
