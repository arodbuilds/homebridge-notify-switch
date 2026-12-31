import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Characteristic, HapStatusError, HAPStatus, Service, uuid } from '@homebridge/hap-nodejs';

import { maskAddress } from '../../dist/logging.js';
import { NtfyProvider } from '../../dist/providers/ntfy.js';
import { NotifySwitchAccessory } from '../../dist/switchAccessory.js';
import { validateConfig } from '../../dist/validation.js';
import { fakeLogger, flush, installFetch, NTFY, platformConfig } from './helpers.mjs';

/**
 * Logging rules (SPEC section 8): addresses are partially masked and message text is never logged, at every level and
 * with `debug` on too.
 */

test('maskAddress: phone numbers keep the country code and the last four digits', () => {
  assert.equal(maskAddress('+16785550101', 'sms'), '+1678***0101');
  assert.equal(maskAddress('+447700900123', 'sms'), '+4477***0123');
  // Short values never reveal the tail.
  assert.equal(maskAddress('+1234', 'sms'), '+1***');
  assert.equal(maskAddress('123456', 'sms'), '12***');
  assert.equal(maskAddress('1234567', 'sms'), '12***67');
  assert.equal(maskAddress('6785550101', 'sms'), '67***01', 'no country code: the long form would show nine of ten digits');
  assert.equal(maskAddress('+4712345678', 'sms'), '+4712***5678');
  assert.equal(maskAddress('', 'sms'), '***');
});

test('maskAddress: email addresses keep the first character and the domain', () => {
  assert.equal(maskAddress('alex@example.com', 'email'), 'a***@example.com');
  assert.equal(maskAddress('a@example.com', 'email'), 'a***@example.com');
  assert.equal(maskAddress('first.last+tag@mail.example.org', 'email'), 'f***@mail.example.org');
  // No local part, or no @ at all: nothing but the first character survives.
  assert.equal(maskAddress('@example.com', 'email'), '@***');
  assert.equal(maskAddress('not-an-address', 'email'), 'n***');
  assert.equal(maskAddress('', 'email'), '***');
});

test('maskAddress: Telegram chat ids keep the sign, two leading and two trailing digits', () => {
  assert.equal(maskAddress('123456789', 'telegram'), '12***89');
  assert.equal(maskAddress('-1001234567890', 'telegram'), '-10***90');
  assert.equal(maskAddress('12345', 'telegram'), '12***45');
  // Four digits or fewer: one leading digit only.
  assert.equal(maskAddress('1234', 'telegram'), '1***');
  assert.equal(maskAddress('-42', 'telegram'), '-4***');
  assert.equal(maskAddress('', 'telegram'), '***');
});

// ---- Flip handler log output -------------------------------------------------

const PHONE = '+16785550101';
const EMAIL = 'alex@example.com';
const CHAT = '123456789';
const BODY_MARKER = 'kitchen-sink-body-marker';
const SUBJECT_MARKER = 'subject-line-marker';

/** What the accessory uses of the Homebridge API. */
const api = { hap: { HapStatusError, HAPStatus } };

class FakeAccessory {
  constructor(displayName, UUID) {
    this.displayName = displayName;
    this.UUID = UUID;
    this.context = {};
    this.services = [];
  }

  getService(ctor) {
    return this.services.find((service) => service instanceof ctor);
  }

  getServiceById(ctor, subtype) {
    return this.services.find((service) => service instanceof ctor && service.subtype === subtype);
  }

  addService(ctor, name, subtype) {
    const service = new ctor(name ?? 'Switch', subtype);
    this.services.push(service);
    return service;
  }

  removeService(service) {
    this.services = this.services.filter((entry) => entry !== service);
  }
}

/** A provider that accepts everything (or fails the given recipients) and records the requests. */
function fakeProvider(id, channels, failing = []) {
  const requests = [];
  return {
    id,
    type: 'twilio',
    channels,
    requests,
    validateConfig: () => [],
    validateBody: () => [],
    async send(req) {
      requests.push(req);
      // Provider message ids carry no address, as the real providers' do.
      return req.recipients.map((recipient, i) => (failing.includes(recipient)
        ? { recipient, ok: false, error: `rejected ${recipient}` }
        : { recipient, ok: true, id: `msg-${requests.length}-${i + 1}` }));
    },
  };
}

