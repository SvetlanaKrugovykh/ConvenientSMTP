const dns = require("dns").promises
const SMTPConnection = require("smtp-connection")
const fs = require("fs")
const os = require("os")
const path = require("path")
const logger = require("./logger")
const configData = require("./config")

const notifyDeliveryFailure = require("./deliverRelay")
const sentDeliveryFailures = new Set()

const simpleParser = require("mailparser").simpleParser
require("dotenv").config()

module.exports.relaySend = async function (
	stream,
	session,
	callback,
	serverConfig,
) {
	const sender = session.envelope.mailFrom.address.trim().toLowerCase()
	const recipients = session.envelope.rcptTo.map((rcpt) =>
		rcpt.address.trim().toLowerCase(),
	)

	logger.info(
		`relaySend called for sender: ${sender}, recipients: ${recipients.join(", ")}`,
	)

	const senderDomain = sender.split("@")[1]

	try {
		if (!configData.forwardingRules.ownDomains.includes(senderDomain)) {
			logger.warn(
				`Rejected email from sender: ${sender}. Domain ${senderDomain} is not in ownDomains.`,
			)
			return callback(
				new Error(`Sender domain ${senderDomain} is not allowed.`),
			)
		}

		const emailContent = await parseStream(stream)
		const { subject, text, html, attachments } = emailContent
		const attachmentPaths = saveAttachments(attachments)

		for (const recipient of recipients) {
			const domain = recipient.split("@")[1]
			logger.info(`Resolving MX for domain: ${domain}`)

			let mxRecords
			try {
				mxRecords = await dns.resolveMx(domain)
			} catch (err) {
				logger.error(`Failed to resolve MX for ${domain}:`, err)
				continue
			}

			mxRecords.sort((a, b) => a.priority - b.priority)
			const targetMX = mxRecords[0].exchange

			logger.info(`Using MX server: ${targetMX} for recipient: ${recipient}`)

			logger.info(
				`[DEBUG] About to create SMTPConnection with name: "${serverConfig.name}"`,
			)

			logger.info(`EHLO/HELO will be sent as: "${serverConfig.name}"`)

			const connection = new SMTPConnection({
				host: targetMX,
				port: 25,
				tls: { rejectUnauthorized: false },
				name: serverConfig.name,
				localAddress: serverConfig.host,
			})

			try {
				await new Promise((resolve, reject) => {
					connection.connect(() => {
						logger.info(`Connected to target MX for recipient: ${recipient}`)
						logger.info(`HELO/EHLO sent as: ${serverConfig.name}`)
						resolve()
					})
					connection.on("error", reject)
				})

				const envelope = { from: sender, to: recipient }

				await new Promise((resolve, reject) => {
					connection.send(
						envelope,
						buildRawMessage({
							sender,
							recipient,
							subject,
							text,
							html,
							attachmentPaths,
						}),
						(err, info) => {
							if (err) return reject(err)
							logger.info(`Mail sent to ${recipient}:`, info)
							resolve(info)
						},
					)
				})

				connection.quit()
			} catch (err) {
				logger.error(`Error sending mail to ${recipient}:`, err)
				try {
					const failureKey = `${recipient}|${sender}|${subject}|${err?.message || err}`
					if (sentDeliveryFailures.has(failureKey)) {
						logger.info(
							`Delivery failure notification already sent for: ${failureKey}`,
						)
					} else {
						sentDeliveryFailures.add(failureKey)
						await notifyDeliveryFailure({
							recipient,
							sender,
							subject,
							error: err,
						})
					}
				} catch (notifyErr) {
					logger.warn(
						"notifyDeliveryFailure failed:",
						notifyErr && (notifyErr.message || notifyErr),
					)
				}
			}
		}

		callback()
	} catch (error) {
		logger.error("Error in relaySend:", error)
		callback(error)
	}
}

async function parseStream(stream) {
	return new Promise((resolve, reject) => {
		simpleParser(stream, (err, parsed) => {
			if (err) return reject(err)
			resolve(parsed)
		})
	})
}

