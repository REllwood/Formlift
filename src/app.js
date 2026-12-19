import {
  SCENARIOS,
  buildReport,
  checkInventory,
  createSession,
  finishSession,
  recordEvidence,
  validateInventory
} from './core.js';
import { FIXTURE_HTML } from './fixture.js';

const legacyNoteStorageKey = 'formlift:notes:v0.1';
const maximumNotes = 100;

const elements = {
  source: document.querySelector('#html-source'),
  file: document.querySelector('#html-file'),
  status: document.querySelector('#job-status'),
  cancel: document.querySelector('#cancel-job'),
  dialogStatus: document.querySelector('#dialog-job-status'),
  dialogCancel: document.querySelector('#dialog-cancel-job'),
  empty: document.querySelector('#empty-state'),
  project: document.querySelector('#project'),
  scenarioControls: document.querySelector('#scenario-controls'),
  scenarioSelect: document.querySelector('#scenario-select'),
  stopScenario: document.querySelector('#stop-scenario'),
  inventorySummary: document.querySelector('#inventory-summary'),
  rehearsalStart: document.querySelector('#rehearsal-start'),
  warnings: document.querySelector('#source-warnings'),
  warningList: document.querySelector('#warning-list'),
  form: document.querySelector('#rehearsal-form'),
  coach: document.querySelector('#scenario-coach'),
  findings: document.querySelector('#findings'),
  timeline: document.querySelector('#timeline'),
  noteForm: document.querySelector('#note-form'),
  noteInput: document.querySelector('#note-input'),
  noteList: document.querySelector('#note-list'),
  clearNotes: document.querySelector('#clear-notes'),
  dialog: document.querySelector('#report-dialog'),
  reportContent: document.querySelector('#report-content'),
  confirmDialog: document.querySelector('#confirm-dialog'),
  confirmTitle: document.querySelector('#confirm-title'),
  confirmMessage: document.querySelector('#confirm-message'),
  confirmAccept: document.querySelector('#confirm-accept')
};

let inventory = null;
let findings = [];
let sessions = [];
let notes = [];
let noteStorageKey = null;
let activeSession = null;
let activeController = null;
let keyboardRun = null;

function setStatus(message, loading = false) {
  elements.status.textContent = message;
  elements.status.classList.toggle('loading', loading);
  elements.cancel.hidden = !loading;
  elements.dialogStatus.textContent = message;
  elements.dialogStatus.classList.toggle('loading', loading);
  elements.dialogStatus.hidden = !elements.dialog.open && !loading;
  elements.dialogCancel.hidden = !loading;
}

async function runJob(label, work) {
  activeController?.abort();
  const controller = new AbortController();
  activeController = controller;
  setStatus(`Loading: ${label}`, true);
  try {
    const value = await work(controller.signal);
    setStatus(`${label} complete.`);
    return value;
  } catch (error) {
    // A job replaced by newer work stays quiet so it cannot overwrite the newer job's status.
    if (activeController === controller) setStatus(error.name === 'AbortError' ? `${label} stopped. Rehearsal entries were cleared.` : `${label} failed: ${error.message}`);
    return null;
  } finally {
    if (activeController === controller) activeController = null;
  }
}

function wait(milliseconds, signal, progress) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException('Stopped', 'AbortError'));
      return;
    }
    const started = performance.now();
    const interval = window.setInterval(() => progress(Math.min(1, (performance.now() - started) / milliseconds)), 100);
    const timer = window.setTimeout(() => {
      window.clearInterval(interval);
      progress(1);
      resolve();
    }, milliseconds);
    signal.addEventListener('abort', () => {
      window.clearTimeout(timer);
      window.clearInterval(interval);
      reject(new DOMException('Stopped', 'AbortError'));
    }, { once: true });
  });
}

function idList(value) {
  return (value || '').trim().split(/\s+/u).filter(Boolean);
}

// Text a screen reader would take from a node. Control values are never read, and hidden descendants are skipped.
function nodeText(node, root = true) {
  if (!node) return '';
  if (node.nodeType === Node.TEXT_NODE) return node.textContent;
  if (node.nodeType !== Node.ELEMENT_NODE) return '';
  if (node.matches('input, select, textarea, script, style, template')) return '';
  if (!root && (node.hasAttribute('hidden') || node.getAttribute('aria-hidden') === 'true')) return '';
  if (node.matches('img, area')) return ` ${node.getAttribute('alt') || ''} `;
  return [...node.childNodes].map((child) => nodeText(child, false)).join('');
}

function controlFreeText(node) {
  return nodeText(node).trim().replace(/\s+/gu, ' ');
}

function referencedText(parsed, references) {
  return references.map((reference) => controlFreeText(parsed.getElementById(reference))).filter(Boolean).join(' ');
}

function attributeText(element, name) {
  return (element.getAttribute(name) || '').trim().replace(/\s+/gu, ' ');
}

