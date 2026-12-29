import assert from 'node:assert/strict';
import { test } from 'node:test';

import { SmtpProvider } from '../../dist/providers/smtp.js';
import { fakeLogger, fakeTransport, settle, SMTP } from './helpers.mjs';

const RECIPIENTS = ['a@example.com', 'B@example.com'];

function provider(transport, overrides = {}) {
  return new SmtpProvider({ ...SMTP, ...overrides }, fakeLogger().log, { createTransport: transport.factory });
}

function nodemailerError(fields) {
  return Object.assign(new Error(fields.message ?? 'failed'), fields);
}

const accepted = (mail) => Promise.resolve({ messageId: '<id-1@example.com>', accepted: [...(mail.bcc ?? mail.to)], rejected: [], envelope: {} });

test('smtp: security maps to secure and requireTLS; debug and logger are never set', () => {
  const cases = [
    ['ssl', { secure: true, requireTLS: false }],
    ['starttls', { secure: false, requireTLS: true }],
    ['none', { secure: false, requireTLS: false }],
  ];
  for (const [security, expected] of cases) {
    const options = provider(fakeTransport([accepted]), { security }).transportOptions();
    assert.equal(options.secure, expected.secure, security);
    assert.equal(options.requireTLS, expected.requireTLS, security);
    assert.equal(options.host, SMTP.host);
    assert.equal(options.port, SMTP.port);
    assert.deepEqual(options.auth, { user: SMTP.username, pass: SMTP.password });
    assert.equal(options.connectionTimeout, 10000);
    assert.ok(!('debug' in options), 'debug must not be set');
    assert.ok(!('logger' in options), 'logger must not be set');
    assert.ok(!('tls' in options), 'no TLS override, so certificate verification stays on');
  }
});

test('smtp: one message per action, recipients in to by default, header line breaks stripped', async () => {
  const transport = fakeTransport([accepted]);
  const results = await provider(transport, { from: { address: 'alex@example.com', name: 'Home\r\nBcc: x@y' } }).send({
    channel: 'email',
    recipients: RECIPIENTS,
    subject: 'Leak\r\nX-Injected: 1',
    body: 'Water detected.',
  });
  assert.deepEqual(results, [
    { recipient: 'a@example.com', ok: true, id: '<id-1@example.com>' },
    { recipient: 'B@example.com', ok: true, id: '<id-1@example.com>' },
  ]);
  assert.equal(transport.sent.length, 1);
  const mail = transport.sent[0];
  assert.deepEqual(mail.to, RECIPIENTS, 'recipients see each other in To (SPEC section 6.3)');
  assert.ok(!('bcc' in mail), 'no Bcc without the action option');
  assert.deepEqual(mail.from, { name: 'Home Bcc: x@y', address: 'alex@example.com' });
  assert.equal(mail.subject, 'Leak X-Injected: 1');
  assert.equal(mail.text, 'Water detected.');
  assert.ok(!('html' in mail));
  assert.deepEqual(mail.headers, { 'Auto-Submitted': 'auto-generated' }, 'RFC 3834 header on every message, and nothing else');
});

test('smtp: every message carries Auto-Submitted: auto-generated, in To and in Bcc mode alike', async () => {
  const transport = fakeTransport([accepted]);
  const smtp = provider(transport);
  await smtp.send({ channel: 'email', recipients: ['a@example.com'], subject: 's', body: 'b' });
  await smtp.send({ channel: 'email', recipients: RECIPIENTS, subject: 's', body: 'b', bcc: true });
  assert.equal(transport.sent.length, 2);
  for (const mail of transport.sent) {
    assert.deepEqual(mail.headers, { 'Auto-Submitted': 'auto-generated' });
  }
  assert.notEqual(transport.sent[0].headers, transport.sent[1].headers, 'a fresh headers object per message');
  // The login never travels in the message itself.
  const serialized = JSON.stringify(transport.sent);
  assert.ok(!serialized.includes(SMTP.password));
});

test('smtp: with bcc set, recipients go in bcc and the from address in to; a single recipient always goes in to', async () => {
  const hidden = fakeTransport([accepted]);
  const results = await provider(hidden).send({ channel: 'email', recipients: RECIPIENTS, subject: 's', body: 'b', bcc: true });
  assert.deepEqual(results.map((r) => r.ok), [true, true]);
  assert.equal(hidden.sent.length, 1);
  assert.deepEqual(hidden.sent[0].bcc, RECIPIENTS);
  assert.deepEqual(hidden.sent[0].to, { name: 'Home', address: 'alex@example.com' }, 'the from address keeps the envelope valid');

  const single = fakeTransport([accepted]);
  await provider(single).send({ channel: 'email', recipients: ['a@example.com'], subject: 's', body: 'b', bcc: true });
  assert.deepEqual(single.sent[0].to, ['a@example.com'], 'one recipient is always addressed directly');
  assert.ok(!('bcc' in single.sent[0]));
});

test('smtp: addresses the server rejected become per-recipient failures', async () => {
  const transport = fakeTransport([(mail) => Promise.resolve({
    messageId: '<id-2@example.com>',
    accepted: [mail.to[0]],
    rejected: [mail.to[1]],
    rejectedErrors: [nodemailerError({
      code: 'EENVELOPE', message: 'Recipient command failed', response: '550 5.1.1 No such user', responseCode: 550, recipient: mail.to[1],
    })],
    envelope: {},
  })]);
  const results = await provider(transport).send({ channel: 'email', recipients: RECIPIENTS, subject: 's', body: 'b' });
  assert.deepEqual(results[0], { recipient: 'a@example.com', ok: true, id: '<id-2@example.com>' });
  assert.equal(results[1].ok, false);
  assert.equal(results[1].error, 'SMTP EENVELOPE: Recipient command failed (550 5.1.1 No such user)');
  assert.equal(transport.sent.length, 1);
});

