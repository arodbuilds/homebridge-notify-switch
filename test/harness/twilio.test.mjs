import assert from 'node:assert/strict';
import { test } from 'node:test';

import { TwilioProvider } from '../../dist/providers/twilio.js';
import { fakeLogger, flush, installFetch, settle, TWILIO } from './helpers.mjs';

const EXPECTED_AUTH = 'Basic ' + Buffer.from(`${TWILIO.apiKeySid}:${TWILIO.apiKeySecret}`).toString('base64');

function provider(overrides = {}) {
  return new TwilioProvider({ ...TWILIO, ...overrides }, fakeLogger().log);
}

test('twilio sms: one request per recipient, sid returned as id', async () => {
  const fetch = installFetch((call, n) => ({ status: 201, body: JSON.stringify({ sid: `SM${n}` }) }));
  try {
    const results = await provider().send({ channel: 'sms', sender: '+16785550100', recipients: ['+16785550101', '+16785550102'], body: 'hi' });
    assert.deepEqual(results, [
      { recipient: '+16785550101', ok: true, id: 'SM1' },
      { recipient: '+16785550102', ok: true, id: 'SM2' },
    ]);
    assert.equal(fetch.calls.length, 2);
    assert.equal(fetch.calls[0].url, `https://api.twilio.com/2010-04-01/Accounts/${TWILIO.accountSid}/Messages.json`);
    assert.equal(fetch.calls[0].headers.Authorization, EXPECTED_AUTH);
    const form = new URLSearchParams(fetch.calls[0].body);
    assert.equal(form.get('To'), '+16785550101');
    assert.equal(form.get('From'), '+16785550100');
    assert.equal(form.get('Body'), 'hi');
  } finally {
    fetch.restore();
  }
});

test('twilio sms: per-recipient failure carries the Twilio code and message', async () => {
  const fetch = installFetch((call) => {
    const to = new URLSearchParams(call.body).get('To');
    return to === '+16785550102'
      ? { status: 400, body: JSON.stringify({ code: 21211, message: 'Invalid To phone number', status: 400 }) }
      : { status: 201, body: JSON.stringify({ sid: 'SM1' }) };
  });
  try {
    const results = await provider().send({ channel: 'sms', sender: '+16785550100', recipients: ['+16785550101', '+16785550102'], body: 'hi' });
    assert.deepEqual(results[0], { recipient: '+16785550101', ok: true, id: 'SM1' });
    assert.equal(results[1].ok, false);
    assert.equal(results[1].error, 'Twilio error 21211: Invalid To phone number');
    assert.equal(fetch.calls.length, 2, 'a 400 is not retried');
  } finally {
    fetch.restore();
  }
});

test('twilio email: one request for every recipient, operationId returned as id for each', async () => {
  const fetch = installFetch(() => ({ status: 202, body: JSON.stringify({ operationId: 'op-123' }) }));
  try {
    const body = 'Water detected under the sink <kitchen> & "pantry".\nCheck now.';
    const results = await provider().send({
      channel: 'email',
      recipients: ['a@example.com', 'b@example.com'],
      subject: 'Water\r\nleak',
      body,
    });
    assert.deepEqual(results, [
      { recipient: 'a@example.com', ok: true, id: 'op-123' },
      { recipient: 'b@example.com', ok: true, id: 'op-123' },
    ]);
    assert.equal(fetch.calls.length, 1);
    assert.equal(fetch.calls[0].url, 'https://comms.twilio.com/v1/Emails');
    assert.equal(fetch.calls[0].init.method, 'POST');
    assert.equal(fetch.calls[0].headers.Authorization, EXPECTED_AUTH);
    assert.equal(fetch.calls[0].headers['Content-Type'], 'application/json');
    // Exact request shape of POST https://comms.twilio.com/v1/Emails: `address` keys, and `content` with subject, html, text
    // and the custom headers, which the endpoint nests inside `content` (SPEC section 6.2). Nothing else at the top level.
    assert.deepEqual(JSON.parse(fetch.calls[0].body), {
      from: { address: 'alerts@example.com', name: 'Home' },
      to: [{ address: 'a@example.com' }, { address: 'b@example.com' }],
      content: {
        subject: 'Water leak',
        html: '<pre style="font-family: inherit; white-space: pre-wrap">'
          + 'Water detected under the sink &lt;kitchen&gt; &amp; &quot;pantry&quot;.\nCheck now.</pre>',
        text: body,
        headers: { 'Auto-Submitted': 'auto-generated' },
      },
    });
  } finally {
    fetch.restore();
  }
});