// Follows the accessible-name order browsers use: aria-labelledby, aria-label, native labelling, then title and placeholder.
function accessibleNameOf(control, parsed, tag, type) {
  const labelledBy = referencedText(parsed, idList(control.getAttribute('aria-labelledby')));
  if (labelledBy) return { name: labelledBy, source: 'aria-labelledby' };
  const ariaLabel = attributeText(control, 'aria-label');
  if (ariaLabel) return { name: ariaLabel, source: 'aria-label' };
  if (tag === 'input' && ['submit', 'reset', 'button'].includes(type)) {
    const value = attributeText(control, 'value');
    if (value) return { name: value, source: 'value' };
    if (type !== 'button') return { name: type === 'submit' ? 'Submit' : 'Reset', source: 'default button text' };
  } else if (tag === 'input' && type === 'image') {
    const alt = attributeText(control, 'alt');
    if (alt) return { name: alt, source: 'alt' };
  } else {
    const labels = [...(control.labels ?? [])];
    const labelText = labels.map((label) => controlFreeText(label)).filter(Boolean).join(' ');
    if (labelText) return { name: labelText, source: labels.some((label) => label.contains(control)) ? 'wrapping label' : 'label[for]' };
    if (tag === 'button') {
      const content = controlFreeText(control);
      if (content) return { name: content, source: 'button text' };
    }
  }
  const title = attributeText(control, 'title');
  if (title) return { name: title, source: 'title' };
  const placeholder = ['input', 'textarea'].includes(tag) ? attributeText(control, 'placeholder') : '';
  if (placeholder) return { name: placeholder, source: 'placeholder' };
  return { name: '', source: '' };
}

function isAnnounced(node) {
  return Boolean(node.closest('[role="alert"], [role="status"], [role="log"], [aria-live]:not([aria-live="off"])'));
}

const paymentWords = new Set(['card', 'cardholder', 'cardnumber', 'cc', 'creditcard', 'csc', 'cvc', 'cvv', 'iban', 'payment']);

// Splits the name, id and autocomplete into words so that "discard" or "scorecard" don't read as payment fields.
function looksLikePayment(control) {
  const words = ['name', 'id', 'autocomplete']
    .map((attribute) => control.getAttribute(attribute) || '')
    .join(' ')
    .replace(/([a-z])([A-Z])/gu, '$1 $2')
    .toLocaleLowerCase('en-AU')
    .split(/[^a-z0-9]+/u);
  return words.some((word) => paymentWords.has(word));
}

// A value attribute is a label on buttons and a submitted token on checkboxes and radios, not an entry.
function hasDefaultEntry(control, tag, type) {
  if (tag === 'button' || ['submit', 'reset', 'button', 'image', 'hidden'].includes(type)) return false;
  if (['checkbox', 'radio'].includes(type)) return control.hasAttribute('checked');
  if (tag === 'textarea') return control.textContent !== '';
  if (tag === 'select') return Boolean(control.querySelector('option[selected]'));
  return control.hasAttribute('value') && control.getAttribute('value') !== '';
}

function extractInventory(html) {
  if (typeof html !== 'string' || html.length > 250_000) throw new RangeError('Supplied HTML is limited to 250,000 characters.');
  const parsed = new DOMParser().parseFromString(html, 'text/html');
  const forms = [...parsed.querySelectorAll('form')];
  if (forms.length === 0) throw new RangeError('No form element was found in the supplied HTML.');
  const form = forms[0];
  const sourceWarnings = forms.length > 1 ? [`${forms.length} forms were found; this prototype inventories the first form only.`] : [];
  const warnMissingReferences = (sourceRef, attribute, references) => references
    .filter((reference) => !parsed.getElementById(reference))
    .forEach((reference) => sourceWarnings.push(`${sourceRef} refers to ${attribute} id "${reference}", which isn't in the supplied HTML.`));
  // control.form includes controls placed outside the form with a form attribute, and excludes ones owned by another form.
  const owned = [...parsed.querySelectorAll('input, select, textarea, button')].filter((control) => control.form === form);
  const controls = owned.map((control, index) => {
    const tag = control.tagName.toLocaleLowerCase('en-AU');
    // The type property is normalised by the browser, so unknown input types read as text and unknown button types as submit.
    const rawType = tag === 'select' || tag === 'textarea' ? tag : control.type;
    const id = control.getAttribute('id') || '';
    const sourceRef = id ? `#${id}` : `${tag}:nth-control(${index + 1})`;
    const { name: accessibleName, source: nameSource } = accessibleNameOf(control, parsed, tag, rawType);
    const describedIds = idList(control.getAttribute('aria-describedby'));
    warnMissingReferences(sourceRef, 'aria-labelledby', idList(control.getAttribute('aria-labelledby')));
    const errorMessageIds = idList(control.getAttribute('aria-errormessage'));
    warnMissingReferences(sourceRef, 'aria-describedby', describedIds);
    warnMissingReferences(sourceRef, 'aria-errormessage', errorMessageIds);
    const descriptions = [
      ...describedIds.map((reference) => ['describedby', parsed.getElementById(reference)]),
      ...errorMessageIds.map((reference) => ['errormessage', parsed.getElementById(reference)])
    ].filter(([, node]) => node).map(([kind, node]) => ({ kind, text: controlFreeText(node), announced: isAnnounced(node) }));
    const tabIndexAttribute = control.getAttribute('tabindex');
    const group = control.closest('fieldset, [role="radiogroup"]');
    const groupLabel = group
      ? referencedText(parsed, idList(group.getAttribute('aria-labelledby'))) || attributeText(group, 'aria-label') || controlFreeText(group.querySelector(':scope > legend'))
      : '';
    return {
      sourceRef,
      element: tag,
      type: rawType,
      accessibleName,
      nameSource,
      required: control.hasAttribute('required') || control.getAttribute('aria-required') === 'true',
      disabled: control.hasAttribute('disabled'),
      autocomplete: control.getAttribute('autocomplete') || '',
      describedBy: describedIds,
      errorMessage: errorMessageIds,
      descriptions,
      errorTextPresent: descriptions.some(({ text }) => Boolean(text)),
      errorAnnounced: descriptions.some(({ announced }) => announced),
      tabIndex: /^\s*-?\d+\s*$/u.test(tabIndexAttribute ?? '') ? Number.parseInt(tabIndexAttribute, 10) : null,
      groupName: control.getAttribute('name') || '',
      groupLabel,
      sensitive: rawType === 'password' || looksLikePayment(control),
      defaultEntryPresent: hasDefaultEntry(control, tag, rawType),
      options: tag === 'select' ? [...control.querySelectorAll('option')].map((option) => controlFreeText(option)).filter(Boolean) : []
    };
  });
  const idCounts = new Map();
  for (const element of parsed.querySelectorAll('[id]')) idCounts.set(element.id, (idCounts.get(element.id) ?? 0) + 1);
  for (const [id, count] of idCounts) {
    if (count > 1) sourceWarnings.push(`The id "${id}" is used ${count} times, so labels and ARIA references to it can point at the wrong element.`);
  }
  return validateInventory({
    formReference: form.id ? `#${form.id}` : 'form:nth-of-type(1)',
    title: referencedText(parsed, idList(form.getAttribute('aria-labelledby'))) || attributeText(form, 'aria-label'),
    controls,
    hasLiveRegion: Boolean(form.querySelector('[role="status"], [role="alert"], [aria-live]')),
    hasProgressText: [...form.querySelectorAll('button, p, div, span')].some((node) => /submitting|loading|please wait|in progress/iu.test(node.textContent || '')),
    sourceWarnings
  });
}

