const nodemailer = require('nodemailer')
const logger = require('./logger')
require('dotenv').config()

module.exports.forwardEmail = async function (recipient, configData, letterData) {
  const { to, from, subject, text, html, attachmentPaths, forwardAttachments } = letterData
  const forwardAddresses = configData.forwardingRules.forwardRules[recipient]
  logger.info('Forwarding email to:', forwardAddresses)

  if (Array.isArray(forwardAddresses)) {
    for (const forwardAddress of forwardAddresses) {
      logger.info(`Forwarding email to ${forwardAddress}`)
      if (typeof forwardAddress === 'string' && to.trim() === forwardAddress.trim()) {
        logger.info(`Skipping forwarding to ${forwardAddress} as it matches the sender address`)
        continue
      }

      try {
        const success = await sendEmail(forwardAddress, from, subject, text, html, attachmentPaths, forwardAttachments)
        if (success) {
          logger.info(`Email successfully forwarded to ${forwardAddress}`)
        } else {
          logger.error(`Failed to forward email to ${forwardAddress}`)
        }
      } catch (error) {
        logger.error(`Error forwarding email to ${forwardAddress}: ${error.message}`)
      }
    }
  } else {
    logger.error('forwardAddresses is not an array:', forwardAddresses)
  }
}

async function sendEmail(forwardAddress, from, subject, text, html, attachmentPaths, forwardAttachments, options = {}) {
  const transporter = nodemailer.createTransport({
    service: 'gmail',
    auth: {
      user: process.env.EMAIL_USER_SILVER,
      pass: process.env.EMAIL_PASSWORD_SILVER,
    },
  })

  const mailOptions = {
    from: process.env.EMAIL_USER_SILVER,
    to: forwardAddress,
    subject: subject || 'Forwarded Email',
    text: text || undefined,
    html: html || undefined,
    replyTo: from,
    ...(options.messageId ? { messageId: options.messageId } : {}),
    attachments: Array.isArray(forwardAttachments) && forwardAttachments.length > 0
      ? forwardAttachments
      : attachmentPaths.map((filePath) => ({
          path: filePath,
        })),
    headers: {
      'X-Relay-Processed': 'true'
    }
  }

  try {
    await transporter.sendMail(mailOptions)
    logger.info(`Message to ${forwardAddress} sent successfully`)
    return true
  } catch (error) {
    logger.error(`Error sending email to ${forwardAddress}: ${error.message}`)
    if (options.throwOnError) throw error
    return false
  }
}

// Used by the delivery queue: one forwarding address per call, failures are thrown so they can be retried
module.exports.forwardOne = async function ({ to, from, subject, text, html, attachments, messageId }) {
  await sendEmail(to, from, subject, text, html, [], attachments, { throwOnError: true, messageId })
}