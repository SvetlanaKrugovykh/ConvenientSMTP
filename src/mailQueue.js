const { Pool } = require('pg')
const { randomUUID, createHash } = require('crypto')
const { simpleParser } = require('mailparser')
const logger = require('./logger')
const { processEmail, sanitizeAttachmentName, guessExtensionByContentType } = require('./processEmail')
const { forwardOne } = require('./forwardEmail')
const { deliverOne } = require('./relaySend')
const notifyDeliveryFailure = require('./deliverRelay')
require('dotenv').config()

const MAX_AGE_DAYS = 5
const WORKERS = 2
const POLL_MS = 2000

const pool = new Pool({
  user: process.env.PAY_DB_USER,
  host: process.env.PAY_DB_HOST,
  database: process.env.PAY_DB_NAME,
  password: process.env.PAY_DB_PASSWORD,
  port: process.env.PAY_DB_PORT,
})

// The raw message is stored once; every delivery (archive, one Gmail address, one outgoing recipient) is a separate job
const schemaSql = [
  `CREATE TABLE IF NOT EXISTS smtp_queue_messages (
    id BIGSERIAL PRIMARY KEY,
    raw BYTEA NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`,
  `CREATE TABLE IF NOT EXISTS smtp_queue_jobs (
    id BIGSERIAL PRIMARY KEY,
    message_id BIGINT NOT NULL REFERENCES smtp_queue_messages(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    sender TEXT NOT NULL,
    recipient TEXT NOT NULL,
    target TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    next_attempt TIMESTAMPTZ NOT NULL DEFAULT now(),
    attempts INTEGER NOT NULL DEFAULT 0,
    lease_token UUID,
    lease_until TIMESTAMPTZ,
    failed_at TIMESTAMPTZ,
    last_error TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS smtp_queue_jobs_pending ON smtp_queue_jobs (next_attempt) WHERE failed_at IS NULL`,
]

let schemaReady = null
function ensureSchema() {
  if (!schemaReady) {
    schemaReady = (async () => {
      for (const sql of schemaSql) await pool.query(sql)
    })().catch((error) => {
      schemaReady = null
      throw error
    })
  }
  return schemaReady
}

// The message is accepted by SMTP only after this transaction is committed
async function enqueue(jobs, raw) {
  await ensureSchema()
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const { rows } = await client.query('INSERT INTO smtp_queue_messages (raw) VALUES ($1) RETURNING id', [raw])
    for (const job of jobs) {
      await client.query(
        'INSERT INTO smtp_queue_jobs (message_id, kind, sender, recipient, target) VALUES ($1, $2, $3, $4, $5)',
        [rows[0].id, job.kind, job.sender, job.recipient, job.target || null]
      )
    }
    await client.query('COMMIT')
  } catch (error) {
    try { await client.query('ROLLBACK') } catch (_) { }
    throw error
  } finally {
    client.release()
  }
}

// Same Message-ID on every retry of a job, so a receiver can recognise a repeated delivery
function stableMessageId(job, domain) {
  const hash = createHash('sha256')
    .update(`${job.id}|${job.message_id}|${job.kind}|${job.recipient}|${job.target || ''}`)
    .digest('hex')
    .slice(0, 32)
  return `<${hash}@${domain || 'localhost'}>`
}

async function deliver(job, configData) {
  if (job.kind === 'outgoing') {
    await deliverOne({
      sender: job.sender,
      recipient: job.recipient,
      raw: job.raw,
      serverConfig: configData,
      messageId: stableMessageId(job, job.sender.split('@')[1]),
    })
    return
  }

  const parsed = await simpleParser(job.raw)
  const subject = parsed.subject || 'No Subject'
  const text = parsed.text || ''
  const html = typeof parsed.html === 'string' ? parsed.html : ''

  if (job.kind === 'forward') {
    const attachments = (parsed.attachments || []).map((attachment, index) => {
      const normalized = {
        filename: sanitizeAttachmentName(attachment.filename)
          || `attachment-${index + 1}${guessExtensionByContentType(attachment.contentType)}`,
        content: attachment.content,
      }
      if (attachment.contentType) normalized.contentType = attachment.contentType
      if (attachment.contentDisposition) normalized.contentDisposition = attachment.contentDisposition
      if (attachment.cid) normalized.cid = attachment.cid
      return normalized
    })
    await forwardOne({
      to: job.target,
      from: job.sender,
      subject,
      text,
      html,
      attachments,
      messageId: stableMessageId(job, (process.env.EMAIL_USER_SILVER || '').split('@')[1]),
    })
    return
  }

  if (job.kind === 'archive') {
    let references = []
    if (Array.isArray(parsed.references)) references = parsed.references
    else if (parsed.references) references = [parsed.references]
    await processEmail(
      [job.recipient], job.sender, subject, { text, html }, parsed.attachments || [], configData,
      { messageId: parsed.messageId, inReplyTo: parsed.inReplyTo, references },
      { skipForward: true, strict: true }
    )
    return
  }

  const error = new Error(`Unknown queue job type: ${job.kind}`)
  error.permanent = true
  throw error
}