function plural(count, singular, pluralForm = `${singular}s`) {
  return `${count} ${count === 1 ? singular : pluralForm}`;
}

function renderWarnings() {
  elements.warningList.replaceChildren();
  for (const warning of inventory.sourceWarnings) {
    const item = document.createElement('li');
    item.textContent = warning;
    elements.warningList.append(item);
  }
  elements.warnings.hidden = inventory.sourceWarnings.length === 0;
}

function renderFindings() {
  elements.findings.replaceChildren();
  if (findings.length === 0) {
    const text = document.createElement('p');
    text.textContent = 'The focused structural rule set found no issue. This is not a certification; complete the rehearsals and test with assistive technologies.';
    elements.findings.append(text);
    return;
  }
  for (const item of findings) {
    const article = document.createElement('article');
    article.className = `finding ${item.severity}`;
    const heading = document.createElement('h3');
    heading.textContent = `${item.ruleId} at ${item.sourceRef}`;
    const meta = document.createElement('div');
    meta.className = 'finding-meta';
    meta.textContent = `${item.severity} severity · ${item.confidence} confidence · ${item.origin}`;
    const consequence = document.createElement('p');
    consequence.textContent = item.consequence;
    const evidence = document.createElement('p');
    evidence.textContent = item.evidence;
    article.append(heading, meta, consequence, evidence);
    elements.findings.append(article);
  }
}