const SWITCH = {
  id: '6f1c2a9e-2b1c-4b8f-9d1e-0c5a1e2f3a4b',
  name: 'Water Leak Alert',
  enabled: true,
  cooldownSeconds: 0,
  failureMode: 'any',
  failureSensor: false,
  failureSensorResetSeconds: 300,
  actions: [
    { index: 0, providerId: 'twilio-main', channel: 'sms', sender: '+16785550100', recipients: [PHONE], body: `Water at {{time}} ${BODY_MARKER}` },
    { index: 1, providerId: 'twilio-main', channel: 'email', recipients: [EMAIL], subject: `{{switchName}} ${SUBJECT_MARKER}`, body: `Email ${BODY_MARKER}` },
    { index: 2, providerId: 'telegram-home', channel: 'telegram', recipients: [CHAT], body: `Telegram ${BODY_MARKER}` },
  ],
};

/** Builds a switch accessory over a minimal fake platform, flips it on, and returns the recorded log lines. */
async function flip({ debug = false, failing = [] } = {}) {
  const logger = fakeLogger(debug);
  const platform = {
    Service, Characteristic, api, log: logger.log,
    masterSwitchName: 'Notifications Enabled',
    isMasterOn: () => true,
  };
  const providers = new Map([
    ['twilio-main', fakeProvider('twilio-main', ['sms', 'email'], failing)],
    ['telegram-home', fakeProvider('telegram-home', ['telegram'], failing)],
  ]);
  const accessory = new FakeAccessory(SWITCH.name, uuid.generate(SWITCH.id));
  new NotifySwitchAccessory(platform, accessory, SWITCH, providers);
  const on = accessory.getService(Service.Switch).getCharacteristic(Characteristic.On);
  await on.handleSetRequest(true);
  for (let i = 0; i < 50 && !/messages? sent/.test(logger.text()); i += 1) {
    await flush();
  }
  const at = (level) => logger.lines.filter((line) => line.level === level).map((line) => line.message);
  return { lines: logger.lines, text: logger.text(), info: at('info'), warn: at('warn'), debug: at('debug'), providers };
}

test('flip handler: at info level the body never appears and every address is masked, at every level', async () => {
  const { info, warn, debug, text, providers } = await flip();
  assert.equal(providers.get('twilio-main').requests.length, 2, 'both Twilio actions were sent');
  assert.equal(providers.get('telegram-home').requests.length, 1);

  // One line per recipient, masked, plus the summary (SPEC section 8, item 1).
  assert.ok(info.includes('[Water Leak Alert] sms via twilio-main to +1678***0101: sent (msg-1-1)'), text);
  assert.ok(info.includes('[Water Leak Alert] email via twilio-main to a***@example.com: sent (msg-2-1)'), text);
  assert.ok(info.includes('[Water Leak Alert] telegram via telegram-home to 12***89: sent (msg-1-1)'), text);
  assert.ok(info.includes('[Water Leak Alert] 3 of 3 messages sent'), text);
  assert.deepEqual(warn, []);

  const visible = [...info, ...warn].join('\n');
  for (const full of [PHONE, EMAIL, CHAT]) {
    assert.ok(!visible.includes(full), `full address ${full} appears at info level:\n${visible}`);
  }
  assert.ok(!visible.includes(BODY_MARKER), `the body appears at info level:\n${visible}`);
  assert.ok(!visible.includes(SUBJECT_MARKER), `the subject appears at info level:\n${visible}`);

  // Homebridge's debug level shows with -D, so it holds nothing private either.
  for (const value of [BODY_MARKER, SUBJECT_MARKER, PHONE, EMAIL, CHAT]) {
    assert.ok(!debug.join('\n').includes(value), `${value} appears at the debug level:\n${debug.join('\n')}`);
  }
});

test('flip handler: a failure is warned with the masked address and the error has the address masked too', async () => {
  const { info, warn, text } = await flip({ failing: [PHONE] });
  assert.ok(warn.includes('[Water Leak Alert] sms via twilio-main to +1678***0101: failed: rejected +1678***0101'), text);
  assert.ok(info.includes('[Water Leak Alert] 2 of 3 messages sent, 1 failed'), text);
  const visible = [...info, ...warn].join('\n');
  assert.ok(!visible.includes(PHONE), `full phone number appears at info or warn level:\n${visible}`);
  assert.ok(!visible.includes(BODY_MARKER));
});