function saveAttachments(attachments) {
	const attachmentPaths = []
	const attachmentDir = process.env.ATTACHMENT_PATH || "./attachments"

	if (!fs.existsSync(attachmentDir)) {
		fs.mkdirSync(attachmentDir, { recursive: true })
	}

	attachments.forEach((attachment) => {
		const filename = path.basename(attachment.filename)
		const attachmentPath = path.join(attachmentDir, filename)

		fs.writeFileSync(attachmentPath, attachment.content)
		attachmentPaths.push(attachmentPath)
	})

	return attachmentPaths
}

function buildRawMessage({
	sender,
	recipient,
	subject,
	text,
	html,
	attachmentPaths,
	inReplyTo = null,
	references = null,
	messageId: fixedMessageId = null,
}) {
	const altBoundary = "----=_AltBoundary_" + Date.now()
	const mixedBoundary = "----=_MixedBoundary_" + Date.now()

	const hasAttachments =
		Array.isArray(attachmentPaths) && attachmentPaths.length > 0
	const hasHtml = !!html
	const hasText = !!text

	const messageId = fixedMessageId || `<${Date.now()}-${Math.random().toString(36).substring(2)}@${sender.split("@")[1]}>`
	console.log(`Generated Message-ID: ${messageId}`)

	const encodedSubject = `=?UTF-8?B?${Buffer.from(subject || "").toString("base64")}?=`

	let message = ""
	message += `From: ${sender}\r\n`
	message += `To: ${recipient}\r\n`
	message += `Subject: ${encodedSubject}\r\n`
	message += `Message-ID: ${messageId}\r\n`
	message += `Date: ${new Date().toUTCString()}\r\n`
	const unsubscribe = `unsubscribe@${sender.split("@")[1]}`
	if (configData.forwardingRules.validRecipients.includes(unsubscribe)) {
		message += `List-Unsubscribe: <mailto:${unsubscribe}>\r\n`
	}
	message += `MIME-Version: 1.0\r\n`
	message += `X-Relay-Processed: true\r\n`

	// Собирает multipart/alternative часть (text + html)
	function buildAlternativePart(boundary) {
		let part = ""

		if (hasText) {
			part += `--${boundary}\r\n`
			part += `Content-Type: text/plain; charset="utf-8"\r\n`
			part += `Content-Transfer-Encoding: base64\r\n\r\n`
			part += `${base64Wrap(Buffer.from(text).toString("base64"))}\r\n\r\n`
		}

		if (hasHtml) {
			part += `--${boundary}\r\n`
			part += `Content-Type: text/html; charset="utf-8"\r\n`
			part += `Content-Transfer-Encoding: base64\r\n\r\n`
			part += `${base64Wrap(Buffer.from(html).toString("base64"))}\r\n\r\n`
		}

		part += `--${boundary}--\r\n`
		return part
	}

	if (hasAttachments) {
		// multipart/mixed -> [ multipart/alternative(text+html), attachment, attachment, ... ]
		message += `Content-Type: multipart/mixed; boundary="${mixedBoundary}"\r\n\r\n`

		message += `--${mixedBoundary}\r\n`
		if (hasHtml) {
			message += `Content-Type: multipart/alternative; boundary="${altBoundary}"\r\n\r\n`
			message += buildAlternativePart(altBoundary)
		} else {
			message += `Content-Type: text/plain; charset="utf-8"\r\n`
			message += `Content-Transfer-Encoding: base64\r\n\r\n`
			message += `${base64Wrap(Buffer.from(text || "").toString("base64"))}\r\n`
		}
		message += `\r\n`

		attachmentPaths.forEach((filePath) => {
			const filename = path.basename(filePath)
			const content = fs.readFileSync(filePath).toString("base64")
			const mimeType = getMimeType(filename)

			message += `--${mixedBoundary}\r\n`
			message += `Content-Type: ${mimeType}; name="${filename}"\r\n`
			message += `Content-Disposition: attachment; filename="${filename}"\r\n`
			message += `Content-Transfer-Encoding: base64\r\n\r\n`
			message += `${base64Wrap(content)}\r\n`
		})

		message += `--${mixedBoundary}--\r\n`
	} else if (hasHtml) {
		// Нет вложений, но есть html -> multipart/alternative
		message += `Content-Type: multipart/alternative; boundary="${altBoundary}"\r\n\r\n`
		message += buildAlternativePart(altBoundary)
	} else {
		// Только текст, как раньше
		message += `Content-Type: text/plain; charset="utf-8"\r\n`
		message += `Content-Transfer-Encoding: base64\r\n\r\n`
		message += `${base64Wrap(Buffer.from(text || "").toString("base64"))}\r\n`
	}

	return message
}