test('twilio email: every send carries Auto-Submitted: auto-generated in content.headers and no tracking field', async () => {
  const fetch = installFetch(() => ({ status: 202, body: JSON.stringify({ operationId: 'op-1' }) }));
  try {
    await provider().send({ channel: 'email', recipients: ['a@example.com'], subject: 's', body: 'b' });
    await provider().send({ channel: 'email', recipients: ['a@example.com', 'b@example.com'], subject: 's', body: 'b', bcc: true });
    await provider({ emailFrom: { address: 'alerts@example.com' } }).send({ channel: 'email', recipients: ['a@example.com'], subject: 's', body: 'b' });
    assert.equal(fetch.calls.length, 3);
    for (const call of fetch.calls) {
      const payload = JSON.parse(call.body);
      assert.deepEqual(payload.content.headers, { 'Auto-Submitted': 'auto-generated' }, 'RFC 3834 header inside content, and nothing else');
      assert.ok(!('headers' in payload), 'headers are not sent at the top level, where the endpoint does not read them');
      assert.ok(!('tracking_settings' in payload), 'no SendGrid-only field the endpoint does not document');
      // Nothing in the body could carry a credential: the API key pair travels only in the Authorization header.
      assert.ok(!call.body.includes(TWILIO.apiKeySecret) && !call.body.includes(TWILIO.apiKeySid));
    }
  } finally {
    fetch.restore();
  }
});

test('twilio email: with bcc set, recipients go in bcc and the from address in to; a single recipient always goes in to', async () => {
  const fetch = installFetch(() => ({ status: 202, body: JSON.stringify({ operationId: 'op-9' }) }));
  try {
    const results = await provider().send({ channel: 'email', recipients: ['a@example.com', 'b@example.com'], subject: 's', body: 'b', bcc: true });
    assert.deepEqual(results.map((r) => r.ok), [true, true]);
    const hidden = JSON.parse(fetch.calls[0].body);
    assert.deepEqual(hidden.to, [{ address: 'alerts@example.com' }], 'the from address is the visible recipient');
    assert.deepEqual(hidden.bcc, [{ address: 'a@example.com' }, { address: 'b@example.com' }]);

    await provider().send({ channel: 'email', recipients: ['a@example.com'], subject: 's', body: 'b', bcc: true });
    const single = JSON.parse(fetch.calls[1].body);
    assert.deepEqual(single.to, [{ address: 'a@example.com' }], 'one recipient is always addressed directly');
    assert.ok(!('bcc' in single));

    await provider().send({ channel: 'email', recipients: ['a@example.com', 'b@example.com'], subject: 's', body: 'b' });
    const open = JSON.parse(fetch.calls[2].body);
    assert.deepEqual(open.to, [{ address: 'a@example.com' }, { address: 'b@example.com' }], 'without the option everyone is in to');
    assert.ok(!('bcc' in open));
  } finally {
    fetch.restore();
  }
});

test('twilio email: from without a name is sent as address only', async () => {
  const fetch = installFetch(() => ({ status: 202, body: JSON.stringify({ operationId: 'op-1' }) }));
  try {
    await provider({ emailFrom: { address: 'alerts@example.com' } }).send({ channel: 'email', recipients: ['a@example.com'], subject: 's', body: 'b' });
    assert.deepEqual(JSON.parse(fetch.calls[0].body).from, { address: 'alerts@example.com' });
  } finally {
    fetch.restore();
  }
});