function safeControl(control, index) {
  const container = document.createElement('div');
  container.className = 'rehearsal-field';
  if (control.type === 'hidden') {
    const text = document.createElement('p');
    text.textContent = `${control.sourceRef}: hidden control omitted from rehearsal.`;
    container.append(text);
    return container;
  }
  const safeId = `rehearsal-${index + 1}`;
  const label = document.createElement('label');
  label.htmlFor = safeId;
  label.textContent = control.accessibleName || `Unlabelled ${control.type} control`;
  if (!control.accessibleName) label.className = 'unlabelled';
  let field;
  if (control.type === 'select') {
    field = document.createElement('select');
    const option = document.createElement('option');
    option.value = '';
    option.textContent = 'Choose a synthetic option';
    field.append(option);
    const labels = control.options.length ? control.options : ['Synthetic option'];
    labels.forEach((optionLabel, optionIndex) => {
      const safeOption = document.createElement('option');
      safeOption.value = `synthetic-${optionIndex + 1}`;
      safeOption.textContent = optionLabel;
      field.append(safeOption);
    });
  } else if (control.type === 'textarea') {
    field = document.createElement('textarea');
    field.rows = 3;
  } else if (control.element === 'button' || ['submit', 'button', 'reset', 'image'].includes(control.type)) {
    field = document.createElement('button');
    field.type = control.type === 'reset' ? 'button' : control.type === 'image' ? 'submit' : control.type;
    field.textContent = control.accessibleName || `Unlabelled ${control.type} button`;
    if (!control.accessibleName) field.className = 'unlabelled';
  } else {
    field = document.createElement('input');
    field.type = control.type;
    // Range and colour inputs are never empty, so remember their starting value to tell whether someone changed it.
    if (['range', 'color'].includes(field.type)) field.dataset.baseline = field.value;
  }
  if (control.type === 'radio') field.name = `rehearsal-${control.groupName || control.reference}`;
  field.id = safeId;
  field.dataset.controlRef = control.reference;
  field.disabled = control.disabled;
  if ('required' in field) field.required = control.required;
  if ('autocomplete' in field) field.autocomplete = 'off';
  // Keep the source's descriptions and any removal from the Tab order, so keyboard and screen-reader runs meet the
  // same structure. A positive tabindex is not copied because it would jump ahead of Formlift's own controls.
  if (control.tabIndex !== null && control.tabIndex < 0) field.tabIndex = -1;
  const relationships = { describedby: [], errormessage: [] };
  const descriptions = control.descriptions.map((description, position) => {
    const node = document.createElement('p');
    node.id = `${safeId}-description-${position + 1}`;
    node.className = 'rehearsal-description';
    node.textContent = description.text;
    if (description.announced) node.setAttribute('aria-live', 'polite');
    relationships[description.kind].push(node.id);
    return node;
  });
  if (relationships.describedby.length) field.setAttribute('aria-describedby', relationships.describedby.join(' '));
  if (relationships.errormessage.length) field.setAttribute('aria-errormessage', relationships.errormessage.join(' '));
  const reference = document.createElement('span');
  reference.className = 'source-ref';
  const notes = [control.sourceRef];
  if (control.nameSource) notes.push(`name from ${control.nameSource}`);
  if (control.defaultEntryPresent) notes.push('imported default entry omitted');
  if (control.sensitive) notes.push('sensitive role');
  if (control.tabIndex !== null) notes.push(`tabindex ${control.tabIndex}`);
  reference.textContent = `${notes.join('; ')}.`;
  // A button's own text already shows its name, so a separate label would show it twice.
  container.append(...(field instanceof HTMLButtonElement ? [] : [label]), field, ...descriptions, reference);
  return container;
}

function renderForm() {
  elements.form.replaceChildren();
  const radioGroups = new Map();
  inventory.controls.forEach((control, index) => {
    if (control.type !== 'radio') {
      elements.form.append(safeControl(control, index));
      return;
    }
    const key = control.groupName || `ungrouped-${control.reference}`;
    let group = radioGroups.get(key);
    if (!group) {
      group = document.createElement('fieldset');
      group.className = 'rehearsal-radio-group';
      const legend = document.createElement('legend');
      legend.textContent = control.groupLabel || `Unlabelled radio group: ${control.groupName || control.sourceRef}`;
      group.append(legend);
      radioGroups.set(key, group);
      elements.form.append(group);
    }
    group.append(safeControl(control, index));
  });
}

function renderTimeline() {
  elements.timeline.replaceChildren();
  const evidence = sessions.flatMap((session) => session.evidence ?? []);
  if (!evidence.length) {
    const item = document.createElement('li');
    item.textContent = 'No journey evidence recorded.';
    elements.timeline.append(item);
    return;
  }
  for (const entry of evidence) {
    const item = document.createElement('li');
    item.textContent = `${entry.source}: ${entry.controlRef || 'form'} — ${entry.outcome}${entry.hasEntry === null ? '' : ` Entry present: ${entry.hasEntry ? 'yes' : 'no'}.`}${entry.retained === null ? '' : ` Retained: ${entry.retained ? 'yes' : 'no'}.`}`;
    elements.timeline.append(item);
  }
}

function readStoredNotes(key) {
  try {
    const parsed = JSON.parse(localStorage.getItem(key) ?? '[]');
    return Array.isArray(parsed) ? parsed.filter((item) => typeof item === 'string').map((item) => item.slice(0, 1000)).slice(0, maximumNotes) : [];
  } catch {
    return [];
  }
}

function saveNotes() {
  try {
    if (notes.length) localStorage.setItem(noteStorageKey, JSON.stringify(notes));
    else localStorage.removeItem(noteStorageKey);
    return true;
  } catch (error) {
    setStatus(`Observations remain in this page but saving them locally failed: ${error.message}`);
    return false;
  }
}

// Notes belong to one form, keyed by its reference and title, so they never appear in another form's report.
function loadNotes() {
  noteStorageKey = `formlift:notes:v1:${inventory.formReference}|${inventory.title}`;
  notes = readStoredNotes(noteStorageKey);
  // Version 0.1 shared one list across every form; move it to the first form scanned after upgrading.
  const legacy = readStoredNotes(legacyNoteStorageKey);
  if (legacy.length) {
    notes = [...notes, ...legacy].slice(0, maximumNotes);
    if (saveNotes()) {
      try {
        localStorage.removeItem(legacyNoteStorageKey);
      } catch {
        // The legacy list stays until storage is writable again.
      }
    }
  }
  renderNotes();
}

