require('dotenv').config()
const fs = require('node:fs')
const path = require('node:path')
const logger = require('./logger')
const { saveEmail } = require('../db/saveEmail')
const { reSendToTheTelegram } = require('./reSendToTheTg')
const { forwardEmail } = require('./forwardEmail')

function persistAttachments(attachments) {
  const attachmentDir = path.isAbsolute(process.env.ATTACHMENT_PATH)
    ? process.env.ATTACHMENT_PATH
    : path.join(__dirname, process.env.ATTACHMENT_PATH)

  if (!fs.existsSync(attachmentDir)) fs.mkdirSync(attachmentDir, { recursive: true })

  const attachmentPaths = []
  const normalizedAttachments = []
  const uniqueBatchPrefix = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`

  for (const [index, attachment] of attachments.entries()) {
    const originalName = sanitizeAttachmentName(attachment.filename)
    const fallbackName = `attachment-${index + 1}${guessExtensionByContentType(attachment.contentType)}`
    const displayName = originalName || fallbackName
    const storedName = `${uniqueBatchPrefix}-${index + 1}-${displayName}`
    const attachmentPath = path.join(attachmentDir, storedName)

    fs.writeFileSync(attachmentPath, attachment.content)
    attachmentPaths.push(attachmentPath)

    const normalizedAttachment = { path: attachmentPath }
    normalizedAttachment.filename = displayName
    if (attachment.contentType) normalizedAttachment.contentType = attachment.contentType
    if (attachment.contentDisposition) normalizedAttachment.contentDisposition = attachment.contentDisposition
    if (attachment.cid) normalizedAttachment.cid = attachment.cid
    normalizedAttachments.push(normalizedAttachment)
  }

  return { attachmentPaths, normalizedAttachments }
}

function sanitizeAttachmentName(name) {
  if (!name || typeof name !== 'string') return ''
  const basename = path.basename(name).trim()
  if (!basename) return ''
  return basename.replace(/[<>:"/\\|?*\x00-\x1F]/g, '_')
}

function guessExtensionByContentType(contentType) {
  const ct = (contentType || '').toLowerCase()
  if (ct.includes('image/png')) return '.png'
  if (ct.includes('image/jpeg')) return '.jpg'
  if (ct.includes('image/gif')) return '.gif'
  if (ct.includes('image/webp')) return '.webp'
  if (ct.includes('application/pdf')) return '.pdf'
  if (ct.includes('text/plain')) return '.txt'
  return ''
}

module.exports.processEmail = async function (recipients, sender, subject, body, attachments, configData, metadata, options = {}) {
  try {
    logger.info('processEmail called', { recipients, sender, subject, attachmentsCount: attachments.length })
    if (!metadata.messageId) {
      const messageId = `<${Date.now()}-${Math.random().toString(36).substring(2)}@${sender.split('@')[1]}>`
      metadata.messageId = messageId
    }

    const safeText = typeof body?.text === 'string' ? body.text : ''
    const safeHtml = typeof body?.html === 'string' ? body.html : ''
    const dbBody = safeText || safeHtml || ''
    const { attachmentPaths, normalizedAttachments } = persistAttachments(attachments)
    logger.info('Attachments saved', { count: attachmentPaths.length })

    for (const recipient of recipients) {
      const forwardArray = configData.forwardingRules.forwardRules[recipient]
      await saveEmail(
        recipient,
        sender,
        subject,
        dbBody,
        attachmentPaths,
        {
          messageId: metadata.messageId,
          inReplyTo: metadata.inReplyTo,
          references: metadata.references,
        },
        { throwOnError: options.strict }
      )
      await reSendToTheTelegram(
        recipient,
        sender,
        subject,
        {
          body: { text: safeText, html: safeHtml },
          attachmentPaths,
          normalizedAttachments,
        },
        forwardArray,
        metadata
      )
      if (!options.skipForward && process.env.DO_FORWARD === 'true' && forwardArray) {
        const letterData = {
          to: recipient,
          from: sender,
          subject,
          text: safeText,
          html: safeHtml,
          attachmentPaths,
          forwardAttachments: normalizedAttachments,
          messageId: metadata.messageId,
        }
        forwardEmail(recipient, configData, letterData)
      }
    }
    logger.info('Email processed for all recipients')
  } catch (err) {
    logger.error(`processEmail error: ${err?.message || err}`)
    if (options.strict) throw err
  }
}

module.exports.sanitizeAttachmentName = sanitizeAttachmentName
module.exports.guessExtensionByContentType = guessExtensionByContentType