test('flip handler: with debug on the text and the full addresses stay out of the log; lengths and counts are there', async () => {
  const { info, warn, text } = await flip({ debug: true, failing: [PHONE] });
  for (const value of [BODY_MARKER, SUBJECT_MARKER, PHONE, EMAIL, CHAT]) {
    assert.ok(!text.includes(value), `${value} appears with debug on:\n${text}`);
  }
  const lengths = /^\[debug\] \[Water Leak Alert\] email via twilio-main: sending a subject of \d+ and body of \d+ characters to 1 recipient\(s\)$/;
  assert.ok(info.some((line) => lengths.test(line)), text);
  assert.ok(info.includes('[Water Leak Alert] email via twilio-main to a***@example.com: sent (msg-2-1)'), text);
  assert.ok(warn.includes('[Water Leak Alert] sms via twilio-main to +1678***0101: failed: rejected +1678***0101'), text);
});

test('a provider error that names another recipient of the same message has that one masked too', async () => {
  const logger = fakeLogger(true);
  const other = 'second@example.org';
  const platform = { Service, Characteristic, api, log: logger.log, masterSwitchName: 'Notifications Enabled', isMasterOn: () => true };
  const send = async (req) => req.recipients.map((recipient) => ({ recipient, ok: false, error: `550 no such user: ${EMAIL}, ${other}` }));
  const config = { ...SWITCH, actions: [{ index: 0, providerId: 'mail', channel: 'email', recipients: [EMAIL, other], subject: 's', body: 'b' }] };
  const accessory = new FakeAccessory(SWITCH.name, uuid.generate(SWITCH.id));
  new NotifySwitchAccessory(platform, accessory, config, new Map([['mail', { id: 'mail', type: 'smtp', send }]]));
  await accessory.getService(Service.Switch).getCharacteristic(Characteristic.On).handleSetRequest(true).catch(() => undefined);
  assert.ok(logger.text().includes('failed: 550 no such user: a***@example.com, s***@example.org'), logger.text());
  assert.ok(!logger.text().includes(EMAIL) && !logger.text().includes(other), logger.text());
});