function renderNotes() {
  elements.noteList.replaceChildren();
  notes.forEach((note, index) => {
    const item = document.createElement('li');
    const text = document.createElement('span');
    text.textContent = note;
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'note-delete';
    remove.textContent = 'Delete';
    remove.setAttribute('aria-label', `Delete observation ${index + 1}`);
    remove.addEventListener('click', () => deleteNote(index));
    item.append(text, remove);
    elements.noteList.append(item);
  });
  elements.clearNotes.hidden = notes.length === 0;
}

// The one confirmation dialog every action uses in place of the browser's confirm(). Cancel, Escape and a click on
// the backdrop all resolve to false.
function confirmAction({ title, message, confirmLabel }) {
  const dialog = elements.confirmDialog;
  elements.confirmTitle.textContent = title;
  elements.confirmMessage.textContent = message;
  elements.confirmAccept.textContent = confirmLabel;
  dialog.returnValue = '';
  dialog.showModal();
  return new Promise((resolve) => {
    dialog.addEventListener('close', () => resolve(dialog.returnValue === 'confirm'), { once: true });
  });
}

function deleteNote(index) {
  notes = notes.filter((_, position) => position !== index);
  const saved = saveNotes();
  renderNotes();
  const buttons = elements.noteList.querySelectorAll('.note-delete');
  (buttons[Math.min(index, buttons.length - 1)] ?? elements.noteInput).focus();
  if (saved) setStatus('Observation deleted.');
}

// Checkbox and radio inputs report value "on" even when unchecked, so entry state depends on the control type.
function hasEntry(field) {
  if (field instanceof HTMLInputElement) {
    if (['checkbox', 'radio'].includes(field.type)) return field.checked;
    if (field.type === 'file') return (field.files?.length ?? 0) > 0;
    if (field.dataset.baseline !== undefined) return field.value !== field.dataset.baseline;
    return field.value !== '';
  }
  if (field instanceof HTMLTextAreaElement || field instanceof HTMLSelectElement) return field.value !== '';
  return false;
}

function entryFields() {
  return [...elements.form.querySelectorAll('input[data-control-ref], select[data-control-ref], textarea[data-control-ref]')];
}

function clearEntries() {
  elements.form.reset();
  for (const field of elements.form.elements) {
    field.removeAttribute('aria-invalid');
    if (field instanceof HTMLInputElement) {
      if (['checkbox', 'radio'].includes(field.type)) field.checked = false;
      else field.value = '';
    } else if (field instanceof HTMLTextAreaElement || field instanceof HTMLSelectElement) field.value = '';
  }
}

// Stops any running job, then ends the rehearsal.
function finishActive(incomplete) {
  activeController?.abort();
  activeController = null;
  endSession(incomplete);
}

// Ends the rehearsal without touching jobs, for callers whose own job has already settled.
function endSession(incomplete) {
  if (activeSession) {
    activeSession = finishSession(activeSession, incomplete);
    sessions = [...sessions.filter(({ id }) => id !== activeSession.id), activeSession];
  }
  keyboardRun?.stop();
  keyboardRun = null;
  clearEntries();
  activeSession = null;
  elements.coach.hidden = true;
  elements.stopScenario.hidden = true;
  renderTimeline();
}

function record(candidate) {
  activeSession = recordEvidence(activeSession, { ...candidate, recordedAt: new Date().toISOString() });
  sessions = [...sessions.filter(({ id }) => id !== activeSession.id), activeSession];
  renderTimeline();
}

function coachBase(scenarioId, text) {
  const scenario = SCENARIOS.find(({ id }) => id === scenarioId);
  elements.coach.replaceChildren();
  elements.coach.hidden = false;
  const heading = document.createElement('h3');
  heading.textContent = scenario.name;
  const paragraph = document.createElement('p');
  paragraph.textContent = text;
  const steps = document.createElement('ol');
  steps.className = 'coach-steps';
  for (const step of scenario.steps) {
    const item = document.createElement('li');
    item.textContent = step;
    steps.append(item);
  }
  const actions = document.createElement('div');
  actions.className = 'coach-actions';
  elements.coach.append(heading, paragraph, steps, actions);
  return actions;
}

// A radio group is a single Tab stop, as it is for keyboard users; arrow keys move within it.
function tabStopKey(field) {
  return field.type === 'radio' ? `radio:${field.name}` : field.dataset.controlRef;
}

// The Tab stops a keyboard user should meet, in reading order.
function expectedTabStops() {
  const stops = new Map();
  for (const field of elements.form.querySelectorAll('[data-control-ref]')) {
    if (field.disabled || field.type === 'hidden') continue;
    const key = tabStopKey(field);
    if (!stops.has(key)) stops.set(key, field.dataset.controlRef);
  }
  return stops;
}