// Разбивает base64-строку на строки по 76 символов, как того требует RFC 2045
function base64Wrap(base64String) {
	return base64String.replace(/.{1,76}/g, "$&\r\n").trim()
}

function getMimeType(filename) {
	const extension = filename.split(".").pop().toLowerCase()
	switch (extension) {
		case "png":
			return "image/png"
		case "jpg":
		case "jpeg":
			return "image/jpeg"
		case "pdf":
			return "application/pdf"
		case "txt":
			return "text/plain"
		default:
			return "application/octet-stream"
	}
}

// Used by the delivery queue: sends one stored message to one recipient and throws on any
// failure (unlike relaySend, which only reports it), so the queue can retry.
module.exports.deliverOne = async function ({ sender, recipient, raw, serverConfig, messageId }) {
	const senderDomain = sender.split("@")[1]
	if (!configData.forwardingRules.ownDomains.includes(senderDomain)) {
		const error = new Error(`Sender domain ${senderDomain} is not allowed.`)
		error.permanent = true
		throw error
	}

	const { subject, text, html, attachments } = await simpleParser(raw)
	const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "smtp-out-"))
	try {
		const attachmentPaths = attachments.map((attachment, index) => {
			const dir = path.join(workDir, String(index))
			fs.mkdirSync(dir)
			const filePath = path.join(dir, path.basename(attachment.filename || `attachment-${index + 1}`))
			fs.writeFileSync(filePath, attachment.content)
			return filePath
		})
		const message = buildRawMessage({ sender, recipient, subject, text, html, attachmentPaths, messageId })

		const domain = recipient.split("@")[1]
		const mxRecords = await dns.resolveMx(domain)
		if (!mxRecords.length) throw new Error(`No MX records for ${domain}`)
		mxRecords.sort((a, b) => a.priority - b.priority)

		let lastError
		for (const mx of mxRecords) {
			try {
				return await sendToHost(mx.exchange, serverConfig, sender, recipient, message)
			} catch (err) {
				lastError = err
				if (err.responseCode) break // the server answered, do not try other MX hosts
			}
		}
		throw lastError
	} finally {
		fs.rmSync(workDir, { recursive: true, force: true })
	}
}

function sendToHost(host, serverConfig, sender, recipient, message) {
	return new Promise((resolve, reject) => {
		const connection = new SMTPConnection({
			host,
			port: 25,
			tls: { rejectUnauthorized: false },
			name: serverConfig.name,
			localAddress: serverConfig.host,
			connectionTimeout: 60000,
			socketTimeout: 120000,
		})
		let settled = false
		const finish = (err, info) => {
			if (settled) return
			settled = true
			clearTimeout(timer)
			if (err) {
				try { connection.close() } catch (_) { }
				return reject(err)
			}
			try { connection.quit() } catch (_) { }
			resolve(info)
		}
		const timer = setTimeout(() => finish(new Error("SMTP delivery timed out")), 10 * 60000)
		connection.on("error", finish)
		connection.connect(() => {
			connection.send({ from: sender, to: recipient }, message, finish)
		})
	})
}

setInterval(() => {
	logger.info(
		`Clearing sentDeliveryFailures cache, had ${sentDeliveryFailures.size} entries`,
	)
	sentDeliveryFailures.clear()
}, 24 * 3600000)