/** One flip with the given results per recipient; `answer` is what HomeKit gets. */
async function answerFor(results, { delayMs = 0, isMasterOn = () => true } = {}) {
  const logger = fakeLogger();
  const platform = { Service, Characteristic, api, log: logger.log, masterSwitchName: 'Notifications Enabled', isMasterOn };
  const recipients = results.map((_, i) => `+1678555010${i}`);
  const send = async () => {
    if (delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
    return results.map((result, i) => ({ recipient: recipients[i], ...result }));
  };
  const accessory = new FakeAccessory(SWITCH.name, uuid.generate(SWITCH.id));
  const config = { ...SWITCH, actions: [{ ...SWITCH.actions[0], recipients }] };
  new NotifySwitchAccessory(platform, accessory, config, new Map([['twilio-main', { id: 'twilio-main', type: 'twilio', send }]]));
  const on = accessory.getService(Service.Switch).getCharacteristic(Characteristic.On);
  const started = Date.now();
  const answer = await on.handleSetRequest(true).then(() => 'ok', (status) => status);
  return { answer, on, logger, tookMs: Date.now() - started };
}

test('HomeKit is told when a flip certainly reached nobody, and only then', async () => {
  const sent = { ok: true, id: 'x' };
  const failed = { ok: false, error: 'rejected' };
  const nobody = await answerFor([failed, failed]);
  assert.equal(nobody.answer, HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  assert.equal(await nobody.on.handleGetRequest(), false, 'the switch reads off again and can be turned on again');
  assert.equal((await answerFor([sent, sent])).answer, 'ok');
  assert.equal((await answerFor([sent, failed])).answer, 'ok', 'someone was reached');
  assert.equal((await answerFor([failed, { ...failed, uncertain: true }])).answer, 'ok', 'the message may have been sent');
  assert.equal((await answerFor([failed], { isMasterOn: () => false })).answer, 'ok', 'nothing was tried');
});

test('a slow send is answered within the wait, finishes in the background, and the switch turns itself off', async () => {
  const slow = await answerFor([{ ok: false, error: 'rejected' }], { delayMs: 4000 });
  assert.equal(slow.answer, 'ok');
  assert.ok(slow.tookMs >= 2400 && slow.tookMs < 3900, `answered after ${slow.tookMs} ms`);
  assert.equal(slow.on.value, true);
  await new Promise((resolve) => setTimeout(resolve, 2000));
  assert.equal(slow.on.value, false);
  assert.match(slow.logger.text(), /failed: rejected/);
});

test('ntfy topics stay masked with debug on: in the send line, the failure line, the error text and the provider debug line', async () => {
  const topics = ['home-alerts-x7q2', 'garage-k93p'];
  const logger = fakeLogger(true);
  const fetch = installFetch((call) => (call.url.endsWith(topics[0])
    ? { status: 200, body: JSON.stringify({ id: 'abc123' }) }
    : { status: 403, body: JSON.stringify({ code: 40301, http: 403, error: 'forbidden' }) }));
  try {
    const platform = { Service, Characteristic, api, log: logger.log, masterSwitchName: 'Notifications Enabled', isMasterOn: () => true };
    const config = { ...SWITCH, actions: [{ index: 0, providerId: NTFY.id, channel: 'ntfy', recipients: topics, body: BODY_MARKER }] };
    const accessory = new FakeAccessory(SWITCH.name, uuid.generate(SWITCH.id));
    new NotifySwitchAccessory(platform, accessory, config, new Map([[NTFY.id, new NtfyProvider(NTFY, logger.log)]]));
    await accessory.getService(Service.Switch).getCharacteristic(Characteristic.On).handleSetRequest(true).catch(() => undefined);
    for (let i = 0; i < 50 && !/messages? sent/.test(logger.text()); i += 1) {
      await flush();
    }
  } finally {
    fetch.restore();
  }
  const text = logger.text();
  for (const topic of topics) {
    assert.ok(!text.includes(topic), `full topic ${topic} appears in the log:\n${text}`);
  }
  assert.ok(text.includes(`ntfy via ${NTFY.id} to ho***q2: sent (abc123)`), text);
  assert.ok(text.includes('message accepted for topic ho***q2'), text);
  assert.ok(text.includes(`ntfy via ${NTFY.id} to ga***3p: failed: ntfy rejected the credentials for topic ga***3p (HTTP 403)`), text);
  assert.ok(!text.includes(BODY_MARKER), 'the text is not logged with debug on either');
});

test('ntfy topics are masked in startup validation messages: a duplicate and a mistyped one', async () => {
  const config = platformConfig({
    providers: [NTFY],
    groups: [{ id: 'family', name: 'Family', ntfy: ['home-alerts-x7q2', 'home-alerts-x7q2', 'garage k93p'] }],
    actions: [{ channel: 'ntfy', providerId: NTFY.id, groups: ['family'], body: 'hi' }],
  });
  const { issues } = await validateConfig(config, fakeLogger().log);
  const text = issues.map((issue) => `${issue.path}: ${issue.message}`).join('\n');
  assert.ok(text.includes('groups[0].ntfy[1]: duplicate entry "ho***q2" ignored'), text);
  assert.ok(text.includes('groups[0].ntfy[2]: "ga***3p" is not an ntfy topic name'), text);
  assert.ok(!text.includes('home-alerts-x7q2') && !text.includes('garage k93p'), text);
});

test('cooldown: a flip that certainly reached nobody does not hold it; a sent, partly sent or uncertain one does', async () => {
  const attempts = async (first) => {
    const logger = fakeLogger();
    const platform = { Service, Characteristic, api, log: logger.log, masterSwitchName: 'Notifications Enabled', isMasterOn: () => true };
    let calls = 0;
    const send = async (req) => {
      calls += 1;
      return req.recipients.map((recipient, i) => ({ recipient, ...first[i] }));
    };
    const config = { ...SWITCH, cooldownSeconds: 60, actions: [{ ...SWITCH.actions[0], recipients: [PHONE, '+16785550102'] }] };
    const accessory = new FakeAccessory(config.name, uuid.generate(config.id));
    new NotifySwitchAccessory(platform, accessory, config, new Map([['twilio-main', { id: 'twilio-main', type: 'twilio', send }]]));
    const on = accessory.getService(Service.Switch).getCharacteristic(Characteristic.On);
    for (let i = 0; i < 2; i += 1) {
      await on.handleSetRequest(true).catch(() => undefined);
      await flush(10);
    }
    return calls;
  };
  const sent = { ok: true, id: 'x' };
  const failed = { ok: false, error: 'rejected' };
  assert.equal(await attempts([failed, failed]), 2, 'the second flip tries again');
  assert.equal(await attempts([sent, sent]), 1);
  assert.equal(await attempts([sent, failed]), 1, 'someone was reached');
  assert.equal(await attempts([failed, { ...failed, uncertain: true }]), 1, 'the message may have been sent');
});
