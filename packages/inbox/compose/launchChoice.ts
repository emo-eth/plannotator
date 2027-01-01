import { launchChoiceLine, launchEffortsFor, OPENCODE_LIST_RUN_MS, type InboxLaunchChoice, type InboxLaunchChoices, type InboxLaunchChoicesUnread } from '@plannotator/core/inbox-launch-choice';

export { initialLaunchChoice } from '@plannotator/core/inbox-launch-choice';

export function pickLaunchModel(choice: InboxLaunchChoice, choices: InboxLaunchChoices, model: string | null): InboxLaunchChoice {
  const next: InboxLaunchChoice = model ? { model } : {};
  if (choice.effort && launchEffortsFor(choices, next.model).includes(choice.effort)) next.effort = choice.effort;
  if (choice.primary_agent) next.primary_agent = choice.primary_agent;
  return next;
}

export const shortLaunchModel = (model: string) => model.slice(model.lastIndexOf('/') + 1);

/** What comes before a model's short name ("openai", "openrouter/openai") when another listed model has that same name; else null. */
export function launchModelProvider(model: string, choices: InboxLaunchChoices): string | null {
  const name = shortLaunchModel(model);
  if (!choices.models.some((other) => other !== model && shortLaunchModel(other) === name)) return null;
  return model.slice(0, model.length - name.length - 1) || null;
}

/** The model menu shows (a Model column): listed models, or OpenCode's list being read or not readable (Default only). */
export const launchChoiceHasModels = (choices: InboxLaunchChoices) => choices.models.length > 0 || !!choices.reading || !!choices.unread;

/**
 * The Inbox's own default effort, when the model it would run on lists it (the picked model's, else the Inbox's or the
 * agent's own): one another model can't take is left off, as the server leaves it off.
 */
export function launchInboxEffort(choices: InboxLaunchChoices, model: string | undefined): string | undefined {
  const effort = choices.inbox_default?.effort;
  return effort && launchEffortsFor(choices, model).includes(effort) ? effort : undefined;
}

/** The effort Default stands for: the Inbox's, while none is picked. */
export const launchDefaultEffort = (choices: InboxLaunchChoices, choice: InboxLaunchChoice) => (choice.effort ? undefined : launchInboxEffort(choices, choice.model));

/**
 * The button's words in three parts, so only the default's name gives way on a narrow line: "Default (" + name +
 * ") · high · build". Null when no named default shows (a model is picked, or the default is unknown). The Inbox's
 * own default wins over the folder's and is named whole, provider included (cliproxyapi/claude-opus-5-5 is not
 * anthropic/claude-opus-5-5), even where the agent lists no models; the folder's is named by its model alone.
 */
export function launchChoiceButtonParts(choice: InboxLaunchChoice, choices: InboxLaunchChoices): { lead: string; name: string; tail: string } | null {
  const inbox = choices.inbox_default?.model;
  if (choice.model) {
    const provider = launchModelProvider(choice.model, choices);
    if (!provider) return null;
    const rest = [choice.effort, choice.primary_agent].filter(Boolean).map((word) => ` · ${word}`).join('');
    return { lead: '', name: shortLaunchModel(choice.model), tail: ` · ${provider}${rest}` };
  }
  const model = inbox ?? (launchChoiceHasModels(choices) ? choices.default_model : undefined);
  if (!model) return null;
  const provider = !inbox ? launchModelProvider(model, choices) : null;
  const rest = [choice.effort ?? launchDefaultEffort(choices, choice), choice.primary_agent].filter(Boolean).join(' · ');
  return { lead: 'Default (', name: inbox ? model : shortLaunchModel(model), tail: `${provider ? ` · ${provider}` : ''})${rest ? ` · ${rest}` : ''}` };
}

export function launchChoiceButton(choice: InboxLaunchChoice, choices: InboxLaunchChoices): string {
  const parts = launchChoiceButtonParts(choice, choices);
  if (parts) return parts.lead + parts.name + parts.tail;
  // The Inbox's effort reads where Default's effort is the Inbox's; the Send still omits it.
  const effort = choice.effort ?? launchDefaultEffort(choices, choice);
  const shown = effort === choice.effort ? choice : { ...choice, effort };
  const models = launchChoiceHasModels(choices);
  const fallback = models ? 'Default model' : `Default ${choices.effort_word.toLowerCase()}`;
  if (!shown.model && models) return shown.effort || shown.primary_agent ? ['Default model', shown.effort, shown.primary_agent].filter(Boolean).join(' · ') : fallback;
  return launchChoiceLine(shown, shortLaunchModel) ?? fallback;
}

/**
 * The model menu's Default row: "Default", or with the default named "Default (big-pickle)" and its provider. The
 * Inbox's own default wins over the folder's and is named whole ("Default (cliproxyapi/claude-opus-5-5)").
 */
export function launchDefaultRow(choices: InboxLaunchChoices): { name: string; provider: string | null } {
  const inbox = choices.inbox_default?.model;
  if (inbox) return { name: `Default (${inbox})`, provider: null };
  const model = choices.default_model;
  if (!model) return { name: 'Default', provider: null };
  const at = model.indexOf('/');
  return { name: `Default (${shortLaunchModel(model)})`, provider: at > 0 ? model.slice(0, at) : null };
}

const UNREAD_WHY: Record<InboxLaunchChoicesUnread, string> = {
  timeout: `it took longer than ${OPENCODE_LIST_RUN_MS / 1000} seconds.`,
  exit: 'OpenCode stopped with an error.',
  unreadable: "its answer wasn't readable.",
  missing: "the Inbox can't find opencode2.",
  not_started: "OpenCode didn't start.",
  empty: '',
};

/** The menu's one line when OpenCode's list could not be read (or is being read); null when it was read. */
export function launchChoiceNotice(choices: InboxLaunchChoices): string | null {
  if (choices.reading) return "Reading OpenCode's models…";
  if (!choices.unread) return null;
  if (choices.unread === 'empty') return 'OpenCode has no models set up.';
  // A code a newer Inbox sends that this window doesn't know reads as an error.
  return `Couldn't read OpenCode's models: ${UNREAD_WHY[choices.unread] || UNREAD_WHY.exit}`;
}

/** What the menu picks: "Model and variant", with OpenCode's agents "Model, variant and agent"; "Model" while there is no list. */
export function launchChoiceMenuName(choices: InboxLaunchChoices): string {
  if (choices.reading || choices.unread) return 'Model';
  const effort = choices.effort_word.toLowerCase();
  return choices.primary_agents?.length ? `Model, ${effort} and agent` : `Model and ${effort}`;
}

/** A full model name the CLI doesn't list (sent through the API) still shows as the last choice. */
export function launchModelRows(choice: InboxLaunchChoice, choices: InboxLaunchChoices): string[] {
  return choice.model && !choices.models.includes(choice.model) ? [...choices.models, choice.model] : choices.models;
}

/** Default sends nothing, so the agent's own CLI decides. */
export const launchChoiceSend = (choice: InboxLaunchChoice) => ({
  ...(choice.model ? { model: choice.model } : {}),
  ...(choice.effort ? { effort: choice.effort } : {}),
  ...(choice.primary_agent ? { primary_agent: choice.primary_agent } : {}),
});
