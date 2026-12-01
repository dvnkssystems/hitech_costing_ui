/**
 * Affordances the SDK's controls leave out, added to rendered forms.
 *
 *  - **Typed Link text that was never picked** is matched to its record or
 *    flagged — see `settleTypedLinks` below.
 *
 *  - **A clear (×) button on Link fields.** `ControlLink` renders only an
 *    open-document arrow, so the sole way to empty a Link is to select its text
 *    and delete it. The desk offers a clear button; this is the equivalent.
 *
 *  - **A required marker.** The SDK sets `df.reqd` and enforces it on save, but
 *    only a couple of controls (Attach, Table) actually render a marker — Link,
 *    Date, Data and the rest show nothing, so a required field is invisible
 *    until submitting fails. The app's stylesheet already carries the rule for
 *    `.control.reqd`; this puts the class where that rule can find it.
 *
 * Why DOM augmentation rather than custom controls: the SDK resolves controls
 * through an internal `Fs[fieldtype]` map that it never exports — only the
 * `controlFor` *reader* is public — so replacement controls cannot be
 * registered. Patching the dist bundle would be undone by the next install.
 * Adding to the markup the SDK already renders is the smallest intervention
 * that survives a dependency bump.
 *
 * Both run from one MutationObserver: the SDK re-renders a control on every
 * value change, which throws away anything injected into it, so this has to
 * observe rather than run once.
 */

const CLEAR_CLASS = 'link-clear-btn'
const REQD_CLASS = 'reqd'
const EMPTY_CLASS = 'reqd-empty'
const LINK_SELECTOR = 'label.control-link, label.control-dynamic-link'
const CONTROL_SELECTOR = 'label.control[data-fieldname]'

const CLEAR_ICON = `<svg viewBox="0 0 16 16" width="13" height="13" fill="none" aria-hidden="true"><path fill="currentColor" fill-rule="evenodd" clip-rule="evenodd" d="M4.28 3.57a.5.5 0 0 0-.71.71L7.3 8l-3.73 3.72a.5.5 0 1 0 .71.71L8 8.71l3.72 3.72a.5.5 0 0 0 .71-.71L8.71 8l3.72-3.72a.5.5 0 1 0-.71-.71L8 7.29 4.28 3.57Z"/></svg>`

/** The live docfield for a rendered control, or null. */
function docfieldFor(label, frm) {
  const fieldname = label.dataset?.fieldname
  if (!fieldname) return null
  // `fields_dict` rather than the static meta, so `toggle_reqd` and
  // `set_df_property` are reflected as they happen.
  return frm?.fields_dict?.[fieldname]?.df ?? null
}

/* ── Required marker ────────────────────────────────────────────────────── */

function syncRequired(label, frm) {
  const df = docfieldFor(label, frm)
  const required = Boolean(df?.reqd) && !df?.hidden
  label.classList.toggle(REQD_CLASS, required)

  // A required field that is still empty is the one worth colouring: it is what
  // is actually blocking the save (or, on the report filter bar, the run). The
  // doc is the authority here rather than the input's value — a Link mid-typing
  // has text in the box but no value set.
  const value = required ? frm?.doc?.[label.dataset.fieldname] : null
  const empty = value === null || value === undefined || value === ''
  label.classList.toggle(EMPTY_CLASS, required && empty)

  // The marker is decorative; this is what a screen reader acts on.
  if (required) label.setAttribute('aria-required', 'true')
  else label.removeAttribute('aria-required')
}

/* ── Grid cell names ────────────────────────────────────────────────────── */

/**
 * Child-table cells render bare inputs with no label, so a screen reader (or
 * any automated check) heard "edit text" for every cell of e.g. the Volumes
 * table (2026-10-13). Each unnamed input / select / textarea in a table body
 * gets its column header as `aria-label`. Only fills a missing name, never
 * overrides one.
 */
function nameGridCells(root) {
  for (const table of root.querySelectorAll('table')) {
    const headers = [...table.querySelectorAll('thead th')].map((th) => (th.textContent || '').replace(/\s*\*\s*$/, '').trim())
    if (!headers.some(Boolean)) continue
    for (const row of table.querySelectorAll('tbody tr')) {
      ;[...row.children].forEach((cell, i) => {
        const name = headers[i]
        if (!name) return
        for (const input of cell.querySelectorAll('input:not([type="checkbox"]), select, textarea')) {
          if (!input.getAttribute('aria-label') && !input.id) input.setAttribute('aria-label', name)
        }
      })
    }
  }
}

