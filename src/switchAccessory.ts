import type { CharacteristicValue, PlatformAccessory, Service } from 'homebridge';

import type { NotifySwitchPlatform } from './platform.js';
import { FLIP_ANSWER_WAIT_MS, PLUGIN_VERSION, SWITCH_RESET_DELAY_MS } from './settings.js';
import { renderAction, sendAction } from './send.js';
import { buildTemplateVariables, DEFAULT_TEMPLATE_FORMATS } from './template.js';
import type { TemplateFormats } from './template.js';
import type { Provider, RecipientResult, ResolvedAction, ResolvedSwitch } from './types.js';
import { HAP_NAME_MAX_LENGTH } from './patterns.js';

const FAILURE_SENSOR_SUBTYPE = 'failure';

interface ActionOutcome {
  action: ResolvedAction;
  results: RecipientResult[];
}

/**
 * One HomeKit switch (SPEC sections 7 and 9). Always reads as off; turning it on fires the
 * configured actions and the switch flips itself back off one second after the flip was answered.
 */
export class NotifySwitchAccessory {
  private readonly service: Service;
  private sensor?: Service;
  private on = false;
  private sensorOpen = false;
  private lastSendAt = 0;
  private resetTimer?: NodeJS.Timeout;
  private sensorTimer?: NodeJS.Timeout;
  private readonly label: string;

  constructor(
    private readonly platform: NotifySwitchPlatform,
    private readonly accessory: PlatformAccessory,
    private readonly config: ResolvedSwitch,
    private readonly providers: ReadonlyMap<string, Provider>,
    /** The platform's time and date format settings for `{{time}}`, `{{date}}` and `{{datetime}}` (SPEC section 5.6). */
    private readonly formats: TemplateFormats = DEFAULT_TEMPLATE_FORMATS,
  ) {
    const { Service, Characteristic } = platform;
    this.label = `[${config.name}]`;

    accessory.getService(Service.AccessoryInformation)
      ?.setCharacteristic(Characteristic.Manufacturer, 'arodbuilds')
      .setCharacteristic(Characteristic.Model, 'Notify Switch')
      .setCharacteristic(Characteristic.SerialNumber, config.id)
      .setCharacteristic(Characteristic.FirmwareRevision, PLUGIN_VERSION);

    this.service = accessory.getService(Service.Switch) ?? accessory.addService(Service.Switch);
    this.service.setCharacteristic(Characteristic.Name, config.name);
    this.service.getCharacteristic(Characteristic.On)
      .onGet(() => this.on)
      .onSet((value: CharacteristicValue) => this.handleSet(value));
    this.service.updateCharacteristic(Characteristic.On, false);

    this.configureFailureSensor();
  }

  /** Adds or removes the optional ContactSensor service to match the configuration (SPEC section 9). */
  private configureFailureSensor(): void {
    const { Service, Characteristic } = this.platform;
    const existing = this.accessory.getServiceById(Service.ContactSensor, FAILURE_SENSOR_SUBTYPE)
      ?? this.accessory.getService(Service.ContactSensor);

    if (!this.config.failureSensor) {
      if (existing) {
        this.accessory.removeService(existing);
      }
      return;
    }

    const sensorName = `${this.config.name} Failure`.slice(0, HAP_NAME_MAX_LENGTH).trim();
    this.sensor = existing ?? this.accessory.addService(Service.ContactSensor, sensorName, FAILURE_SENSOR_SUBTYPE);
    this.sensor.setCharacteristic(Characteristic.Name, sensorName);
    this.sensor.getCharacteristic(Characteristic.ContactSensorState)
      .onGet(() => this.sensorState());
    this.sensor.updateCharacteristic(Characteristic.ContactSensorState, this.sensorState());
  }

  private sensorState(): number {
    const { Characteristic } = this.platform;
    return this.sensorOpen
      ? Characteristic.ContactSensorState.CONTACT_NOT_DETECTED
      : Characteristic.ContactSensorState.CONTACT_DETECTED;
  }