// Records focus that arrives from a real Tab or Shift+Tab press, not from pointer clicks or arrow keys.
function startKeyboardRun() {
  const run = { reached: [], tabPending: false };
  const onKeydown = (event) => { run.tabPending = event.key === 'Tab'; };
  const onPointer = () => { run.tabPending = false; };
  const onFocus = (event) => {
    if (!run.tabPending) return;
    run.tabPending = false;
    const field = event.target;
    if (!(field instanceof HTMLElement) || !elements.form.contains(field) || !field.dataset.controlRef) return;
    run.reached.push(tabStopKey(field));
    record({ kind: 'focus', controlRef: field.dataset.controlRef, outcome: `Tab stop ${run.reached.length}: focus reached this control${field.type === 'radio' ? ' (radio group)' : ''}.` });
  };
  document.addEventListener('keydown', onKeydown, true);
  document.addEventListener('pointerdown', onPointer, true);
  document.addEventListener('focusin', onFocus);
  run.stop = () => {
    document.removeEventListener('keydown', onKeydown, true);
    document.removeEventListener('pointerdown', onPointer, true);
    document.removeEventListener('focusin', onFocus);
  };
  return run;
}

function keyboardCoach() {
  const actions = coachBase('keyboard', 'Focus is placed just before the rehearsal form. Press Tab to move through it and Shift+Tab to go back. Formlift records each control that receives focus from the keyboard. Tab past the last control, then choose Finish keyboard run.');
  keyboardRun = startKeyboardRun();
  const restart = document.createElement('button');
  restart.type = 'button';
  restart.textContent = 'Return to the start of the form';
  restart.addEventListener('click', () => elements.rehearsalStart.focus());
  const finish = document.createElement('button');
  finish.type = 'button';
  finish.className = 'primary';
  finish.textContent = 'Finish keyboard run';
  finish.addEventListener('click', () => {
    const stops = expectedTabStops();
    const reached = new Set(keyboardRun.reached);
    const missed = [...stops].filter(([key]) => !reached.has(key));
    missed.forEach(([, controlRef]) => record({ kind: 'focus', controlRef, outcome: 'Never received focus from Tab during this run.' }));
    const firstVisits = [...new Set(keyboardRun.reached)].filter((key) => stops.has(key));
    const readingOrder = [...stops.keys()].filter((key) => reached.has(key));
    const inOrder = firstVisits.every((key, position) => key === readingOrder[position]);
    const incomplete = keyboardRun.reached.length === 0;
    const jumps = inventory.controls.filter(({ tabIndex, disabled }) => tabIndex > 0 && !disabled);
    if (jumps.length) {
      record({
        kind: 'observation',
        outcome: `The supplied HTML gives ${jumps.map(({ sourceRef }) => sourceRef).join(', ')} a positive tabindex, so in the source page Tab visits ${jumps.length === 1 ? 'it' : 'them'} before everything else. The copy keeps reading order, so compare this run with the source page.`
      });
    }
    record({
      kind: 'observation',
      outcome: incomplete
        ? 'No reconstructed control received focus from Tab. Evidence is incomplete.'
        : `Tab reached ${stops.size - missed.length} of ${stops.size} expected stops${inOrder ? ' in reading order' : ', in an order that differs from reading order'}.`
    });
    endSession(incomplete);
    setStatus(`Keyboard-path rehearsal ${incomplete ? 'stopped with incomplete evidence' : 'complete'}. All rehearsal entries were cleared.`);
  });
  actions.append(restart, finish);
  elements.rehearsalStart.focus();
}

function errorRelationship(reference) {
  const control = inventory.controls.find((item) => item.reference === reference);
  if (!control || control.descriptions.length === 0) return 'The supplied HTML gives it no programmatic error description.';
  return control.descriptions.some(({ announced }) => announced)
    ? 'Its description in the supplied HTML is in a live region, so a change to it would be announced.'
    : 'It has a description in the supplied HTML, but not in a live region, so a change to it would not be announced.';
}

function validationCoach() {
  const actions = coachBase('validation', 'Leave required controls blank, then trigger local constraint validation. Evidence records only whether an entry exists, never its text.');
  const trigger = document.createElement('button');
  trigger.type = 'button';
  trigger.textContent = 'Trigger local validation';
  trigger.addEventListener('click', () => {
    const fields = entryFields().filter((field) => !field.checkValidity());
    fields.forEach((field) => {
      field.setAttribute('aria-invalid', 'true');
      record({
        kind: 'validation',
        controlRef: field.dataset.controlRef,
        outcome: `Local constraint validation identified this control as invalid. ${errorRelationship(field.dataset.controlRef)}`,
        hasEntry: hasEntry(field)
      });
    });
    if (fields[0]) {
      fields[0].focus();
      record({ kind: 'focus', controlRef: fields[0].dataset.controlRef, outcome: 'Rehearsal moved focus to the first invalid control; compare this with the supplied form behaviour.' });
    } else record({ kind: 'validation', outcome: 'No local validation errors were triggered. Evidence is incomplete for this scenario.' });
  });
  const retry = document.createElement('button');
  retry.type = 'button';
  retry.textContent = 'Record retry and finish';
  retry.addEventListener('click', () => {
    const invalid = entryFields().filter((field) => !field.checkValidity());
    record({
      kind: 'validation',
      outcome: invalid.length === 0
        ? 'A local retry passed constraint validation.'
        : `A local retry still had ${invalid.length} invalid reconstructed controls; evidence is incomplete.`
    });
    finishActive(invalid.length > 0);
    setStatus(`Validation-recovery rehearsal ${invalid.length === 0 ? 'complete' : 'stopped with incomplete evidence'}. All rehearsal entries were cleared.`);
  });
  actions.append(trigger, retry);
}