test('twilio email: a rejected request fails every recipient with the Twilio error', async () => {
  const fetch = installFetch(() => ({ status: 400, body: JSON.stringify({ code: 20001, message: 'Invalid from address' }) }));
  try {
    const results = await provider().send({ channel: 'email', recipients: ['a@example.com', 'b@example.com'], subject: 's', body: 'b' });
    assert.equal(results.length, 2);
    for (const result of results) {
      assert.equal(result.ok, false);
      assert.equal(result.error, 'Twilio error 20001: Invalid from address');
    }
    assert.equal(fetch.calls.length, 1);
  } finally {
    fetch.restore();
  }
});

test('twilio email: send without emailFrom fails cleanly instead of throwing', async () => {
  const fetch = installFetch(() => ({ status: 202, body: '{}' }));
  try {
    const results = await provider({ emailFrom: undefined }).send({ channel: 'email', recipients: ['a@example.com'], subject: 's', body: 'b' });
    assert.equal(results[0].ok, false);
    assert.match(results[0].error, /emailFrom/);
    assert.equal(fetch.calls.length, 0);
  } finally {
    fetch.restore();
  }
});

test('twilio testConnection: GET Messages.json?PageSize=1 on the account with the API key pair, nothing sent', async () => {
  const fetch = installFetch(() => ({ status: 200, body: JSON.stringify({ messages: [{ sid: 'SM1' }], page_size: 1 }) }));
  try {
    const result = await provider().testConnection();
    assert.deepEqual(result, { ok: true, message: 'Connected to Twilio. The API key can access messages on this account.' });
    assert.equal(fetch.calls.length, 1);
    assert.equal(fetch.calls[0].url, `https://api.twilio.com/2010-04-01/Accounts/${TWILIO.accountSid}/Messages.json?PageSize=1`);
    assert.equal(fetch.calls[0].init.method, 'GET');
    assert.equal(fetch.calls[0].headers.Authorization, EXPECTED_AUTH);
    assert.equal(fetch.calls[0].body, '');
  } finally {
    fetch.restore();
  }
});

test('twilio testConnection: a 5xx is retried once and then reported with the Twilio code', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const fetch = installFetch(() => ({ status: 503, body: JSON.stringify({ code: 20500, message: 'Service unavailable' }) }));
  try {
    const result = await settle(t, provider().testConnection());
    assert.deepEqual(result, { ok: false, message: 'Twilio error 20500: Service unavailable' });
    assert.equal(fetch.calls.length, 2);
  } finally {
    fetch.restore();
  }
});

test('twilio: a send that times out after 10s is reported as possibly sent and never repeated', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const fetch = installFetch(() => 'hang');
  try {
    const results = await settle(t, provider().send({ channel: 'email', recipients: ['a@example.com'], subject: 's', body: 'b' }));
    assert.equal(results[0].ok, false);
    assert.equal(results[0].error, 'request timed out after 10s; the message may have been sent');
    assert.equal(results[0].uncertain, true);
    assert.equal(fetch.calls.length, 1, 'a second request could deliver the message twice');
  } finally {
    fetch.restore();
  }
});

test('twilio: 429 honors Retry-After once, then succeeds', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const fetch = installFetch((call, n) => n === 1
    ? { status: 429, headers: { 'Retry-After': '5' }, body: JSON.stringify({ code: 20429, message: 'Too Many Requests' }) }
    : { status: 201, body: JSON.stringify({ sid: 'SM9' }) });
  try {
    const pending = provider().send({ channel: 'sms', sender: '+16785550100', recipients: ['+16785550101'], body: 'hi' });
    await flush();
    assert.equal(fetch.calls.length, 1);
    t.mock.timers.tick(4000);
    await flush();
    assert.equal(fetch.calls.length, 1, 'the retry waits for Retry-After, not the default 2s backoff');
    t.mock.timers.tick(1000);
    await flush();
    assert.equal(fetch.calls.length, 2);
    const results = await pending;
    assert.deepEqual(results, [{ recipient: '+16785550101', ok: true, id: 'SM9' }]);
  } finally {
    fetch.restore();
  }
});

