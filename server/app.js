const express = require('express');
const { google } = require('googleapis');
const cors = require('cors');
const bodyParser = require('body-parser');
const mongoose = require('mongoose');

const ALLOWED_ORIGINS = [
    'https://email-blaster-xi.vercel.app',
    'https://email-blaster-bjll.vercel.app',
    'http://localhost:5173',
    'http://localhost:3000'
];

const EmailLogSchema = new mongoose.Schema({
    senderEmail: String,
    targetEmail: String,
    subject: String,
    timestamp: { type: Date, default: Date.now }
});

/**
 * Get or register the EmailLog Mongoose model.
 * @returns {mongoose.Model}
 */
function getDefaultEmailLogModel() {
    return mongoose.models.EmailLog || mongoose.model('EmailLog', EmailLogSchema);
}

/**
 * Build a base64url-encoded RFC 2822 email payload and final subject.
 * @param {object} params
 * @param {string} params.targetEmail
 * @param {string} params.subject
 * @param {string} params.message
 * @param {string} [params.uniqueRef]
 * @returns {{ finalSubject: string, raw: string }}
 */
function buildRawEmail({ targetEmail, subject, message, uniqueRef }) {
    const ref = uniqueRef || Math.random().toString(36).substring(2, 10);
    const finalSubject = `${subject} (Ref: ${ref})`;

    const emailLines = [
        `To: ${targetEmail}`,
        'Content-Type: text/html; charset=utf-8',
        'MIME-Version: 1.0',
        `Subject: ${finalSubject}`,
        '',
        message
    ];

    const email = emailLines.join('\r\n').trim();
    const raw = Buffer.from(email)
        .toString('base64')
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '');

    return { finalSubject, raw };
}

/**
 * Create a fresh Google OAuth2 client per request.
 * @returns {import('googleapis').Auth.OAuth2Client}
 */
function defaultCreateOAuth2Client() {
    return new google.auth.OAuth2(
        process.env.GOOGLE_CLIENT_ID,
        process.env.GOOGLE_CLIENT_SECRET,
        'postmessage'
    );
}

function isNonEmptyString(value) {
    return typeof value === 'string' && value.trim().length > 0;
}

function hasHeaderInjection(value) {
    return /[\r\n]/.test(value);
}

/**
 * Create and configure the Express application.
 * @param {object} [deps]
 * @returns {import('express').Express}
 */
function createApp(deps = {}) {
    const app = express();

    const createOAuth2Client = deps.createOAuth2Client || defaultCreateOAuth2Client;
    const createGmailClient = deps.createGmailClient || ((auth) => google.gmail({ version: 'v1', auth }));
    const createOAuth2UserInfoClient = deps.createOAuth2UserInfoClient || ((auth) => google.oauth2({ version: 'v2', auth }));
    const EmailLog = deps.EmailLog || getDefaultEmailLogModel();
    const generateRef = deps.generateRef;

    app.use(cors({
        origin: ALLOWED_ORIGINS,
        methods: ['GET', 'POST', 'OPTIONS'],
        credentials: true
    }));
    app.use(bodyParser.json());

    app.get('/api/health', (req, res) => {
        const dbStates = ['disconnected', 'connected', 'connecting', 'disconnecting'];
        const dbState = dbStates[mongoose.connection.readyState] || 'unknown';
        res.status(200).json({ status: 'ok', database: dbState });
    });

    app.post('/api/send-email', async (req, res) => {
        const { code, targetEmail, subject, message } = req.body || {};

        if (!isNonEmptyString(code) || !isNonEmptyString(targetEmail) || !isNonEmptyString(subject) || !isNonEmptyString(message)) {
            return res.status(400).json({ error: 'code, targetEmail, subject, and message are required' });
        }

        const cleanTargetEmail = targetEmail.trim();
        const cleanSubject = subject.trim();

        if (hasHeaderInjection(cleanTargetEmail) || hasHeaderInjection(cleanSubject)) {
            return res.status(400).json({ error: 'Invalid characters in targetEmail or subject' });
        }

        try {
            const oauth2Client = createOAuth2Client();
            const { tokens } = await oauth2Client.getToken(code);
            oauth2Client.setCredentials(tokens);

            const gmail = createGmailClient(oauth2Client);
            const { finalSubject, raw } = buildRawEmail({
                targetEmail: cleanTargetEmail,
                subject: cleanSubject,
                message,
                uniqueRef: generateRef ? generateRef() : undefined
            });

            await gmail.users.messages.send({
                userId: 'me',
                requestBody: { raw }
            });

            const oauth2 = createOAuth2UserInfoClient(oauth2Client);
            const userInfo = await oauth2.userinfo.get();
            const senderEmail = userInfo.data.email;

            await EmailLog.create({
                senderEmail,
                targetEmail: cleanTargetEmail,
                subject: finalSubject
            });

            return res.status(200).json({ success: true, message: 'Email sent and logged successfully' });
        } catch (error) {
            console.error('Error sending email:', error);
            return res.status(500).json({ error: 'Failed to send email' });
        }
    });

    app.get('/api/admin/stats', async (req, res) => {
        try {
            const totalSent = await EmailLog.countDocuments();
            const recentLogs = await EmailLog.find().sort({ timestamp: -1 }).limit(10);
            return res.json({ totalSent, recentLogs });
        } catch (error) {
            console.error('Error fetching stats:', error);
            return res.status(500).json({ error: 'Failed to fetch stats' });
        }
    });

    return app;
}

module.exports = {
    ALLOWED_ORIGINS,
    EmailLogSchema,
    buildRawEmail,
    createApp
};