async function slowSubmitCoach() {
  const actions = coachBase('slow-submit', 'This injects a local three-second delay into the reconstructed form only. It does not contact or alter a source page.');
  const optionLabel = document.createElement('label');
  const option = document.createElement('input');
  option.type = 'checkbox';
  optionLabel.append(option, document.createTextNode(' Simulate a failed response that clears rehearsal entries'));
  const progress = document.createElement('div');
  progress.className = 'progress-track';
  const bar = document.createElement('span');
  progress.append(bar);
  const run = document.createElement('button');
  run.type = 'button';
  run.textContent = 'Begin disclosed three-second delay';
  run.addEventListener('click', async () => {
    run.disabled = true;
    const sessionId = activeSession.id;
    const submit = elements.form.querySelector('[type="submit"]');
    const hadEntries = new Map(entryFields().map((field) => [field.dataset.controlRef, hasEntry(field)]));
    const completed = await runJob('simulating slow submit on the local reconstruction', async (signal) => {
      record({ kind: 'submit', controlRef: submit?.dataset.controlRef, outcome: `Injected delay began. Supplied structure ${inventory.hasLiveRegion || inventory.hasProgressText ? 'contains' : 'does not contain'} static progress evidence.` });
      await wait(3000, signal, (value) => { bar.style.width = `${Math.round(value * 100)}%`; });
      if (option.checked) clearEntries();
      for (const [controlRef, wasPresent] of hadEntries) {
        if (!wasPresent) continue;
        const field = entryFields().find((candidate) => candidate.dataset.controlRef === controlRef);
        const retained = Boolean(field && hasEntry(field));
        record({ kind: 'retention', controlRef, outcome: retained ? 'Rehearsal entry remained after the delay.' : 'Test-only failed response cleared this rehearsal entry.', hasEntry: true, retained });
      }
      return true;
    });
    // Another action may have ended this rehearsal while the delay ran; leave its work alone.
    if (activeSession?.id !== sessionId) return;
    if (completed) {
      record({ kind: 'submit', controlRef: submit?.dataset.controlRef, outcome: 'Injected delay ended and local instrumentation was removed.' });
      endSession(false);
      setStatus('Slow-submit rehearsal complete. All rehearsal entries were cleared after evidence capture.');
    } else endSession(true);
  });
  actions.append(optionLabel, progress, run);
}

async function startScenario() {
  finishActive(true);
  const scenario = SCENARIOS.find(({ id }) => id === elements.scenarioSelect.value);
  const session = await runJob(`preparing ${scenario.name} rehearsal`, async (signal) => {
    await wait(80, signal, () => {});
    return createSession(scenario.id, inventory, new Date().toISOString());
  });
  if (!session) return;
  activeSession = session;
  sessions.push(session);
  clearEntries();
  elements.stopScenario.hidden = false;
  renderTimeline();
  if (scenario.id === 'keyboard') keyboardCoach();
  else if (scenario.id === 'validation') validationCoach();
  else slowSubmitCoach();
}

function renderProject() {
  findings = checkInventory(inventory);
  sessions = [];
  activeSession = null;
  elements.empty.hidden = true;
  elements.project.hidden = false;
  elements.scenarioControls.hidden = false;
  elements.inventorySummary.textContent = `${plural(inventory.controls.length, 'control')} · ${plural(findings.length, 'focused automated finding')} · ${plural(inventory.sourceWarnings.length, 'source warning')}`;
  renderForm();
  renderWarnings();
  renderFindings();
  renderTimeline();
  loadNotes();
}

async function scan() {
  finishActive(true);
  const result = await runJob('parsing and inventorying supplied form structure', async (signal) => {
    await wait(45, signal, () => {});
    return extractInventory(elements.source.value);
  });
  if (!result) return;
  inventory = result;
  renderProject();
  setStatus(`Inventory complete: ${plural(inventory.controls.length, 'supported control')}. Imported actions, scripts, resources, styles and default entries were discarded.`);
}

