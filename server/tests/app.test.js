const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp, buildRawEmail } = require('../app');

function decodeBase64Url(base64url) {
    const base64 = base64url.replace(/-/g, '+').replace(/_/g, '/');
    const padLength = (4 - (base64.length % 4)) % 4;
    return Buffer.from(base64 + '='.repeat(padLength), 'base64').toString('utf8');
}

async function withServer(app, fn) {
    const server = await new Promise((resolve) => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;
    try {
        await fn(baseUrl);
    } finally {
        await new Promise((resolve, reject) => {
            server.close((err) => (err ? reject(err) : resolve()));
        });
    }
}

function makeMockDeps(overrides = {}) {
    const calls = {
        oauthClientsCreated: 0,
        sentMessages: [],
        createdLogs: []
    };

    const EmailLog = overrides.EmailLog || {
        async countDocuments() {
            return 2;
        },
        find() {
            return {
                sort() {
                    return {
                        async limit() {
                            return [
                                {
                                    senderEmail: 'student@college.edu',
                                    targetEmail: 'hod@college.edu',
                                    subject: 'Important Complaint (Ref: abc12345)'
                                }
                            ];
                        }
                    };
                }
            };
        },
        async create(doc) {
            calls.createdLogs.push(doc);
            return doc;
        }
    };

    const createOAuth2Client = overrides.createOAuth2Client || (() => {
        calls.oauthClientsCreated += 1;
        return {
            credentials: null,
            async getToken(code) {
                return { tokens: { access_token: `token-for-${code}` } };
            },
            setCredentials(tokens) {
                this.credentials = tokens;
            }
        };
    });

    const createGmailClient = overrides.createGmailClient || ((auth) => ({
        users: {
            messages: {
                async send(payload) {
                    calls.sentMessages.push({ auth, payload });
                    return { data: { id: 'msg-1' } };
                }
            }
        }
    }));

    const createOAuth2UserInfoClient = overrides.createOAuth2UserInfoClient || (() => ({
        userinfo: {
            async get() {
                return { data: { email: 'student@college.edu' } };
            }
        }
    }));

    const app = createApp({
        createOAuth2Client,
        createGmailClient,
        createOAuth2UserInfoClient,
        EmailLog,
        generateRef: overrides.generateRef || (() => 'testref1')
    });

    return { app, calls };
}

test('buildRawEmail encodes valid base64url RFC 2822 message with reference ID', () => {
    const { finalSubject, raw } = buildRawEmail({
        targetEmail: 'hod@college.edu',
        subject: 'Lab Equipment',
        message: '<p>Please fix the AC</p>',
        uniqueRef: 'xyz98765'
    });

    assert.equal(finalSubject, 'Lab Equipment (Ref: xyz98765)');
    assert.doesNotMatch(raw, /[+/=]/);

    const decoded = decodeBase64Url(raw);
    assert.match(decoded, /^To: hod@college\.edu\r\n/);
    assert.match(decoded, /\r\nSubject: Lab Equipment \(Ref: xyz98765\)\r\n/);
    assert.match(decoded, /\r\n\r\n<p>Please fix the AC<\/p>$/);
});

test('GET /api/health returns ok status', async () => {
    const { app } = makeMockDeps();
    await withServer(app, async (baseUrl) => {
        const res = await fetch(`${baseUrl}/api/health`);
        assert.equal(res.status, 200);
        const body = await res.json();
        assert.equal(body.status, 'ok');
        assert.ok(typeof body.database === 'string');
    });
});

test('GET /api/admin/stats returns totalSent and recentLogs', async () => {
    const { app } = makeMockDeps();
    await withServer(app, async (baseUrl) => {
        const res = await fetch(`${baseUrl}/api/admin/stats`);
        assert.equal(res.status, 200);
        const body = await res.json();
        assert.equal(body.totalSent, 2);
        assert.equal(body.recentLogs.length, 1);
        assert.equal(body.recentLogs[0].senderEmail, 'student@college.edu');
    });
});

test('GET /api/admin/stats returns 500 when database query fails', async () => {
    const { app } = makeMockDeps({
        EmailLog: {
            async countDocuments() {
                throw new Error('MongoDB disconnected');
            }
        }
    });

    await withServer(app, async (baseUrl) => {
        const res = await fetch(`${baseUrl}/api/admin/stats`);
        assert.equal(res.status, 500);
        const body = await res.json();
        assert.deepEqual(body, { error: 'Failed to fetch stats' });
    });
});

test('POST /api/send-email validates required fields and header injection', async () => {
    const { app } = makeMockDeps();
    await withServer(app, async (baseUrl) => {
        const missingRes = await fetch(`${baseUrl}/api/send-email`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ targetEmail: 'hod@college.edu' })
        });
        assert.equal(missingRes.status, 400);

        const injectionRes = await fetch(`${baseUrl}/api/send-email`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                code: 'auth-code-1',
                targetEmail: 'hod@college.edu\r\nBcc: evil@example.com',
                subject: 'Test',
                message: '<p>Hello</p>'
            })
        });
        assert.equal(injectionRes.status, 400);
    });
});

test('POST /api/send-email sends email, logs to DB, and isolates OAuth clients per request', async () => {
    const { app, calls } = makeMockDeps();
    await withServer(app, async (baseUrl) => {
        const [res1, res2] = await Promise.all([
            fetch(`${baseUrl}/api/send-email`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    code: 'code-1',
                    targetEmail: 'hod1@college.edu',
                    subject: 'Complaint 1',
                    message: '<p>Body 1</p>'
                })
            }),
            fetch(`${baseUrl}/api/send-email`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    code: 'code-2',
                    targetEmail: 'hod2@college.edu',
                    subject: 'Complaint 2',
                    message: '<p>Body 2</p>'
                })
            })
        ]);

        assert.equal(res1.status, 200);
        assert.equal(res2.status, 200);
        assert.deepEqual(await res1.json(), {
            success: true,
            message: 'Email sent and logged successfully'
        });

        assert.equal(calls.oauthClientsCreated, 2);
        assert.equal(calls.sentMessages.length, 2);
        assert.notEqual(calls.sentMessages[0].auth, calls.sentMessages[1].auth);
        assert.equal(calls.createdLogs.length, 2);
        assert.equal(calls.createdLogs[0].senderEmail, 'student@college.edu');
    });
});

test('POST /api/send-email returns 500 when OAuth token exchange fails', async () => {
    const { app } = makeMockDeps({
        createOAuth2Client: () => ({
            async getToken() {
                throw new Error('invalid_client');
            },
            setCredentials() {}
        })
    });

    await withServer(app, async (baseUrl) => {
        const res = await fetch(`${baseUrl}/api/send-email`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                code: 'bad-code',
                targetEmail: 'hod@college.edu',
                subject: 'Complaint',
                message: '<p>Body</p>'
            })
        });
        assert.equal(res.status, 500);
        assert.deepEqual(await res.json(), { error: 'Failed to send email' });
    });
});

test('CORS allows configured Vercel origin and rejects unknown origin', async () => {
    const { app } = makeMockDeps();
    await withServer(app, async (baseUrl) => {
        const allowed = await fetch(`${baseUrl}/api/health`, {
            headers: { Origin: 'https://email-blaster-xi.vercel.app' }
        });
        assert.equal(
            allowed.headers.get('access-control-allow-origin'),
            'https://email-blaster-xi.vercel.app'
        );

        const disallowed = await fetch(`${baseUrl}/api/health`, {
            headers: { Origin: 'https://evil.example.com' }
        });
        assert.equal(disallowed.headers.get('access-control-allow-origin'), null);
    });
});