  /**
   * HomeKit SET handler (SPEC section 7, step 1). Waits briefly for the send, so a flip that reached nobody fails
   * in the Home app instead of looking like a success. A send that takes longer goes on in the background.
   */
  private async handleSet(value: CharacteristicValue): Promise<void> {
    if (value !== true) {
      // Turning the switch off from HomeKit is a no-op.
      this.on = false;
      return;
    }
    this.on = true;
    const sending = this.flip().catch((err: unknown) => {
      this.platform.log.error(`${this.label} unexpected error while sending: ${err instanceof Error ? err.message : String(err)}`);
      return true;
    });
    let timer: NodeJS.Timeout | undefined;
    const waited = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), FLIP_ANSWER_WAIT_MS);
    });
    const failed = await Promise.race([sending, waited]);
    clearTimeout(timer);
    this.scheduleReset();
    if (failed) {
      const { HapStatusError, HAPStatus } = this.platform.api.hap;
      this.on = false;
      throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }
  }

  /** Step 8: one second after the answer set On back to false and notify HomeKit. */
  private scheduleReset(): void {
    if (this.resetTimer) {
      clearTimeout(this.resetTimer);
    }
    this.resetTimer = setTimeout(() => {
      this.resetTimer = undefined;
      this.on = false;
      this.service.updateCharacteristic(this.platform.Characteristic.On, false);
    }, SWITCH_RESET_DELAY_MS);
  }

  /** Runs the flip. True when it certainly reached nobody, which is what HomeKit is told as a failure. */
  private async flip(): Promise<boolean> {
    const log = this.platform.log;

    if (!this.platform.isMasterOn()) {
      log.info(`${this.label} flip suppressed: master switch "${this.platform.masterSwitchName}" is off`);
      return false;
    }
    if (!this.config.enabled) {
      log.info(`${this.label} flip suppressed: switch is disabled in the configuration`);
      return false;
    }
    const now = Date.now();
    const cooldownMs = this.config.cooldownSeconds * 1000;
    if (cooldownMs > 0 && this.lastSendAt > 0 && now - this.lastSendAt < cooldownMs) {
      const remaining = Math.ceil((cooldownMs - (now - this.lastSendAt)) / 1000);
      log.info(`${this.label} flip ignored: cooldown active, ${remaining}s remaining`);
      return false;
    }
    this.lastSendAt = now;

    const vars = buildTemplateVariables(this.config.name, this.formats, new Date(now));
    // Step 5: every action fires in parallel. One action's failure must never stop the others, so the
    // outcomes are collected with allSettled; a rejected action (which `sendAction` should make impossible)
    // is reported as a failure for each of its recipients rather than abandoning the rest of the switch.
    const settled = await Promise.allSettled(this.config.actions.map((action) => this.runAction(action, vars)));
    const outcomes: ActionOutcome[] = settled.map((outcome, i) => {
      if (outcome.status === 'fulfilled') {
        return outcome.value;
      }
      const action = this.config.actions[i];
      const error = outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason);
      log.warn(`${this.label} ${action.channel} via ${action.providerId}: failed: ${error || 'unknown error'}`);
      return { action, results: action.recipients.map((recipient) => ({ recipient, ok: false, error })) };
    });

    let total = 0;
    let failed = 0;
    for (const outcome of outcomes) {
      for (const result of outcome.results) {
        total += 1;
        if (!result.ok) {
          failed += 1;
        }
      }
    }
    const sent = total - failed;
    log.info(`${this.label} ${sent} of ${total} message${total === 1 ? '' : 's'} sent${failed > 0 ? `, ${failed} failed` : ''}`);

    // A flip that certainly reached nobody does not hold the cooldown, so the next trigger can try again. The
    // comparison leaves the window of a newer flip alone (SPEC section 5.4, item 4).
    const reachedNobody = total > 0 && outcomes.every((outcome) => outcome.results.every((result) => !result.ok && !result.uncertain));
    if (reachedNobody && this.lastSendAt === now) {
      this.lastSendAt = 0;
    }

    this.evaluateFailure(total, failed);
    return reachedNobody;
  }

  private async runAction(action: ResolvedAction, vars: ReturnType<typeof buildTemplateVariables>): Promise<ActionOutcome> {
    const log = this.platform.log;
    const where = `${action.channel} via ${action.providerId}`;
    const rendered = renderAction(action, vars);

    // The text itself is never logged, at any level (SPEC section 8, item 4).
    const subject = rendered.subject !== undefined ? `subject of ${rendered.subject.length} and ` : '';
    log.debug(`${this.label} ${where}: sending a ${subject}body of ${rendered.body.length} characters to ${action.recipients.length} recipient(s)`);

    // Exactly one result per recipient, whatever the provider returned.
    const complete = await sendAction(action, this.providers.get(action.providerId), rendered);

    for (const result of complete) {
      const to = log.address(result.recipient, action.channel);
      if (result.ok) {
        log.info(`${this.label} ${where} to ${to}: sent${result.id ? ` (${result.id})` : ''}`);
      } else {
        // The error can name this recipient or another one of the same message.
        const error = log.maskIn(result.error ?? '', action.recipients, action.channel);
        log.warn(`${this.label} ${where} to ${to}: failed: ${error || 'unknown error'}`);
      }
    }
    return { action, results: complete };
  }

  /** Step 7: evaluate `failureMode` and update the failure sensor if enabled. */
  private evaluateFailure(total: number, failed: number): void {
    let failure: boolean;
    switch (this.config.failureMode) {
    case 'any':
      failure = failed > 0;
      break;
    case 'all':
      failure = total > 0 && failed === total;
      break;
    case 'off':
      failure = false;
      break;
    }

    if (!this.sensor) {
      return;
    }
    if (failure) {
      this.tripSensor();
    } else if (failed === 0) {
      this.closeSensor('successful send');
    }
  }

  private tripSensor(): void {
    if (this.sensorTimer) {
      clearTimeout(this.sensorTimer);
      this.sensorTimer = undefined;
    }
    this.sensorOpen = true;
    this.sensor?.updateCharacteristic(this.platform.Characteristic.ContactSensorState, this.sensorState());
    this.platform.log.warn(`${this.label} failure sensor tripped`);
    const resetMs = this.config.failureSensorResetSeconds * 1000;
    if (resetMs > 0) {
      this.sensorTimer = setTimeout(() => {
        this.sensorTimer = undefined;
        this.closeSensor(`${this.config.failureSensorResetSeconds}s timeout`);
      }, resetMs);
    }
  }

  private closeSensor(reason: string): void {
    if (this.sensorTimer) {
      clearTimeout(this.sensorTimer);
      this.sensorTimer = undefined;
    }
    if (!this.sensorOpen) {
      return;
    }
    this.sensorOpen = false;
    this.sensor?.updateCharacteristic(this.platform.Characteristic.ContactSensorState, this.sensorState());
    this.platform.log.info(`${this.label} failure sensor reset after ${reason}`);
  }
}
