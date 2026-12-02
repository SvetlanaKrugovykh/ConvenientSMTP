const { simpleParser } = require('mailparser')
const logger = require('./logger')
const { enqueue } = require('./mailQueue')
const { containsSpamContent, checkSpamSubject, reportSpamToGmail } = require('./spamChecker')

function reject(callback, message) {
  const error = new Error(message)
  error.responseCode = 550
  return callback(error)
}

// Same decision tree as handleOnData in server.js for the case when the queue is disabled
function pickRoute(session, recipients, configData) {
  const rules = configData.forwardingRules
  const remoteIP = session.remoteAddress
  const isAllowedRelayIP = rules.allowedRelayIPs.includes(remoteIP)
  const isPassIP = rules.relayPassIPs.includes(remoteIP)
  const trusted = isPassIP || (isAllowedRelayIP && session.authUser)

  if (remoteIP === configData.server_IN) {
    if (!trusted) return 'local'
    return recipients.some(r => rules.ownDomains.includes(r.split('@')[1])) ? 'local' : 'send'
  }
  if (trusted) return 'send'
  if (recipients.some(r => rules.validRecipients.includes(r))) return 'external'
  return null
}

function buildJobs(route, sender, recipients, rules, doForward) {
  if (route === 'send') {
    return recipients.map(recipient => ({ kind: 'outgoing', sender, recipient }))
  }

  const jobs = []
  for (const recipient of recipients) {
    jobs.push({ kind: 'archive', sender, recipient })
    const targets = rules.forwardRules[recipient]
    if (doForward && Array.isArray(targets)) {
      for (const target of new Set(targets)) {
        if (typeof target === 'string' && recipient.trim() === target.trim()) continue
        jobs.push({ kind: 'forward', sender, recipient, target })
      }
    }
  }
  return jobs
}

// Replacement of handleOnData when QUEUE_ENABLED=true. The message is accepted (250) only after
// it has been stored in the queue; every filter of the original handlers is applied before that.
async function handleQueuedData(stream, session, callback, configData) {
  try {
    const rules = configData.forwardingRules
    const sender = session.envelope.mailFrom.address.trim().toLowerCase()
    const recipients = [...new Set(session.envelope.rcptTo.map(rcpt => rcpt.address.trim().toLowerCase()))]
    const chunks = []
    for await (const chunk of stream) chunks.push(chunk)
    const raw = Buffer.concat(chunks)

    logger.info(`Queued mode: sender ${sender}, recipients ${recipients.join(', ')}, remote IP ${session.remoteAddress}`)
    const route = pickRoute(session, recipients, configData)

    if (!route) {
      logger.warn('Neither sender nor recipients match validRecipients. Rejecting.')
      return reject(callback, 'Unauthorized relay attempt')
    }

    if (route === 'send') {
      const senderDomain = sender.split('@')[1]
      if (!rules.ownDomains.includes(senderDomain)) {
        logger.warn(`Rejected email from sender: ${sender}. Domain ${senderDomain} is not in ownDomains.`)
        return reject(callback, `Sender domain ${senderDomain} is not allowed.`)
      }
    }

    if (route === 'local') {
      if (!recipients.some(r => rules.validRecipients.includes(r))) {
        return reject(callback, 'No valid recipients found')
      }
      if (rules.blacklist.map(e => e.trim()).includes(sender)) {
        return reject(callback, 'Sender is blacklisted')
      }
      const parsed = await simpleParser(raw)
      if (parsed.headers.get('x-relay-processed') === 'true') {
        logger.info('Skipping email with X-Relay-Processed header to avoid loop')
        return callback()
      }
    }

    if (route === 'external') {
      if (rules.antispamList.some(entry => sender === entry || sender.endsWith(entry))) {
        logger.warn(`Blocked spam email from ${sender}`)
        return reject(callback, 'Your email was identified as spam and rejected.')
      }
      const parsed = await simpleParser(raw)
      const subject = parsed.subject || 'No Subject'
      const text = parsed.text || ''
      const html = typeof parsed.html === 'string' ? parsed.html : ''
      const body = raw.toString()
      const bySubject = checkSpamSubject(subject, rules.spamSubjectList)
      const byContent = !bySubject && (
        containsSpamContent(body, rules.spamContentList) ||
        containsSpamContent(text, rules.spamContentList) ||
        containsSpamContent(html, rules.spamContentList))
      if (bySubject || byContent) {
        logger.warn(`Blocked spam email from ${sender} due to ${bySubject ? 'subject' : 'spam content'}`)
        if (sender.endsWith('@gmail.com')) await reportSpamToGmail(sender, body)
        return reject(callback, `Your email was identified as spam and rejected due to ${bySubject ? 'subject' : 'content'}.`)
      }
    }

    const jobs = buildJobs(route, sender, recipients, rules, process.env.DO_FORWARD === 'true')
    if (!jobs.length) return callback()
    await enqueue(jobs, raw)
    logger.info(`Stored in queue (${route}): ${jobs.length} delivery jobs`)
    callback()
  } catch (error) {
    // Not stored: the sending server gets a temporary error (450) and will retry later
    logger.error(`Could not store message in the queue: ${error.message}`)
    callback(error)
  }
}

module.exports = { handleQueuedData, pickRoute, buildJobs }