test('smtp: when every recipient is rejected the per-recipient errors are kept and nothing is retried', async () => {
  const transport = fakeTransport([(mail) => Promise.reject(nodemailerError({
    code: 'EENVELOPE',
    message: 'Can\'t send mail - all recipients were rejected',
    response: '550 5.1.1 No such user',
    responseCode: 550,
    rejected: [...mail.to],
    rejectedErrors: mail.to.map((recipient) => nodemailerError({
      code: 'EENVELOPE', message: 'Recipient command failed', response: `550 5.1.1 <${recipient}> not found`, responseCode: 550, recipient,
    })),
  }))]);
  const results = await provider(transport).send({ channel: 'email', recipients: RECIPIENTS, subject: 's', body: 'b' });
  assert.equal(results[0].ok, false);
  assert.equal(results[0].error, 'SMTP EENVELOPE: Recipient command failed (550 5.1.1 <a@example.com> not found)');
  assert.equal(results[1].error, 'SMTP EENVELOPE: Recipient command failed (550 5.1.1 <B@example.com> not found)');
  assert.equal(transport.sent.length, 1);
});

test('smtp: authentication failure is reported once with the password scrubbed', async () => {
  const transport = fakeTransport([() => Promise.reject(nodemailerError({
    code: 'EAUTH', message: `Invalid login for ${SMTP.username} using ${SMTP.password}`, response: '535 5.7.8 Authentication failed', responseCode: 535,
  }))]);
  const results = await provider(transport).send({ channel: 'email', recipients: RECIPIENTS, subject: 's', body: 'b' });
  for (const result of results) {
    assert.equal(result.ok, false);
    assert.equal(result.error, 'SMTP EAUTH: Invalid login for [redacted] using [redacted] (535 5.7.8 Authentication failed)');
  }
  assert.equal(transport.sent.length, 1, 'a rejected login is not retried');
});

test('smtp: a temporary server reply (rate limit) is retried once after 2s, then succeeds', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const transport = fakeTransport([
    () => Promise.reject(nodemailerError({
      code: 'EENVELOPE', message: 'Mail command failed', response: '450 4.7.1 Rate limit exceeded, try again later', responseCode: 450,
    })),
    accepted,
  ]);
  const results = await settle(t, provider(transport).send({ channel: 'email', recipients: RECIPIENTS, subject: 's', body: 'b' }), { steps: 1, stepMs: 2000 });
  assert.equal(transport.sent.length, 2);
  assert.deepEqual(results.map((r) => r.ok), [true, true]);
});

test('smtp: an error from before the connection was made is retried once and then reported', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const transport = fakeTransport([() => Promise.reject(nodemailerError({
    code: 'ESOCKET', originalCode: 'ECONNREFUSED', syscall: 'connect', message: 'connect ECONNREFUSED 203.0.113.5:465',
  }))]);
  const results = await settle(t, provider(transport).send({ channel: 'email', recipients: RECIPIENTS, subject: 's', body: 'b' }), { steps: 2, stepMs: 2000 });
  assert.equal(transport.sent.length, 2);
  assert.equal(results[0].ok, false);
  assert.equal(results[0].error, 'SMTP ESOCKET: connect ECONNREFUSED 203.0.113.5:465');
});

test('smtp: a transport that never answers times out after 10s and is never repeated', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const transport = fakeTransport([() => new Promise(() => {})]);
  const results = await settle(t, provider(transport).send({ channel: 'email', recipients: RECIPIENTS, subject: 's', body: 'b' }));
  assert.equal(transport.sent.length, 1, 'the server may still deliver the first message');
  for (const result of results) {
    assert.equal(result.ok, false);
    assert.equal(result.error, 'SMTP ETIMEDOUT: request timed out after 10s; the message may have been sent');
    assert.equal(result.uncertain, true);
  }
});

test('smtp: a dropped connection is not repeated; a connection or greeting timeout is', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const send = async (error) => {
    const transport = fakeTransport([() => Promise.reject(nodemailerError(error))]);
    const pending = provider(transport).send({ channel: 'email', recipients: ['a@example.com'], subject: 's', body: 'b' });
    const [result] = await settle(t, pending, { steps: 2, stepMs: 2000 });
    return { attempts: transport.sent.length, uncertain: result.uncertain === true };
  };
  assert.deepEqual(await send({ code: 'ECONNECTION', message: 'Connection closed unexpectedly' }), { attempts: 1, uncertain: true });
  assert.deepEqual(await send({ code: 'ETIMEDOUT', timeoutType: 'SOCKET_TIMEOUT', message: 'Timeout' }), { attempts: 1, uncertain: true });
  assert.deepEqual(await send({ code: 'ETIMEDOUT', timeoutType: 'CONNECT_TIMEOUT', message: 'Connection timeout' }), { attempts: 2, uncertain: false });
  assert.deepEqual(await send({ code: 'ETIMEDOUT', timeoutType: 'GREETING_TIMEOUT', message: 'Greeting never received' }), { attempts: 2, uncertain: false });
  assert.deepEqual(await send({ code: 'EDNS', message: 'getaddrinfo ENOTFOUND mail.example.com' }), { attempts: 2, uncertain: false });
});

test('smtp: a transport that throws synchronously still resolves to failures', async () => {
  const transport = fakeTransport([() => {
    throw new Error('boom');
  }]);
  const results = await provider(transport).send({ channel: 'email', recipients: RECIPIENTS, subject: 's', body: 'b' });
  assert.deepEqual(results.map((r) => r.ok), [false, false]);
  assert.equal(results[0].error, 'SMTP: boom');
});
