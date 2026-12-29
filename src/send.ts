import { PLAIN_EMAIL_PATTERN } from './patterns.js';
import { renderTemplate, stripLineBreaks } from './template.js';
import type { TemplateVariables } from './template.js';
import type { Provider, RecipientResult, ResolvedAction } from './types.js';

/**
 * Rendering and sending of one action, shared by the switch accessory (SPEC section 7) and the
 * settings UI's Test send (SPEC section 11.2, item 4). Never throws and never logs; callers decide
 * what to log around it.
 */

export interface RenderedAction {
  body: string;
  subject?: string;
}

/** Applies the template variables to the action's body and, for email, its subject (SPEC section 5.6). */
export function renderAction(action: ResolvedAction, vars: TemplateVariables): RenderedAction {
  return {
    body: renderTemplate(action.body, vars),
    subject: action.subject !== undefined ? stripLineBreaks(renderTemplate(action.subject, vars)) : undefined,
  };
}

/**
 * Sends a rendered action through its provider and guarantees exactly one result per recipient,
 * whatever the provider returned. A missing provider or a rejected promise becomes a failure for
 * every recipient. An email recipient that is not a plain address is never handed to the provider,
 * because it could be read as a different address (SPEC section 6, rule 6); the others are still sent.
 */
export async function sendAction(action: ResolvedAction, provider: Provider | undefined, rendered: RenderedAction): Promise<RecipientResult[]> {
  if (!provider) {
    return action.recipients.map((recipient) => ({ recipient, ok: false, error: `provider "${action.providerId}" is not available` }));
  }
  const refused = new Set(action.channel === 'email' ? action.recipients.filter((recipient) => !PLAIN_EMAIL_PATTERN.test(recipient)) : []);
  const recipients = action.recipients.filter((recipient) => !refused.has(recipient));
  const refusal = (recipient: string): RecipientResult => ({ recipient, ok: false, error: 'not a valid email address, so nothing was sent to it' });
  if (recipients.length === 0) {
    return action.recipients.map(refusal);
  }
  let results: RecipientResult[];
  try {
    results = await provider.send({
      channel: action.channel,
      sender: action.sender,
      recipients,
      subject: rendered.subject,
      body: rendered.body,
      bcc: action.bcc,
      priority: action.priority,
      tags: action.tags,
    });
  } catch (err) {
    // Providers never throw by contract; treat a rejection as a failure for every recipient.
    const error = err instanceof Error ? err.message : String(err);
    return action.recipients.map((recipient) => refused.has(recipient) ? refusal(recipient) : { recipient, ok: false, error });
  }
  const byRecipient = new Map(results.map((r) => [r.recipient, r] as const));
  return action.recipients.map((recipient) => refused.has(recipient)
    ? refusal(recipient)
    : byRecipient.get(recipient) ?? { recipient, ok: false, error: 'no result returned by provider' });
}