/* ── Link clear button ──────────────────────────────────────────────────── */

/**
 * Whether a Link label should currently carry a clear button.
 *
 * Mirrors the SDK's own rule for the open-document arrow: shown when the field
 * holds a value. Read-only and disabled fields are excluded — offering a clear
 * on a field the user cannot edit would only produce a silent no-op.
 */
function shouldShowClear(label) {
  const input = label.querySelector('input')
  if (!input || input.disabled || input.readOnly) return false
  return Boolean(input.value)
}

/**
 * Empty the field.
 *
 * Routed through `frm.set_value` rather than by clearing the input directly, so
 * that dependent logic runs: `set_value` fires the fieldname trigger, which is
 * what `fetch_from` targets and depends_on conditions re-evaluate against. Just
 * blanking the DOM would leave `frm.doc` untouched entirely.
 *
 * Falls back to a synthetic `input` event when no `frm` was supplied — the SDK's
 * own handler treats an empty input as `setValue(null)`, so the value still
 * clears, just without the trigger.
 */
function clearField(label, frm) {
  const fieldname = label.dataset.fieldname
  const input = label.querySelector('input')
  if (!fieldname) return

  if (frm?.set_value) {
    frm.set_value(fieldname, null)
  } else if (input) {
    input.value = ''
    input.dispatchEvent(new Event('input', { bubbles: true }))
  }
  // The SDK mirrors `value` into its own ref on change; keep the visible text in
  // step for the case where set_value did not re-render this input.
  if (input) input.value = ''
  input?.focus()
}

/** Add or remove the clear button on one Link label to match its state. */
function syncClear(label, frm) {
  const wrap = label.querySelector('.link-wrap')
  if (!wrap) return

  const existing = wrap.querySelector(`.${CLEAR_CLASS}`)
  if (!shouldShowClear(label)) {
    existing?.remove()
    return
  }
  if (existing) return

  const button = document.createElement('button')
  button.type = 'button'
  button.className = CLEAR_CLASS
  button.tabIndex = -1
  button.title = 'Clear'
  button.setAttribute('aria-label', 'Clear')
  button.innerHTML = CLEAR_ICON
  // mousedown, not click: the input's blur handler closes the awesomplete
  // dropdown and can re-render the control, which would destroy this button
  // before a click ever landed. preventDefault also keeps focus in the field.
  button.addEventListener('mousedown', (event) => {
    event.preventDefault()
    event.stopPropagation()
    clearField(label, frm)
    // Re-sync on the next frame so the button removes itself once empty.
    requestAnimationFrame(() => syncClear(label, frm))
  })

  // Before the open arrow so the two never swap places as the value changes.
  const openBtn = wrap.querySelector('.link-open-btn')
  wrap.insertBefore(button, openBtn ?? null)
}

/* ── Typed-but-not-picked Link text ─────────────────────────────────────── */

/**
 * The SDK's `ControlLink` only sets a value when a suggestion is picked.
 * Typing a name and moving on leaves the text in the box but the field's
 * value unchanged — so it saves blank (Paint Brand Item) or as whatever it
 * held before, with nothing on screen to say so (Simran, 30 Nov 2026).
 *
 * When the box loses focus, typed text that exactly matches one record (its
 * name, or the label / description the picker shows, ignoring case) is
 * picked for the user. Anything else marks the field, and `settleTypedLinks`
 * — which every wizard save runs first — refuses the save, naming it.
 */
const UNRESOLVED_CLASS = 'link-unresolved'
const RESOLVE_DELAY_MS = 200

/** Property a field container (WizardStep's root) carries its frm under, for
 *  pages that render fields from more than one frm. */
export const FRM_KEY = '__hitechFrm'

/** The frm that drew `label`: its tagged container's, else `fallback`. */
function frmFor(label, fallback) {
  for (let el = label.parentElement; el; el = el.parentElement) {
    if (el[FRM_KEY]) return el[FRM_KEY]
  }
  return fallback
}