function download(content, extension, type) {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const link = document.createElement('a');
  link.href = url;
  link.download = `formlift-report.${extension}`;
  link.click();
  // Revoking straight after click() can cancel the download in some browsers.
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function report() {
  const markdown = await runJob('building privacy-reviewed evidence report', async (signal) => {
    await wait(50, signal, () => {});
    return buildReport({ inventory, sessions, notes }, 'markdown');
  });
  if (!markdown) return;
  elements.reportContent.replaceChildren();
  const heading = document.createElement('h2');
  heading.textContent = 'Evidence report';
  const review = document.createElement('p');
  review.textContent = 'Sensitive-data review: imported default entries and rehearsal entries are excluded. Reports contain structure, booleans for entry presence and retention, automated findings, instrumented observations and your authored notes.';
  const actions = document.createElement('div');
  actions.className = 'report-actions';
  const markdownButton = document.createElement('button');
  markdownButton.type = 'button';
  markdownButton.textContent = 'Download Markdown';
  markdownButton.addEventListener('click', async () => {
    const output = await runJob('preparing Markdown report', async (signal) => {
      if (signal.aborted) throw new DOMException('Stopped', 'AbortError');
      return buildReport({ inventory, sessions, notes }, 'markdown');
    });
    if (output) download(output, 'md', 'text/markdown;charset=utf-8');
  });
  const jsonButton = document.createElement('button');
  jsonButton.type = 'button';
  jsonButton.textContent = 'Download JSON';
  jsonButton.addEventListener('click', async () => {
    const output = await runJob('preparing JSON report', async (signal) => {
      if (signal.aborted) throw new DOMException('Stopped', 'AbortError');
      return buildReport({ inventory, sessions, notes }, 'json');
    });
    if (output) download(output, 'json', 'application/json;charset=utf-8');
  });
  actions.append(markdownButton, jsonButton);
  const preview = document.createElement('pre');
  preview.className = 'report-preview';
  preview.textContent = markdown;
  elements.reportContent.append(heading, review, actions, preview);
  elements.dialog.showModal();
}

elements.form.addEventListener('submit', (event) => event.preventDefault());
for (const scenario of SCENARIOS) {
  const option = document.createElement('option');
  option.value = scenario.id;
  option.textContent = scenario.name;
  elements.scenarioSelect.append(option);
}
document.querySelector('#fixture-button').addEventListener('click', () => {
  elements.source.value = FIXTURE_HTML;
  setStatus('Synthetic defect fixture loaded. Choose Scan supplied form.');
  elements.source.focus();
});
document.querySelector('#scan-button').addEventListener('click', scan);
elements.file.addEventListener('change', async () => {
  const file = elements.file.files?.[0];
  if (!file) return;
  // Clear the choice so that choosing the same file again still fires change and loads it again.
  elements.file.value = '';
  const content = await runJob('reading local HTML fixture', async (signal) => {
    if (file.size > 250_000) throw new RangeError('HTML fixtures are limited to 250,000 bytes.');
    if (signal.aborted) throw new DOMException('Stopped', 'AbortError');
    return file.text();
  });
  if (content !== null) {
    elements.source.value = content;
    setStatus('Local fixture loaded as untrusted text. Review it, then scan the supplied form.');
  }
});
document.querySelector('#start-scenario').addEventListener('click', startScenario);
elements.stopScenario.addEventListener('click', () => {
  finishActive(true);
  setStatus('Rehearsal stopped. Timers and instrumentation were removed, and all rehearsal entries were cleared.');
});
elements.cancel.addEventListener('click', () => activeController?.abort());
elements.dialogCancel.addEventListener('click', () => activeController?.abort());
elements.noteForm.addEventListener('submit', (event) => {
  event.preventDefault();
  const note = elements.noteInput.value.trim().slice(0, 1000);
  if (!note) return;
  if (notes.length >= maximumNotes) {
    setStatus(`This form already has ${maximumNotes} observations. Delete one before adding another.`);
    return;
  }
  notes = [...notes, note];
  elements.noteInput.value = '';
  if (saveNotes()) setStatus('Human observation stored locally for this form. Do not include customer data or entered field text.');
  renderNotes();
});
elements.clearNotes.addEventListener('click', async () => {
  const confirmed = await confirmAction({
    title: 'Delete every observation for this form?',
    message: 'This cannot be undone.',
    confirmLabel: 'Delete all observations'
  });
  if (!confirmed) {
    elements.clearNotes.focus();
    return;
  }
  notes = [];
  const saved = saveNotes();
  renderNotes();
  elements.noteInput.focus();
  if (saved) setStatus('All observations for this form were deleted.');
});
// The form fills the dialog, so a click that targets the dialog itself landed on the backdrop.
elements.confirmDialog.addEventListener('click', (event) => {
  if (event.target === elements.confirmDialog) elements.confirmDialog.close('cancel');
});
// Tab and Shift+Tab wrap between the dialog's buttons so focus stays inside it.
elements.confirmDialog.addEventListener('keydown', (event) => {
  if (event.key !== 'Tab') return;
  const buttons = [...elements.confirmDialog.querySelectorAll('button')];
  const [edge, next] = event.shiftKey ? [buttons[0], buttons.at(-1)] : [buttons.at(-1), buttons[0]];
  if (document.activeElement !== edge) return;
  event.preventDefault();
  next.focus();
});
document.querySelector('#report-button').addEventListener('click', report);
document.querySelector('#data-boundary-button').addEventListener('click', () => {
  elements.reportContent.replaceChildren();
  const heading = document.createElement('h2');
  heading.textContent = 'Data boundary';
  const text = document.createElement('p');
  text.textContent = 'This prototype parses only HTML you explicitly supply. It discards scripts, actions, remote resources, styles and default entries when reconstructing controls. Rehearsal entries stay only in live controls, are recorded as presence or retention booleans, and are cleared when a scenario stops. Only authored observation notes persist locally, stored per form, and you can delete them at any time.';
  elements.reportContent.append(heading, text);
  elements.dialog.showModal();
});