test('twilio: a second 429 is reported, not retried again', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const fetch = installFetch(() => ({ status: 429, headers: { 'Retry-After': '1' }, body: JSON.stringify({ code: 20429, message: 'Too Many Requests' }) }));
  try {
    const results = await settle(t, provider().send({ channel: 'sms', sender: '+16785550100', recipients: ['+16785550101'], body: 'hi' }));
    assert.equal(results[0].ok, false);
    assert.equal(results[0].error, 'Twilio error 20429: Too Many Requests');
    assert.equal(fetch.calls.length, 2);
  } finally {
    fetch.restore();
  }
});

test('twilio: errors from before a connection was made are retried once and never leak the API key', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const fetch = installFetch(() => new Error(`connect failed while sending ${TWILIO.apiKeySecret} to host`, {
    cause: Object.assign(new Error('refused'), { code: 'ECONNREFUSED', syscall: 'connect' }),
  }));
  try {
    const results = await settle(t, provider().send({ channel: 'sms', sender: '+16785550100', recipients: ['+16785550101'], body: 'hi' }));
    assert.equal(results[0].ok, false);
    assert.equal(results[0].error, 'connect failed while sending [redacted] to host (ECONNREFUSED)');
    assert.equal(fetch.calls.length, 2);
  } finally {
    fetch.restore();
  }
});

test('twilio: a connection lost mid-send is reported as possibly sent and never repeated', async () => {
  for (const code of ['ECONNRESET', 'UND_ERR_SOCKET']) {
    const fetch = installFetch(() => new TypeError('fetch failed', { cause: Object.assign(new Error('lost'), { code }) }));
    try {
      const results = await provider().send({ channel: 'sms', sender: '+16785550100', recipients: ['+16785550101'], body: 'hi' });
      assert.equal(results[0].error, `fetch failed (${code}); the message may have been sent`);
      assert.equal(results[0].uncertain, true);
      assert.equal(fetch.calls.length, 1);
    } finally {
      fetch.restore();
    }
  }
});

test('twilio: a certificate error is not repeated and does not claim the message may have been sent', async () => {
  const fetch = installFetch(() => new TypeError('fetch failed', { cause: Object.assign(new Error('expired'), { code: 'CERT_HAS_EXPIRED' }) }));
  try {
    const results = await provider().send({ channel: 'sms', sender: '+16785550100', recipients: ['+16785550101'], body: 'hi' });
    assert.equal(results[0].error, 'fetch failed (CERT_HAS_EXPIRED)');
    assert.ok(!results[0].uncertain);
    assert.equal(fetch.calls.length, 1);
  } finally {
    fetch.restore();
  }
});

test('twilio testConnection: a timeout is still retried, because nothing is delivered', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const fetch = installFetch(() => 'hang');
  try {
    assert.deepEqual(await settle(t, provider().testConnection()), { ok: false, message: 'request timed out after 10s' });
    assert.equal(fetch.calls.length, 2);
  } finally {
    fetch.restore();
  }
});

test('twilio: at most 5 requests in flight per provider', async () => {
  let inFlight = 0;
  let peak = 0;
  const fetch = installFetch(async () => {
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    await new Promise((resolve) => setTimeout(resolve, 5));
    inFlight -= 1;
    return { status: 201, body: JSON.stringify({ sid: 'SM' }) };
  });
  try {
    const recipients = Array.from({ length: 12 }, (_, i) => `+1678555${String(i).padStart(4, '0')}`);
    const results = await provider().send({ channel: 'sms', sender: '+16785550100', recipients, body: 'hi' });
    assert.equal(results.filter((r) => r.ok).length, 12);
    assert.equal(peak, 5);
  } finally {
    fetch.restore();
  }
});