/** The field's `set_query` filters, the same way the SDK's own search reads them. */
function linkQuery(frm, fieldname) {
  const getQuery = frm?.fields_dict?.[fieldname]?.get_query
  if (!getQuery) return {}
  const query = typeof getQuery === 'function' ? getQuery(frm.doc, String(frm.doc.doctype), String(frm.doc.name)) : getQuery
  return query && typeof query === 'object' ? { ...query } : {}
}

/** The one record `typed` names exactly, or null when none or several do. */
const SEARCH_TIMEOUT_MS = 3000

async function exactMatch(frm, fieldname, doctype, typed) {
  // A slow or failed search counts as "no match": the user is told to pick a
  // suggestion instead of watching Save hang.
  let timer
  const rows = await Promise.race([
    frm.frappe.xcall('frappe.desk.search.search_link', {
      ...linkQuery(frm, fieldname),
      doctype,
      txt: typed,
      reference_doctype: frm.doc.doctype,
      page_length: 20
    }),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('search_link timed out')), SEARCH_TIMEOUT_MS)
    })
  ]).finally(() => clearTimeout(timer))
  const want = typed.toLowerCase()
  const names = (Array.isArray(rows) ? rows : [])
    .filter((row) => {
      const value = String(row.value ?? row.name ?? '')
      const shown = [value, row.label, ...String(row.description ?? '').split(',')]
      return shown.some((text) => String(text ?? '').trim().toLowerCase() === want)
    })
    .map((row) => String(row.value ?? row.name))
  const unique = [...new Set(names)]
  return unique.length === 1 ? unique[0] : null
}

function markUnresolved(label, unresolved) {
  label.classList.toggle(UNRESOLVED_CLASS, unresolved)
  const input = label.querySelector('input')
  if (unresolved) input?.setAttribute('aria-invalid', 'true')
  else input?.removeAttribute('aria-invalid')
}

/**
 * Settle one Link control: nothing to do when its text matches its value;
 * pick the exact match when there is one; otherwise mark it. Returns the
 * problem ({ label, typed }) or null.
 */
async function settleLink(label, frm) {
  const fieldname = label.dataset?.fieldname
  const df = frm?.fields_dict?.[fieldname]?.df
  const input = label.querySelector('input')
  // Only Link fields of this frm: a label from another form on the page is
  // not this frm's to judge.
  if (!df || df.fieldtype !== 'Link' || !df.options || !input || input.disabled || input.readOnly) return null

  const typed = input.value.trim()
  const current = String(frm.doc?.[fieldname] ?? '')
  if (!typed || typed === current) {
    markUnresolved(label, false)
    return null
  }

  // Already checked and refused for this exact text (on blur): refuse again
  // without another round trip, so Save stops at once.
  if (label.classList.contains(UNRESOLVED_CLASS) && label.__refusedText === typed) {
    return { label: fieldLabel(label, df, fieldname), typed }
  }

  let match = null
  try {
    match = await exactMatch(frm, fieldname, df.options, typed)
  } catch {
    match = null
  }
  // The user may have picked a suggestion or kept typing while this ran.
  if (input.value.trim() !== typed) return null
  if (match) {
    if (match !== current) await frm.set_value(fieldname, match)
    input.value = match
    markUnresolved(label, false)
    return null
  }
  markUnresolved(label, true)
  label.__refusedText = typed
  return { label: fieldLabel(label, df, fieldname), typed }
}

function fieldLabel(label, df, fieldname) {
  return label.querySelector('span')?.textContent?.replace(/\s*\*\s*$/, '').trim() || df.label || fieldname
}

/**
 * Settle every Link in `root` that belongs to `frm`. Resolves to the fields
 * still holding text that matches no record — the caller refuses to save
 * while any are left. Hidden (v-show) steps are included: the text a user
 * typed two steps back is still in its box.
 */
export async function settleTypedLinks(root, frm) {
  if (!root) return []
  const labels = [...root.querySelectorAll('label.control-link')]
  const results = await Promise.all(labels.map((label) => settleLink(label, frmFor(label, frm))))
  return results.filter(Boolean)
}

/** The message for `settleTypedLinks`'s problems, or '' when there are none. */
export function typedLinksMessage(problems) {
  if (!problems?.length) return ''
  const fields = problems.map((p) => `${p.label} ("${p.typed}")`).join(', ')
  return `Pick from the suggestions list: ${fields} — typed text that doesn't match a record isn't saved.`
}