async function claim() {
  const { rows } = await pool.query(`
    WITH next_job AS (
      SELECT id FROM smtp_queue_jobs
      WHERE failed_at IS NULL AND next_attempt <= now()
        AND (lease_until IS NULL OR lease_until < now())
      ORDER BY next_attempt, id
      FOR UPDATE SKIP LOCKED
      LIMIT 1
    ), claimed AS (
      UPDATE smtp_queue_jobs AS j
      SET lease_token = $1, lease_until = now() + interval '5 minutes', attempts = j.attempts + 1
      FROM next_job WHERE j.id = next_job.id
      RETURNING j.*
    )
    SELECT claimed.*, m.raw FROM claimed JOIN smtp_queue_messages m ON m.id = claimed.message_id
  `, [randomUUID()])
  return rows[0]
}

async function complete(job, wait) {
  for (let attempt = 1; ; attempt++) {
    try {
      const result = await pool.query('DELETE FROM smtp_queue_jobs WHERE id = $1 AND lease_token = $2', [job.id, job.lease_token])
      if (!result.rowCount) logger.warn(`Queue job ${job.id} finished after its lease was lost, it may be delivered twice`)
      await pool.query(
        'DELETE FROM smtp_queue_messages m WHERE m.id = $1 AND NOT EXISTS (SELECT 1 FROM smtp_queue_jobs j WHERE j.message_id = m.id)',
        [job.message_id]
      )
      return
    } catch (error) {
      if (attempt >= 20) {
        logger.error(`Queue job ${job.id} was delivered but could not be marked as done (${error.message}), it may be delivered again`)
        return
      }
      await wait(3000)
    }
  }
}

async function notify(job, error) {
  try {
    const parsed = await simpleParser(job.raw)
    await notifyDeliveryFailure({
      recipient: job.target || job.recipient,
      sender: job.sender,
      subject: parsed.subject,
      error,
    })
  } catch (notifyError) {
    logger.warn(`Queue job ${job.id}: failure notification failed: ${notifyError.message}`)
  }
}

async function recordFailure(job, error) {
  // Only a definitive SMTP rejection (5xx) of an outgoing message is not retried
  const permanent = error.permanent === true
    || (job.kind === 'outgoing' && error.responseCode >= 500 && error.responseCode < 600)
  const message = String(error.message || error).slice(0, 4000)
  const { rows } = await pool.query(`
    UPDATE smtp_queue_jobs
    SET last_error = $3, lease_token = NULL, lease_until = NULL,
        failed_at = CASE WHEN $4::boolean OR now() >= created_at + interval '${MAX_AGE_DAYS} days' THEN now() END,
        next_attempt = LEAST(
          created_at + interval '${MAX_AGE_DAYS} days',
          now() + LEAST(3600, 60 * power(2, LEAST(attempts - 1, 6))) * interval '1 second')
    WHERE id = $1 AND lease_token = $2
    RETURNING failed_at
  `, [job.id, job.lease_token, message, permanent])

  if (!rows.length) {
    logger.warn(`Queue job ${job.id} failed after its lease was lost`)
    return
  }
  const failed = Boolean(rows[0].failed_at)
  logger.error(`Queue job ${job.id} (${job.kind}, ${job.target || job.recipient}) attempt ${job.attempts} failed${failed ? ' permanently' : ''}: ${message}`)
  if (failed) {
    await notify(job, error)
  } else if (job.kind === 'outgoing' && job.attempts === 1) {
    await notify(job, new Error(`${message} (queued, will retry for up to ${MAX_AGE_DAYS} days)`))
  }
}

async function processJob(job, configData, wait) {
  const heartbeat = setInterval(() => {
    pool.query(
      `UPDATE smtp_queue_jobs SET lease_until = now() + interval '5 minutes' WHERE id = $1 AND lease_token = $2`,
      [job.id, job.lease_token]
    ).catch((error) => logger.error(`Queue lease renewal failed: ${error.message}`))
  }, 60000)

  try {
    try {
      await deliver(job, configData)
    } catch (error) {
      await recordFailure(job, error)
      return
    }
    await complete(job, wait)
  } finally {
    clearInterval(heartbeat)
  }
}

// Starts the workers. Returns a function that stops them.
async function startQueue(configData) {
  let running = true
  const waiters = new Set()
  function wait(ms) {
    return new Promise((resolve) => {
      const timer = setTimeout(done, ms)
      function done() {
        clearTimeout(timer)
        waiters.delete(done)
        resolve()
      }
      waiters.add(done)
    })
  }
  const stop = () => {
    running = false
    for (const wake of [...waiters]) wake()
  }

  while (running) {
    try {
      await ensureSchema()
      break
    } catch (error) {
      logger.error(`Delivery queue: cannot prepare database tables (${error.message}), retrying`)
      await wait(10000)
    }
  }

  async function worker() {
    while (running) {
      try {
        const job = await claim()
        if (job) await processJob(job, configData, wait)
        else await wait(POLL_MS)
      } catch (error) {
        logger.error(`Delivery queue worker error: ${error.message}`)
        await wait(5000)
      }
    }
  }
  for (let i = 0; i < WORKERS; i++) worker()
  logger.info('Delivery queue started')
  return stop
}

module.exports = { enqueue, startQueue }