/* ── Install ────────────────────────────────────────────────────────────── */

/**
 * Keep both enhancements in sync inside `root` while the form is mounted.
 *
 * `input` is watched separately from the observer because typing changes a
 * Link's emptiness without altering the DOM structure the observer sees.
 *
 * Returns a teardown function; call it on unmount.
 */
export function installFormEnhancements(root, getFrm) {
  if (!root || typeof MutationObserver === 'undefined') return () => {}

  const frm = () => (typeof getFrm === 'function' ? getFrm() : getFrm)

  const syncAll = () => {
    const current = frm()
    for (const label of root.querySelectorAll(CONTROL_SELECTOR)) syncRequired(label, current)
    for (const label of root.querySelectorAll(LINK_SELECTOR)) syncClear(label, current)
    nameGridCells(root)
  }

  const observer = new MutationObserver((records) => {
    // Ignore this module's own writes, or every insert would loop. Class
    // changes are filtered the same way, since syncRequired sets one.
    const relevant = records.some((record) => {
      if (record.type === 'attributes') return record.attributeName !== 'class'
      return [...record.addedNodes, ...record.removedNodes].some(
        (node) => !(node.nodeType === 1 && node.classList?.contains(CLEAR_CLASS))
      )
    })
    if (relevant) syncAll()
  })
  observer.observe(root, { childList: true, subtree: true })

  // Editing changes both a Link's emptiness and a required field's filled-ness
  // without necessarily altering the DOM structure the observer watches, so
  // both are re-synced here. `change` as well as `input`: Date and Select
  // controls commit on change only.
  const onEdit = (event) => {
    const label = event.target.closest?.(CONTROL_SELECTOR)
    if (!label) return
    const current = frm()
    syncRequired(label, current)
    if (label.matches(LINK_SELECTOR)) syncClear(label, current)
    // Editing again: the old verdict no longer applies until the next blur.
    if (event.type === 'input' && label.classList.contains(UNRESOLVED_CLASS)) markUnresolved(label, false)
  }
  root.addEventListener('input', onEdit, true)
  root.addEventListener('change', onEdit, true)

  // Leaving a Link box. Delayed so a suggestion picked with the mouse lands
  // first; `settleLink` then sees text and value agree and does nothing.
  const timers = new Set()
  const onLeave = (event) => {
    const label = event.target.closest?.('label.control-link')
    if (!label || event.target.tagName !== 'INPUT') return
    const timer = setTimeout(() => {
      timers.delete(timer)
      if (label.isConnected) settleLink(label, frmFor(label, frm()))
    }, RESOLVE_DELAY_MS)
    timers.add(timer)
  }
  root.addEventListener('focusout', onLeave, true)

  // Enter with no suggestion highlighted is the SDK's "create a new record
  // from what I typed" -- a quick-entry dialog for doctypes that allow one
  // (Tank Type), so a typo plus Create made junk master data, and an exact
  // name like "crg" offered to create instead of linking (Simran, 30 Nov
  // 2026). Here it settles the text like leaving the box does. Picking a
  // highlighted suggestion with Enter, or clicking the Create row on
  // purpose, still works.
  const onEnter = (event) => {
    if (event.key !== 'Enter' || event.target.tagName !== 'INPUT') return
    const label = event.target.closest?.('label.control-link')
    if (!label || label.querySelector('.link-suggestion.is-active')) return
    event.preventDefault()
    event.stopPropagation()
    settleLink(label, frmFor(label, frm()))
  }
  root.addEventListener('keydown', onEnter, true)

  syncAll()

  return () => {
    observer.disconnect()
    root.removeEventListener('input', onEdit, true)
    root.removeEventListener('change', onEdit, true)
    root.removeEventListener('focusout', onLeave, true)
    root.removeEventListener('keydown', onEnter, true)
    for (const timer of timers) clearTimeout(timer)
    for (const button of root.querySelectorAll(`.${CLEAR_CLASS}`)) button.remove()
    for (const label of root.querySelectorAll(`.${UNRESOLVED_CLASS}`)) markUnresolved(label, false)
    for (const label of root.querySelectorAll(`.${REQD_CLASS}, .${EMPTY_CLASS}`)) {
      label.classList.remove(REQD_CLASS, EMPTY_CLASS)
      label.removeAttribute('aria-required')
    }
  }
}
