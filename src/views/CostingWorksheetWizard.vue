<script setup>
/**
 * Phone-setup-style wizard for authoring a Quotation from several Costing
 * Worksheets in one sitting.
 *
 * One page, no navigation between products. Three independent "frm groups"
 * live here at once:
 *
 *   - `orderFrm` — a Costing Worksheet frm holding only the fields shared by
 *     every item (customer, opportunity, company, rating, region). Never
 *     saved on its own; its values get copied onto each item.
 *   - `items` — one Costing Worksheet frm PER PRODUCT, each running the same
 *     per-item step sequence (`ITEM_STEPS`) this wizard always had. Switching
 *     the active item tab is a client-side state change, never a navigation.
 *   - `quotationHeaderFrm` — a throwaway Quotation frm (never saved) used only
 *     to stage real, standard Quotation fields (taxes, address, terms) that
 *     get applied to the real Quotation once the first item creates it.
 *
 * All three are booted the same way the single frm used to be — same
 * `useFrmRemote`, same native-script wiring, same post-resolve steps — see
 * `bootFrm()` below. `src/lib/costingWorksheetWizard.js` holds the field
 * lists; `docs/quotation-wizard-flow.md` (hitech_costing app) explains why.
 *
 * Save strategy, per item: unchanged from before — nothing saves before that
 * item's own Commercials step ("Save item"). Nothing SUBMITS until Review &
 * Submit's one "Submit" action, which walks every item in order and maps
 * each onto the same Quotation via the backend's `submit_and_map` (first
 * item creates it, later ones target it) — see `submitAll()`.
 */
import { ref, reactive, shallowRef, shallowReactive, computed, onMounted, onBeforeUnmount, watch, defineAsyncComponent } from 'vue'
import { useRouter } from 'vue-router'
import { fieldState, useFrmRemote, confirm } from '@frappe-vue-sdk/vue'
import ChildRowDrawer from '@/components/ChildRowDrawer.vue'
import WizardStep from '@/components/wizard/WizardStep.vue'
import WizardProgress from '@/components/wizard/WizardProgress.vue'
import ExchangeRateMissingBanner from '@/components/wizard/ExchangeRateMissingBanner.vue'
import RichTextEditor from '@/components/RichTextEditor.vue'
import { createWizardLayout } from '@/lib/wizardLayout'
// Lazy: pulls in three.js (~600KB) and nobody needs it until they click
// "View container load in 3D", so keep it out of the wizard's own chunk.
import { containerBreakdown, containerOverridesPayload, numberOrNull } from '@/lib/containerLoad.js'
const ContainerFit3D = defineAsyncComponent(() => import('@/components/wizard/ContainerFit3D.vue'))
import LucideIcon from '@/components/LucideIcon.vue'
import {
  SHARED_STEP,
  ITEM_STEPS,
  TYPE_FIELDS,
  TAX_FIELDS,
  ADDRESS_FIELDS,
  EXIM_FIELDS,
  EXIM_FREIGHT_TABLE_FIELDS,
  EXIM_HIDDEN_FIELDS,
EXIM_DATE_FIELDS,
  VALIDITY_FIELDS,
  CURRENCY_FIELDS,
  EXIM_FLAGS_FIELD,
  EXIM_ITEM_DEAL_VALUE_FIELDS,
  TERMS_FIELDS,
  TC_FIELDS,
  PRICING_HEADER_FIELDS,
  TAX_TABLE_FIELD,
  TERMS_TABLE_FIELD,
  PAYMENT_FIELDS,
  PAYMENT_TABLE_FIELD,
  GATED_STEP_INDEXES,
  COMMERCIALS_STEP_INDEX,
  stepIsComplete,
  volumesSplitError,
  costingInputsError,
  plainError,
  marginPercentText,
  paintAreaCharged,
  flatWallAddOnArea,
  accessoryCostShare,
  overheadError,
  overheadNegative
} from '@/lib/costingWorksheetWizard'
import { call, metaFetcher, hasBackend } from '@/lib/frappe'
import { downloadRecordPdf } from '@/lib/rowActions'
import { db } from '@/lib/frappeDb'
import { installFormEnhancements, settleTypedLinks, typedLinksMessage } from '@/lib/formEnhance'
import { installRouting, renderTextEditorsAsHtml, listRouteFor } from '@/lib/frappeRouting'
import { nativeClientScripts, flt } from '@/lib/clientScripts'
import {
  coerceTableFields,
  hideEmptyReadOnlyFields,
  hideNamingSeries,
  restoreOnloadCustomButtons,
  installWorkflowActions,
  debounceLiveCalculate
} from '@/lib/frmCompat'
import { installDeskApis, installAmend, takePendingDoc, seedPendingDoc } from '@/lib/mappedDoc'
import {
  money,
  float,
  percent,
  integer,
  formatDate,
  timeAgo,
  CURRENCY_PRECISION,
  moneyTotal
} from '@/utils/format'

const DOCTYPE = 'Costing Worksheet'
const HEADER_DOCTYPE = 'Quotation'

/** Which fields each section shows, from custom_ui's `Custom UI Wizard Layout`
 *  "Costing Quotation Wizard" record (seeded by hitech_costing's
 *  `setup/wizard_layout.py` with the built-in lists below, so an untouched
 *  record changes nothing). Section keys: customer, customer_dates, item_<step key>,
 *  pricing_container, pricing_header, address, address_display, exim, exim_calculated,
 *  terms_notes, terms_template, payment, payment_schedule. */
const wizardLayout = createWizardLayout('Costing Quotation Wizard')
const layoutFields = (section, builtIn) => wizardLayout.fields(section, builtIn)
const layoutReadOnly = (section) => wizardLayout.readOnly(section)

const PAGE_STEPS = [
  { key: 'customer', title: 'Customer & Order' },
  { key: 'items', title: 'Costing Sheet' },
  { key: 'pricing', title: 'Items & Pricing' },
  { key: 'address', title: 'Address & Delivery' },
  { key: 'exim', title: 'Exim / Incoterms' },
  { key: 'terms', title: 'Terms & Conditions' },
  { key: 'payment', title: 'Delivery & Payment Terms' },
  { key: 'review', title: 'Review & Submit' }
]

const props = defineProps({
  name: { type: String, default: '' },
  // Resume every Costing Worksheet already mapped onto an existing Quotation,
  // rather than a single in-progress worksheet — see `load()`. Set by
  // `QuotationOpenView` for a Draft Quotation opened from the list.
  quotation: { type: String, default: '' },
  // `?duplicate=1` — set by the submitted Quotation's review screen, which
  // has no wizard of its own: load `quotation`, then run `duplicateQuotation()`.
  duplicate: { type: Boolean, default: false }
})

const router = useRouter()

const loading = ref(true)
const error = ref('')
/** Lines on the opened quote whose Costing Worksheet belongs to another quote
 *  (an amendment made before Amend copied the costing, e.g.
 *  SAL-QTN-2026-00018-1). They can't be loaded as items, and without saying so
 *  the screen read as lost data (Simran, 2 Dec 2026).
 *  @type {import('vue').Ref<{idx: number, worksheet: string, quotation: string}[]>} */
const lockedLines = ref([])
const copyingLocked = ref(false)

async function copyLockedCosting() {
  copyingLocked.value = true
  error.value = ''
  try {
    await call('hitech_costing.quotation.copy_locked_worksheets', { name: quotationName.value })
    // Reload so the copies boot as ordinary items through the normal path.
    window.location.reload()
  } catch (e) {
    error.value = e?.message || String(e)
    copyingLocked.value = false
  }
}
const live = computed(() => hasBackend)

const orderFrm = shallowRef(null)
const quotationHeaderFrm = shallowRef(null)
const items = ref([])
const tcLayoutFields = computed(() => layoutFields('terms_template', TC_FIELDS))
/** Customer & Order's Quotation fields (Date, Valid Till), drawn as boxes
 *  with a note under each — the layout's `customer_dates` section. */
const orderDateFields = computed(() => layoutFields('customer_dates', [...EXIM_DATE_FIELDS, ...VALIDITY_FIELDS]))
/** Step 01's fields as runs of one section each, in the layout table's row
 *  order across both sections (built-in: customer fields, then the dates). */
const customerStepBlocks = computed(() => {
  const entries = [
    ...layoutFields('customer', SHARED_STEP.fields).map((f, i) => ({ section: 'customer', f, idx: wizardLayout.position('customer', f) ?? i })),
    ...orderDateFields.value.map((f, i) => ({ section: 'customer_dates', f, idx: wizardLayout.position('customer_dates', f) ?? 1000 + i }))
  ].sort((a, b) => a.idx - b.idx)
  const blocks = []
  for (const e of entries) {
    const last = blocks[blocks.length - 1]
    if (last && last.section === e.section) last.fields.push(e.f)
    else blocks.push({ section: e.section, fields: [e.f] })
  }
  return blocks
})
const ORDER_DATE_NOTES = {
  transaction_date: 'Sets the quarter used for the freight rate and the exchange rates.',
  valid_till: 'Required — the quotation expires after this date.'
}
onMounted(wizardLayout.load)
// Label / Read Only from the layout go onto each frm's own field definitions,
// whenever a frm is booted (items come and go) or the layout arrives.
watch(
  () => [
    wizardLayout.state.sections,
    orderFrm.value,
    quotationHeaderFrm.value,
    ...items.value.map((item) => item.frm)
  ],
  () => {
    wizardLayout.applyTo(quotationHeaderFrm.value, HEADER_DOCTYPE)
    for (const item of items.value) wizardLayout.applyTo(item.frm, DOCTYPE)
    markValidTillRequired(quotationHeaderFrm.value)
  }
)
/** Valid Till is mandatory (client, 2026-10-19; the backend adds a Property
 *  Setter making it reqd on Quotation too). Set on the frm's own field
 *  definition so the SDK control carries the required marker and the
 *  empty-and-required tint, like a DocType-level reqd would. */
function markValidTillRequired(frm) {
  const df = frm?.fields_dict?.valid_till?.df
  if (df && !df.reqd) frm.set_df_property?.('valid_till', 'reqd', 1)
}
const activeItemKey = ref(null)
const activeItem = computed(() => items.value.find((i) => i.key === activeItemKey.value) ?? null)
const activeItemStep = computed(() => (activeItem.value ? ITEM_STEPS[activeItem.value.activeStepIndex] : null))

const activePageStep = ref('customer')
const activePageIndex = computed(() => PAGE_STEPS.findIndex((s) => s.key === activePageStep.value))
// A quotation resume is multi-item-capable even when only one worksheet is
// linked today (a harmless single tab) — only a bare worksheet resume is
// pinned to exactly one item.
const singleItemMode = computed(() => Boolean(props.name) && !props.quotation)

const quotationName = ref(null)
/** docstatus of `quotationName`'s Quotation — 0 until it's actually
 *  submitted. Drives `activeItemLocked` below; see its doc comment. */
const quotationDocstatus = ref(0)
const submitPhase = ref('idle') // 'idle' | 'running' | 'done' | 'partial-failure'
const submitAllError = ref('')

const SHARED_FIELDNAMES = SHARED_STEP.fields

/** Pure address entry now — `incoterm`/`named_place`/`hitech_port_of_discharge`
 *  moved to `EXIM_FIELDS`/the new `exim` step, so there's no region-based
 *  filtering left to do here. Kept as a computed (rather than inlined) in
 *  case address-side filtering is ever needed again. */
const visibleAddressFields = computed(() => ADDRESS_FIELDS)

/** Used to cross-filter `hitech_vehicle_type`/`hitech_domestic_destination`/
 *  `hitech_sector`/`hitech_basic_freight` off the Costing Worksheet frm's
 *  `region` (`orderFrm`), since `depends_on` can't reach across docs. Now
 *  that `hitech_region` lives directly on the Quotation header frm
 *  (`quotationHeaderFrm`) — the SAME frm as these four fields and everything
 *  else in `EXIM_FIELDS` — their real native `depends_on` on `hitech_region`
 *  is honoured for free by `WizardStep`'s own `isVisible`/`sectionRows`'
 *  `fieldState` check. No client-side filtering left to do here; kept as a
 *  computed (rather than inlined) for the same reason `visibleAddressFields`
 *  above is, in case cross-frm filtering is ever needed again. */
// `hitech_region` is excluded here (but stays in `EXIM_FIELDS` itself, which
// draft autosave/restore, duplicate-quote copying and the live freight
// preview all still read from) -- in this wizard it is kept in sync with the
// Customer & Order step's own `region` (SHARED_STEP, one value for the whole
// quotation) by the watcher below, so there is no separate control for the
// estimator to fill in twice. The real field is untouched: a bare desk edit
// of an existing Quotation outside the wizard still sees and can edit it
// directly, same as before.
// `named_place` (a core ERPNext Quotation field, never read by the freight
// engine) is likewise dropped from the step on request, 2026-10-12.
// `hitech_mode_of_transport` is mirrored from the items' own Mode of
// Transport (set on Items & Pricing) by the watcher further down, same idea
// as `hitech_region` -- so it isn't asked for a second time here either.
// The manual exchange-rate overrides (CIF / DAP rate and the currency they're
// for) are off this step on request (client, 2026-10-12): a missing quarterly
// rate is fixed in Exchange Rates, not typed into the quote — the warning
// block under the freight table says so.
// Country of Origin / Destination, Port of Loading and the two Pre-Carriage
// fields are off the step too (client, 2026-10-13): nothing prices or prints
// them -- they're shipping-document fields, still on the desk Quotation form.
// Port of Discharge stays: it picks between a customer's per-port freight rates.
// Destination Inland Cost is off as well (client, 2026-10-13): the freight
// master's DAP Add-on already prices the port-to-door leg, so a manual entry
// here only double-counts it. An old quote's value still shows as its own row
// in the freight table.
const EXIM_STEP_EXCLUDED_FIELDS = new Set([
  'hitech_destination_inland_cost',
  'hitech_destination_inland_applied',
  'hitech_region',
  'named_place',
  'hitech_mode_of_transport',
  'hitech_country_of_origin',
  'hitech_country_of_destination',
  'hitech_port_of_loading',
  'hitech_pre_carriage_by',
  'hitech_place_of_pre_carrier',
  'hitech_cif_exchange_rate_override',
  'hitech_dap_exchange_rate_override',
  'hitech_exchange_rate_override_currency'
])
const visibleEximFields = computed(() => EXIM_FIELDS.filter((fieldname) => !EXIM_STEP_EXCLUDED_FIELDS.has(fieldname)))
/** The Exim step's Calculated rail — every `EXIM_FIELDS` entry except
 *  `hitech_exchange_rate_flags`, which is a Small Text the engine fills only
 *  when a quarter's exchange rate is MISSING (that leg is then 0 INR, never
 *  1:1). A grey rail row would make it read like just another figure; it's
 *  rendered as a warning block instead (see the Exim template), and hidden
 *  outright when empty. */
const eximRailFields = computed(() => {
  const owned = new Set([EXIM_FLAGS_FIELD, ...EXIM_FREIGHT_TABLE_FIELDS, ...EXIM_HIDDEN_FIELDS])
  return EXIM_FIELDS.filter((fieldname) => !owned.has(fieldname))
})
const exchangeRateFlags = computed(() => String(quotationHeaderFrm.value?.doc?.[EXIM_FLAGS_FIELD] ?? '').trim())

/* ── Freight Cost table (Exim step) ──────────────────────────────────────── */
/**
 * One row per freight leg actually charged, as the client's target layout
 * draws it: Leg / Amount / From / To / Ex. Rate / Converted Amount.
 *
 * Every figure is the engine's. The CIF and DAP legs are priced in the
 * Freight Master's own currency and converted at that quarter's rate; the
 * destination-side extras are already INR, so they show a 1.0 rate against
 * themselves rather than being hidden from the breakdown.
 *
 * The extras read the engine's *applied* fields, never the input fields next
 * to them: a figure typed into Import Duty is only charged when the Incoterm
 * includes it, so reading the input would put rows in the table that the
 * total never counted.
 *
 * A leg that contributed nothing is left out entirely, which is what makes
 * "show a row only when that leg applies to the selected Incoterm" fall out
 * without restating the Incoterm rules here.
 */
const freightLegRows = computed(() => {
  const doc = quotationHeaderFrm.value?.doc
  if (!doc) return []
  const native = doc.hitech_freight_currency || 'INR'
  const rows = []
  const add = (leg, amount, from, rate, converted) => {
    if (!(Number(converted) || 0) && !(Number(amount) || 0)) return
    rows.push({
      leg,
      amount: Number(amount) || 0,
      from,
      to: 'INR',
      rate: Number(rate) || 0,
      converted: Number(converted) || 0
    })
  }
  // Origin-side leg first, so the rows read in shipment order: handover at
  // origin, then the sea leg, then everything the destination adds. Priced
  // and converted exactly like CIF (per container, in the freight currency,
  // at that quarter's rate) — and non-zero only on EXW / FCA / FAS, where
  // the seller hands the goods over before the main carriage. On every other
  // Incoterm the engine returns 0 and `add()`'s skip-an-empty-leg rule keeps
  // the row out, so the Incoterm rules stay in the engine, not here.
  // No master rate matched, so the whole amount is whatever Total Freight
  // Cost Override carries (0 if that's unset too — the engine no longer
  // estimates a figure of its own here, see `_international_freight()`,
  // 2026-10-12). It goes in FIRST and in INR: there is no leg, no currency
  // and no rate behind it, and the row exists so the table reconciles to the
  // banner instead of showing a total nothing adds up to (client report,
  // 2026-09-17). On the master-rate path the engine leaves it at 0 and
  // `add()`'s skip-an-empty-leg rule keeps it out.
  add('Manual override (no master rate)', doc.hitech_fallback_freight_applied, 'INR', 1, doc.hitech_fallback_freight_applied)
  add('Handover charge', doc.hitech_handover_native, native, doc.hitech_handover_exchange_rate, doc.hitech_handover_inr)
  add('CIF', doc.hitech_cif_leg_native, native, doc.hitech_cif_exchange_rate, doc.hitech_cif_leg_inr)
  add('DAP add-on', doc.hitech_dap_addon_native, native, doc.hitech_dap_exchange_rate, doc.hitech_dap_addon_inr)
  add('Insurance', doc.hitech_insurance_cost, 'INR', 1, doc.hitech_insurance_cost)
  add('Destination inland', doc.hitech_destination_inland_applied, 'INR', 1, doc.hitech_destination_inland_applied)
  add('Unloading at destination', doc.hitech_unloading_applied, 'INR', 1, doc.hitech_unloading_applied)
  add('Import duty / tax', doc.hitech_import_duty_applied, 'INR', 1, doc.hitech_import_duty_applied)
  return rows
})
/** Domestic freight comes from the Domestic Freight Rate Master, already in
 *  INR, and has no CIF/DAP legs at all -- so the tab shows a single figure
 *  instead of the table. Never both, never neither. */
const isDomesticQuote = computed(() => String(quotationHeaderFrm.value?.doc?.hitech_region || '') === 'Domestic')
const freightTotal = computed(() => Number(quotationHeaderFrm.value?.doc?.hitech_total_freight_cost) || 0)
const freightRowsTotal = computed(() => freightLegRows.value.reduce((sum, row) => sum + row.converted, 0))
/** The banner claims to be the sum of the column above it, so say so when it
 *  isn't rather than letting a silently-missing leg look like arithmetic. */
const freightTotalMismatch = computed(
  () => Boolean(freightLegRows.value.length) && Math.abs(freightRowsTotal.value - freightTotal.value) > 0.01
)
/** The chain behind each leg's whole-shipment Amount: base rate per
 *  container, times containers, times the size-class factor. */
const freightRateChain = computed(() => {
  const doc = quotationHeaderFrm.value?.doc
  const containers = Number(doc?.hitech_containers_applied) || 0
  const factor = Number(doc?.hitech_freight_rate_factor) || 0
  if (!containers || !factor) return null
  return {
    containers,
    factor,
    containerType: doc.hitech_freight_container_type || '',
    currency: doc.hitech_freight_currency || 'INR',
    // The base rates the chain line actually names, in shipment order, with
    // the zero ones dropped. Two reasons it's a list rather than the three
    // separate `cifBase`/`dapBase`/`handoverBase` values it replaced: on
    // EXW / FCA / FAS the handover leg can be the ONLY row in the table, and
    // the old template printed CIF unconditionally — so that quote showed
    // "CIF base $0.00" (a real-looking figure for a leg nobody is charging)
    // and named no base rate for the one leg that was charged, leaving its
    // Amount uncheckable.
    bases: [
      ['Handover', Number(doc.hitech_handover_base_rate) || 0],
      ['CIF', Number(doc.hitech_cif_base_rate) || 0],
      ['DAP', Number(doc.hitech_dap_base_rate) || 0]
    ]
      .filter(([, amount]) => amount)
      .map(([label, amount]) => ({ label, amount }))
  }
})
/** Item Deal Value (INR / quote currency) only become non-zero once a linked
 *  Costing Worksheet actually exists server-side — until then the rail shows
 *  ₹0 for both, which reads as "broken" rather than "not yet". */
const anyItemSaved = computed(() => items.value.some((item) => !item.frm.is_new()))
const itemDealValueLabels = computed(() =>
  EXIM_ITEM_DEAL_VALUE_FIELDS.map((fieldname) => quotationHeaderFrm.value?.fields_dict?.[fieldname]?.df?.label || fieldname)
)
/** The quote's own currency (`currency` on the Quotation header) — the
 *  automatic default, or whatever the estimator picked on Items & Pricing. */
const quoteCurrency = computed(() => String(quotationHeaderFrm.value?.doc?.currency || 'INR').toUpperCase())
const quoteIsForeignCurrency = computed(() => quoteCurrency.value !== 'INR')
/** The Item leg of `exchangeRateChips` -- the rate the Item Deal Value below
 *  the totals is actually priced at, shown next to that figure so it can be
 *  checked without opening the Exim step. */
const itemRateOverride = computed(() => Number(quotationHeaderFrm.value?.doc?.hitech_item_exchange_rate_override) || 0)
/** A manual Exchange Rate on Items & Pricing wins over the quarter's master
 *  Item rate, same as the backend (`_rate_for` / `_apply_item_rate_to_conversion_rate`). */
const itemExchangeRateChip = computed(() => {
  if (itemRateOverride.value > 0) {
    return { key: 'Item', value: float(itemRateOverride.value), rate: itemRateOverride.value, missing: false, manual: true, when: 'entered manually' }
  }
  return exchangeRateChips.value.find((chip) => chip.key === 'Item') ?? null
})
// `conversionRateIsQuarterly` lived here: it compared the header's
// `conversion_rate` against this quarter's Item rate to warn when the two
// disagreed. Dropped with the Exim step's Currency / Exchange Rate block
// (client spec, 2026-09-17) — with no Exchange Rate input on screen there is
// no hand-typed value left to disagree with, since the freight preview
// applies the quarterly Item rate to `conversion_rate` itself (see
// `runFreightPreview`) and the backend does the same on save.

/** Only 'customer' is unlocked until it's complete; everything else needs at
 *  least one item to exist. No manual bookkeeping — always derived. */
const unlockedPageIndexes = computed(() => {
  const idx = new Set([0])
  if (orderFrm.value && stepIsComplete(orderFrm.value, SHARED_STEP, fieldState)) {
    idx.add(1)
    if (items.value.length > 0) {
      for (let i = 2; i < PAGE_STEPS.length; i++) idx.add(i)
    }
  }
  return idx
})

/** Required-but-empty fields stay neutral until the user tries to move on or
 *  save: a fresh step 01 used to open with Customer already red. Set by any
 *  Next / Save / Submit attempt, cleared when the step changes. */
const showRequired = ref(false)
watch(
  () => [activePageStep.value, activeItem.value?.activeStepIndex],
  () => (showRequired.value = false)
)

/** Step 01's required fields still empty, by label -- what its Next says
 *  instead of just being greyed out. */
const customerStepMissing = computed(() => {
  const frm = orderFrm.value
  if (!frm) return []
  return layoutFields('customer', SHARED_STEP.fields)
    .map((fieldname) => frm.fields_dict?.[fieldname]?.df)
    .filter((df) => {
      if (!df) return false
      try {
        const state = fieldState(frm, df)
        return state.visible && state.mandatory && (frm.doc?.[df.fieldname] ?? '') === ''
      } catch {
        return false
      }
    })
    .map((df) => df.label || df.fieldname)
})
/** Valid Till (Quotation header, on Customer & Order) is mandatory — client,
 *  2026-10-19. Blocks step 01's Next, every per-step Save and the final
 *  Submit with the same message, so a cleared date is caught here rather
 *  than by the server. Not in single-worksheet mode (no Quotation header is
 *  written there) and not on a submitted quotation (nothing is written). */
const VALID_TILL_MESSAGE = 'Please fill in Valid Till on Customer & Order — the quotation needs an expiry date.'
const customerStepError = ref('')
watch(customerStepMissing, (missing) => {
  if (!missing.length && customerStepError.value !== VALID_TILL_MESSAGE) customerStepError.value = ''
})
const validTillError = computed(() => {
  const frm = quotationHeaderFrm.value
  if (!frm || singleItemMode.value || (Boolean(quotationName.value) && quotationDocstatus.value === 1)) return ''
  return frm.doc?.valid_till ? '' : VALID_TILL_MESSAGE
})
watch(validTillError, (message) => {
  if (!message && customerStepError.value === VALID_TILL_MESSAGE) customerStepError.value = ''
})
function customerStepNext() {
  showRequired.value = true
  if (customerStepMissing.value.length) {
    customerStepError.value = `Please fill in: ${customerStepMissing.value.join(', ')}.`
    return
  }
  if (validTillError.value) {
    customerStepError.value = validTillError.value
    return
  }
  customerStepError.value = ''
  pageNext()
}

function selectPageStep(i) {
  if (!unlockedPageIndexes.value.has(i)) return
  activePageStep.value = PAGE_STEPS[i].key
}
function pageBack() {
  if (activePageIndex.value > 0) activePageStep.value = PAGE_STEPS[activePageIndex.value - 1].key
}
function pageNext() {
  const next = activePageIndex.value + 1
  if (next < PAGE_STEPS.length && unlockedPageIndexes.value.has(next)) activePageStep.value = PAGE_STEPS[next].key
}

const heading = computed(() => {
  if (quotationName.value) return quotationName.value
  if (props.name) return props.name
  // No worksheet name yet and nothing mapped to a Quotation yet either — this
  // is the brand-new front door reached from `/quotation/new`, so it should
  // read like the Quotation it's about to become, not the Costing Worksheet
  // record backing it.
  return 'New Quotation'
})

/** The breadcrumb's middle crumb follows the same identity `heading` does:
 *  once an item has been mapped to a Quotation, `heading` shows that
 *  Quotation's name, not the Costing Worksheet's own — the crumb linking
 *  back to "Costing Worksheet" at that point would be pointing at the wrong
 *  list for what's actually on screen. Same reasoning for a brand-new,
 *  unnamed worksheet (`heading` above already reads "New Quotation" there);
 *  only a resumed, already-named worksheet (`props.name`) keeps its own
 *  "Costing Worksheet" identity. */
const crumbDoctype = computed(() => (quotationName.value || !props.name ? 'Quotation' : 'Costing Worksheet'))

const saveState = computed(() => {
  if (submitPhase.value === 'done' || (submitPhase.value === 'idle' && allSucceeded.value)) {
    return `Submitted as ${quotationName.value}`
  }
  if (submitPhase.value === 'partial-failure') return 'Submit failed — see Review & Submit'
  const n = items.value.length
  if (!n) return 'No items yet'
  const copied = duplicatedFrom.value && !quotationName.value ? `Copy of ${duplicatedFrom.value} · ` : ''
  return `${copied}${n} item${n === 1 ? '' : 's'} · not submitted yet`
})

function pick(obj, keys) {
  const out = {}
  for (const k of keys) out[k] = obj?.[k]
  return out
}

/** `address_display`/`shipping_address` are core Frappe read-only fields
 *  whose value is `get_address_display()`'s own HTML — each address line
 *  joined with a literal `<br>` — not this app's doing. Interpolating that
 *  straight into text (`{{ value }}`) shows the raw tags instead of line
 *  breaks. Deliberately not `v-html` here (an editable Address doctype's
 *  content, however unlikely to carry markup, shouldn't be rendered as
 *  HTML) — instead the tags are converted to real newlines and the row's
 *  value span gets `white-space: pre-line` so they render as line breaks
 *  as plain text. Scoped to just these two fieldnames so a field that
 *  legitimately contained the literal text "<br>" wouldn't get mangled. */
const BR_JOINED_FIELDS = new Set(['address_display', 'shipping_address'])

function brJoinedToLines(raw) {
  return String(raw)
    .split(/<br\s*\/?>/gi)
    .map((line) => line.trim())
    .filter(Boolean)
    .join('\n')
}

function reviewDisplayValue(df, raw, fieldname) {
  if (!df || raw === undefined || raw === null || raw === '') return '—'
  switch (df.fieldtype) {
    case 'Currency':
      return money(raw)
    case 'Float':
      return float(raw)
    case 'Percent':
      // 2 decimals reads as a percentage (36.857574% didn't). Pure Margin %
      // keeps every digit, as it always has.
      return df.fieldname === 'pure_margin_percent' ? percent(raw) : percent(raw, 2)
    case 'Int':
      return integer(raw)
    case 'Check':
      return raw ? 'Yes' : 'No'
    case 'Date':
      return formatDate(raw)
    default:
      return BR_JOINED_FIELDS.has(fieldname) ? brJoinedToLines(raw) : String(raw)
  }
}

function sectionRows(frm, fields) {
  if (!frm) return []
  return fields
    .map((fieldname) => {
      const df = frm.fields_dict?.[fieldname]?.df
      if (!df) return null
      try {
        if (!fieldState(frm, df).visible) return null
      } catch {
        return null
      }
      return { label: df.label || fieldname, value: reviewDisplayValue(df, frm.doc?.[fieldname], fieldname) }
    })
    .filter(Boolean)
}

const termsReviewRows = computed(() => {
  const selectedTexts = termChecklist.value.filter((t) => t.row?.selected).map((t) => t.text)
  const rows = [{ label: 'Terms selected', value: `${selectedTexts.length} of ${termChecklist.value.length}` }]
  // A checklist reads as a wall of semicolon-joined text once flattened to one
  // string — render it as the same checked-item list the Terms & Conditions
  // step itself uses instead. `list` (not `value`) signals the template to
  // branch into that layout.
  if (selectedTexts.length) rows.push({ label: 'Selected terms', list: selectedTexts })
  return rows.concat(
    sectionRows(quotationHeaderFrm.value, [
      ...layoutFields('terms_notes', TERMS_FIELDS),
      ...layoutFields('terms_template', TC_FIELDS).filter((f) => f !== 'terms')
    ])
  )
})

/** A step's number as the step bar shows it, so Review's section numbers
 *  match (they ran 01-05 while the bar ran 01-08: Exim was 05 above, 03 here). */
const stepNumber = (key) => String(PAGE_STEPS.findIndex((p) => p.key === key) + 1).padStart(2, '0')

const reviewSections = computed(() => [
  {
    key: 'customer',
    n: stepNumber('customer'),
    title: 'Customer & Order',
    // 'Type' isn't a Costing Worksheet field (it lives on the Quotation
    // header, see TYPE_FIELDS) so it can't come from sectionRows(orderFrm,
    // ...) like the rest of this section — added manually instead.
    rows: [
      { label: 'Type', value: quotationHeaderFrm.value?.doc?.custom_type },
      ...sectionRows(orderFrm.value, layoutFields('customer', SHARED_STEP.fields)),
      ...sectionRows(quotationHeaderFrm.value, orderDateFields.value)
    ]
  },
  { key: 'address', n: stepNumber('address'), title: 'Address & Delivery', rows: sectionRows(quotationHeaderFrm.value, layoutFields('address', visibleAddressFields.value)) },
  {
    key: 'exim',
    n: stepNumber('exim'),
    title: 'Exim / Incoterms',
    // Mirrors the tab exactly, which is the point: anything the client had
    // removed from Exim (Item Deal Value trio, FOB Cost, Freight Rate
    // Currency, and now Region Margin (Applied) -- see `EXIM_HIDDEN_FIELDS`)
    // must not reappear here, or the summary contradicts the step it
    // summarises. The Item figures are reviewed under Items instead.
    //
    // `CURRENCY_FIELDS` used to be prepended here because they headed the
    // Exim step; with that block removed (client spec, 2026-09-17) the
    // summary drops Currency and Exchange Rate. Currency itself is still
    // visible on Items & Pricing, where it is now chosen. Quotation Date is
    // the exception: it has its own control on the step again, so it heads
    // the summary too, or the summary would hide the field that decides
    // which quarter everything below it was priced in.
    rows: sectionRows(
      quotationHeaderFrm.value,
      layoutFields('exim', visibleEximFields.value).filter((fieldname) => !EXIM_HIDDEN_FIELDS.includes(fieldname))
    )
  },
  { key: 'terms', n: stepNumber('terms'), title: 'Terms & Conditions', rows: termsReviewRows.value },
  { key: 'payment', n: stepNumber('payment'), title: 'Delivery & Payment Terms', rows: paymentReviewRows.value }
])

function itemLabel(item, i) {
  return item.frm.doc?.tank_type || `Item ${i + 1}`
}

function df(item, fieldname) {
  return item.frm.fields_dict?.[fieldname]?.df
}

/** The single source of truth for an item's Quotation-line quantity — the
 *  raw `item.quantity` is whatever's currently in the input (which can be an
 *  empty string mid-edit, via `v-model.number`, or a stray 0/negative), so
 *  every place that computes or submits a quantity goes through this instead
 *  of repeating its own fallback. Keeping preview and `submitAll()` on two
 *  different fallbacks (`|| 0` vs `|| 1`) let the Review page show one number
 *  while the backend silently received another. */
function normalizedQuantity(item) {
  const n = Number(item.quantity)
  return Number.isFinite(n) && n > 0 ? n : 1
}

const itemsPricingRows = computed(() =>
  items.value.map((item, i) => {
    const doc = item.frm.doc
    const quantity = normalizedQuantity(item)
    const finalAmount = Number(doc.total_deal_value || 0) * quantity
    // Preview of Containers Required, ahead of the real figure (see
    // costing_worksheet.py's `_calculate_container_fit`) -- that one only
    // fills in once this item is a submitted Quotation Item with a real qty
    // in the database, which happens after this page. `containerCountFor()`
    // uses the backend's per-container split for this qty when the preview
    // has one (it honours per-container gap / pallet overrides), else
    // ceil(qty ÷ units per container). `null` means "not applicable" (not
    // Sea, or no Container Type yet) vs. `0` meaning "doesn't fit this
    // container" -- the template tells those apart.
    const unitsPerContainer = Number(doc.units_per_container || 0)
    const containersRequiredPreview = containerCountFor(item)
    const hasContainerOverrides = Boolean(usableContainerSplit(item)?.some((row) => row.overridden))
    return {
      key: item.key,
      item,
      label: itemLabel(item, i),
      weight: reviewDisplayValue(df(item, 'total_weight_kg'), doc.total_weight_kg),
      builtUpCost: reviewDisplayValue(df(item, 'total_fg_cost_inr_kg'), doc.total_fg_cost_inr_kg),
      dealPrice: reviewDisplayValue(df(item, 'deal_price_fg_inr_per_kg'), doc.deal_price_fg_inr_per_kg),
      // A headline figure in a table, so 2 decimals (29.37048% read as noise);
      // the worksheet's own Commercials step shows it in full.
      marginPercent: marginPercentText(doc.pure_margin_percent),
      totalDealValue: reviewDisplayValue(df(item, 'total_deal_value'), doc.total_deal_value),
      quantity,
      finalAmountRaw: finalAmount,
      finalAmount: moneyTotal(finalAmount),
      submitState: item.submitState,
      // 0 units per container usually means the tank was never sized, not
      // that it is too big: say which (end-to-end test, 2026-10-13).
      dimensionsMissing: Boolean(costingInputsError(item.frm, 'dimensions')),
      unitsPerContainer,
      containersRequiredPreview,
      hasContainerOverrides
    }
  })
)

/** Whether to render the Containers Required column at all -- only worth a
 *  column when at least one item is actually Export with a Container Type
 *  picked; a fully-Domestic quotation shouldn't show an empty column. */
const showContainersRequiredColumn = computed(() =>
  itemsPricingRows.value.some((row) => row.containersRequiredPreview !== null)
)

/** Quotation-style grand totals for the Items & Pricing step — the same
 *  Total Quantity / Total / Net Total block the real Quotation shows below
 *  its Items table. No item-level discounts exist yet at this point in the
 *  wizard (that's a header-level field filled in on the Taxes & Charges step
 *  and applied to the grand total there), so Total and Net Total match; no
 *  multi-currency support either, so the "(Company Currency)" figures match
 *  their plain counterparts too — same as ERPNext shows when currency ==
 *  company currency. */
/** INR -> quote currency rate for showing figures in the customer's currency
 *  (USD etc.): the manual Exchange Rate when set, else the quarter's Item
 *  rate. 0 when the quote is in INR or no rate exists yet. */
const quoteRate = computed(() => {
  if (!quoteIsForeignCurrency.value) return 0
  const rate = Number(itemExchangeRateChip.value?.rate) || 0
  return rate > 0 ? rate : 0
})
/** `amountInr` shown in the quote's currency, or '' when there's nothing to convert. */
function inQuoteCurrency(amountInr) {
  if (!(quoteRate.value > 0)) return ''
  return moneyTotal((Number(amountInr) || 0) / quoteRate.value, quoteCurrency.value)
}

/** What the customer is quoted, in one place: the items, the freight the Exim
 *  step worked out (or its override), and the grand total -- in INR, and in
 *  the quote's own currency when that differs. Shown at the top of Review
 *  (so nobody submits without seeing the number) and as the Items & Pricing
 *  totals. Taxes are not computed by this wizard; the quote prints them as
 *  "As applicable", and so does this. */
const quoteTotals = computed(() => {
  const doc = quotationHeaderFrm.value?.doc ?? {}
  // A submitted Quotation's totals are what was sent: show its saved items
  // total (INR) rather than re-deriving it from the costing sheets, so the
  // Review screen always agrees with the list and the PDF.
  const submitted = Boolean(quotationName.value) && quotationDocstatus.value === 1 && doc.base_total != null
  const items = submitted ? Number(doc.base_total) || 0 : Number(itemsSummary.value?.totalRaw) || 0
  const override = Number(doc.hitech_total_freight_cost_override) || 0
  const freight = override > 0 ? override : Number(doc.hitech_total_freight_cost) || 0
  // ERPNext takes the additional discount off the grand total (items +
  // the Freight & Logistics charge row) unless told otherwise.
  const discountPct = Number(doc.additional_discount_percentage) || 0
  const discount = ((items + freight) * discountPct) / 100
  const grand = items + freight - discount
  const foreign = quoteRate.value > 0 ? quoteCurrency.value : ''
  const fc = (v) => (foreign ? inQuoteCurrency(v) : '')
  return {
    rows: [
      { label: 'Items', inr: moneyTotal(items), fc: fc(items) },
      ...(discount > 0
        ? [{ label: `Discount (${percent(discountPct, 2)})`, inr: `−${moneyTotal(discount)}`, fc: fc(discount) ? `−${fc(discount)}` : '' }]
        : []),
      {
        label: override > 0 ? 'Freight & logistics (override)' : 'Freight & logistics',
        inr: moneyTotal(freight),
        fc: fc(freight),
        // Domestic too: the Domestic Freight Rate Master can be empty, and a
        // silent ₹0 read as "free delivery" (QA, 2026-11-23).
        hint: freight > 0
          ? ''
          : doc.hitech_region === 'Export'
            ? 'No freight rate found for this customer and quarter'
            : doc.hitech_region === 'Domestic'
              ? 'No domestic freight rate found — add one in Domestic Freight Rates'
              : ''
      },
      { label: 'Taxes / duties', inr: 'As applicable', fc: '' }
    ],
    grandInr: moneyTotal(grand),
    grandFc: fc(grand),
    currency: foreign
  }
})

const itemsSummary = computed(() => {
  const totalQuantity = itemsPricingRows.value.reduce((sum, row) => sum + row.quantity, 0)
  const total = itemsPricingRows.value.reduce((sum, row) => sum + row.finalAmountRaw, 0)

  // Grand total alongside Total Quantity, same idea: how many containers does
  // the WHOLE order need, not just this one line. Rows with no preview
  // (Domestic, no Container Type) don't count either way. A row that doesn't
  // fit its container (preview === 0) makes the grand total meaningless --
  // flagged via `hasNonFitting` rather than silently under-counting, same
  // spirit as the per-row "Doesn't fit this container" warning.
  const containerRows = itemsPricingRows.value.filter((row) => row.containersRequiredPreview !== null)
  const hasNonFitting = containerRows.some((row) => row.containersRequiredPreview === 0)
  const totalContainersRequired = hasNonFitting
    ? null
    : containerRows.reduce((sum, row) => sum + row.containersRequiredPreview, 0)

  return {
    totalQuantity,
    total: moneyTotal(total),
    netTotal: moneyTotal(total),
    totalRaw: total,
    showContainers: containerRows.length > 0,
    totalContainersRequired,
    hasNonFitting
  }
})

/* ── Terms & Conditions step ─────────────────────────────────────────────── */

const termOptions = ref([])
const termsLoading = ref(false)
const termsError = ref('')

async function loadTermOptions() {
  if (termOptions.value.length || termsLoading.value || !live.value) return
  termsLoading.value = true
  termsError.value = ''
  try {
    // Only enabled terms seed a new checklist: retired clauses stay in the
    // master (disabled) because older quotations still link them.
    termOptions.value = await db.get_list('Quotation Term', {
      fields: ['name', 'term_text', 'sequence', 'default_selected'],
      filters: { disabled: 0 },
      limit_page_length: 0,
      order_by: 'sequence asc'
    })
  } catch (e) {
    termsError.value = e?.message ?? String(e)
  } finally {
    termsLoading.value = false
  }
}

/** Seeds the header frm's `hitech_quotation_terms` table with one row per
 *  known term, defaults pre-ticked — once, per throwaway header frm (`load()`
 *  swaps in a fresh one on every boot, e.g. a `props.name` change), and only
 *  once term options have actually loaded. */
watch(
  [() => quotationHeaderFrm.value, termOptions],
  ([frm, options]) => {
    if (!frm || !options.length) return
    if ((frm.doc[TERMS_TABLE_FIELD] ?? []).length) return
    for (const opt of options) {
      frm.add_child(TERMS_TABLE_FIELD, { term: opt.name, selected: opt.default_selected ? 1 : 0 })
    }
  },
  { immediate: true }
)

const termChecklist = computed(() => {
  const rows = quotationHeaderFrm.value?.doc?.[TERMS_TABLE_FIELD] ?? []
  const current = termOptions.value.map((opt) => ({
    key: opt.name,
    text: opt.term_text,
    row: rows.find((r) => r.term === opt.name) ?? null,
    retired: false
  }))
  if (!termOptions.value.length) return current
  // A quote saved before the client's T&C sheet (19 Oct 2026) still holds the
  // old, now-disabled terms. They print, but only enabled terms were listed,
  // so they could be neither seen nor unticked (00009: 19 of them ticked).
  // List them after the current ones, marked retired.
  const known = new Set(termOptions.value.map((opt) => opt.name))
  const retired = rows
    .filter((r) => r.term && !known.has(r.term))
    .map((r) => ({ key: r.term, text: r.term_text || r.term, row: r, retired: true }))
  return current.concat(retired)
})
const currentTerms = computed(() => termChecklist.value.filter((t) => !t.retired))
const retiredTerms = computed(() => termChecklist.value.filter((t) => t.retired))
function toggleTerm(entry) {
  if (entry.row) {
    entry.row.selected = entry.row.selected ? 0 : 1
    return
  }
  // A quote whose checklist holds only retired terms (00006 / 00009 / 00010)
  // has no row for a current term, so ticking one did nothing. Add it.
  quotationHeaderFrm.value?.add_child?.(TERMS_TABLE_FIELD, {
    term: entry.key,
    term_text: entry.text,
    selected: 1
  })
}
const termsSelectedCount = computed(() => termChecklist.value.filter((t) => t.row?.selected).length)


/**
 * The Save button in every step's footer: persists whatever is saveable right
 * now, without moving to the next step.
 *  - Every item's Costing Worksheet that isn't submitted (new ones are created
 *    as drafts, existing ones updated) -- unchanged ones are skipped.
 *  - The Quotation header (Address, Exim, Terms, currency...) once a Quotation
 *    exists. A brand-new quote has no Quotation to write to until Submit on
 *    Review creates it; its header stays in the local draft until then.
 * Nothing to save once the Quotation is submitted (`activeItemLocked`).
 */
/** The header fields that go onto the Quotation — the backend's
 *  `QUOTATION_HEADER_FIELDS` allow-list filters this again server-side. */
function quotationHeaderPayload() {
  if (!quotationHeaderFrm.value) return {}
  return pick(quotationHeaderFrm.value.doc, [
    ...TYPE_FIELDS,
    ...TAX_FIELDS,
    TAX_TABLE_FIELD,
    ...ADDRESS_FIELDS,
    ...PRICING_HEADER_FIELDS,
    ...CURRENCY_FIELDS,
    ...VALIDITY_FIELDS,
    ...EXIM_FIELDS,
    ...TERMS_FIELDS,
    ...TC_FIELDS,
    TERMS_TABLE_FIELD,
    ...PAYMENT_FIELDS,
    PAYMENT_TABLE_FIELD,
    // Fields added to a step in the backend wizard layout; the backend
    // accepts the same list (hitech_costing `configured_header_fields`).
    ...wizardLayout.editableFields(HEADER_DOCTYPE)
  ])
}

/** True while this session's Quotation is a draft that still has items to
 *  map — created by Save (header still edited on the local header frm), or
 *  reopened before Submit. Its header goes through `saveDraftQuotation` and
 *  its lines through `syncDraftQuotationItems`, not the header frm's own
 *  save. Save writes the lines too, so "has items" no longer means "mapped":
 *  an item whose worksheet has no `quotation` yet is what's still pending. */
function draftQuotationPending() {
  const header = quotationHeaderFrm.value
  if (!quotationName.value || !header || singleItemMode.value || quotationDocstatus.value === 1) return false
  if (header.is_new?.()) return true
  if (!(Array.isArray(header.doc?.items) && header.doc.items.length)) return true
  return items.value.some((item) => !item.frm.doc?.quotation)
}

/** Creates (first time) or updates the draft Quotation from the header frm —
 *  see `save_draft_quotation` in the backend's `quotation.py`. */
async function saveDraftQuotation() {
  const order = orderFrm.value?.doc ?? {}
  // Clearing Customer on a saved quotation reached the server as `null` and
  // showed a raw FrappeTypeError with its stack trace (Simran, 2 Dec 2026).
  if (!String(order.customer ?? '').trim()) {
    throw new Error('Please fill in Customer on Customer & Order — the quotation needs one.')
  }
  const name = await call('hitech_costing.quotation.save_draft_quotation', {
    customer: order.customer,
    company: order.company || items.value[0]?.frm.doc?.company || undefined,
    header: JSON.stringify(quotationHeaderPayload()),
    ...(quotationName.value ? { name: quotationName.value } : {})
  })
  if (name) quotationName.value = name
  rememberQuotationInUrl(name)
  return name
}

/** Put the draft's ID in the address bar once it has one, so a refresh (or a
 *  bookmark) reopens this quotation instead of a blank wizard -- the URL used
 *  to stay /wizard/costing-worksheet (end-to-end test, 2026-10-13). Done with
 *  history.replaceState, not the router: a route change would re-run `load()`
 *  and reset the screen mid-session. */
function rememberQuotationInUrl(name) {
  if (!name || typeof window === 'undefined') return
  const url = new URL(window.location.href)
  if (url.searchParams.get('quotation') === name) return
  url.searchParams.set('quotation', name)
  window.history.replaceState(window.history.state, '', url.toString())
}

/** Puts every saved, not-yet-mapped worksheet on the draft Quotation as a
 *  line at its current rate / qty / description, so the draft shows its
 *  items before Submit — see `sync_draft_quotation_items` in the backend's
 *  `quotation.py`. Submit then finalises those same rows. */
async function syncDraftQuotationItems() {
  if (!quotationName.value) return
  const lines = items.value
    .filter((item) => !item.frm.is_new?.() && item.frm.doc?.name && !item.frm.doc.quotation)
    .map((item) => ({
      costing_worksheet: item.frm.doc.name,
      quantity: normalizedQuantity(item),
      description: item.description || undefined
    }))
  await call('hitech_costing.quotation.sync_draft_quotation_items', {
    name: quotationName.value,
    lines: JSON.stringify(lines)
  })
}

/** A saved, unmapped worksheet whose rates were read for a date other than
 *  the Quotation Date. The backend reads rates for the draft Quotation's
 *  date (`_rate_date`), but only when the worksheet is saved -- so after the
 *  date changes, Save has to save these again, or they keep the old date's
 *  rates with no warning (Simran, 21 Dec 2026). */
function ratesStale(item) {
  const doc = item.frm?.doc
  return (
    Boolean(quotationName.value) &&
    Boolean(doc) &&
    !item.frm.is_new?.() &&
    item.frm.docstatus !== 1 &&
    !doc.quotation &&
    doc.draft_quotation === quotationName.value &&
    doc.rates_as_of !== headerTransactionDate()
  )
}

const stepSaving = ref(false)
const stepSaveError = ref('')
// The inline error sits at the foot of the step -- on the long Review page,
// well below the fold. A toast as well, so a failed Save is never missed
// (QA, 2026-11-23).
watch([stepSaveError, submitAllError], ([saveError, submitError], [prevSave, prevSubmit] = []) => {
  const message = (saveError !== prevSave && saveError) || (submitError !== prevSubmit && submitError)
  if (message) globalThis.frappe?.show_alert?.({ message, indicator: 'red' }, 8)
})
const stepSaveMessage = ref('')
let stepSaveMessageTimer = null
async function saveProgress() {
  showRequired.value = true
  if (stepSaving.value || activeItemLocked.value) return
  if (validTillError.value) {
    stepSaveError.value = validTillError.value
    return
  }
  stepSaving.value = true
  stepSaveError.value = ''
  stepSaveMessage.value = ''
  try {
    const linkError = await typedLinkError()
    if (linkError) {
      stepSaveError.value = linkError
      return
    }
    // A new quotation becomes a draft Quotation on its first Save (once a
    // customer is picked), so it has its real ID from then on.
    const headerIsLocal = Boolean(quotationHeaderFrm.value?.is_new?.())
    const firstSave = headerIsLocal && !quotationName.value && !singleItemMode.value
    if ((firstSave && orderFrm.value?.doc?.customer) || draftQuotationPending()) await saveDraftQuotation()
    const linkItems = draftQuotationPending()
    // A changed Quotation Date has to reach the draft before the worksheets
    // are costed against it; the header save after the loop still runs, so
    // the lines are re-priced from what the worksheets end up at.
    if (quotationName.value && !headerIsLocal && !linkItems && items.value.some(ratesStale)) {
      await quotationHeaderFrm.value.save()
    }
    for (const item of items.value) {
      if (item.frm.docstatus === 1) continue
      // Tie each not-yet-mapped worksheet to that draft, so reopening the
      // Quotation brings its items back. Set on `doc` directly: after a
      // worksheet's first save the SDK's `set_value` can't find it in
      // `locals` (see `debounceLiveCalculate`).
      const relink = linkItems && !item.frm.doc.quotation && item.frm.doc.draft_quotation !== quotationName.value
      if (relink) item.frm.doc.draft_quotation = quotationName.value
      const staleRates = ratesStale(item)
      if (!relink && !staleRates && !item.frm.is_new() && !item.frm.is_dirty?.()) continue
      await item.frm.save()
      try {
        markSaved(item.frm)
      } catch (e) {
        throw new Error(`${itemLabel(item, items.value.indexOf(item))}: ${e.message}`)
      }
    }
    if (linkItems) await syncDraftQuotationItems()
    if (quotationName.value && !headerIsLocal && !linkItems) await quotationHeaderFrm.value.save()
    stepSaveMessage.value = quotationName.value
      ? `Saved to ${quotationName.value}`
      : "Costing sheets saved — the quotation isn't created until you pick a customer and Save"
    clearTimeout(stepSaveMessageTimer)
    // A quotation that doesn't exist yet is exactly what was easy to miss, so
    // that message stays until the next save replaces it.
    if (quotationName.value) stepSaveMessageTimer = setTimeout(() => (stepSaveMessage.value = ''), 4000)
  } catch (e) {
    stepSaveError.value = plainError(e)
  } finally {
    stepSaving.value = false
  }
}

/** Picking a Terms and Conditions template fills Term Details with its text,
 *  rendered against the quotation the way the desk's `tc_name` trigger does
 *  (ERPNext's `get_terms_and_conditions`). Term Details stays editable after;
 *  clearing the template leaves whatever text is there, as the desk does. */
const tcError = ref('')
async function applyTermsTemplate(template) {
  const frm = quotationHeaderFrm.value
  if (!frm || !template) return
  tcError.value = ''
  try {
    const html = await call('erpnext.setup.doctype.terms_and_conditions.terms_and_conditions.get_terms_and_conditions', {
      template_name: template,
      doc: frm.doc
    })
    if (quotationHeaderFrm.value !== frm || frm.doc?.tc_name !== template) return
    frm.set_value('terms', html ?? '')
  } catch (e) {
    tcError.value = e?.message ?? String(e)
  }
}
// Watched together with the frm: a different frm means a quotation was just
// loaded (keep its own, possibly edited, text). Only a pick on the same frm
// applies the template -- including the first pick on a brand-new quote,
// whose value starts out undefined (the old `previous === undefined` guard
// skipped exactly that one, leaving Term Details empty).
watch(
  () => [quotationHeaderFrm.value, quotationHeaderFrm.value?.doc?.tc_name],
  ([frm, template], previous) => {
    if (!previous || previous[0] !== frm || previous[1] === template) return
    applyTermsTemplate(template)
  }
)

/* ── Payment Terms ─────────────────────────────────────────────────────── */
/** Picking a Payment Terms Template fills the Payment Schedule with its rows,
 *  the same as the Quotation's own "Terms" tab does in the desk (ERPNext's
 *  `get_payment_terms`). Amounts here are an estimate off the current total;
 *  ERPNext recomputes every row from each row's Invoice Portion against the
 *  real grand total on save. Clearing the template clears the schedule, and
 *  ERPNext then puts in its default single 100% row. */
/** Delivery Terms is free text, printed as typed when it names an Incoterm
 *  (quotation_print `delivery_terms_line`) -- so a typed one that differs
 *  from the Exim step's Incoterm would put two different Incoterms in front
 *  of the customer (QA, 2026-11-23). Same pattern as the backend's. */
const INCOTERM_IN_TEXT = /\b(EXW|EX[- ]?WORKS|FCA|FAS|FOB|CFR|CNF|CIF|CPT|CIP|DAP|DPU|DAT|DDP)\b/i
const deliveryIncotermConflict = computed(() => {
  const doc = quotationHeaderFrm.value?.doc ?? {}
  const match = String(doc.hitech_delivery_terms || '').match(INCOTERM_IN_TEXT)
  if (!match || !doc.incoterm) return ''
  const typed = match[1].toUpperCase().replace(/[- ]/g, '')
  const code = typed === 'EXWORKS' ? 'EXW' : typed
  return code === String(doc.incoterm).toUpperCase()
    ? ''
    : `Delivery Terms mentions ${match[1]}, but the Incoterm on Exim / Incoterms is ${doc.incoterm}. The PDF prints the Delivery Terms as typed — make them match.`
})
const paymentTermsError = ref('')
async function applyPaymentTermsTemplate(template) {
  const frm = quotationHeaderFrm.value
  if (!frm) return
  paymentTermsError.value = ''
  if (!template) {
    frm.set_value(PAYMENT_TABLE_FIELD, [])
    return
  }
  const inr = (Number(itemsSummary.value?.totalRaw) || 0) + (Number(frm.doc?.hitech_total_freight_cost) || 0)
  const rate = Number(frm.doc?.conversion_rate) || 1
  try {
    const rows = await call('erpnext.controllers.accounts_controller.get_payment_terms', {
      terms_template: template,
      posting_date: headerTransactionDate(),
      grand_total: inr / rate,
      base_grand_total: inr
    })
    if (quotationHeaderFrm.value !== frm || frm.doc?.payment_terms_template !== template) return
    frm.set_value(PAYMENT_TABLE_FIELD, [])
    for (const row of rows ?? []) frm.add_child(PAYMENT_TABLE_FIELD, row)
    frm.set_value(PAYMENT_TABLE_FIELD, frm.doc[PAYMENT_TABLE_FIELD])
  } catch (e) {
    paymentTermsError.value = e?.message ?? String(e)
  }
}
// Same frm-paired guard as the Terms template above: skip a load, apply a
// pick -- the first pick on a new quote included.
watch(
  () => [quotationHeaderFrm.value, quotationHeaderFrm.value?.doc?.payment_terms_template],
  ([frm, template], previous) => {
    if (!previous || previous[0] !== frm || previous[1] === template) return
    applyPaymentTermsTemplate(template)
  }
)
const paymentReviewRows = computed(() => {
  const doc = quotationHeaderFrm.value?.doc
  if (!doc) return []
  // Delivery Terms first, as on the step; only once the site has the custom
  // field (see `PAYMENT_FIELDS`), so an older backend shows no empty row.
  const deliveryDf = quotationHeaderFrm.value?.fields_dict?.hitech_delivery_terms?.df
  const rows = deliveryDf ? [{ label: deliveryDf.label || 'Delivery Terms', value: doc.hitech_delivery_terms || '—' }] : []
  rows.push({ label: 'Payment Terms Template', value: doc.payment_terms_template || '—' })
  const schedule = (doc[PAYMENT_TABLE_FIELD] ?? []).map(
    (r) =>
      `${r.payment_term || r.description || 'Payment'} — ${Number(r.invoice_portion) || 0}%` +
      (r.due_date ? ` · due ${formatDate(r.due_date)}` : '')
  )
  if (schedule.length) rows.push({ label: 'Payment Schedule', list: schedule })
  return rows
})

/**
 * Live freight preview for the Exim / Incoterms step — `exim.preview_freight`
 * runs the exact same `calculate_freight()` engine a real save would, against
 * a throwaway in-memory Quotation, and touches nothing server-side. This is
 * what lets the Freight Summary fields (Total Freight Cost, Freight Rate
 * Source, …) update as the estimator types, well before there's any
 * Quotation to save at all — see this step's own "Save Changes" button above,
 * which only exists once `quotationName` is set; a brand-new quotation has
 * nothing to save until the whole wizard is submitted, so without this the
 * Calculated rail would stay blank the entire time.
 *
 * `FREIGHT_PREVIEW_HEADER_FIELDS` mirrors the backend's own `HEADER_FIELDS`
 * in `exim.py` — kept in sync by hand, same as `EXIM_FIELDS` above already
 * says it must be. `customer` is in that backend list too (it biases which
 * Freight Master row wins when several match), but it deliberately isn't
 * read from `quotationHeaderFrm` like the rest: this wizard never puts a
 * `customer` field on the Quotation header frm at all — it's collected once,
 * on `orderFrm` (the Costing Worksheet's own Customer & Order step, see
 * `SHARED_STEP.fields`) — so it's read from there instead.
 */
const FREIGHT_PREVIEW_HEADER_FIELDS = [
  'incoterm',
  'hitech_region',
  // The International Freight Rate Master is matched on Customer + Freight
  // Region + the quarter of `transaction_date`; `hitech_port_of_discharge`
  // below is now only a tie-breaker between rows that already matched, not a
  // match key of its own. So this field is the one that decides whether ANY
  // international rate is found — leave it out of the payload and the preview
  // silently prices every leg at 0.
  'hitech_freight_region',
  'hitech_domestic_destination',
  'hitech_vehicle_type',
  'hitech_port_of_loading',
  'hitech_port_of_discharge',
  'hitech_mode_of_transport',
  'hitech_sector',
  'hitech_basic_freight',
  'hitech_containers_override',
  'hitech_insurance_percent',
  'hitech_insurance_value',
  'hitech_destination_inland_cost',
  'hitech_unloading_cost_at_destination',
  'hitech_import_duty_tax',
  // Currency Conversion inputs (backend Phase 2): the quote's own currency
  // (what `hitech_item_deal_value_fc` is expressed in) and the date whose
  // quarter picks the Currency Exchange Master rates for the CIF/DAP legs.
  'currency',
  'transaction_date',
  // Manual overrides, read only when the automatic path they stand in for
  // finds nothing -- see `_rate_for()`'s `override` param and
  // `_international_freight()`'s own override check in exim.py. Left out of
  // this list, the live preview silently ignores anything typed into them:
  // the override reaches a real save (the whole `quotationHeaderFrm.doc` is
  // sent then) but the Freight Summary on screen never reacts until that
  // save round-trip, which reads as "the override field does nothing".
  'hitech_cif_exchange_rate_override',
  'hitech_dap_exchange_rate_override',
  'hitech_item_exchange_rate_override',
  'hitech_total_freight_cost_override',
  'hitech_exchange_rate_override_currency'
]
/** Which fields of `preview_freight`'s result must NOT be written back.
 *
 *  Everything else in the result is applied onto `quotationHeaderFrm.doc` via
 *  `set_value` (the same idiom every other computed value in this file applies
 *  through), so the Exim step reflects it right away, exactly as if a real save
 *  had just come back from the server.
 *
 *  This used to be an allow-LIST of result fields, hand-kept in step with the
 *  backend's `PREVIEW_RESULT_FIELDS`. It drifted, twice, and the second time
 *  shipped: `hitech_fallback_freight_applied` was added to the engine but not
 *  to the list, so the preview's 0 was never applied and a quote that had
 *  previously fallen back kept showing a stale "Fallback formula" row of its
 *  old amount -- on a quote that had since matched a real master rate. The
 *  table then disagreed with its own total by exactly that amount (client
 *  report, 17 Sep 2026).
 *
 *  So it is a deny-list now, and a short one. The backend decides what it
 *  returns (`PREVIEW_RESULT_FIELDS`, derived from the engine's own
 *  `_RESET_DEFAULTS`), and everything it sends gets applied. The only thing
 *  that must be held back is a field this preview itself reads as INPUT --
 *  writing one of those would re-trigger the preview in a loop.
 */
const FREIGHT_PREVIEW_INPUT_FIELDS = new Set(FREIGHT_PREVIEW_HEADER_FIELDS)

const freightPreviewPending = ref(false)
const freightPreviewError = ref('')
/** Bumped on every `runFreightPreview()` call, and checked again once that
 *  call resolves — a slow/older request finishing after a newer one already
 *  applied its own result must never overwrite it with stale data. Simpler
 *  than snapshot-comparing the header (the header can legitimately return to
 *  an earlier value, e.g. the user undoes a change), and needs no extra
 *  state beyond a counter. */
let freightPreviewToken = 0
let freightPreviewDebounce = null

/** Rebuilt fresh at call time (not captured from whatever triggered the
 *  watcher) so a debounced call always fires against the LATEST state, not a
 *  half-second-stale snapshot from the moment typing paused. */
function buildFreightPreviewHeader() {
  const header = pick(quotationHeaderFrm.value?.doc, FREIGHT_PREVIEW_HEADER_FIELDS)
  header.customer = orderFrm.value?.doc?.customer ?? null
  // Same story as `customer`: the Costing Worksheet's own `company` (auto-
  // defaulted by the backend on save) is the one the estimator's items
  // actually carry, so it wins; the Quotation header frm's own `company`
  // (set when resuming a real Quotation) is the fallback.
  header.company = orderFrm.value?.doc?.company ?? quotationHeaderFrm.value?.doc?.company ?? null
  return header
}
/** `costing_worksheet` names that don't resolve to a real saved record yet
 *  (every not-yet-saved item) are tolerated gracefully by the backend — see
 *  `preview_freight`'s own doc comment — so there's no need to filter down to
 *  only-saved items here. Quantity comes from `itemsPricingRows`, the exact
 *  same client-side source the Items & Pricing step's own "Containers
 *  Required (est.)" preview already reads (`normalizedQuantity(item)` under
 *  the hood) — not `item.quantity` directly, which can be blank/0/negative
 *  mid-edit (see `normalizedQuantity`'s own doc comment). */
function buildFreightPreviewItems() {
  return itemsPricingRows.value.map((row) => ({ costing_worksheet: row.item.frm.doc?.name, qty: row.quantity }))
}

async function runFreightPreview() {
  if (!quotationHeaderFrm.value) return
  // A submitted Quotation's freight is final: re-running the engine on open
  // (today's quarter, today's rates) overwrote the saved figure on screen --
  // SAL-QTN-2026-00004's Review showed ₹0 freight against ₹9,64,385.19
  // saved and printed (QA, 2026-11-23).
  if (quotationName.value && quotationDocstatus.value === 1) return
  const token = ++freightPreviewToken
  freightPreviewPending.value = true
  try {
    const result = await call('hitech_costing.hitech_costing.exim.preview_freight', {
      header: buildFreightPreviewHeader(),
      items: buildFreightPreviewItems()
    })
    // A newer preview may have started (or even already applied) while this
    // one was in flight — never let an older response clobber newer input.
    if (token !== freightPreviewToken) return
    const frm = quotationHeaderFrm.value
    if (!frm || !result) return
    for (const fieldname of Object.keys(result)) {
      if (FREIGHT_PREVIEW_INPUT_FIELDS.has(fieldname)) continue
      await frm.set_value(fieldname, result[fieldname])
    }
    freightPreviewError.value = ''
  } catch (e) {
    // This fires automatically as a side effect of typing — never surface a
    // hard error to the user, just a quiet inline note (see the Exim step's
    // template). The Calculated rail simply keeps showing whatever it last
    // had.
    if (token === freightPreviewToken) freightPreviewError.value = e?.message ?? String(e)
  } finally {
    if (token === freightPreviewToken) freightPreviewPending.value = false
  }
}

/** 400ms of quiet before firing — the same debounce window (and reasoning)
 *  `scheduleDraftSave()` above uses. */
function scheduleFreightPreview() {
  clearTimeout(freightPreviewDebounce)
  freightPreviewDebounce = setTimeout(runFreightPreview, 400)
}

// Deliberately NOT gated on `activePageStep === 'exim'` or `quotationName` —
// item quantities are edited on the Items & Pricing step, and this needs to
// have already run by the time the estimator reaches Exim either way (a
// brand-new quotation has no "Save Changes" button at all to fall back on,
// see this function group's own doc comment above).
//
// One getter PER FIELD, passed to `watch()` as an array of sources, rather
// than a single getter that builds one combined object via `pick()` (the
// original approach here). Both read the same underlying reactive
// `quotationHeaderFrm.value.doc` properties, but a multi-source array watch
// is the same idiom `watchAddressDisplay()`/the Terms-checklist watcher above
// already use successfully on this exact frm — each source is its own tiny
// tracked getter, so there's no reliance on a `deep: true` traversal of a
// freshly-allocated plain object (`pick()`'s `out = {}`) to rediscover
// dependencies on every run. Keeps the failure mode this function group was
// built to avoid (a silently-dead trigger) as unlikely as possible.
watch(
  FREIGHT_PREVIEW_HEADER_FIELDS.map((fieldname) => () => quotationHeaderFrm.value?.doc?.[fieldname]),
  () => {
    if (quotationHeaderFrm.value) scheduleFreightPreview()
  }
)
watch(() => orderFrm.value?.doc?.customer, scheduleFreightPreview)
watch(() => orderFrm.value?.doc?.company, scheduleFreightPreview)
watch(() => buildFreightPreviewItems(), scheduleFreightPreview, { deep: true })
// Opening Exim / Incoterms shows current figures (Total Gross Weight read 0
// until something else re-ran the preview -- end-to-end test, 2026-10-13).
watch(activePageStep, (step) => {
  if (step === 'exim' && quotationHeaderFrm.value) scheduleFreightPreview()
})
// A Save error belongs to the page it was raised on: one about Customer stayed
// on the Costing Sheet page after Next (1 Dec 2026). The exception is "Save
// item", which saves and then moves on, so its error is shown on the next page.
let carrySaveErrorToNextPage = false
watch(activePageStep, () => {
  if (!carrySaveErrorToNextPage) stepSaveError.value = ''
  carrySaveErrorToNextPage = false
})

/** Keeps the Exim step's `hitech_region` (Domestic/Export, what the freight
 *  engine actually reads) mirroring the Customer & Order step's own `region`
 *  (`SHARED_STEP` — filled once, the same value for every item on this
 *  quotation) — see `visibleEximFields`'s own doc comment for why the Exim
 *  step no longer shows a separate control for it. `immediate: true` so a
 *  brand-new quotation picks up `region`'s own default (Domestic) right away,
 *  not only on the next change. */
watch(
  () => orderFrm.value?.doc?.region,
  (region) => {
    if (!quotationHeaderFrm.value || !region) return
    if (quotationHeaderFrm.value.doc?.hitech_region === region) return
    quotationHeaderFrm.value.set_value('hitech_region', region)
  },
  { immediate: true }
)

/** An export quote ships by sea unless someone says otherwise: fill an empty
 *  Mode of Transport with Sea on every item (it was left blank in testing,
 *  2026-10-13, so containers and sea freight never computed). Never
 *  overwrites a mode someone picked. */
watch(
  () => [orderFrm.value?.doc?.region, items.value.map((item) => item.frm)],
  ([region]) => {
    if (region !== 'Export') return
    for (const item of items.value) {
      if (item.frm?.doc && !item.frm.doc.mode_of_transport) item.frm.set_value('mode_of_transport', 'Sea')
    }
  },
  { immediate: true }
)

/** Mirrors Items & Pricing's Mode of Transport (each Costing Worksheet's own
 *  `mode_of_transport`) onto the Quotation's `hitech_mode_of_transport`, so
 *  it is chosen once, per item, and never re-entered on the Exim step. A
 *  quotation ships as one consignment, so the first item that has a mode
 *  set decides it. */
watch(
  [() => items.value.map((item) => item.frm?.doc?.mode_of_transport), () => quotationHeaderFrm.value],
  ([modes]) => {
    const header = quotationHeaderFrm.value
    const mode = modes.find(Boolean)
    if (!header || !mode || header.doc?.hitech_mode_of_transport === mode) return
    header.set_value('hitech_mode_of_transport', mode)
  },
  { immediate: true }
)

/**
 * The quote's currency: an automatic DEFAULT (the customer's own Default
 * Currency when it has one, else the currency the matched freight rate is
 * quoted in, else INR), which the estimator can override with the Currency
 * picker on Items & Pricing (client, 2026-10-19 — the picker had been
 * removed on 2026-10-12 and the value set silently).
 *
 * Rules: the default is re-applied when either input changes on a new
 * quote, but never over a value the estimator picked (`currencyPick`) —
 * until the CUSTOMER changes, which resets the pick. A saved quotation keeps
 * its currency unless the customer is changed, and a submitted one is never
 * touched. The `currency` watcher further up then looks up the rate.
 */
const customerCurrencyCache = new Map()
/** The current customer's own Default Currency ('' without one) — the third
 *  of the picker's choices, kept here so the choice list is reactive. */
const customerDefaultCurrency = ref('')
async function lookupCustomerCurrency(customer) {
  if (!customer) return ''
  if (!customerCurrencyCache.has(customer)) {
    const row = await db.get_value('Customer', customer, 'default_currency').catch(() => null)
    customerCurrencyCache.set(customer, String(row?.default_currency || '').toUpperCase())
  }
  return customerCurrencyCache.get(customer)
}
/** Which customer a saved quotation was opened with. */
const autoCurrencyBaseline = new WeakMap()
let autoCurrencyToken = 0
/** The estimator's own pick: which header frm it was made on and for which
 *  customer, so the auto default stays off it until the customer changes.
 *  Persisted in the New Quotation draft as `currencyPickedFor`. */
const currencyPick = ref({ header: null, customer: '' })
const currencyPickedByUser = (header, customer) =>
  Boolean(header) && currencyPick.value.header === header && currencyPick.value.customer === (customer || '')
// Same lock rule as `activeItemLocked`, which is declared further down and so
// can't be read by this immediate watcher during setup.
const quotationSubmitted = () => Boolean(quotationName.value) && quotationDocstatus.value === 1
watch(
  [
    () => quotationHeaderFrm.value,
    () => orderFrm.value?.doc?.customer,
    () => quotationHeaderFrm.value?.doc?.hitech_freight_currency
  ],
  async ([header, customer, freightCurrency]) => {
    const token = ++autoCurrencyToken
    if (!header) return
    // Looked up first (even on a saved or submitted quote): the picker's
    // choice list needs it whether or not the default gets applied.
    const customerCurrency = await lookupCustomerCurrency(customer)
    if (token !== autoCurrencyToken || header !== quotationHeaderFrm.value) return
    customerDefaultCurrency.value = customerCurrency
    if (quotationSubmitted()) return
    // Opening a saved quotation is not a reason to change its currency — it
    // keeps what it was saved with until the CUSTOMER changes here. Only the
    // customer: the freight currency is refilled by the live freight preview
    // right after load (it can be blank on the saved doc), so treating that
    // as a change flipped a saved USD quote to the customer's EUR default.
    // The baseline is taken once the customer is known, because `load()`
    // publishes the header before the order frm.
    if (quotationName.value && header.doc?.currency) {
      if (!customer) return
      if (!autoCurrencyBaseline.has(header)) autoCurrencyBaseline.set(header, customer)
      if (autoCurrencyBaseline.get(header) === customer) return
    }
    // A currency the estimator chose for this customer is theirs to keep.
    if (currencyPickedByUser(header, customer)) return
    const target = customerCurrency || freightCurrency || 'INR'
    if (header.doc?.currency !== target) await header.set_value('currency', target)
  },
  { immediate: true }
)

/** The Currency picker's choices (Items & Pricing): the company currency
 *  (INR), USD, and the customer's own Default Currency when it has one —
 *  deduplicated, so a USD customer sees two. The quote's current value is
 *  kept in the list when it is none of those (a saved quote whose default
 *  came from the freight rate's currency, say), or the select would show
 *  blank while the doc holds a real currency. */
const COMPANY_CURRENCY = 'INR'
const currencyChoices = computed(() =>
  [...new Set([COMPANY_CURRENCY, 'USD', customerDefaultCurrency.value, quoteCurrency.value].filter(Boolean))]
)
/** The estimator chose a currency: record the pick (so the auto default
 *  leaves it alone until the customer changes) and set it. The `currency`
 *  watcher then looks up the quarter's rate as before. */
function pickCurrency(currency) {
  const header = quotationHeaderFrm.value
  if (!header || activeItemLocked.value || !currency) return
  currencyPick.value = { header, customer: orderFrm.value?.doc?.customer || '' }
  if (header.doc?.currency !== currency) header.set_value('currency', currency)
}

/** Defaults the manual Exchange Rate's Currency to the currency the matched
 *  freight rate is quoted in (USD on most rows), so the estimator only has
 *  to type the rate. Never overwrites a currency they picked. */
watch(
  () => quotationHeaderFrm.value?.doc?.hitech_freight_currency,
  (currency) => {
    const header = quotationHeaderFrm.value
    if (!header || !currency || currency === 'INR' || header.doc?.hitech_exchange_rate_override_currency) return
    header.set_value('hitech_exchange_rate_override_currency', currency)
  },
  { immediate: true }
)

/** Keeps Freight Region (`hitech_freight_region`) in step with the selected
 *  customer's own International Freight Rate Master row(s) — the Region on
 *  that row is the one the rate was negotiated for, so it is the only value
 *  that can ever price this customer.
 *
 *  - Customer has rate rows in exactly the region already on the quote:
 *    left alone.
 *  - Current value matches none of the customer's rows (blank, or stale from
 *    a previous customer / a wrong pick): replaced with the customer's
 *    region, preferring a row for this quote's own quarter.
 *  - Customer has rows in several regions and the current value is one of
 *    them: left alone, so the estimator can still choose between them.
 *  - Customer has no rate row at all: nothing to fill from, field left as is.
 */
async function syncFreightRegionFromRateMaster() {
  const customer = orderFrm.value?.doc?.customer
  const header = quotationHeaderFrm.value
  if (!customer || !header || !live.value) return
  const rows = await db.get_list('International Freight Rate Master', {
    filters: { customer },
    fields: ['region', 'quarter', 'year'],
    limit_page_length: 0
  })
  const regions = [...new Set((rows ?? []).map((r) => r.region).filter(Boolean))]
  if (!regions.length) return
  const current = header.doc?.hitech_freight_region
  if (current && regions.includes(current)) return
  const date = new Date(header.doc?.transaction_date || todayIso())
  const quarter = `Q${Math.floor(date.getMonth() / 3) + 1}`
  const year = String(date.getFullYear())
  const thisQuarter = rows.find((r) => r.quarter === quarter && String(r.year) === year && r.region)
  header.set_value('hitech_freight_region', thisQuarter?.region || regions[0])
}
watch(
  [() => orderFrm.value?.doc?.customer, () => quotationHeaderFrm.value, () => quotationHeaderFrm.value?.doc?.transaction_date],
  syncFreightRegionFromRateMaster,
  { immediate: true }
)

/* ── Exchange rates for the quote's currency ─────────────────────────────── */
/* Was "Currency picker (top of the Exim step)" until the client spec of
   2026-09-17 removed that block. The currency control now lives on Items &
   Pricing (`ITEMS_CURRENCY_FIELDS`); everything below still runs, because
   `conversion_rate` must be filled whether or not anyone can see it, and the
   Items & Pricing Item-rate line reads these same lookups. */

/** Today as `YYYY-MM-DD`, for the exchange-rate lookups below when the
 *  header frm has no `transaction_date` yet (the SDK's autoBoot normally
 *  fills Quotation's "Today" default, but a hand-seeded draft may not). */
function todayIso() {
  const now = new Date()
  const pad = (n) => String(n).padStart(2, '0')
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
}
/** One calendar month after a `YYYY-MM-DD` date — the desk Quotation's
 *  default `valid_till` (`frappe.datetime.add_months(transaction_date, 1)`). */
function monthAfterIso(iso) {
  const [y, m, d] = iso.split('-').map(Number)
  const last = new Date(y, m + 1, 0).getDate()
  const pad = (n) => String(n).padStart(2, '0')
  const next = new Date(y, m, Math.min(d, last))
  return `${next.getFullYear()}-${pad(next.getMonth() + 1)}-${pad(next.getDate())}`
}
function headerTransactionDate() {
  return quotationHeaderFrm.value?.doc?.transaction_date || todayIso()
}

/* `conversionRateHint` was a ref rendered under the (now removed) Conversion
   Rate input, telling the estimator to type a rate by hand when neither this
   app's Currency Exchange Master nor ERPNext had one. With no such input on
   screen there is nothing to type into, so the ref went with the block rather
   than being left set-but-never-read. The same gap is still reported where it
   is actionable: the Items & Pricing Item-rate line says outright when a
   quarter has no Item rate, and `hitech_exchange_rate_flags` names every
   freight leg the engine had to cost at ₹0. */
let conversionRateToken = 0

/**
 * On a currency change: INR (the company currency) pins `conversion_rate`
 * to 1. For anything else, THIS APP'S quarterly Item rate is tried first
 * (`lookup_exchange_rate`, the same Currency Exchange Master the engine
 * uses), and only if that quarter has no row does it fall back to ERPNext's
 * native `erpnext.setup.utils.get_exchange_rate` (its own Currency Exchange
 * records, then its configured external service).
 *
 * That order matters and was the wrong way round until 2026-09-16: with no
 * `Currency Exchange` row on the site, ERPNext fetched a live market rate
 * (95.45) into this field while the Item leg used the quarterly master
 * (95.85), so one tank showed two foreign-currency prices and the customer
 * was billed at the uncontrolled one. The client confirmed the quarterly
 * rate governs; the backend applies the same rule on save.
 *
 * An existing rate is left alone — but switching from one non-INR currency to
 * another (or from INR's pinned 1) makes the old rate stale, so that case
 * clears it first and re-looks it up. `previous` is `undefined` on the very
 * first run (a resumed Quotation's saved rate must survive boot untouched).
 *
 * Still needed even though `conversion_rate` has no input anywhere in the
 * wizard any more (client spec, 2026-09-17): the value is submitted with the
 * header, and a currency picked on Items & Pricing before the Exim step has
 * ever run a freight preview would otherwise reach the Quotation at 0.
 */
watch(
  () => quotationHeaderFrm.value?.doc?.currency,
  async (currency, previous) => {
    const frm = quotationHeaderFrm.value
    if (!frm || !currency) return
    const token = ++conversionRateToken
    if (String(currency).toUpperCase() === 'INR') {
      if (Number(frm.doc.conversion_rate) !== 1) await frm.set_value('conversion_rate', 1)
      return
    }
    const switched = previous !== undefined && previous !== null && previous !== '' && previous !== currency
    if (switched) await frm.set_value('conversion_rate', 0)
    if (Number(frm.doc.conversion_rate) > 0) return
    let rate = 0
    try {
      const own = await call(
        'hitech_costing.hitech_costing.doctype.currency_exchange_master.currency_exchange_master.lookup_exchange_rate',
        { currency, purpose: 'Item', date: headerTransactionDate() }
      )
      rate = Number(own?.exchange_rate) || 0
    } catch {
      rate = 0
    }
    if (!(rate > 0)) {
      try {
        rate = Number(
          await call('erpnext.setup.utils.get_exchange_rate', {
            from_currency: currency,
            to_currency: 'INR',
            transaction_date: headerTransactionDate()
          })
        )
      } catch {
        rate = 0
      }
    }
    if (token !== conversionRateToken || quotationHeaderFrm.value !== frm) return
    // Re-check after the round trip: a rate typed by hand meanwhile, or one
    // a restored localStorage draft applied right after `currency` (see
    // `applyDraftToFrms`), must win over ERPNext's lookup.
    if (Number(frm.doc.conversion_rate) > 0) return
    // Which of the two sources the rate came from (quarterly master vs.
    // ERPNext's live lookup) used to be reported in `conversionRateHint`
    // under the Exchange Rate input. That input is gone (see this group's
    // header), so only the value itself is applied now; the freight preview
    // reasserts the quarterly Item rate over it anyway, and the Items &
    // Pricing Item-rate line is where a missing quarter is called out.
    if (rate > 0) await frm.set_value('conversion_rate', rate)
  }
)

/** A manual Exchange Rate on Items & Pricing is what the quote converts at:
 *  push it onto `conversion_rate` straight away (the freight preview and the
 *  backend apply the same rule). Clearing it falls back to the quarter's
 *  master Item rate. */
watch(itemRateOverride, (rate, previous) => {
  const frm = quotationHeaderFrm.value
  if (!frm || !quoteIsForeignCurrency.value) return
  if (rate > 0) {
    if (Number(frm.doc.conversion_rate) !== rate) frm.set_value('conversion_rate', rate)
    return
  }
  if (!previous) return
  const master = exchangeRateChips.value.find((chip) => chip.key === 'Item')?.rate
  if (master > 0) frm.set_value('conversion_rate', master)
})

/**
 * The three compact "USD CIF Q3 2026: 84.50" chips next to the currency
 * picker — one `lookup_exchange_rate` per purpose (CIF / DAP / Item) against
 * this app's own Currency Exchange Master, for the quarter the header's
 * `transaction_date` falls in. A missing quarter shows as "no rate" in red:
 * that's exactly the case where the freight engine prices that leg at 0
 * INR and sets `hitech_exchange_rate_flags` (see the warning block on the
 * Exim step), so the estimator sees it coming before the preview does.
 * Debounced/token-guarded the same way `runFreightPreview()` is.
 */
const EXCHANGE_RATE_PURPOSES = ['CIF', 'DAP', 'Item']
const exchangeRateChips = ref([])
const exchangeRateChipsPending = ref(false)
let exchangeRateToken = 0
let exchangeRateDebounce = null

function quarterLabel(result) {
  const quarter = result?.quarter
  const year = result?.year
  const q = quarter === undefined || quarter === null || quarter === '' ? '' : /^q/i.test(String(quarter)) ? String(quarter).toUpperCase() : `Q${quarter}`
  return [q, year].filter(Boolean).join(' ')
}

async function runExchangeRateLookup() {
  const currency = quoteCurrency.value
  if (!quotationHeaderFrm.value || !quoteIsForeignCurrency.value) {
    exchangeRateChips.value = []
    return
  }
  const token = ++exchangeRateToken
  exchangeRateChipsPending.value = true
  const date = headerTransactionDate()
  try {
    const results = await Promise.all(
      EXCHANGE_RATE_PURPOSES.map((purpose) =>
        call(
          'hitech_costing.hitech_costing.doctype.currency_exchange_master.currency_exchange_master.lookup_exchange_rate',
          { currency, purpose, date }
        ).catch(() => null)
      )
    )
    if (token !== exchangeRateToken) return
    exchangeRateChips.value = EXCHANGE_RATE_PURPOSES.map((purpose, i) => {
      const result = results[i]
      const rate = result?.exchange_rate
      const missing = rate === null || rate === undefined || rate === ''
      const when = quarterLabel(result) || formatDate(date)
      return {
        key: purpose,
        label: `${currency} ${purpose} ${when}`,
        when,
        rate: missing ? null : Number(rate),
        // An exchange rate is a Float on Currency Exchange Master, so it reads
        // at the site's float precision (6) — the quarter's rate is quoted to
        // more than 4 decimals often enough to matter on a CIF leg.
        value: missing ? 'no rate' : float(rate),
        missing
      }
    })
  } finally {
    if (token === exchangeRateToken) exchangeRateChipsPending.value = false
  }
}
/**
 * Every exchange rate this quote needs and doesn't have, one line each, for
 * `ExchangeRateMissingBanner`. Two sources: the quote currency's Item rate
 * (looked up here), and the freight legs' CIF / DAP rates, which only the
 * engine knows about and reports in `hitech_exchange_rate_flags`. That field
 * also carries non-rate notes (a missing freight-master row), which stay in
 * the Exim step's own flags block — only the exchange-rate lines come here.
 */
const EXCHANGE_RATE_FLAG = /^No (\w+) exchange rate for (.+?) \((.+?)\)/
const exchangeRateFlagLines = computed(() =>
  exchangeRateFlags.value
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => EXCHANGE_RATE_FLAG.test(line))
)
const missingExchangeRates = computed(() => {
  const out = []
  const chip = itemExchangeRateChip.value
  if (quoteIsForeignCurrency.value && chip?.missing) out.push(`${quoteCurrency.value} → INR (Item) for ${chip.when}`)
  for (const line of exchangeRateFlagLines.value) {
    const [, purpose, when, pair] = line.match(EXCHANGE_RATE_FLAG)
    out.push(`${pair} (${purpose}) for ${when}`)
  }
  return [...new Set(out)]
})
/** The Exim flags block keeps whatever ISN'T a missing exchange rate. */
const otherFreightFlags = computed(() =>
  exchangeRateFlags.value
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !EXCHANGE_RATE_FLAG.test(line))
    .join('\n')
)
/** "I've added it — check again": the rate was added in another tab, so ask
 *  for both lookups again rather than making the estimator reload. */
const exchangeRateRecheckPending = computed(() => exchangeRateChipsPending.value || freightPreviewPending.value)
function recheckExchangeRates() {
  runExchangeRateLookup()
  runFreightPreview()
}

/** 400ms of quiet before firing — same window as `scheduleFreightPreview()`. */
function scheduleExchangeRateLookup() {
  clearTimeout(exchangeRateDebounce)
  exchangeRateDebounce = setTimeout(runExchangeRateLookup, 400)
}
watch([() => quotationHeaderFrm.value?.doc?.currency, () => quotationHeaderFrm.value?.doc?.transaction_date], () => {
  if (quotationHeaderFrm.value) scheduleExchangeRateLookup()
})

/** The Commercials step's price cards (Aniruddha via Simran, 29 Dec 2026,
 *  "same as excel"): Total Cost of Tank and the Overhead % entered side by
 *  side, the Selling Rate they make (= Total FG Cost) across the full width,
 *  and Margin, Margin %, Total Deal Value, Total Margin, Commission and the
 *  quote's freight under it for reference. The Overhead % is the one input;
 *  the Selling Rate is calculated and is what the quote uses
 *  (`_calculate_totals` in costing_worksheet.py). These fields are drawn only
 *  on the cards: `derivedFieldnames` keeps them off the Calculated rail and
 *  `stepGridFields` off the field grid. */
const COMMERCIALS_CARD_FIELDS = new Set([
  'total_cost_of_tank_inr_kg',
  'overhead_percent',
  'total_fg_cost_inr_kg',
  'pure_margin_inr_kg',
  'deal_price_fg_inr_per_kg',
  'pure_margin_percent',
  'total_deal_value',
  'total_margin'
])

/** Whether any field in `step` is read-only for `frm` — i.e. worth its own
 *  calculated-values rail. */
function derivedFieldnames(step, frm) {
  if (!frm) return []
  return step.fields.filter(
    (fieldname) =>
      frm.fields_dict?.[fieldname]?.df?.read_only &&
      !(step.key === 'commercials' && COMMERCIALS_CARD_FIELDS.has(fieldname))
  )
}
function hasDerivedFields(step, frm) {
  return derivedFieldnames(step, frm).length > 0
}
const activeItemHasDerived = computed(
  () =>
    activeItem.value &&
    activeItemStep.value &&
    activeItemStep.value.key !== 'product' && // Effective Labour Rate rail hidden here, per request
    hasDerivedFields(activeItemStep.value, activeItem.value.frm)
)

/**
 * A Costing Worksheet's own `status` (Draft/Submitted/Quoted/Lost) no longer
 * locks editing on its own — see `_guard_against_edit_after_submit()` in
 * `costing_worksheet.py` and `docs/decisions.md`, "Costing Worksheet editable
 * until its Quotation is submitted": a worksheet already marked Quoted stays
 * editable for as long as its Quotation is still Draft. The real lock
 * boundary is that Quotation's own docstatus — mirrored here via
 * `quotationDocstatus` (set in `load()`) rather than re-deriving it from the
 * worksheet's `status` field, which would drift out of sync with the actual
 * server-side guard.
 */
const activeItemLocked = computed(() => Boolean(quotationName.value) && quotationDocstatus.value === 1)
/**
 * The "Calculated" rail's rows — formatted like `sectionRows` (fieldtype-
 * driven: ₹ currency at 4dp, Float/Percent at 6dp, see utils/format) rather
 * than `WizardStep`'s SDK controls, which bind the raw doc value straight to a
 * number input with no rounding (a step with several chained float divisions,
 * e.g. Commercials' totals, would otherwise show something like
 * "233.91004000000004" instead of "₹233.9100").
 *
 * Used to skip `sectionRows`'s `fieldState(...).visible` check outright: every
 * field `derivedFieldnames` selected was `read_only` with no `depends_on`
 * anywhere in the DocType. That's no longer true now that the container-
 * load-fit fields (`units_per_container`, `containers_required`,
 * `container_utilization_percent`) carry an Export-only `depends_on`, same
 * as the freight fields conceptually should — so this now checks visibility
 * the same safe way `sectionRows` does (catch-and-hide on any SDK hiccup,
 * rather than let a throw crash the rail).
 */
function derivedRows(frm, fieldnames) {
  if (!frm) return []
  return fieldnames
    .map((fieldname) => {
      const df = frm.fields_dict?.[fieldname]?.df
      if (!df) return null
      try {
        if (!fieldState(frm, df).visible) return null
      } catch {
        return null
      }
      let low = false
      let warning = ''
      if (
        // A Container Type is picked but nothing fits (0 either way it's
        // oriented, see costing_worksheet.py's _calculate_container_fit) --
        // flag it the same way a below-minimum margin is flagged, so 0 reads
        // as "doesn't fit" rather than "not calculated yet".
        fieldname === 'units_per_container' &&
        frm.doc?.container_type &&
        !Number(frm.doc?.[fieldname] ?? 0)
      ) {
        low = true
        warning = costingInputsError(frm, 'dimensions')
          ? "Enter the tank's dimensions first (Costing Sheet → Dimensions)"
          : "Doesn't fit this container"
      }
      return { label: df.label || fieldname, value: reviewDisplayValue(df, frm.doc?.[fieldname]), low, warning }
    })
    .filter(Boolean)
}
/**
 * The worksheet's Rate Warnings, one per line. Rates are set by quarter, and
 * the backend reads them for the job's date; when a rate was not valid on that
 * date it uses the nearest one and says so here (see `item_rates.py`). Shown
 * above every costing step, since the estimator may never open the one step a
 * given rate belongs to.
 */
const activeItemRateWarnings = computed(() =>
  String(activeItem.value?.frm?.doc?.rate_warnings ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
)

/**
 * Why the last recalculation was refused, if it was -- the DocType script
 * (`costing_worksheet.js`, `recalculate()`) keeps it on the doc as
 * `__recalc_error`. A refused pairing, say a paint make at a thickness it
 * does not sell, otherwise shows only as a passing alert while every derived
 * figure on screen stays at its last good value; this holds the reason on
 * the step until a recalculation succeeds, and `itemNext()` will not save
 * past it.
 */
const activeItemRecalcError = computed(() => String(activeItem.value?.frm?.doc?.__recalc_error ?? '').trim())

const activeItemDerivedRows = computed(() =>
  activeItem.value && activeItemStep.value
    ? derivedRows(activeItem.value.frm, derivedFieldnames(activeItemStep.value, activeItem.value.frm))
    : []
)

/** The field grid's fields for a step: the Commercials price fields are on
 *  their own cards instead (`COMMERCIALS_CARD_FIELDS`). */
function stepGridFields(step) {
  const fields = layoutFields(`item_${step.key}`, step.fields)
  return step.key === 'commercials' ? fields.filter((f) => !COMMERCIALS_CARD_FIELDS.has(f)) : fields
}

/** What the Commercials cards show, formatted. Null off that step. */
const commercialsCards = computed(() => {
  const frm = activeItem.value?.frm
  if (!frm || activeItemStep.value?.key !== 'commercials') return null
  const doc = frm.doc ?? {}
  const label = (fieldname, fallback) => frm.fields_dict?.[fieldname]?.df?.label || fallback
  return {
    costLabel: label('total_cost_of_tank_inr_kg', 'Total Cost of Tank (INR/kg)'),
    cost: money(doc.total_cost_of_tank_inr_kg),
    overheadLabel: label('overhead_percent', 'Overhead (%)'),
    overhead: doc.overhead_percent == null ? '' : Number(doc.overhead_percent),
    // The only floor: an overhead of 0% or more (29 Dec 2026).
    overheadNegative: overheadNegative(frm),
    sellingLabel: label('deal_price_fg_inr_per_kg', 'Selling Rate (INR/kg)'),
    selling: money(doc.deal_price_fg_inr_per_kg),
    fgCost: money(doc.total_fg_cost_inr_kg),
    marginLabel: label('pure_margin_inr_kg', 'Margin (INR/kg)'),
    margin: money(doc.pure_margin_inr_kg),
    marginPercent: marginPercentText(Number(doc.pure_margin_percent) || 0),
    commission: percent(Number(doc.commission_percent) || 0, 2),
    totalDealValue: moneyTotal(doc.total_deal_value),
    totalMargin: moneyTotal(doc.total_margin),
    // A worksheet priced before 23 Dec 2026 keeps its quoted rate until its
    // Overhead % is edited (`_set_pricing_basis`). Those sheets have no basis
    // stored until their first recalculation, so a blank basis on a saved
    // sheet with a rate counts too.
    keepsQuotedRate:
      doc.pricing_basis === 'Deal Price' ||
      (!doc.pricing_basis && !doc.__islocal && Number(doc.deal_price_fg_inr_per_kg) > 0),
    // The quotation's Freight & Logistics line per kg, for reference only: it
    // is not in Total FG Cost (client, 23 Dec 2026). Null until the Exim
    // step has priced it.
    quoteFreight: Number(quotationHeaderFrm.value?.doc?.hitech_freight_inr_per_kg) > 0
      ? money(quotationHeaderFrm.value.doc.hitech_freight_inr_per_kg)
      : null
  }
})

/** A below-floor overhead message from an earlier "Save item" no longer
 *  holds once the overhead has moved: show the current one, or clear it. */
watch(
  () => activeItem.value?.frm?.doc?.overhead_percent,
  () => {
    const item = activeItem.value
    if (!item?.frm || !String(item.stepError || '').startsWith('Overhead (')) return
    item.stepError = overheadError(item.frm)
  }
)

/** The overhead card's input. `set_value` runs the DocType script's change
 *  handler, which recalculates with `changed_field = overhead_percent`, so
 *  the server prices the Selling Rate from it (and refuses a negative one). */
function setOverhead(event) {
  const frm = activeItem.value?.frm
  if (!frm || activeItemLocked.value) return
  const raw = String(event?.target?.value ?? '').trim()
  const value = raw === '' ? 0 : Number(raw)
  if (!Number.isFinite(value)) return
  if (value === Number(frm.doc?.overhead_percent) && frm.doc?.pricing_basis === 'Overhead') return
  frm.set_value('overhead_percent', value)
}

/**
 * Mode of Transport / Container Type and their calculated container-load-fit
 * fields, relocated off the per-item Dimensions step onto this page-level
 * Items & Pricing step's own "Container / Logistics" sub-section (rendered
 * per active item, one at a time, below the items table — see the
 * `activePageStep === 'pricing'` template branch). Split the same
 * editable/calculated way every ITEM_STEPS step is: `CONTAINER_LOGISTICS_FIELDS`
 * feeds a `WizardStep` `exclude` pass, `CONTAINER_LOGISTICS_CALCULATED_FIELDS`
 * an `only` pass rendered through `derivedRows` below (same helper the
 * Calculated rail elsewhere in this file uses, so the "Doesn't fit this
 * container" warning still fires here).
 *
 * `standard_gap_mm` / `pallet_thickness_mm` are per-item editable overrides
 * of the Packing Settings constants (the backend defaults them from there);
 * they share the Sea-only `depends_on`, which `WizardStep` already honours,
 * and on a wide card land in one row with the two pickers (the step grid is
 * auto-fit at 230px min per column).
 */
const CONTAINER_LOGISTICS_FIELDS = ['mode_of_transport', 'container_type', 'standard_gap_mm', 'pallet_thickness_mm']
const CONTAINER_LOGISTICS_CALCULATED_FIELDS = [
  'units_per_container',
  'containers_required',
  'container_utilization_percent'
]
/**
 * Per-container Standard gap / Pallet thickness overrides -- the Costing
 * Worksheet's `container_overrides` child table (DocType "Container Load
 * Override"), one row `{ container_no, standard_gap_mm, pallet_thickness_mm }`
 * only for a container that differs from the item's own values. Every row
 * written here carries BOTH values (the untouched one prefilled with the
 * item's), so a child Float's blank-vs-0 ambiguity never matters.
 */
const CONTAINER_OVERRIDES_FIELD = 'container_overrides'
const PACKING_FIELDS = ['standard_gap_mm', 'pallet_thickness_mm']
/** Where the preview's `layout` reports each field's effective item value. */
const LAYOUT_PACKING_KEYS = { standard_gap_mm: 'gap_mm', pallet_thickness_mm: 'pallet_thickness_mm' }

function containerOverrideRows(item) {
  const rows = item?.frm?.doc?.[CONTAINER_OVERRIDES_FIELD]
  return Array.isArray(rows) ? rows : []
}

/** The item-level value a container falls back to: the worksheet field when
 *  set, else the effective value the last preview's layout used (Packing
 *  Settings). */
function itemPackingValue(item, field) {
  return numberOrNull(item?.frm?.doc?.[field]) ?? numberOrNull(item?.containerFitLayout?.[LAYOUT_PACKING_KEYS[field]])
}

/** The backend's per-container split (`preview_container_fit().containers`)
 *  when it was computed for the qty currently typed in; null when there is
 *  none or the qty has since changed (callers fall back to client math until
 *  the next preview lands). */
function usableContainerSplit(item) {
  const split = item?.containerSplit
  return Array.isArray(split) && item.containerSplitQuantity === normalizedQuantity(item) ? split : null
}

/** Containers the item's order needs: the backend split's count when usable,
 *  else ceil(qty ÷ units per container). Null unless Sea + a Container Type;
 *  0 = doesn't fit. */
function containerCountFor(item) {
  const doc = item?.frm?.doc
  if (!(doc?.mode_of_transport === 'Sea' && doc?.container_type)) return null
  const split = usableContainerSplit(item)
  if (split) return numberOrNull(item.containersRequired) ?? split.length
  const units = Number(doc.units_per_container || 0)
  return units > 0 ? Math.ceil(normalizedQuantity(item) / units) : 0
}

/**
 * The active item's order qty split across the containers it needs -- one
 * entry per container (effective gap / pallet, capacity, units loaded, free
 * slots, weight, volume fill), for the per-container table under the
 * Container / Logistics summary boxes.
 *
 * From the backend's `containers` split when the preview returned one for
 * this qty -- containers fill in order, each at its own capacity, so an
 * override can change how many are needed. Otherwise the client-side
 * `containerBreakdown()` off whatever drives Units per Container (saved load
 * plan, else the automatic layout), every container at the item's values.
 * Weight is checked against the container's max payload when it has one.
 * `shipmentUtilization` is the mean row fill = loaded tank volume ÷
 * (containers × container volume). Null unless Sea + a Container Type +
 * something actually fits.
 */
const activeContainerBreakdown = computed(() => {
  const item = activeItem.value
  const doc = item?.frm?.doc
  const layout = item?.containerFitLayout
  if (!(layout && doc?.mode_of_transport === 'Sea' && doc?.container_type)) return null
  const quantity = normalizedQuantity(item)
  const overrideNos = new Set(containerOverridesPayload(containerOverrideRows(item)).map((row) => row.container_no))
  const itemGap = itemPackingValue(item, 'standard_gap_mm')
  const itemPallet = itemPackingValue(item, 'pallet_thickness_mm')
  const split = usableContainerSplit(item)
  let rows
  if (split) {
    rows = split.map((row) => {
      const capacity = Number(row.capacity || 0)
      const loaded = Number(row.loaded || 0)
      return {
        containerNo: Number(row.container_no),
        standardGapMm: numberOrNull(row.standard_gap_mm) ?? itemGap,
        palletThicknessMm: numberOrNull(row.pallet_thickness_mm) ?? itemPallet,
        overridden: Boolean(row.overridden),
        capacity,
        loaded,
        free: numberOrNull(row.free) ?? Math.max(0, capacity - loaded),
        weightKg: Number(row.weight_kg || 0),
        utilization: Number(row.utilization_percent || 0),
        fits: row.fits !== false
      }
    })
  } else {
    const source = item.containerFitPlan ?? layout
    const units = Number(source.units_per_container || 0)
    if (!(units > 0) || !source.tank || !source.container) return null
    rows = containerBreakdown({
      quantity,
      unitsPerContainer: units,
      tank: source.tank,
      container: source.container,
      unitWeightKg: Number(doc.total_weight_kg || 0)
    }).rows.map((row) => ({
      containerNo: row.index + 1,
      standardGapMm: itemGap,
      palletThicknessMm: itemPallet,
      // Only reachable mid-qty-edit with overrides present (before the next
      // preview lands) -- keep the highlight so the row doesn't flicker.
      overridden: overrideNos.has(row.index + 1),
      capacity: units,
      loaded: row.loaded,
      free: row.free,
      weightKg: row.weightKg,
      utilization: row.utilization,
      fits: true
    }))
  }
  if (!rows.length) return null
  const maxPayloadKg =
    Number(item.containerFitPlan?.container?.max_load_kg || 0) || Number(layout.container?.max_payload_kg || 0)
  const shown = new Set(rows.map((row) => row.containerNo))
  return {
    quantity,
    containers: rows.length,
    maxPayloadKg,
    rows: rows.map((row) => ({ ...row, overweight: maxPayloadKg > 0 && row.weightKg > maxPayloadKg })),
    totalWeightKg: rows.reduce((sum, row) => sum + row.weightKg, 0),
    shipmentUtilization: rows.reduce((sum, row) => sum + row.utilization, 0) / rows.length,
    // Override rows for containers this qty doesn't need -- inert, but they'd
    // re-apply if the qty grows, so the table offers to clear them.
    unusedOverrideNos: [...overrideNos].filter((no) => !shown.has(no)).sort((a, b) => a - b)
  }
})

/** Whether the active item's per-container gap / pallet inputs are editable:
 *  not locked, and the backend's `container_overrides` table exists in meta
 *  (the SDK's null field handle reports fieldtype "Data"). */
const canEditContainerOverrides = computed(() => {
  const frm = activeItem.value?.frm
  return Boolean(
    frm && !activeItemLocked.value && frm.fields_dict?.[CONTAINER_OVERRIDES_FIELD]?.df?.fieldtype === 'Table'
  )
})
const activeItemHasContainerOverrides = computed(() =>
  Boolean(activeContainerBreakdown.value?.rows.some((row) => row.overridden))
)

/** What each gap / pallet input is showing while it has focus -- the raw
 *  typed string, so a preview re-rendering the rows (keyed by container_no)
 *  never rewrites the value or moves the caret. Cleared on blur, when the
 *  input goes back to showing the effective value. */
const containerOverrideDrafts = reactive({})
function overrideDraftKey(item, containerNo, field) {
  return `${item.key}|${containerNo}|${field}`
}
function containerOverrideInputValue(item, row, field) {
  const key = overrideDraftKey(item, row.containerNo, field)
  if (key in containerOverrideDrafts) return containerOverrideDrafts[key]
  const saved = containerOverrideRows(item).find((r) => Number(r.container_no) === row.containerNo)
  const effective = field === 'standard_gap_mm' ? row.standardGapMm : row.palletThicknessMm
  return numberOrNull(saved?.[field]) ?? effective ?? ''
}
function onContainerOverrideInput(item, containerNo, field, event) {
  containerOverrideDrafts[overrideDraftKey(item, containerNo, field)] = event.target.value
  setContainerOverride(item, containerNo, field, event.target.value)
}
function onContainerOverrideBlur(item, containerNo, field) {
  delete containerOverrideDrafts[overrideDraftKey(item, containerNo, field)]
}

/** Child-row edits don't go through `set_value`, so mark the parent dirty by
 *  hand (a normal item save then persists the table) and poke any grid. */
function touchContainerOverrides(frm) {
  frm.dirty?.()
  frm.refresh_field?.(CONTAINER_OVERRIDES_FIELD)
}

/** Writes one field of container `containerNo`'s override row: creates the
 *  row (other field prefilled with the item's value), updates it, or removes
 *  it once both values equal the item's again. A cleared input means "the
 *  item's value"; negatives clamp to 0. */
function setContainerOverride(item, containerNo, field, raw) {
  const frm = item?.frm
  if (!frm || !canEditContainerOverrides.value) return
  const itemValues = Object.fromEntries(PACKING_FIELDS.map((f) => [f, itemPackingValue(item, f)]))
  const existing = containerOverrideRows(item).find((r) => Number(r.container_no) === containerNo)
  const next = Object.fromEntries(PACKING_FIELDS.map((f) => [f, numberOrNull(existing?.[f]) ?? itemValues[f]]))
  const typed = numberOrNull(raw)
  next[field] = typed === null ? itemValues[field] : Math.max(0, typed)
  if (PACKING_FIELDS.every((f) => next[f] === itemValues[f])) {
    removeContainerOverrideRows(item, [containerNo])
  } else if (existing) {
    Object.assign(existing, next)
    touchContainerOverrides(frm)
  } else {
    frm.add_child(CONTAINER_OVERRIDES_FIELD, { container_no: containerNo, ...next })
    touchContainerOverrides(frm)
  }
  scheduleContainerFitPreview()
}

function removeContainerOverrideRows(item, containerNos) {
  const rows = item?.frm?.doc?.[CONTAINER_OVERRIDES_FIELD]
  if (!Array.isArray(rows)) return
  const drop = new Set(containerNos)
  let removed = false
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    if (drop.has(Number(rows[i].container_no))) {
      rows.splice(i, 1)
      removed = true
    }
  }
  if (!removed) return
  rows.forEach((row, i) => {
    row.idx = i + 1
  })
  touchContainerOverrides(item.frm)
}

/** "Reset" on an overridden row, and "Clear" for unused ones -- back to the
 *  item's values. */
function resetContainerOverrides(item, containerNos) {
  if (!canEditContainerOverrides.value) return
  for (const no of containerNos) {
    for (const field of PACKING_FIELDS) delete containerOverrideDrafts[overrideDraftKey(item, no, field)]
  }
  removeContainerOverrideRows(item, containerNos)
  scheduleContainerFitPreview()
}

const containerLogisticsRows = computed(() => {
  const item = activeItem.value
  if (!item) return []
  const rows = derivedRows(item.frm, CONTAINER_LOGISTICS_CALCULATED_FIELDS)
  // The stored `container_utilization_percent` is the tank design's packing
  // efficiency when the container is FULL -- identical for an order of 1
  // or 3, which reads as "broken" next to a Quantity field. Label it as
  // such, and add the figure people actually expect: the fill of the
  // containers this order needs (order qty × tank volume ÷ containers ×
  // container volume), off `activeContainerBreakdown` above -- the same
  // numbers its per-container table's totals row shows.
  const layout = item.containerFitLayout
  const doc = item.frm.doc
  if (!(layout && doc?.mode_of_transport === 'Sea' && doc?.container_type)) return rows
  const whenFull = rows.find((row) => row.label === 'Container Utilization %')
  if (whenFull) whenFull.label = 'Container Utilization % (when full)'
  // Which arrangement the figures above come from: a saved per-item load
  // plan (edited in the 3D dialog) or the automatic uniform-gap estimate.
  // (Standard gap / Pallet thickness used to be read-only rows here; they
  // are now editable fields in `CONTAINER_LOGISTICS_FIELDS`.)
  rows.push({
    label: 'Load plan',
    value: item.containerFitPlan ? 'Adjusted (saved)' : 'Automatic estimate',
    low: false,
    warning: ''
  })
  const breakdown = activeContainerBreakdown.value
  if (!breakdown) return rows
  rows.push({
    label: 'Utilization (this order)',
    value: formatPercent(breakdown.shipmentUtilization),
    low: false,
    warning: ''
  })
  return rows
})

/** Display helpers for the Container / Logistics rows and per-container
 *  table -- two-decimal %, whole-ish kg, Indian digit grouping.
 *
 *  Both deliberately stay narrow while costing figures widened to the site's
 *  4dp/6dp precision: these are packing geometry, not money. A container is
 *  "83.47% full" -- the sixth decimal of a utilization ratio is millimetres of
 *  air, and the kg here is a shipment weight, read at a glance. */
function formatPercent(value) {
  return percent(value, 2)
}
function formatKg(value) {
  return `${Number(value || 0).toLocaleString('en-IN', { maximumFractionDigits: 1 })} kg`
}

/**
 * Live container-fit preview for the Container / Logistics sub-section above
 * -- `costing_worksheet.preview_container_fit` runs the exact same
 * `compute_container_fit()` a real save's `_calculate_container_fit()` would,
 * against whatever the active item's frm currently holds, and touches no
 * document at all. Without this, `units_per_container` /
 * `container_utilization_percent` only ever reflect whatever was true the
 * last time this item's Costing Worksheet was actually saved -- picking a
 * new Container Type or nudging a dimension here would otherwise show
 * nothing new until some unrelated save happened to run, same problem
 * `runFreightPreview()` above solves for the Exim step's freight fields (see
 * that function group's own doc comment, which this one otherwise mirrors
 * closely, adapted for a PER-ITEM frm rather than one shared header frm).
 *
 * Also sends this page's Quantity and the item's `container_overrides` rows;
 * the response's `containers` / `containers_required` (the per-container
 * split) are cached on the item as `containerSplit` / `containersRequired`
 * and drive the per-container table and every Containers Required figure --
 * see `usableContainerSplit()`.
 */
const CONTAINER_FIT_PREVIEW_FIELDS = [
  'mode_of_transport',
  'container_type',
  'ext_length_mm',
  'ext_width_mm',
  'ext_height_mm',
  'total_weight_kg',
  // Per-item packing overrides -- editing either re-prices units per
  // container / utilization live, same as a dimension change.
  'standard_gap_mm',
  'pallet_thickness_mm'
]
/** What `preview_container_fit` hands back -- applied onto the active item's
 *  frm via `set_value`, same idiom `runFreightPreview()` uses. Neither
 *  overlaps `CONTAINER_FIT_PREVIEW_FIELDS` above, so applying them can't
 *  re-trigger this same preview in a loop. */
const CONTAINER_FIT_PREVIEW_RESULT_FIELDS = ['units_per_container', 'container_utilization_percent']

const containerFitPreviewPending = ref(false)
const containerFitPreviewError = ref('')
/** Bumped on every `runContainerFitPreview()` call, AND whenever the active
 *  item itself changes (see the `activeItemKey` watcher below) -- a slow
 *  response for whatever item was active when the call started must never
 *  be applied once a different item is active, exactly the same failure
 *  mode `freightPreviewToken` guards against for the (single, shared)
 *  header frm, just also triggered by an item switch here since there are
 *  several independent per-item frms in play instead of one. */
let containerFitPreviewToken = 0
let containerFitPreviewDebounce = null

async function runContainerFitPreview() {
  const item = activeItem.value
  const frm = item?.frm
  if (!frm) return
  const token = ++containerFitPreviewToken
  containerFitPreviewPending.value = true
  try {
    // Read fresh off the frm at call time (not a stale snapshot from
    // whatever triggered the watcher), same reasoning as
    // `buildFreightPreviewHeader()`'s own doc comment.
    const doc = frm.doc
    const quantity = normalizedQuantity(item)
    // `call()` JSON-serializes this object, which silently DROPS any key
    // whose value is `undefined` (unlike `null`, which still round-trips) --
    // and every one of `preview_container_fit`'s five params is a required
    // positional argument with no default, so an omitted key throws a
    // TypeError server-side instead of degrading gracefully. `?? null`
    // guarantees every key is always present, even before this item's
    // Dimensions/Volumes & Weights steps have set anything -- the backend
    // already treats a missing/falsy value as "doesn't fit yet" (see
    // `compute_container_fit`'s own doc comment), which is exactly the
    // graceful no-op this preview should degrade to in that case.
    const result = await call(
      'hitech_costing.hitech_costing.doctype.costing_worksheet.costing_worksheet.preview_container_fit',
      {
        container_type: doc?.container_type ?? null,
        ext_length_mm: doc?.ext_length_mm ?? null,
        ext_width_mm: doc?.ext_width_mm ?? null,
        ext_height_mm: doc?.ext_height_mm ?? null,
        total_weight_kg: doc?.total_weight_kg ?? null,
        // Optional overrides: null → Packing Settings default. `numberOrNull`
        // rather than bare `?? null` so a cleared input goes as null, not "".
        // The returned `layout.gap_mm` / `layout.pallet_thickness_mm` are
        // the effective values.
        standard_gap_mm: numberOrNull(doc?.standard_gap_mm),
        pallet_thickness_mm: numberOrNull(doc?.pallet_thickness_mm),
        // Per-container split inputs: always the frm's CURRENT override rows
        // ([] when none), so unsaved deletions win over the saved ones.
        quantity,
        container_overrides: containerOverridesPayload(containerOverrideRows(item)),
        // A saved item may have a saved load plan that overrides the
        // automatic estimate's units / utilization (returned as `fit_plan`).
        ...(frm.is_new() || !doc?.name ? {} : { costing_worksheet: doc.name })
      }
    )
    // A newer preview may have started -- or the active item itself may
    // have changed -- while this one was in flight; either way, never let
    // a stale response land on whichever item is active now.
    if (token !== containerFitPreviewToken || activeItem.value?.frm !== frm) return
    if (!result) return
    for (const fieldname of CONTAINER_FIT_PREVIEW_RESULT_FIELDS) {
      if (fieldname in result) await frm.set_value(fieldname, result[fieldname])
    }
    item.containerFitLayout = result.layout ?? null
    item.containerFitPlan = result.fit_plan ?? null
    // Null when the backend didn't return a split -- the client fallback
    // math takes over (see `usableContainerSplit()`).
    item.containerSplit = Array.isArray(result.containers) ? result.containers : null
    item.containersRequired = item.containerSplit ? numberOrNull(result.containers_required) : null
    item.containerSplitQuantity = quantity
    // The split / units_per_container may have just changed -- keep
    // containers_required in step (see syncContainersRequiredPreview).
    syncContainersRequiredPreview()
    containerFitPreviewError.value = ''
  } catch (e) {
    // Fires automatically as a side effect of picking a Container Type /
    // editing dimensions -- never surface a hard error, just a quiet inline
    // note (see this section's own template). The Container / Logistics
    // rows simply keep showing whatever they last had.
    if (token === containerFitPreviewToken) containerFitPreviewError.value = e?.message ?? String(e)
  } finally {
    if (token === containerFitPreviewToken) containerFitPreviewPending.value = false
  }
}

/** "View in 3D" for the Container / Logistics sub-section -- only offered
 *  once the fit is actually computable (Sea + a Container Type picked). A
 *  resumed draft, or an item whose preview hasn't fired yet, has no layout
 *  cached on it, so the click first runs the same preview the watcher would
 *  and only then opens -- the dialog draws whatever landed. */
const containerFit3DOpen = ref(false)
const canViewContainerFit3D = computed(() => {
  const doc = activeItem.value?.frm?.doc
  return Boolean(doc?.mode_of_transport === 'Sea' && doc?.container_type)
})
async function openContainerFit3D() {
  if (!activeItem.value?.containerFitLayout) {
    clearTimeout(containerFitPreviewDebounce)
    await runContainerFitPreview()
  }
  containerFit3DOpen.value = true
}
/** The active item's SAVED Costing Worksheet name -- what its load plan is
 *  stored against. Null while the item has never been saved. */
const activeItemWorksheetName = computed(() => {
  const frm = activeItem.value?.frm
  return frm && !frm.is_new() ? frm.doc?.name ?? null : null
})
/** The 3D dialog saved or reset this item's load plan -- re-run the preview
 *  right away so Units per Container / Containers Required reflect it. */
function onContainerFitPlanChanged() {
  clearTimeout(containerFitPreviewDebounce)
  runContainerFitPreview()
}

/** Same 400ms debounce window `scheduleFreightPreview()` uses. */
function scheduleContainerFitPreview() {
  clearTimeout(containerFitPreviewDebounce)
  containerFitPreviewDebounce = setTimeout(runContainerFitPreview, 400)
}

/** Keeps the REAL `containers_required` field (shown read-only in the
 *  Container / Logistics section above) live too, instead of only updating
 *  on an actual save -- the backend's own version needs a real Quotation
 *  Item's saved qty (see `_calculate_container_fit`'s doc comment), which a
 *  not-yet-submitted item doesn't have. `containerCountFor()` gives the same
 *  number the "(est.)" column shows: the backend split's count when the last
 *  preview matches the typed qty, else ceil(qty ÷ units per container) --
 *  so a qty edit updates it at once and the debounced preview then corrects
 *  it for any per-container overrides. */
function syncContainersRequiredPreview() {
  const item = activeItem.value
  if (!item) return
  const value = containerCountFor(item)
  if (value === null) return
  if (Number(item.frm.doc.containers_required || 0) !== value) item.frm.set_value('containers_required', value)
}

// One getter PER FIELD off the active item's frm, exactly the idiom
// `runFreightPreview()`'s own watcher uses (and its doc comment explains why
// this beats a single `pick()`-built object under `deep: true`) -- except
// here every getter reads through `activeItem.value` first, so the SAME
// watcher naturally re-evaluates against whichever item is currently active
// without needing a second watcher keyed off `activeItemKey` to rebuild it.
watch(
  CONTAINER_FIT_PREVIEW_FIELDS.map((fieldname) => () => activeItem.value?.frm?.doc?.[fieldname]),
  () => {
    if (activeItem.value?.frm) scheduleContainerFitPreview()
  }
)
// Quantity re-splits the order across containers (which, with per-container
// overrides, only the backend knows): sync the fallback count at once, then
// run the debounced preview for the real split. Override row edits re-run it
// too (the input handlers already schedule; this also catches edits from
// elsewhere, e.g. a grid). Both skip a bare active-item switch -- the
// `activeItemKey` / pricing-step watchers below own that.
watch(
  () => [activeItemKey.value, activeItem.value?.quantity],
  ([key], previous) => {
    syncContainersRequiredPreview()
    const doc = activeItem.value?.frm?.doc
    if (previous?.[0] !== key || !(doc?.mode_of_transport === 'Sea' && doc?.container_type)) return
    scheduleContainerFitPreview()
  }
)
watch(
  () => [activeItemKey.value, JSON.stringify(containerOverridesPayload(containerOverrideRows(activeItem.value)))],
  ([key, signature], previous) => {
    if (!previous || previous[0] !== key || previous[1] === signature) return
    if (activeItem.value?.frm) scheduleContainerFitPreview()
  }
)
// Switching the active item (via this section's own item tabs) must
// invalidate any in-flight/pending preview for whichever item was active
// before -- `runContainerFitPreview()`'s own token check above handles a
// response arriving late, but a still-*pending* debounce timer or a
// "Calculating…"/error message left over from the previous item needs
// clearing here too, so this section never shows item A's status while item
// B's fields are on screen.
watch(activeItemKey, () => {
  containerFitPreviewToken += 1
  clearTimeout(containerFitPreviewDebounce)
  containerFitPreviewPending.value = false
  containerFitPreviewError.value = ''
  // The newly active item's own containers_required may be stale (0, or
  // some other item's last-synced number) until its next edit -- refresh it
  // immediately off whatever units_per_container/quantity it already has.
  syncContainersRequiredPreview()
})
// Saving a worksheet that isn't on a Quotation yet (a draft before Submit)
// comes back with containers_required = 0: the backend reads the order qty
// off the mapped Quotation Item, and there isn't one until Submit, which
// recomputes it properly. Put the live count back whenever a save/reload
// overwrites it, so the field doesn't read 0 next to "1 container" below.
watch(
  () => [activeItem.value?.frm?.doc?.containers_required, activeItem.value?.frm?.doc?.units_per_container],
  () => syncContainersRequiredPreview()
)
// Reopening a saved quotation lands on Items & Pricing with the item's
// container fields already filled, so none of the per-field watchers above
// fire -- and the Load plan / Utilization rows, the per-container table (and
// a saved load plan's own Units per Container) stay hidden until something is
// edited or the 3D dialog is opened. Run the preview once when the step is
// shown, or the active item changes, and nothing is cached for that item yet.
watch(
  [activePageStep, activeItemKey],
  () => {
    const item = activeItem.value
    if (activePageStep.value !== 'pricing' || !item) return
    const doc = item.frm?.doc
    if (!(doc?.mode_of_transport === 'Sea' && doc?.container_type)) return
    if (item.containerFitLayout) return
    scheduleContainerFitPreview()
  },
  { immediate: true }
)

const wizardEl = ref(null)
let teardownEnhancements = null
const currentFrm = computed(() => {
  if (activePageStep.value === 'customer') return orderFrm.value
  if (activePageStep.value === 'items') return activeItem.value?.frm ?? null
  if (['address', 'exim', 'terms'].includes(activePageStep.value)) return quotationHeaderFrm.value
  return null
})
/** Text typed into a Link on the current page but never picked would save
 *  blank, or as the field's old value -- `settleTypedLinks` picks an exact
 *  match where there is one. '' when nothing is left; else why not to save. */
async function typedLinkError() {
  return typedLinksMessage(await settleTypedLinks(wizardEl.value, currentFrm.value))
}
watch(wizardEl, (el) => {
  teardownEnhancements?.()
  teardownEnhancements = el ? installFormEnhancements(el, () => currentFrm.value) : null
})
onBeforeUnmount(() => {
  teardownEnhancements?.()
  // Skips the debounce -- navigating away is exactly the moment a pending
  // write would otherwise be lost.
  flushDraftSave()
})

/** Filters `customer_address`/`shipping_address_name` on the throwaway
 *  Quotation frm to the wizard's own customer — same `frm.set_query` idiom
 *  the real Costing Worksheet client script already uses for `tank_type`.
 *
 *  `link_doctype`/`link_name` aren't fields on Address itself — they live on
 *  its child `Dynamic Link` table, so filtering them needs the child-table
 *  array form (`[["Dynamic Link", "link_doctype", "=", ...], ...]`), not a
 *  flat `{field: value}` dict (which `frappe.desk.search.search_link` reads
 *  as direct Address fields and rejects with a permission/invalid-field
 *  error). That error was thrown on every search regardless of whether a
 *  customer was set — confirmed directly against the backend. `useLinkSearch`
 *  (the SDK's Link control) treats any search error as "never break the
 *  control": it drops the results and silently closes the dropdown rather
 *  than surfacing the error, so the dropdown never visibly opened at all.
 *
 *  Also skips the filter entirely (every Address, unscoped) before a
 *  customer is picked, rather than filtering to a blank `link_name`. */
/** Which ports have an international freight rate in each Freight Region
 *  (International Freight Rate Master rows; Port itself has no region). The
 *  Port of Discharge picker offers only those ports for the region picked,
 *  so Europe no longer lists NYC/NFK/SAV (end-to-end test, 2026-10-13). */
const portsByRegion = ref({})
async function loadPortsByRegion() {
  if (!live.value) return
  try {
    const rows = await db.get_list('International Freight Rate Master', {
      fields: ['region', 'port'],
      limit_page_length: 0
    })
    const map = {}
    for (const r of rows ?? []) {
      if (!r.region || !r.port) continue
      ;(map[r.region] ||= new Set()).add(r.port)
    }
    portsByRegion.value = Object.fromEntries(Object.entries(map).map(([k, v]) => [k, [...v]]))
  } catch {
    portsByRegion.value = {}
  }
}
onMounted(loadPortsByRegion)

function portQueryScript(frappe) {
  frappe.ui.form.on(HEADER_DOCTYPE, {
    setup(frm) {
      frm.set_query('hitech_port_of_discharge', () => {
        const ports = portsByRegion.value[frm.doc?.hitech_freight_region]
        return ports?.length ? { filters: [['name', 'in', ports]] } : {}
      })
    }
  })
}

function addressQueryScript(frappe) {
  frappe.ui.form.on(HEADER_DOCTYPE, {
    setup(frm) {
      const filters = () => {
        const customer = orderFrm.value?.doc?.customer
        return customer
          ? { filters: [['Dynamic Link', 'link_doctype', '=', 'Customer'], ['Dynamic Link', 'link_name', '=', customer]] }
          : {}
      }
      frm.set_query('customer_address', filters)
      frm.set_query('shipping_address_name', filters)
    }
  })
}

/** Auto-fills the Address & Delivery step's two address fields from the
 *  customer's own default addresses — mirrors what picking a Customer does
 *  on the real Quotation form (`erpnext.utils.get_party_details`). That real
 *  endpoint also wants a Company/Posting Date this throwaway header frm
 *  doesn't carry, so this queries `Address` directly for the same "default
 *  billing / default shipping" flags instead of reusing it.
 *
 *  Only fills a field that's still empty — a resumed Quotation that already
 *  has its own (possibly non-default) address saved is left alone; this is
 *  purely for a brand-new wizard run where the fields start blank. */
/** How many addresses the picked customer has on file (null = not checked
 *  yet) -- 0 explains an empty Address step instead of leaving it blank. */
const customerAddressCount = ref(null)
watch(
  () => orderFrm.value?.doc?.customer,
  async (customer) => {
    const frm = quotationHeaderFrm.value
    customerAddressCount.value = null
    if (!customer || !frm) return
    if (frm.doc.customer_address && frm.doc.shipping_address_name) return
    try {
      const addresses = await db.get_list('Address', {
        filters: [
          ['Dynamic Link', 'link_doctype', '=', 'Customer'],
          ['Dynamic Link', 'link_name', '=', customer]
        ],
        fields: ['name', 'is_primary_address', 'is_shipping_address'],
        limit_page_length: 0
      })
      if (orderFrm.value?.doc?.customer === customer) customerAddressCount.value = addresses.length
      const billing = addresses.find((a) => a.is_primary_address) ?? addresses[0]
      const shipping = addresses.find((a) => a.is_shipping_address) ?? billing
      if (billing && !frm.doc.customer_address) await frm.set_value('customer_address', billing.name)
      if (shipping && !frm.doc.shipping_address_name) await frm.set_value('shipping_address_name', shipping.name)
    } catch {
      // Best-effort default — the step still lets the user pick manually.
    }
  }
)

/** Keeps `address_display`/`shipping_address` (the real Quotation's own
 *  read-only formatted-address text fields, shown right under the Link
 *  picker on the real desk form's Address & Contact tab) in sync with
 *  whichever address is picked — same helper core Frappe forms use
 *  (`frappe.utils.get_address_display` in address_and_contact.js), just
 *  called directly since this throwaway frm has no such built-in trigger. */
function watchAddressDisplay(linkField, displayField) {
  watch(
    () => quotationHeaderFrm.value?.doc?.[linkField],
    async (addressName) => {
      const frm = quotationHeaderFrm.value
      if (!frm) return
      if (!addressName) return void frm.set_value(displayField, '')
      try {
        const display = await call('frappe.contacts.doctype.address.address.get_address_display', {
          address_dict: addressName
        })
        await frm.set_value(displayField, display ?? '')
      } catch {
        // Leave the display field as-is — the Link value itself is still correct.
      }
    }
  )
}
watchAddressDisplay('customer_address', 'address_display')
watchAddressDisplay('shipping_address_name', 'shipping_address')

/** Deliberately omits `lockOnSubmit`: a Costing Worksheet's own docstatus
 *  does NOT lock its fields here — see `activeItemLocked` above for why
 *  (the real boundary is the Quotation's docstatus). Applying the generic
 *  desk rule ("submitted doc's fields go read_only") would stamp
 *  `df.read_only` onto every field the moment `submit_and_map` submits an
 *  item, and `WizardStep`'s `exclude` filter then drops every one of them
 *  from step 1 and every per-item step — a blank card, not a locked one. */
function itemScripts(doctype) {
  return [
    nativeClientScripts(doctype),
    renderTextEditorsAsHtml(doctype),
    hideEmptyReadOnlyFields(doctype),
    hideNamingSeries(doctype),
    installWorkflowActions(doctype, { stateField: 'status' })
  ]
}

/** Every frm booted here — orderFrm, quotationHeaderFrm, every item — goes
 *  through this same sequence, matching what the single-frm wizard always did. */
async function bootFrm(doctype, { name = null, initialDoc = null, scripts = [] } = {}) {
  const result = await useFrmRemote({
    transport: call,
    metaFetcher,
    doctype,
    name,
    // A hand-built initialDoc has no `docstatus` of its own -- unlike a doc
    // loaded from the server, or one `frappe.model.get_new_doc()` would build
    // in real Desk, it stays `undefined` rather than the real Frappe model's
    // `0` for an unsaved draft. Every `docstatus === 0` guard anywhere in any
    // client script (this app's own `costing_worksheet.js` RECALC_FIELDS
    // handlers included — `recalculate()`'s very first line) then silently
    // no-ops forever, since `undefined !== 0`: no error, no network call,
    // nothing — exactly the bug behind Effective Labour Rate staying blank.
    // Default it here, once, rather than in every initialDoc literal.
    initialDoc: initialDoc ? { docstatus: 0, ...initialDoc } : initialDoc,
    autoBoot: true,
    scripts
  })
  installRouting(router, result.frappe)
  installDeskApis(result.frappe, router)
  await restoreOnloadCustomButtons(result.frm)
  installAmend(result.frm, router)
  if (doctype === DOCTYPE) debounceLiveCalculate(result.frm)
  return coerceTableFields(result.frm)
}

function uid() {
  return globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`
}

/**
 * Steps navigable right away. A brand-new item starts locked to step 0, same
 * as always — but an EXISTING worksheet (resumed from a Quotation, or opened
 * by name) already has data sitting in every step it previously got through,
 * regardless of its current `status`. Walk the steps in order, unlocking
 * each as long as the one before it is complete, so reopening an
 * already-Quoted item lands with every filled-in step (Dimensions, Volumes,
 * Paint System, Complexity, Commercials…) directly clickable instead of
 * relocked to just Product Line.
 */
function initialUnlockedSteps(frm) {
  if (frm.is_new()) return new Set([0])
  return stepsUnlockedByData(frm)
}
/** The walk itself, without `initialUnlockedSteps`' new-doc short-circuit —
 *  a duplicated item is new but already carries every step's data. */
function stepsUnlockedByData(frm) {
  const unlocked = new Set([0])
  for (let i = 0; i < ITEM_STEPS.length; i++) {
    unlocked.add(i)
    if (!stepIsComplete(frm, ITEM_STEPS[i], fieldState)) break
  }
  return unlocked
}

/**
 * One wizard item around a Costing Worksheet frm.
 *
 * `line` is that worksheet's existing Quotation Item row when the wizard is
 * resuming a saved Quotation. Quantity and Description live on that row, not
 * on the worksheet, so without it a saved Quotation reopens at quantity 1 --
 * and every per-quantity figure (final amount, Containers Required,
 * Utilization (this order), the per-container split and the 3D view) would be
 * worked out for a single tank instead of what was actually ordered.
 */
function makeItem(frm, key, line = null) {
  // Quotations made before per-unit pricing (SAL-QTN-2026-00001/00002) carry
  // one line priced per kg: qty = the tank's weight in Kg, rate = ₹/kg. That
  // line is ONE tank -- read as 9,350 units it multiplied the whole deal
  // value by 9,350 on the Review screen (QA, 2026-11-23).
  const perKgLine = /^kgs?$/i.test(String(line?.uom ?? '').trim())
  const orderedQty = perKgLine ? 1 : Number(line?.qty)
  return shallowReactive({
    key,
    frm,
    activeStepIndex: 0,
    unlockedSteps: initialUnlockedSteps(frm),
    stepError: '',
    saving: false,
    // Costing Worksheet is not a submittable DocType (no `is_submittable` in
    // its JSON -- see `submit_worksheet`'s own docstring), so `frm.docstatus`
    // is 0 on every worksheet that has ever existed. Seeding this from
    // docstatus meant `submitAll()`'s "already succeeded, skip it" guard
    // could never fire, and resuming a mapped Quotation re-submitted a
    // worksheet the backend had already mapped -- `submit_and_map` requires
    // status Draft, so it threw "Cannot submit a worksheet with status
    // Quoted" and the item showed as Failed. `quotation`/`status` are the
    // real signal: `map_to_quotation` db_sets both together.
    submitState: frm.doc?.quotation || frm.doc?.status === 'Quoted' ? 'succeeded' : 'pending',
    submitError: '',
    // Wizard-only overrides for this item's Quotation line — not Costing
    // Worksheet fields, just carried through to `submit_and_map`. Quantity
    // lets one costed design price multiple units of the same job; Description
    // overrides the backend's auto-generated line text when set.
    quantity: Number.isFinite(orderedQty) && orderedQty > 0 ? orderedQty : 1,
    description: line?.description ? String(line.description) : '',
    // Last `preview_container_fit().layout` for this item -- what the
    // "View in 3D" container dialog draws. Wizard-only, never persisted.
    containerFitLayout: null,
    // `preview_container_fit().fit_plan` -- this item's saved, non-stale,
    // fitting Container Fit Plan payload when one drives the figures, else
    // null. Wizard-only cache; the plan itself lives server-side.
    containerFitPlan: null,
    // `preview_container_fit().containers` / `.containers_required` -- the
    // backend's per-container split (honours `container_overrides`) and the
    // qty it was computed for; see `usableContainerSplit()`. Wizard-only.
    containerSplit: null,
    containersRequired: null,
    containerSplitQuantity: null
  })
}

/** Add another product line — a fresh Costing Worksheet frm, seeded with
 *  whatever Customer & Order already has. `seedDoc` (Tank Type from the
 *  `/quotation/new` picker) only ever applies to the very first item.
 *
 * `initialDoc.name` is stamped with a unique placeholder rather than left to
 * default to "New Costing Worksheet": several unsaved Costing Worksheet frms
 * are alive at once here (orderFrm plus every item), and the installed SDK's
 * `set_value`/`get_doc` key a doc by (doctype, name) — two simultaneously-open
 * docs sharing that default name silently orphan one frm's `.doc` reference
 * the moment the second one boots, so edits on the first stop landing
 * anywhere `save()`/`submit_and_map()` would see. A throwaway placeholder
 * name is never sent anywhere meaningful: the real backend autoname always
 * replaces it on `save()`. */
async function addItem(seedDoc) {
  const key = uid()
  const shared = orderFrm.value ? pick(orderFrm.value.doc, SHARED_FIELDNAMES) : {}
  const initialDoc = { doctype: DOCTYPE, name: `New Costing Worksheet (${key})`, ...shared }
  const frm = await bootFrm(DOCTYPE, { initialDoc, scripts: itemScripts(DOCTYPE) })
  // `seedDoc` goes through `set_value`, not the `initialDoc` merge above:
  // `boot-frm.ts` builds a new doc as a plain object merge
  // (`{ ...defaults, ...initialDoc }`), which lands the raw value on
  // `frm.doc` but never runs the field's own change trigger — exactly the
  // "silently no-ops forever" trap `bootFrm()`'s own comment on `docstatus`
  // describes. Tank Type's trigger is what derives Labour Rate for
  // this step, so seeding it that way leaves those blank until the estimator
  // re-touches the field by hand. `applyMappedDoc` in mappedDoc.js hits the
  // same trap and already solves it the same way.
  for (const [fieldname, value] of Object.entries(seedDoc ?? {})) {
    if (fieldname === 'doctype' || fieldname === 'name') continue
    await frm.set_value(fieldname, value)
  }
  const item = makeItem(frm, key)
  items.value = [...items.value, item]
  activeItemKey.value = item.key
  return item
}

/** Never-saved item: drop client-side. Saved-but-unsubmitted: confirm, then a
 *  real server-side delete (otherwise it leaks an orphan Draft). Submitted:
 *  never offered — the Remove control is hidden for those in the template. */
function removeItem(key) {
  const item = items.value.find((i) => i.key === key)
  if (!item || item.frm.docstatus === 1) return

  const drop = () => {
    const wasActive = activeItemKey.value === key
    items.value = items.value.filter((i) => i.key !== key)
    if (wasActive) activeItemKey.value = items.value.at(-1)?.key ?? null
  }

  if (item.frm.is_new()) {
    drop()
    return
  }
  confirm(`Delete this draft costing sheet (${item.frm.doc.name})? This cannot be undone.`, async () => {
    try {
      await item.frm.frappe.call('frappe.client.delete', { doctype: DOCTYPE, name: item.frm.doc.name })
      drop()
    } catch (e) {
      error.value = plainError(e)
    }
  })
}

/**
 * Local autosave/restore for a brand-new "New Quotation" session only (no
 * `props.name`/`props.quotation` -- see `load()`'s innermost `else` branch).
 * Nothing here saves before that item's own Commercials step, and the header
 * frm never saves at all before `submitAll()` succeeds -- see this file's own
 * top-of-file doc comment -- so navigating away mid-way (e.g. to the sidebar)
 * lost every field typed so far. This mirrors the fields that flow into
 * `submitAll()`'s own `header` object plus `SHARED_STEP`, into
 * `localStorage`, and offers to restore them the next time `/quotation/new`
 * boots with the exact same (still-unsaved) shape found.
 *
 * A single fixed key, not one per draft: the app only ever has one
 * "in-progress, not-yet-saved-anywhere" New Quotation session open at a time
 * (there's no way to have two `/quotation/new` tabs mid-flow both wanting to
 * be resumed independently -- and if there were, the second would just
 * overwrite the first's autosave, same as it would overwrite the first's own
 * unsaved browser state today).
 */
const DRAFT_STORAGE_KEY = 'hitech-costing:quotation-draft'
const DRAFT_HEADER_FIELDS = [
  ...TYPE_FIELDS,
  'hitech_item_exchange_rate_override',
  ...TAX_FIELDS,
  ...ADDRESS_FIELDS,
  ...PRICING_HEADER_FIELDS,
  ...CURRENCY_FIELDS,
  ...VALIDITY_FIELDS,
  ...EXIM_FIELDS,
  ...TERMS_FIELDS,
  ...TC_FIELDS,
  TAX_TABLE_FIELD,
  TERMS_TABLE_FIELD,
  ...PAYMENT_FIELDS,
  PAYMENT_TABLE_FIELD
]
// Table fields (`volumes`, `complexity_ratings`) are deliberately excluded --
// restoring a Table field means rebuilding its rows one at a time via
// `add_child` (see the Terms checklist watcher above), and an item that's
// still on an early step this early in its life rarely has rows worth that
// extra risk. Everything else on the per-item steps is a plain scalar,
// same as `SHARED_FIELDNAMES` below.
const DRAFT_ITEM_FIELDS = [...new Set(ITEM_STEPS.flatMap((step) => step.fields))]

/** Which draft (if any) the current session autosaves/restores:
 *   - 'new' — the brand-new `/quotation/new` path, unchanged from before.
 *   - 'resume' — reopening a single existing, not-yet-submitted worksheet by
 *     name (see `load()`'s `singleItemMode` branch). Originally skipped on
 *     the theory that a resumed worksheet's fields are already backed by a
 *     real record, so "there's nothing at risk" -- true for whatever was
 *     last *saved*, but not for edits made *after* reopening it and before
 *     the next "Save item": those live only in this tab's `frm.doc`, same as
 *     a brand-new item's fields, and vanish just as silently on an
 *     accidental navigate-away or refresh. Keyed per-worksheet (see
 *     `currentDraftKey()`) rather than sharing 'new' mode's single fixed
 *     key, since unlike "one new quotation in flight", several different
 *     existing worksheets can each have their own stale unsaved edits
 *     waiting across different visits. */
const draftMode = ref(null) // null | 'new' | 'resume'

function readDraft(key) {
  if (!key) return null
  try {
    const raw = globalThis.localStorage?.getItem(key)
    return raw ? JSON.parse(raw) : null
  } catch {
    return null
  }
}
function writeDraft(key, snapshot) {
  if (!key) return
  try {
    globalThis.localStorage?.setItem(key, JSON.stringify(snapshot))
  } catch {
    // Private mode or storage disabled -- the wizard still works for this
    // session, it just won't survive a navigate-away-and-back.
  }
}
function clearDraft(key) {
  if (!key) return
  try {
    globalThis.localStorage?.removeItem(key)
  } catch {
    // ditto
  }
}
/** The storage key for whichever draft `draftMode` currently points at, or
 *  `null` when neither applies (nothing to autosave/restore). 'resume' is
 *  keyed by the worksheet's own name so reopening a DIFFERENT worksheet
 *  later never offers to restore the wrong one's leftover draft. */
function currentDraftKey() {
  if (draftMode.value === 'new') return DRAFT_STORAGE_KEY
  if (draftMode.value === 'resume' && props.name) return `${DRAFT_STORAGE_KEY}:worksheet:${props.name}`
  return null
}

/** One-shot signal set by `QuotationNewView.vue`'s "Resume" button on the
 *  draft banner there — when present, the user already explicitly chose to
 *  restore, so skip asking again via `confirmAsync()` below. Read-once (the
 *  flag is removed as soon as it's checked) so a later brand-new session
 *  reached some other way still gets the normal prompt. */
const DRAFT_RESUME_FLAG = 'hitech-costing:quotation-draft-resume'
function takeDraftResumeFlag() {
  try {
    const flagged = globalThis.sessionStorage?.getItem(DRAFT_RESUME_FLAG) === '1'
    globalThis.sessionStorage?.removeItem(DRAFT_RESUME_FLAG)
    return flagged
  } catch {
    return false
  }
}

/** `confirm()` is callback-based (Yes/No), not a Promise -- wrap it once so
 *  `load()` can just `await` the user's choice like everything else here. */
function confirmAsync(message) {
  return new Promise((resolve) => confirm(message, () => resolve(true), () => resolve(false)))
}

/** Non-Table fields only -- see `DRAFT_ITEM_FIELDS`'s comment. */
function itemDraftFields(frm) {
  const out = {}
  for (const fieldname of DRAFT_ITEM_FIELDS) {
    if (frm.fields_dict?.[fieldname]?.df?.fieldtype === 'Table') continue
    out[fieldname] = frm.doc?.[fieldname]
  }
  return out
}

function buildDraftSnapshot() {
  return {
    savedAt: new Date().toISOString(),
    // The draft Quotation the first Save created, if any.
    quotationName: quotationName.value,
    order: orderFrm.value ? pick(orderFrm.value.doc, SHARED_FIELDNAMES) : null,
    header: quotationHeaderFrm.value ? pick(quotationHeaderFrm.value.doc, DRAFT_HEADER_FIELDS) : null,
    // The customer the estimator picked `header.currency` for, if they did:
    // restoring the draft re-runs the auto-currency default, which must not
    // undo that pick (see `currencyPick`).
    currencyPickedFor: currencyPickedByUser(quotationHeaderFrm.value, orderFrm.value?.doc?.customer)
      ? orderFrm.value?.doc?.customer || null
      : null,
    // Every item, in order. A saved one (Save pressed, so it's a real
    // Costing Worksheet now) is kept by name and reloaded from the server on
    // restore; it used to be dropped from the draft entirely, so restoring
    // gave a blank "Item 1" while the saved worksheet sat orphaned.
    items: items.value.map((item) => ({
      savedName: item.frm.is_new() ? null : item.frm.doc.name,
      fields: itemDraftFields(item.frm),
      quantity: item.quantity,
      description: item.description,
      activeStepIndex: item.activeStepIndex
    }))
  }
}

/** 'resume' mode's own field list -- `DRAFT_ITEM_FIELDS` alone misses
 *  `SHARED_STEP.fields` (customer/rating/region), which a resumed worksheet
 *  edits through this SAME frm (`orderFrm === item.frm` in `singleItemMode`,
 *  see `load()`'s doc comment there) just as unsaved as anything on the
 *  per-item steps. */
const RESUME_DRAFT_FIELDS = [...new Set([...SHARED_STEP.fields, ...DRAFT_ITEM_FIELDS])]
function resumeItemDraftFields(frm) {
  const out = {}
  for (const fieldname of RESUME_DRAFT_FIELDS) {
    if (frm.fields_dict?.[fieldname]?.df?.fieldtype === 'Table') continue
    out[fieldname] = frm.doc?.[fieldname]
  }
  return out
}
/** 'resume' mode only ever has the one worksheet `load()` opened by name --
 *  no order/header capture needed (Address & Delivery / Terms save through
 *  their own explicit "Save Changes" button, not this autosave). */
function buildResumeDraftSnapshot() {
  const item = items.value[0]
  if (!item) return null
  return {
    savedAt: new Date().toISOString(),
    resumeName: props.name,
    fields: resumeItemDraftFields(item.frm),
    quantity: item.quantity,
    description: item.description,
    activeStepIndex: item.activeStepIndex
  }
}
function currentDraftSnapshot() {
  return draftMode.value === 'resume' ? buildResumeDraftSnapshot() : buildDraftSnapshot()
}

let draftSaveTimer = null
/** Whether a write should actually happen right now -- checked both when
 *  scheduling (skip arming a timer at all when there's nothing to autosave)
 *  and again inside the timer callback itself: `submitAll()` can flip
 *  `quotationName`/`draftMode` mid-debounce (the real Quotation now exists,
 *  `clearDraft()` already ran) -- without re-checking at fire time, a timer
 *  armed just before submit would silently resurrect the draft it just
 *  cleared a few hundred ms later. 'resume' has no equivalent "session is
 *  now done" signal the way 'new' mode's `quotationName` is -- explicit
 *  `clearDraft()` calls right after a real save (see `itemNext()`,
 *  `submitAll()`) keep it from going stale instead.*/
function shouldPersistDraft() {
  // A draft Quotation created by Save doesn't end 'new' mode -- items not
  // yet mapped onto it still live only here until Submit.
  if (draftMode.value === 'new') return submitPhase.value !== 'done' && (!quotationName.value || draftQuotationPending())
  return draftMode.value === 'resume'
}
/** Debounced so a fast typist doesn't hit `localStorage.setItem` on every
 *  keystroke -- 400ms of quiet is plenty for data this size. */
function scheduleDraftSave() {
  if (!shouldPersistDraft()) return
  clearTimeout(draftSaveTimer)
  draftSaveTimer = setTimeout(() => {
    if (shouldPersistDraft()) writeDraft(currentDraftKey(), currentDraftSnapshot())
  }, 400)
}
/** Skips the debounce -- used right before the draft matters most (unmount). */
function flushDraftSave() {
  clearTimeout(draftSaveTimer)
  if (shouldPersistDraft()) writeDraft(currentDraftKey(), currentDraftSnapshot())
}

/** Applies a restored draft onto the frms `load()` just booted for a brand-new
 *  session -- `set_value` throughout, not a plain object merge, for the same
 *  reason `addItem()`'s own `seedDoc` loop does (see its comment): a merge
 *  lands the raw value but skips the field's change trigger, leaving derived
 *  fields (Labour Rate off Tank Type, address display text, etc.)
 *  blank until the estimator re-touches the field by hand. `items[0]` already
 *  exists (this runs after `addItem(seed)`); any further draft items create
 *  their own tab first. */
async function applyDraftToFrms(draft) {
  if (draft.quotationName) {
    const row = await db.get_value('Quotation', draft.quotationName, 'docstatus').catch(() => null)
    if (row && Number(row.docstatus) === 0) quotationName.value = draft.quotationName
  }
  // Before the customer goes on: the auto-currency watcher fires on it, and
  // the pick guard must already be in place for the draft's currency to win.
  if (draft.currencyPickedFor && draft.currencyPickedFor === draft.order?.customer && quotationHeaderFrm.value) {
    currencyPick.value = { header: quotationHeaderFrm.value, customer: draft.currencyPickedFor }
  }
  for (const [fieldname, value] of Object.entries(draft.order ?? {})) {
    if (value === undefined) continue
    await orderFrm.value.set_value(fieldname, value)
  }
  for (const [fieldname, value] of Object.entries(draft.header ?? {})) {
    if (value === undefined) continue
    await quotationHeaderFrm.value.set_value(fieldname, value)
  }
  const draftItems = draft.items ?? []
  for (let i = 0; i < draftItems.length; i++) {
    const { savedName, fields = {}, quantity, description, activeStepIndex } = draftItems[i]
    let target
    if (savedName) {
      let frm = null
      try {
        frm = await bootFrm(DOCTYPE, { name: savedName, scripts: itemScripts(DOCTYPE) })
      } catch {
        // Deleted since the draft was written -- skip rather than fail the restore.
        continue
      }
      target = makeItem(frm, uid())
      if (i === 0 && items.value[0]?.frm.is_new()) {
        items.value = [target, ...items.value.slice(1)]
        activeItemKey.value = target.key
      } else {
        items.value = [...items.value, target]
      }
    } else {
      target = i === 0 ? items.value[0] : await addItem()
    }
    if (!target) continue
    for (const [fieldname, value] of Object.entries(fields)) {
      if (value === undefined) continue
      await target.frm.set_value(fieldname, value)
    }
    if (typeof quantity === 'number') target.quantity = quantity
    if (typeof description === 'string') target.description = description
    if (typeof activeStepIndex === 'number') {
      target.unlockedSteps = initialUnlockedSteps(target.frm)
      target.unlockedSteps.add(activeStepIndex)
      target.activeStepIndex = activeStepIndex
    }
  }
}

/** 'resume' mode's counterpart to `applyDraftToFrms` -- only ever one item,
 *  already loaded from the server by `load()`'s `singleItemMode` branch
 *  before this runs, so no `addItem()` needed. */
async function applyResumeDraft(draft) {
  const item = items.value[0]
  if (!item) return
  for (const [fieldname, value] of Object.entries(draft.fields ?? {})) {
    if (value === undefined) continue
    await item.frm.set_value(fieldname, value)
  }
  if (typeof draft.quantity === 'number') item.quantity = draft.quantity
  if (typeof draft.description === 'string') item.description = draft.description
  if (typeof draft.activeStepIndex === 'number') {
    item.unlockedSteps = initialUnlockedSteps(item.frm)
    item.unlockedSteps.add(draft.activeStepIndex)
    item.activeStepIndex = draft.activeStepIndex
  }
}

async function load() {
  loading.value = true
  error.value = ''
  orderFrm.value = null
  quotationHeaderFrm.value = null
  items.value = []
  activeItemKey.value = null
  quotationName.value = null
  quotationDocstatus.value = 0
  submitPhase.value = 'idle'
  submitAllError.value = ''
  draftMode.value = null
  duplicatedFrom.value = null

  if (!live.value) {
    error.value = 'No Frappe backend configured. Set VITE_FRAPPE_URL in .env to use the wizard.'
    loading.value = false
    return
  }

  try {
    // Parked by `duplicateQuotation()` just before it routed here; only a
    // bare `/wizard/costing-worksheet` (a brand-new session) can take it.
    const duplicate = props.quotation || props.name ? null : takePendingDoc(DUPLICATE_SEED_KEY)
    if (duplicate) {
      await loadDuplicate(duplicate)
    } else if (props.quotation) {
      // Resuming an existing Quotation — boot its REAL header frm (not a
      // throwaway) so Taxes/Address/Terms show what's actually staged, then
      // discover every Costing Worksheet already mapped onto it and load each
      // as its own item, reusing the exact per-item boot/makeItem machinery
      // every other path here already uses.
      quotationHeaderFrm.value = await bootFrm(HEADER_DOCTYPE, {
        name: props.quotation,
        scripts: [addressQueryScript, portQueryScript]
      })
      quotationName.value = props.quotation
      quotationDocstatus.value = quotationHeaderFrm.value.doc.docstatus ?? 0

      const mapped = await db.get_list(DOCTYPE, {
        filters: { quotation: props.quotation },
        fields: ['name'],
        limit_page_length: 0
      })
      // Saved under this draft by the wizard's Save but not mapped yet --
      // Submit maps them onto it.
      const pending = await db.get_list(DOCTYPE, {
        filters: { draft_quotation: props.quotation, quotation: ['is', 'not set'] },
        fields: ['name'],
        order_by: 'creation asc',
        limit_page_length: 0
      })
      const linked = [...mapped, ...pending.filter((row) => !mapped.some((m) => m.name === row.name))]
      // The header frm above already loaded the Quotation with its child
      // rows, so each worksheet's ordered quantity and line description are
      // in hand -- no extra round trip, and no reopening at quantity 1.
      const orderedLines = Array.isArray(quotationHeaderFrm.value.doc?.items)
        ? quotationHeaderFrm.value.doc.items
        : []
      const unloaded = orderedLines.filter(
        (line) => line?.costing_worksheet && !linked.some((row) => row.name === line.costing_worksheet)
      )
      if (unloaded.length) {
        const owners = await db.get_list(DOCTYPE, {
          filters: { name: ['in', unloaded.map((line) => line.costing_worksheet)] },
          fields: ['name', 'quotation'],
          limit_page_length: 0
        })
        lockedLines.value = unloaded.map((line) => ({
          idx: line.idx,
          worksheet: line.costing_worksheet,
          quotation: owners.find((row) => row.name === line.costing_worksheet)?.quotation || ''
        }))
      }
      for (const row of linked) {
        const frm = await bootFrm(DOCTYPE, { name: row.name, scripts: itemScripts(DOCTYPE) })
        const line = orderedLines.find((entry) => entry?.costing_worksheet === row.name) ?? null
        items.value = [...items.value, makeItem(frm, uid(), line)]
      }
      // A draft saved before any costing sheet could be (Save needs a Tank
      // Type) has none to load, and the page renders nothing without
      // `orderFrm` -- so start its first item here, from what the draft holds.
      if (!items.value.length && quotationDocstatus.value === 0) {
        const quote = quotationHeaderFrm.value.doc
        orderFrm.value = await bootFrm(DOCTYPE, {
          initialDoc: {
            doctype: DOCTYPE,
            name: `New Costing Worksheet (order-${uid()})`,
            customer: quote.party_name,
            company: quote.company,
            region: quote.hitech_region
          },
          scripts: itemScripts(DOCTYPE)
        })
        await addItem()
        activePageStep.value = 'customer'
        return
      }
      orderFrm.value = items.value[0]?.frm ?? null
      activeItemKey.value = items.value[0]?.key ?? null
      // Opened from the Quotation list — land on the summary, not back in
      // the middle of item entry. `unlockedPageIndexes` above is derived
      // from the loaded data (shared step complete + at least one item), so
      // an existing Quotation always has 'review' unlocked by this point.
      activePageStep.value = 'review'
    } else {
      // Set by `/quotation/new`'s Type cards (Tank/Radiator) via
      // seedPendingDoc('Quotation', ...) — see QuotationNewView.vue. Falls
      // back to "Tank" when the wizard is opened some other way (e.g.
      // directly via URL), since that's still the only real flow either
      // Type runs through (see TYPE_FIELDS in costingWorksheetWizard.js).
      const headerSeed = takePendingDoc(HEADER_DOCTYPE)
      quotationHeaderFrm.value = await bootFrm(HEADER_DOCTYPE, {
        // `transaction_date` has a real "Today" default on the Quotation
        // DocType itself, but a hand-seeded `initialDoc` here doesn't reliably
        // pick that up (see `todayIso()`'s own doc comment) — without this the
        // Exim step's Date control showed blank until the estimator picked one
        // by hand, even though every exchange-rate/freight-quarter lookup
        // already silently fell back to today anyway via `headerTransactionDate()`.
        initialDoc: {
          doctype: HEADER_DOCTYPE,
          custom_type: 'Tank',
          transaction_date: todayIso(),
          valid_till: monthAfterIso(todayIso()),
          ...headerSeed
        },
        scripts: [addressQueryScript, portQueryScript]
      })

      if (props.name) {
        // Resuming/editing one existing worksheet — single-item mode. The same
        // frm serves double duty as both `orderFrm` (it already has real
        // customer/company/etc.) and the sole item.
        const frm = await bootFrm(DOCTYPE, { name: props.name, scripts: itemScripts(DOCTYPE) })
        orderFrm.value = frm
        const item = makeItem(frm, uid())
        items.value = [item]
        activeItemKey.value = item.key
        quotationName.value = frm.doc.quotation || null
        // `quotationHeaderFrm` here is a throwaway new Quotation, not this
        // item's real one — its docstatus tells us nothing, so fetch the
        // actual linked Quotation's.
        quotationDocstatus.value = quotationName.value
          ? (await db.get_value('Quotation', quotationName.value, 'docstatus'))?.docstatus ?? 0
          : 0
        activePageStep.value = 'items'

        // See `draftMode`'s doc comment: reopening this worksheet doesn't
        // mean nothing's at risk -- edits made after this point and before
        // the next "Save item" are exactly as unsaved as a brand-new item's.
        // Skipped once the linked Quotation is actually submitted (the form
        // locks anyway, see `activeItemLocked`) -- nothing to restore into.
        if (quotationDocstatus.value !== 1) {
          draftMode.value = 'resume'
          const key = currentDraftKey()
          const draft = readDraft(key)
          if (draft) {
            const wantsRestore = await confirmAsync(
              `You have unsaved changes to this Costing Worksheet from ${timeAgo(draft.savedAt) || 'earlier'}. Restore them?`
            )
            if (wantsRestore) await applyResumeDraft(draft)
            else clearDraft(key)
          }
        }
      } else {
        // Set by `/quotation/new` when the user picked a Tank Type there — see
        // mappedDoc.js's `seedPendingDoc` / `takePendingDoc`. Belongs on the
        // first ITEM (tank_type is per-item), not the shared step.
        const seed = takePendingDoc(DOCTYPE)
        orderFrm.value = await bootFrm(DOCTYPE, {
          // Unique placeholder — see the comment on addItem() for why two
          // simultaneously-open new Costing Worksheet frms can't share the
          // default "New Costing Worksheet" name.
          initialDoc: { doctype: DOCTYPE, name: `New Costing Worksheet (order-${uid()})` },
          scripts: itemScripts(DOCTYPE)
        })
        await addItem(seed)
        activePageStep.value = 'customer'

        // Brand-new session — the 'new' draft mode (see `draftMode`'s doc
        // comment above).
        draftMode.value = 'new'
        const draft = readDraft(DRAFT_STORAGE_KEY)
        if (draft) {
          const wantsRestore = takeDraftResumeFlag()
            ? true
            : await confirmAsync(
                `You have an unsaved quotation draft from ${timeAgo(draft.savedAt) || 'earlier'}. Restore it and continue where you left off?`
              )
          if (wantsRestore) await applyDraftToFrms(draft)
          else clearDraft(DRAFT_STORAGE_KEY)
        }
      }
    }
  } catch (e) {
    error.value = plainError(e)
  } finally {
    loading.value = false
  }
  if (props.duplicate && props.quotation && !error.value) await duplicateQuotation()
}

/** Customer & Order is filled once, but edited any time after items already
 *  exist — push a changed value out to every item so `submit_and_map`'s own
 *  customer/company-match check never fails on a stale copy. */
watch(
  () => pick(orderFrm.value?.doc, SHARED_FIELDNAMES),
  async (vals) => {
    for (const item of items.value) {
      if (item.frm === orderFrm.value) continue
      for (const [fieldname, value] of Object.entries(vals)) {
        if (item.frm.doc[fieldname] !== value) await item.frm.set_value(fieldname, value)
      }
    }
  },
  { deep: true }
)

/** Autosaves the brand-new session's in-progress fields to `localStorage` --
 *  see `scheduleDraftSave()`'s doc comment. Three separate watchers (order,
 *  header, items) rather than one combined getter, so a change to any one
 *  doesn't need to re-walk the other two just to notice it did. */
watch(() => (orderFrm.value ? pick(orderFrm.value.doc, SHARED_FIELDNAMES) : null), scheduleDraftSave, { deep: true })
watch(
  () => (quotationHeaderFrm.value ? pick(quotationHeaderFrm.value.doc, DRAFT_HEADER_FIELDS) : null),
  scheduleDraftSave,
  { deep: true }
)
watch(
  () =>
    items.value
      .filter((item) => item.frm.is_new())
      .map((item) => ({ fields: itemDraftFields(item.frm), quantity: item.quantity, description: item.description })),
  scheduleDraftSave,
  { deep: true }
)
// The first Save's new Quotation ID changes no field above, so without this
// the local copy kept `quotationName: null` until the next edit -- and the
// New Quote page then called a saved quote "never saved".
watch(quotationName, scheduleDraftSave)

/**
 * This installed SDK build's `save()` writes the server's response fields
 * onto `frm.doc` (so `doc.name` correctly becomes the real backend name) but
 * never clears `doc.__islocal` — the server response has no such key, and
 * nothing else does either — so `frm.is_new()` (which is only ever
 * `!!doc.__islocal`) keeps reporting `true` forever after a successful save.
 * Left alone, every later `is_new()` check (`submitAll`'s pre-submit
 * save-if-needed guard, in particular) would re-`save()` an already-saved
 * item on every call — sent with a stale `__islocal: 1` in the payload, that
 * risks the server treating it as a fresh insert instead of an update.
 * Called once, right after a save actually succeeds.
 *
 * "Succeeds" is checked, not assumed: the SDK's `save()` returns quietly,
 * without an error, when a client `validate` hook aborts. The worksheet then
 * still has its `New Costing Worksheet (…)` placeholder name, and marking it
 * saved anyway made the wizard say "Saved" and treat the item as stored --
 * a new item that vanished on reload (Simran, 30 Nov 2026). */
function markSaved(frm) {
  const name = String(frm.doc?.name ?? '')
  if (!name || name.startsWith(`New ${frm.doctype}`)) {
    throw new Error(
      "This costing sheet wasn't saved — nothing reached the server. Check its fields and save again."
    )
  }
  frm.doc.__islocal = 0
  frm.doc.__unsaved = 0
}

function goToItemStep(i) {
  const item = activeItem.value
  if (!item || i === item.activeStepIndex) return
  if (i > item.activeStepIndex && !item.unlockedSteps.has(i)) return
  item.stepError = ''
  item.activeStepIndex = i
}
function itemBack() {
  const item = activeItem.value
  if (!item || item.activeStepIndex === 0) return
  item.stepError = ''
  item.activeStepIndex -= 1
}
async function itemNext() {
  const item = activeItem.value
  if (!item) return
  item.stepError = ''
  showRequired.value = true

  const linkError = await typedLinkError()
  if (linkError) {
    item.stepError = linkError
    return
  }

  const step = ITEM_STEPS[item.activeStepIndex]
  if (GATED_STEP_INDEXES.has(item.activeStepIndex) && !stepIsComplete(item.frm, step, fieldState)) {
    item.stepError = 'Fill in the required fields before continuing.'
    return
  }
  // Before the margin check: a margin computed from stale figures is not the
  // problem to report when the figures could not be recomputed at all.
  if (activeItemRecalcError.value) {
    item.stepError = activeItemRecalcError.value
    return
  }
  // Dimensions / Volumes: the inputs the whole costing rests on. On
  // Commercials (Save item) every check runs, so jumping there via the
  // sub-step tabs doesn't skip them.
  const inputsError = ['dimensions', 'volumes'].includes(step.key)
    ? costingInputsError(item.frm, step.key)
    : step.key === 'commercials'
      ? costingInputsError(item.frm)
      : ''
  if (inputsError) {
    item.stepError = inputsError
    return
  }
  if (step.key === 'volumes') {
    const splitError = volumesSplitError(item.frm)
    if (splitError) {
      item.stepError = splitError
      return
    }
  }
  if (step.key === 'commercials') {
    const floorError = overheadError(item.frm)
    if (floorError) {
      item.stepError = floorError
      return
    }
  }

  if (item.activeStepIndex === COMMERCIALS_STEP_INDEX) {
    item.saving = true
    error.value = ''
    try {
      await item.frm.save()
      markSaved(item.frm)
      // The server now has exactly what's on screen -- a 'resume' draft
      // from before this save would only ever replay stale values over it
      // on a future reopen. Turning `draftMode` off (not just clearing the
      // key) matters here: `save()`'s own `_writeBack` mutates `frm.doc`
      // with the freshly recalculated fields, which the deep watcher above
      // sees as another change and re-arms `scheduleDraftSave()`'s debounce
      // -- without this, that timer fires ~400ms later, sees `shouldPersist
      // Draft()` still true, and silently resurrects the very draft just
      // cleared (same race `shouldPersistDraft()`'s doc comment describes
      // for 'new' mode, just with no `quotationName`-style signal to guard
      // it in 'resume' mode otherwise).
      if (draftMode.value === 'resume') {
        clearDraft(currentDraftKey())
        draftMode.value = null
      }
    } catch (e) {
      item.stepError = plainError(e)
      item.saving = false
      return
    }
    item.saving = false
    // "Save item" saved only this worksheet: the screen moved on with a
    // correct Grand Total while the quotation had no number for 15+ minutes
    // (Simran, 24 Nov 2026). It now saves the quotation too, through the same
    // path as the footer Save. A failure there is reported, not blocking --
    // the costing sheet itself is already saved.
    if (!singleItemMode.value) {
      if (validTillError.value) {
        stepSaveError.value = `Costing sheet saved, but the quotation isn't: ${validTillError.value}`
      } else {
        await saveProgress()
      }
    }
    const pageBefore = activePageStep.value
    pageNext() // last item step — saving it also advances off the Costing Sheet page
    carrySaveErrorToNextPage = activePageStep.value !== pageBefore && Boolean(stepSaveError.value)
    return
  }

  const nextIndex = item.activeStepIndex + 1
  item.unlockedSteps = new Set(item.unlockedSteps).add(nextIndex)
  item.activeStepIndex = nextIndex
}

/** The native client script's own buttons — reused rather than reimplemented. */
function recalculate() {
  const btn = activeItem.value?.frm?.custom_buttons?.find((b) => b.label === 'Recalculate')
  if (btn) btn.action()
}

function goToItem(key) {
  activePageStep.value = 'items'
  activeItemKey.value = key
}

const incompleteItems = computed(() =>
  items.value
    .map((item, i) => ({ item, label: itemLabel(item, i) }))
    .filter(
      ({ item }) =>
        item.submitState !== 'succeeded' &&
        (item.frm.is_new() || !stepIsComplete(item.frm, ITEM_STEPS[COMMERCIALS_STEP_INDEX], fieldState))
    )
)
const allSucceeded = computed(() => items.value.length > 0 && items.value.every((i) => i.submitState === 'succeeded'))
const canSubmit = computed(
  () => items.value.length > 0 && submitPhase.value !== 'running' && !items.value.some((i) => i.submitState === 'submitting')
)

/**
 * Submits every item in order, mapping each onto the same Quotation — the
 * first with no target (the backend creates it and returns its name, plus
 * applies the staged Taxes/Address/Terms header once), every later item with
 * that name as `target_quotation`. Sequential, not parallel: item 2+ needs
 * the Quotation name item 1's call returns.
 */
async function submitAll() {
  if (!canSubmit.value) return
  if (validTillError.value) {
    showRequired.value = true
    submitAllError.value = validTillError.value
    return
  }
  if (missingExchangeRates.value.length) {
    submitAllError.value = `Please set the exchange rate first: ${missingExchangeRates.value.join('; ')}.`
    return
  }
  if (incompleteItems.value.length) {
    const names = incompleteItems.value.map(({ label }) => label).join(', ')
    submitAllError.value = `Finish these items' Commercials step before submitting: ${names}.`
    return
  }
  const unpriced = items.value
    .map((item, i) => ({ item, label: itemLabel(item, i) }))
    .filter(({ item }) => item.submitState !== 'succeeded' && costingInputsError(item.frm))
  if (unpriced.length) {
    const { item, label } = unpriced[0]
    submitAllError.value = `${label}: ${costingInputsError(item.frm)}`
    return
  }
  submitAllError.value = ''
  submitPhase.value = 'running'

  // A draft created by Save holds the header from that Save; bring it up to
  // date before the items are mapped onto it.
  if (draftQuotationPending()) {
    try {
      await saveDraftQuotation()
    } catch (e) {
      submitAllError.value = plainError(e)
      submitPhase.value = 'idle'
      return
    }
  }
  const header = quotationHeaderPayload()

  for (const item of items.value) {
    if (item.submitState === 'succeeded') continue
    item.submitState = 'submitting'
    item.submitError = ''
    try {
      if (item.frm.is_new() || item.frm.is_dirty()) {
        await item.frm.save()
        markSaved(item.frm)
      }
      const result = await item.frm.call('submit_and_map', {
        target_quotation: quotationName.value,
        quantity: normalizedQuantity(item),
        description: item.description || undefined,
        ...(quotationName.value ? {} : { quotation_header: header })
      })
      quotationName.value = quotationName.value ?? result?.message

      // frm.call() goes through run_doc_method, not frm.submit() — replay the
      // trigger sequence submit() normally runs, so this item's own refresh
      // handler repopulates its custom buttons and its workflow state updates.
      await item.frm.trigger?.('after_save')
      await item.frm.trigger?.('refresh')
      await item.frm.trigger?.('on_submit')

      // `submit_and_map`'s own `self.save()` runs `calculate()` (via
      // `validate()`) BEFORE its `on_update` hook sets `self.quotation` and
      // creates the real Quotation Item row -- so the container-fit fields it
      // just saved were computed with no quotation/qty yet, same as the
      // Items & Pricing step's Container / Logistics sub-section showing 0
      // the whole time up to now (see
      // `_calculate_container_fit`, "Order quantity has no field of its own
      // on Costing Worksheet"). A real `frm.save()` here (not just
      // `frm.call('calculate')`, which only refreshes the client's copy)
      // re-runs `calculate()` now that the real qty exists AND persists the
      // result -- `_guard_against_edit_after_submit` only blocks a save once
      // the *Quotation* itself is submitted (still Draft at this point in the
      // wizard), and `on_update`'s `_auto_create_quotation`/labour-override
      // comment guards both no-op on a second save since nothing they check
      // changed. Sea-only (was Export-only; the backend's own `depends_on`
      // for this feature switched to `mode_of_transport == "Sea"`), matching
      // everywhere else this feature is gated; best-effort since it's purely
      // informational and must never fail an otherwise-successful submit.
      if (item.frm.doc?.mode_of_transport === 'Sea' && item.frm.doc?.container_type) {
        try {
          await item.frm.save()
        } catch (e) {
          console.error('[hitech-costing-ui] post-submit container-fit recalculate failed:', e)
        }
      }
      item.submitState = 'succeeded'
    } catch (e) {
      item.submitState = 'failed'
      item.submitError = plainError(e)
      submitPhase.value = 'partial-failure'
      return
    }
  }
  submitPhase.value = 'done'
  // The real Quotation now exists — a stale draft here would otherwise offer
  // to "restore" this same data into a NEXT session by mistake.
  clearDraft(currentDraftKey())
  draftMode.value = null
}

/** True while the Quotation itself is being submitted (after the items are
 *  mapped) -- see `submitQuotation()`. */
const finishSubmitting = ref(false)

/** The Quotation's PDF, as it stands on the server right now -- available as
 *  soon as there is a Quotation to print, so a draft can be read through (or
 *  sent for an internal check) before "Finish quotation" locks it. The print
 *  format marks an unsubmitted copy as a draft. */
const pdfDownloading = ref(false)
async function downloadQuotationPdf() {
  if (!quotationName.value || pdfDownloading.value) return
  pdfDownloading.value = true
  try {
    await downloadRecordPdf('Quotation', quotationName.value)
  } finally {
    pdfDownloading.value = false
  }
}

/* ── Duplicate ───────────────────────────────────────────────────────────── */
/**
 * "Duplicate" starts a brand-new, unsaved quotation pre-filled from this one:
 * the same header (taxes, address, Exim, terms) and a copy of every costing
 * sheet behind it, quantities and line descriptions included. Nothing is
 * written to the server here — the copy is parked with `seedPendingDoc` and
 * the wizard re-opens as a fresh `/wizard/costing-worksheet` session, so the
 * estimator saves each item and submits exactly as for any new quotation,
 * and the backend's `submit_and_map` creates a new Quotation for it.
 *
 * Each worksheet goes through the SDK's `frm.copy_doc()` (Frappe's own
 * copy rule: `no_copy` fields and identity dropped, child rows re-keyed), and
 * `quotation`/`status` are dropped on top of that so a copy can never arrive
 * already looking mapped — `makeItem()` would read it as submitted.
 * `transaction_date` is left to default to today, so the copy's exchange
 * rates come from the current quarter rather than the original's.
 */
const DUPLICATE_SEED_KEY = 'Quotation (duplicate)'
const DUPLICATE_DROPPED_FIELDS = new Set([
  'name',
  'owner',
  'creation',
  'modified',
  'modified_by',
  'docstatus',
  'idx',
  'doctype',
  'parent',
  'parenttype',
  'parentfield',
  'quotation',
  'draft_quotation',
  'status'
])
const duplicatedFrom = ref(null)
/** Only where `quotationHeaderFrm` holds the Quotation's real header: a
 *  single worksheet opened by name boots a throwaway one, which would copy
 *  across blank. */
const canDuplicate = computed(() => Boolean(quotationName.value) && !singleItemMode.value)

/** Splits a copied doc into plain fields (fed to `bootFrm`'s `initialDoc`)
 *  and child rows (replayed through `add_child`, which gives each row a
 *  fresh name in the new doc's locals). Undefined values are dropped so they
 *  don't override the DocType's own defaults in the `initialDoc` merge. */
function duplicatePayload(frm, doc) {
  const clean = (source) =>
    Object.fromEntries(
      Object.entries(source).filter(
        ([key, value]) => value !== undefined && !key.startsWith('__') && !DUPLICATE_DROPPED_FIELDS.has(key)
      )
    )
  const fields = {}
  const tables = {}
  for (const [fieldname, value] of Object.entries(clean(doc))) {
    const fieldtype = frm.fields_dict?.[fieldname]?.df?.fieldtype
    if (fieldtype === 'Table' || fieldtype === 'Table MultiSelect') {
      tables[fieldname] = (Array.isArray(value) ? value : []).map(clean)
    } else {
      fields[fieldname] = value
    }
  }
  return { fields, tables }
}
function addDuplicatedRows(frm, tables) {
  for (const [fieldname, rows] of Object.entries(tables ?? {})) {
    for (const row of rows) frm.add_child(fieldname, row)
  }
}

const duplicating = ref(false)
async function duplicateQuotation() {
  if (!canDuplicate.value || !quotationHeaderFrm.value || duplicating.value) return
  // The copy opens as the one "New Quotation" session the autosave tracks,
  // so an unsaved draft already sitting there would be overwritten.
  const pendingDraft = readDraft(DRAFT_STORAGE_KEY)
  if (pendingDraft) {
    const proceed = await confirmAsync(
      `Duplicating replaces your unsaved New Quotation draft from ${timeAgo(pendingDraft.savedAt) || 'earlier'}. Continue?`
    )
    if (!proceed) return
  }
  duplicating.value = true
  try {
    clearDraft(DRAFT_STORAGE_KEY)
    const headerFrm = quotationHeaderFrm.value
    const headerFieldnames = DRAFT_HEADER_FIELDS.filter((fieldname) => fieldname !== 'transaction_date' && fieldname !== 'valid_till')
    seedPendingDoc(DUPLICATE_SEED_KEY, {
      from: quotationName.value,
      order: pick(orderFrm.value?.doc, SHARED_FIELDNAMES),
      header: duplicatePayload(headerFrm, pick(headerFrm.copy_doc(), headerFieldnames)),
      items: items.value.map((item) => ({
        ...duplicatePayload(item.frm, item.frm.copy_doc()),
        quantity: normalizedQuantity(item),
        description: item.description
      }))
    })
    await router.push('/wizard/costing-worksheet')
  } finally {
    duplicating.value = false
  }
}

/** The enabled Quotation Terms, or null when they could not be loaded. */
async function enabledTermNames() {
  await loadTermOptions()
  return termOptions.value.length ? new Set(termOptions.value.map((opt) => opt.name)) : null
}
/** A copy of a quotation made before the client's T&C sheet (19 Oct 2026)
 *  carried its retired terms across, and the checklist showed 0 of 17
 *  (00005-1 / 00007-1 / 00008-1, 24 Nov 2026). Retired rows are dropped, and
 *  a checklist left empty is seeded with today's defaults by the Terms
 *  watcher. The backend's `quotation.drop_retired_terms` does the same on
 *  insert, which also covers Amend; with no enabled list to check against,
 *  the rows go through as they are and that hook catches them. */
function withoutRetiredTerms(tables, enabled) {
  if (!enabled || !tables?.[TERMS_TABLE_FIELD]) return tables
  return { ...tables, [TERMS_TABLE_FIELD]: tables[TERMS_TABLE_FIELD].filter((row) => enabled.has(row.term)) }
}

/** `load()`'s counterpart for a parked duplicate — see `duplicateQuotation()`.
 *  Booted like a brand-new session (separate throwaway `orderFrm`, unique
 *  placeholder names) and autosaved as one, but every item arrives filled in,
 *  so each item's steps are unlocked as far as its data goes. */
async function loadDuplicate(dup) {
  // Rows go in before the frm is published: the Terms checklist watcher
  // seeds default terms into an empty table the moment it sees a new header.
  const header = await bootFrm(HEADER_DOCTYPE, {
    // A copy is a new quote: today's date, and the same one-month validity a
    // new quote gets (the source's dates are deliberately not copied, which
    // left Valid Till blank -- end-to-end test, 2026-10-13).
    initialDoc: {
      custom_type: 'Tank',
      ...dup.header.fields,
      transaction_date: todayIso(),
      valid_till: monthAfterIso(todayIso()),
      doctype: HEADER_DOCTYPE
    },
    scripts: [addressQueryScript, portQueryScript]
  })
  addDuplicatedRows(header, withoutRetiredTerms(dup.header.tables, await enabledTermNames()))
  quotationHeaderFrm.value = header

  orderFrm.value = await bootFrm(DOCTYPE, {
    initialDoc: { ...dup.order, doctype: DOCTYPE, name: `New Costing Worksheet (order-${uid()})` },
    scripts: itemScripts(DOCTYPE)
  })
  for (const source of dup.items) {
    const key = uid()
    const frm = await bootFrm(DOCTYPE, {
      initialDoc: { ...source.fields, doctype: DOCTYPE, name: `New Costing Worksheet (${key})` },
      scripts: itemScripts(DOCTYPE)
    })
    addDuplicatedRows(frm, source.tables)
    const item = makeItem(frm, key, { qty: source.quantity, description: source.description })
    item.unlockedSteps = stepsUnlockedByData(frm)
    items.value = [...items.value, item]
  }
  activeItemKey.value = items.value[0]?.key ?? null
  activePageStep.value = 'customer'
  duplicatedFrom.value = dup.from
  draftMode.value = 'new'
}

/**
 * Submits the Quotation itself -- the step this costing flow never took.
 *
 * `submit_and_map` only ever INSERTS the Quotation and flips each worksheet
 * to Quoted; the Quotation is left at docstatus 0 forever, so up to this
 * point nothing is actually final -- it is still an editable draft and every
 * worksheet behind it can still be reopened here. The Quotation's docstatus
 * is the real audit boundary: the backend's
 * `_guard_against_edit_after_submit` freezes a Costing Worksheet off its
 * linked Quotation being submitted, so THIS call is what turns the whole set
 * read-only -- past here ERPNext's only way back is cancel + amend, not an
 * edit. Run straight after the items are mapped, with no separate "Finish
 * quotation" step or confirmation (client instruction, 2026-10-12): Submit
 * means submit.
 */
async function finalizeQuotation() {
  if (!quotationName.value || finishSubmitting.value) return
  finishSubmitting.value = true
  submitAllError.value = ''
  try {
    const result = await call('hitech_costing.quotation.submit_quotation', { name: quotationName.value })
    // Keep the wizard's own copy of the docstatus honest even though we route
    // away immediately -- `activeItemLocked` reads it, so coming back into
    // this same session (browser Back) shows the items read-only instead of
    // offering edits the backend would now reject.
    quotationDocstatus.value = result?.docstatus ?? 1
    router.push(`/quotation/${encodeURIComponent(result?.name ?? quotationName.value)}/review`)
  } catch (e) {
    // Same presentation the Submit action already uses for its own failures:
    // the backend's message (already thrown / already submitted / no items)
    // lands on the step and the user stays right where they were.
    submitAllError.value = plainError(e)
  } finally {
    finishSubmitting.value = false
  }
}

/** The Review step's one Submit button: maps any items not yet on the
 *  Quotation (`submitAll()`), then submits the Quotation itself
 *  (`finalizeQuotation()`), in one go. */
/** Things a quotation can be submitted without, but almost never should:
 *  an export quote whose freight came out at ₹0 (no freight rate for this
 *  customer / quarter, and no override), no customer address, no payment
 *  terms. An end-to-end test on 2026-10-13 submitted one with all three, and
 *  only learnt about the freight afterwards from the submitted quote's page.
 *  Each line names where to fix it; Submit then needs an explicit "submit
 *  anyway" so it is a decision, not an accident. */
const submitWarnings = computed(() => {
  const doc = quotationHeaderFrm.value?.doc
  if (!doc || quotationDocstatus.value === 1) return []
  const out = []
  const freight = Number(doc.hitech_total_freight_cost) || Number(doc.hitech_total_freight_cost_override) || 0
  if (doc.hitech_region === 'Export' && freight <= 0) {
    out.push({
      step: 'exim',
      text: 'Freight is ₹0 on this export quote: there is no international freight rate for this customer and quarter. Add one in International Freight Rates, or enter a Total Freight Cost Override on Exim / Incoterms.'
    })
  }
  if (!doc.customer_address) {
    out.push({ step: 'address', text: 'No customer address is selected (Address & Delivery).' })
  }
  if (!doc.payment_terms_template && !(doc[PAYMENT_TABLE_FIELD] ?? []).length) {
    out.push({ step: 'payment', text: 'No payment terms are set (Delivery & Payment Terms).' })
  }
  termConflicts.value.forEach((text, i) => out.push({ step: 'terms', key: `terms-${i}`, text }))
  return out
})
/** Ticked checklist terms that say something different from the quote's own
 *  settings -- both printed on the same quotation (end-to-end test,
 *  2026-10-13: "Validity 30 days" + "Payment 30% advance" ticked on a quote
 *  valid 31 days with a "100% Net 30" payment template). Only checks that can
 *  be made exactly: a "Validity N days" term against Date -> Valid Till, and
 *  payment-type terms while a Payment Terms template also sets the payment. */
const PAYMENT_TERM_RE = /\b(payment|advance|balance|proforma|letter of credit|LC)\b/i
const termConflicts = computed(() => {
  const doc = quotationHeaderFrm.value?.doc
  if (!doc) return []
  const ticked = termChecklist.value.filter((t) => t.row?.selected).map((t) => String(t.text || ''))
  const out = []
  if (doc.transaction_date && doc.valid_till) {
    const days = Math.round((new Date(doc.valid_till) - new Date(doc.transaction_date)) / 86400000)
    for (const text of ticked) {
      const m = text.match(/validity\D{0,20}(\d+)\s*days/i)
      if (m && Math.abs(Number(m[1]) - days) > 1) {
        out.push(`"${text}" is ticked, but this quote is valid for ${days} days (Date to Valid Till).`)
      }
    }
  }
  if (doc.payment_terms_template) {
    const paymentTerms = ticked.filter((text) => PAYMENT_TERM_RE.test(text))
    if (paymentTerms.length) {
      out.push(
        `Payment Terms template "${doc.payment_terms_template}" sets the payment, but these ticked terms also describe payment: ${paymentTerms
          .map((t) => `"${t}"`)
          .join(', ')}. Untick them or change the template.`
      )
    }
  }
  return out
})

const submitAnyway = ref(false)
// A changed set of warnings needs a fresh decision.
watch(() => submitWarnings.value.map((w) => w.key || w.step).join(','), () => (submitAnyway.value = false))

async function submitQuotation() {
  if (submitWarnings.value.length && !submitAnyway.value) {
    submitAllError.value = 'Check the warnings above, then tick "Submit anyway" to continue.'
    return
  }
  if (!allSucceeded.value) {
    await submitAll()
    if (!allSucceeded.value) return
  }
  if (missingExchangeRates.value.length) {
    submitAllError.value = `Please set the exchange rate first: ${missingExchangeRates.value.join('; ')}.`
    return
  }
  await finalizeQuotation()
}

onMounted(load)
onMounted(loadTermOptions)
watch(() => props.name, load)
watch(() => props.quotation, load)
</script>

<template>
  <div class="qw-wizard">
    <div class="qw-crumbtrail">
      <RouterLink to="/" class="qw-crumbtrail__link">Dashboard</RouterLink>
      <LucideIcon name="chevron-right" />
      <RouterLink :to="listRouteFor(crumbDoctype)" class="qw-crumbtrail__link">{{ crumbDoctype }}</RouterLink>
      <LucideIcon name="chevron-right" />
      <span class="qw-crumbtrail__current">{{ heading }}</span>
    </div>

    <h1 class="qw-heading">{{ heading }}</h1>

    <div v-if="!live && !loading" class="qw-notice">
      Set <code>VITE_FRAPPE_URL</code> in <code>.env</code> to use the wizard.
    </div>

    <div v-if="error" class="qw-error-banner">
      <span class="qw-error-banner__icon"><LucideIcon name="x" /></span>
      <div style="min-width:0;">
        <div class="qw-error-banner__title">Could not save</div>
        <div class="qw-error-banner__body">{{ error }}</div>
      </div>
    </div>

    <div v-if="lockedLines.length" class="qw-notice qw-notice--locked">
      <div style="min-width:0;">
        <div v-for="line in lockedLines" :key="line.idx">
          Line {{ line.idx }}'s costing ({{ line.worksheet }})
          <template v-if="line.quotation">belongs to quotation {{ line.quotation }}, so it can't be edited here.</template>
          <template v-else>no longer exists.</template>
        </div>
        <div v-if="quotationDocstatus === 0 && lockedLines.some((line) => line.quotation)" class="qw-notice__hint">
          Copy it into this quotation to revise it — dimensions, paint and commercials carry over, recalculated at today's rates.
        </div>
      </div>
      <button
        v-if="quotationDocstatus === 0 && lockedLines.some((line) => line.quotation)"
        type="button"
        class="qw-next-btn"
        :disabled="copyingLocked"
        @click="copyLockedCosting"
      >
        {{ copyingLocked ? 'Copying…' : 'Copy costing into this quotation' }}
      </button>
    </div>

    <div v-if="loading" class="qw-loading">Loading…</div>

    <template v-if="orderFrm && quotationHeaderFrm">
      <div class="qw-topline">
        <WizardProgress :steps="PAGE_STEPS" :active-index="activePageIndex" :unlocked-steps="unlockedPageIndexes" @select="selectPageStep" />
        <span class="qw-save-pill">{{ saveState }}</span>
      </div>

      <div ref="wizardEl" class="frappe-form" :class="{ 'qw-quiet-required': !showRequired }">
        <!-- Outside the step v-if chain below, so it can't break it. Customer
             and Costing Sheet carry their own wording of this message. -->
        <p v-if="activeItemLocked && !['customer', 'items'].includes(activePageStep)" class="qw-step-lede">
          This Quotation (<strong>{{ quotationName }}</strong>) has been submitted and can no longer be edited.
        </p>
        <!-- 01 · Customer & Order (shared, once) -->
        <section v-if="activePageStep === 'customer'">
          <p v-if="activeItemLocked" class="qw-step-lede">
            This Quotation (<strong>{{ quotationName }}</strong>) has been submitted and can no longer be edited.
          </p>
          <div class="qw-step-card">
            <h2 class="qw-step-title"><span class="qw-step-title__n">01</span>Customer & Order</h2>
            <fieldset :disabled="activeItemLocked" style="border: none; padding: 0; margin: 0;">
              <!-- Two layout sections share this step: `customer` (Costing Worksheet
                   fields, a plain grid) and `customer_dates` (Quotation Date /
                   Valid Till, boxes with a note each). They are drawn as runs in
                   the layout table's own row order, so moving the date rows above
                   the customer rows moves them up here too. Quotation Date
                   (moved here from Exim / Incoterms, 2026-10-12) picks the
                   quarter for the freight rate and the exchange rates. -->
              <div class="qw-order-blocks">
              <template v-for="(block, b) in customerStepBlocks" :key="b">
                <WizardStep
                  v-if="block.section === 'customer'"
                  :frm="orderFrm"
                  :fields="block.fields"
                  :keep-read-only="layoutReadOnly('customer')"
                  read-only-filter="exclude"
                />
                <div v-else class="qw-order-dates">
                  <div v-for="fieldname in block.fields" :key="fieldname" class="qw-exim-date">
                    <WizardStep
                      :frm="quotationHeaderFrm"
                      :fields="[fieldname]"
                      :keep-read-only="layoutReadOnly('customer_dates')"
                      read-only-filter="exclude"
                    />
                    <p v-if="ORDER_DATE_NOTES[fieldname]" class="qw-exim-date__note">{{ ORDER_DATE_NOTES[fieldname] }}</p>
                  </div>
                </div>
              </template>
              </div>
            </fieldset>
          </div>
          <div v-if="stepSaveError" class="qw-step-error">{{ stepSaveError }}</div>
          <p v-else-if="stepSaveMessage" class="qw-derived__hint" style="text-align: right;">{{ stepSaveMessage }}</p>
          <div v-if="customerStepError" class="qw-step-error">{{ customerStepError }}</div>
          <div class="qw-footer">
            <button type="button" class="qw-back-btn" disabled>← Back</button>
            <div class="qw-footer__actions">
                <button
                  type="button"
                  class="qw-back-btn"
                  :disabled="stepSaving || activeItemLocked"
                  @click="saveProgress"
                >
                  {{ stepSaving ? 'Saving…' : 'Save' }}
                </button>
              <button
                type="button"
                class="qw-next-btn"
                :disabled="activeItemLocked"
                @click="customerStepNext"
              >
                Next
              </button>
            </div>
          </div>
        </section>

        <!-- 02 · Costing sheet (per item, tabbed) -->
        <section v-else-if="activePageStep === 'items'">
          <div class="qw-item-tabs qw-item-tabs--switcher">
            <span class="qw-item-tabs__eyebrow">Items</span>
            <template v-if="!singleItemMode">
              <button
                v-for="(item, i) in items"
                :key="item.key"
                type="button"
                class="qw-item-tab"
                :class="{ 'is-active': item.key === activeItemKey }"
                @click="activeItemKey = item.key"
              >
                {{ itemLabel(item, i) }}
                <span v-if="item.submitState === 'succeeded'" class="qw-item-tab__badge">✓</span>
              </button>
              <button v-if="!activeItemLocked" type="button" class="qw-ghost-btn qw-ghost-btn--dashed" @click="addItem()">+ Add item</button>
              <button
                v-if="!activeItemLocked && activeItem && activeItem.frm.docstatus !== 1"
                type="button"
                class="qw-ghost-btn"
                @click="removeItem(activeItemKey)"
              >
                Remove this item
              </button>
            </template>
          </div>

          <template v-if="activeItem">
            <div :key="activeItem.key">
              <!-- Where you are in the nested costing sheet: which item, and
                   which of its own steps (it has its own six inside step 02). -->
              <p class="qw-item-position">
                Item {{ items.findIndex((i) => i.key === activeItem.key) + 1 }} of {{ items.length }}
                · {{ itemLabel(activeItem, items.findIndex((i) => i.key === activeItem.key)) }}
                · step {{ activeItem.activeStepIndex + 1 }} of {{ ITEM_STEPS.length }}: {{ ITEM_STEPS[activeItem.activeStepIndex]?.title }}
              </p>
              <WizardProgress
                :steps="ITEM_STEPS"
                :active-index="activeItem.activeStepIndex"
                :unlocked-steps="activeItem.unlockedSteps"
                @select="goToItemStep"
              />

              <p v-if="activeItemLocked" class="qw-step-lede">
                This Costing Worksheet's Quotation (<strong>{{ quotationName }}</strong>) has been submitted and can no
                longer be edited.
              </p>

              <div v-if="activeItemRecalcError" class="qw-rate-warning qw-rate-warning--error" role="alert">
                <div class="qw-rate-warning__title"><LucideIcon name="triangle-alert" /> This item cannot be costed as entered</div>
                <p class="qw-rate-warning__text">{{ activeItemRecalcError }}</p>
              </div>

              <div v-if="activeItemRateWarnings.length" class="qw-rate-warning" role="status">
                <div class="qw-rate-warning__title">
                  <LucideIcon name="triangle-alert" /> Check these rates before quoting
                </div>
                <ul>
                  <li v-for="line in activeItemRateWarnings" :key="line">{{ line }}</li>
                </ul>
              </div>

              <div class="qw-step-layout" :class="{ 'qw-step-layout--rail': activeItemHasDerived }">
                <div class="qw-step-main">
                  <template v-for="(step, i) in ITEM_STEPS" :key="step.key">
                    <div v-show="i === activeItem.activeStepIndex" class="qw-step-card">
                      <h2 class="qw-step-title">
                        <span class="qw-step-title__n">{{ String(i + 1).padStart(2, '0') }}</span>
                        {{ step.title }}
                      </h2>
                      <fieldset :disabled="activeItemLocked" style="border: none; padding: 0; margin: 0;">
                        <WizardStep
                          :frm="activeItem.frm"
                          :fields="stepGridFields(step)"
                          :keep-read-only="layoutReadOnly(`item_${step.key}`)"
                          read-only-filter="exclude"
                        />
                        <!-- The two weights are one split of Total Finished Weight:
                             editing one recalculates the other as the remainder
                             (`_balance_weight_split`). Unexplained, that read as the
                             other field "jumping back" (QA, 2026-11-23). -->
                        <p
                          v-if="step.fields.includes('tank_weight_kg') && Number(activeItem.frm.doc.total_weight_kg)"
                          class="qw-margin-hint"
                        >
                          Tank Weight + Accessory Weight always add up to the Total Finished Weight
                          (<strong>{{ Number(activeItem.frm.doc.total_weight_kg).toLocaleString('en-IN') }} kg</strong>) —
                          change one and the other is recalculated as the remainder.
                        </p>
                        <!-- The area fields are before the paint allowance; say what
                             paint is actually charged on (3 Dec 2026). -->
                        <p
                          v-if="(step.key === 'dimensions' || step.key === 'paint') && paintAreaCharged(activeItem.frm)"
                          class="qw-margin-hint"
                        >
                          Paint is charged on
                          <strong>{{ paintAreaCharged(activeItem.frm).internal.toFixed(2) }} sqm internal</strong> and
                          <strong>{{ paintAreaCharged(activeItem.frm).external.toFixed(2) }} sqm external</strong>:
                          tank area<template v-if="Number(activeItem.frm.doc.cabinet_surface_area_sqm)"> + cabinet (external)</template>
                          <template v-if="flatWallAddOnArea(activeItem.frm.doc)"> + cable boxes, conservator &amp; HV trunking (external)</template>
                          + accessory area<template v-if="paintAreaCharged(activeItem.frm).allowance">,
                          plus the {{ paintAreaCharged(activeItem.frm).allowance }}% paint area allowance</template>.
                        </p>
                        <p
                          v-if="step.key === 'volumes' && accessoryCostShare(activeItem.frm)"
                          class="qw-margin-hint"
                        >
                          Accessories: {{ accessoryCostShare(activeItem.frm).kg.toLocaleString('en-IN') }} kg
                          ({{ accessoryCostShare(activeItem.frm).percent.toFixed(1) }}% of the {{ accessoryCostShare(activeItem.frm).basis }} weight), costed
                          inside the totals at the same per-kg rates — about
                          <strong>₹{{ Math.round(accessoryCostShare(activeItem.frm).material).toLocaleString('en-IN') }}</strong>
                          of the material cost<template v-if="accessoryCostShare(activeItem.frm).fgCost"> and
                          <strong>₹{{ Math.round(accessoryCostShare(activeItem.frm).fgCost).toLocaleString('en-IN') }}</strong>
                          of the Total FG Cost</template>.
                        </p>
                        <!-- SS stays out of the per-kg cost (client, 8 Dec 2026). -->
                        <p
                          v-if="(step.key === 'volumes' || step.key === 'commercials') && Number(activeItem.frm.doc.separate_material_weight_kg)"
                          class="qw-margin-hint"
                        >
                          Every ₹/kg figure<template v-if="step.key === 'commercials'">, the Selling Rate included,</template>
                          is per kg of MS
                          (<strong>{{ Number(activeItem.frm.doc.ms_weight_kg).toLocaleString('en-IN') }} kg</strong>).
                          SS ({{ Number(activeItem.frm.doc.separate_material_weight_kg).toLocaleString('en-IN') }} kg) is
                          priced separately at weight × rate,
                          <strong>₹{{ Math.round(Number(activeItem.frm.doc.separate_material_cost)).toLocaleString('en-IN') }}</strong>,
                          and added to the Total Deal Value at the end.
                        </p>
                        <!-- Price cards (29 Dec 2026): the Overhead % is entered, the
                             Selling Rate = Total FG Cost is calculated, as in the
                             client's Excel. -->
                        <div v-if="step.key === 'commercials' && commercialsCards" class="qw-bento">
                          <div class="qw-bento__card">
                            <div class="qw-bento__label"><LucideIcon name="lock" /> {{ commercialsCards.costLabel }}</div>
                            <div class="qw-bento__value">{{ commercialsCards.cost }}</div>
                            <div class="qw-bento__note">Material, paint, accessories, labour and processing, before overhead.</div>
                          </div>
                          <!-- Navy like any editable field; red only below the floor. -->
                          <label
                            class="qw-bento__card"
                            :class="{
                              'qw-bento__card--input': !activeItemLocked,
                              'qw-bento__card--low': commercialsCards.overheadNegative
                            }"
                          >
                            <span class="qw-bento__label">{{ commercialsCards.overheadLabel }}</span>
                            <input
                              class="qw-bento__input"
                              type="number"
                              step="0.01"
                              min="0"
                              inputmode="decimal"
                              :value="commercialsCards.overhead"
                              :disabled="activeItemLocked"
                              @change="setOverhead"
                            />
                            <span class="qw-bento__note">
                              <template v-if="commercialsCards.overheadNegative">
                                Overhead can't be negative. Enter 0 or more to save.
                              </template>
                              <template v-else>Sets the Selling Rate. Defaults from Costing Settings.</template>
                            </span>
                          </label>
                          <div class="qw-bento__card qw-bento__card--selling">
                            <div>
                              <div class="qw-bento__label">{{ commercialsCards.sellingLabel }} = Total FG Cost</div>
                              <div class="qw-bento__note">
                                <template v-if="commercialsCards.keepsQuotedRate">
                                  Kept at the rate this sheet was quoted at (Total FG Cost {{ commercialsCards.fgCost }}).
                                  Edit the Overhead % to price it from cost.
                                </template>
                                <template v-else>(Ex-Works + freight + financial cost) × (1 + Commission). The quote is priced at this rate.</template>
                              </div>
                            </div>
                            <div class="qw-bento__value qw-bento__value--selling">{{ commercialsCards.selling }}</div>
                          </div>
                          <div class="qw-bento__card qw-bento__card--small">
                            <div class="qw-bento__label">{{ commercialsCards.marginLabel }}</div>
                            <div class="qw-bento__value qw-bento__value--small">{{ commercialsCards.margin }}</div>
                            <div class="qw-bento__note">Selling Rate − Total Cost of Tank, for reference</div>
                          </div>
                          <div class="qw-bento__card qw-bento__card--small">
                            <div class="qw-bento__label">Margin %</div>
                            <div class="qw-bento__value qw-bento__value--small">{{ commercialsCards.marginPercent }}</div>
                            <div class="qw-bento__note">Of the Total Cost of Tank, for reference</div>
                          </div>
                          <div class="qw-bento__card qw-bento__card--small">
                            <div class="qw-bento__label">Commission (%)</div>
                            <div class="qw-bento__value qw-bento__value--small">{{ commercialsCards.commission }}</div>
                            <div class="qw-bento__note">Already in the cost above</div>
                          </div>
                          <div class="qw-bento__card qw-bento__card--small">
                            <div class="qw-bento__label">Total Deal Value</div>
                            <div class="qw-bento__value qw-bento__value--small">{{ commercialsCards.totalDealValue }}</div>
                          </div>
                          <div class="qw-bento__card qw-bento__card--small">
                            <div class="qw-bento__label">Total Margin</div>
                            <div class="qw-bento__value qw-bento__value--small">{{ commercialsCards.totalMargin }}</div>
                          </div>
                          <!-- Reference only: freight is the quotation's own line,
                               not in the cost above (client, 23 Dec 2026). -->
                          <div class="qw-bento__card qw-bento__card--small">
                            <div class="qw-bento__label">Quote Freight (INR/kg)</div>
                            <div class="qw-bento__value qw-bento__value--small">{{ commercialsCards.quoteFreight ?? '—' }}</div>
                            <div class="qw-bento__note">
                              <template v-if="commercialsCards.quoteFreight">
                                For reference: the quotation's Freight &amp; Logistics line, per kg of the whole quote. Not in the Selling Rate.
                              </template>
                              <template v-else>
                                Priced on the Exim / Incoterms step from the International Freight Rate Master. Not in the Selling Rate.
                              </template>
                            </div>
                          </div>
                        </div>
                        <div v-if="step.key === 'complexity'" class="qw-step-actions">
                          <button type="button" @click="recalculate" class="qw-ghost-btn">Recalculate</button>
                        </div>
                      </fieldset>
                    </div>
                  </template>
                </div>

                <!-- A refused recalculation leaves every figure at its last good
                     value; greyed and labelled so they aren't read as current
                     (Simran, 30 Nov 2026). -->
                <aside v-if="activeItemHasDerived" class="qw-derived" :class="{ 'qw-derived--stale': activeItemRecalcError }">
                  <div class="qw-derived__eyebrow">Calculated</div>
                  <div v-if="activeItemRecalcError" class="qw-derived__hint qw-derived__hint--stale" role="status">
                    Out of date — these are from the last calculation that worked. Fix the error above to update them.
                  </div>
                  <div v-else class="qw-derived__hint">Recalculates live as you edit this step's fields.</div>
                  <div class="qw-derived__rows">
                    <div v-for="row in activeItemDerivedRows" :key="row.label" class="qw-derived__row" :class="{ 'qw-derived__row--low': row.low }">
                      <span class="qw-derived__k">{{ row.label }}</span>
                      <span class="qw-derived__v">{{ row.value }}</span>
                      <span v-if="row.warning" class="qw-derived__warning">{{ row.warning }}</span>
                    </div>
                  </div>
                </aside>
              </div>

              <div v-if="activeItem.stepError" class="qw-step-error">{{ activeItem.stepError }}</div>

              <p v-if="!activeItem.stepError && stepSaveMessage" class="qw-derived__hint" style="text-align: right;">{{ stepSaveMessage }}</p>
              <div v-if="stepSaveError" class="qw-step-error">{{ stepSaveError }}</div>
              <div class="qw-footer">
                <button type="button" :disabled="activeItem.activeStepIndex === 0" @click="itemBack" class="qw-back-btn">
                  ← Back
                </button>
                <div class="qw-footer__actions">
                <button
                  v-if="activeItem.activeStepIndex !== COMMERCIALS_STEP_INDEX"
                  type="button"
                  class="qw-back-btn"
                  :disabled="stepSaving || activeItem.saving || activeItemLocked"
                  @click="saveProgress"
                >
                  {{ stepSaving ? 'Saving…' : 'Save' }}
                </button>
                <button
                  type="button"
                  :disabled="activeItem.saving || (activeItem.activeStepIndex === COMMERCIALS_STEP_INDEX && (activeItemLocked || commercialsCards?.overheadNegative))"
                  :title="activeItem.activeStepIndex === COMMERCIALS_STEP_INDEX && commercialsCards?.overheadNegative ? `Overhead % can't be negative` : undefined"
                  @click="itemNext"
                  class="qw-next-btn"
                >
                  {{ activeItem.saving ? 'Saving…' : activeItem.activeStepIndex === COMMERCIALS_STEP_INDEX ? 'Save item' : 'Next' }}
                </button>
                </div>
              </div>
            </div>
          </template>
        </section>

        <!-- 03 · Items & pricing (shared summary, read-only) -->
        <section v-else-if="activePageStep === 'pricing'">
          <div class="qw-step-card">
            <h2 class="qw-step-title"><span class="qw-step-title__n">03</span>Items & Pricing</h2>
            <ExchangeRateMissingBanner
              v-if="missingExchangeRates.length"
              :missing="missingExchangeRates"
              :checking="exchangeRateRecheckPending"
              @recheck="recheckExchangeRates"
            />
            <div class="qw-pricing-table-wrap">
              <table class="qw-quotation-items qw-pricing-table">
                <thead>
                  <tr>
                    <th>Item</th>
                    <th>Selling rate (₹/kg)</th>
                    <th>Qty</th>
                    <th>Weight (kg)</th>
                    <th>Built-up cost (₹/kg)</th>
                    <th>Margin %</th>
                    <th>Total deal value</th>
                    <th>Final amount</th>
                    <th>Description</th>
                    <th v-if="showContainersRequiredColumn" title="Preview only, from this page's Quantity — not the saved Costing Worksheet figure">
                      Containers (est.)
                    </th>
                    <th></th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-for="row in itemsPricingRows" :key="row.key">
                    <td class="qw-pricing-table__label">{{ row.label }}</td>
                    <td class="qw-pricing-table__num">{{ row.dealPrice }}<span v-if="quoteRate" class="qw-pricing-table__fx">{{ inQuoteCurrency(row.item.frm.doc.deal_price_fg_inr_per_kg) }}/kg</span></td>
                    <td>
                      <input
                        type="number"
                        min="1"
                        step="1"
                        class="qw-inline-input qw-inline-input--qty"
                        v-model.number="row.item.quantity"
                        :disabled="activeItemLocked || row.item.frm.docstatus === 1"
                      />
                    </td>
                    <td class="qw-pricing-table__num">{{ row.weight }}</td>
                    <td class="qw-pricing-table__num">{{ row.builtUpCost }}</td>
                    <td class="qw-pricing-table__num">{{ row.marginPercent }}</td>
                    <td class="qw-pricing-table__num">{{ row.totalDealValue }}<span v-if="quoteRate" class="qw-pricing-table__fx">{{ inQuoteCurrency(row.item.frm.doc.total_deal_value) }}</span></td>
                    <td class="qw-pricing-table__num qw-pricing-table__final">{{ row.finalAmount }}<span v-if="quoteRate" class="qw-pricing-table__fx">{{ inQuoteCurrency(row.finalAmountRaw) }}</span></td>
                    <td>
                      <input
                        type="text"
                        class="qw-inline-input"
                        v-model="row.item.description"
                        :disabled="activeItemLocked || row.item.frm.docstatus === 1"
                        :placeholder="`${row.label} tank — as per Costing Worksheet`"
                      />
                    </td>
                    <td v-if="showContainersRequiredColumn" class="qw-pricing-table__num">
                      <span v-if="row.containersRequiredPreview === null">—</span>
                      <span v-else-if="row.containersRequiredPreview === 0" class="qw-derived__warning">{{ row.dimensionsMissing ? 'Add dimensions' : "Doesn't fit" }}</span>
                      <span v-else-if="row.hasContainerOverrides" title="Some containers have their own gap / pallet">
                        {{ row.containersRequiredPreview }} (varies/ctr)
                      </span>
                      <span v-else>{{ row.containersRequiredPreview }} (~{{ row.unitsPerContainer }}/ctr)</span>
                    </td>
                    <td class="qw-pricing-table__actions">
                      <button type="button" class="qw-review-card__edit" @click="goToItem(row.key)">Costing →</button>
                      <button
                        v-if="!activeItemLocked && row.item.frm.docstatus !== 1"
                        type="button"
                        class="qw-review-card__edit qw-review-card__edit--danger"
                        @click="removeItem(row.key)"
                      >
                        Remove
                      </button>
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
            <div v-if="!activeItemLocked" class="qw-step-actions">
              <button type="button" class="qw-ghost-btn qw-ghost-btn--dashed" @click="addItem()">
                + Add item — opens a new costing sheet
              </button>
            </div>

            <!-- Currency for this quote (client, 2026-10-19; it had been set
                 silently since 2026-10-12). A plain select with exactly the
                 three choices in `currencyChoices`, not the generic Link
                 control to Currency. The automatic default is pre-selected;
                 a pick here sticks until the customer changes. No Exchange
                 Rate input: a missing rate is reported by the banner at the
                 top of this step and fixed in Exchange Rates. -->
            <div class="qw-items-currency">
              <label class="qw-items-currency__field">
                <span class="qw-items-currency__label">Currency</span>
                <select
                  class="qw-inline-input qw-items-currency__select"
                  :value="quoteCurrency"
                  :disabled="activeItemLocked"
                  @change="pickCurrency($event.target.value)"
                >
                  <option v-for="code in currencyChoices" :key="code" :value="code">{{ code }}</option>
                </select>
              </label>
              <p v-if="!quoteIsForeignCurrency" class="qw-derived__hint qw-items-currency__note">
                Priced in INR, so there is nothing to convert.
              </p>
              <p v-else-if="itemExchangeRateChip" class="qw-items-currency__note" :class="itemExchangeRateChip.missing ? 'qw-derived__warning' : 'qw-derived__hint'">
                <template v-if="itemExchangeRateChip.missing">
                  No exchange rate for <strong>{{ itemExchangeRateChip.when }}</strong> ({{ quoteCurrency }} → INR) — add one in Exchange Rates.
                </template>
                <template v-else>
                  Converted at the <strong>{{ itemExchangeRateChip.value }}</strong> ₹ per {{ quoteCurrency }} Item rate · {{ itemExchangeRateChip.when }}.
                </template>
              </p>
              <p v-else-if="exchangeRateChipsPending" class="qw-derived__hint qw-items-currency__note">
                Looking up the {{ quoteCurrency }} Item rate…
              </p>
            </div>

            <h3 class="qw-terms-notes__title qw-items-totals-heading">Totals</h3>
            <fieldset :disabled="activeItemLocked" style="border: none; padding: 0; margin: 0;">
              <WizardStep
                :frm="quotationHeaderFrm"
                :fields="layoutFields('pricing_header', PRICING_HEADER_FIELDS)"
                :keep-read-only="layoutReadOnly('pricing_header')"
                read-only-filter="exclude"
                style="margin-bottom: 12px;"
              />
            </fieldset>
            <div class="qw-totals-grid qw-items-totals-grid">
              <div class="qw-totals-box">
                <span class="qw-totals-box__k">Total Quantity</span>
                <span class="qw-totals-box__v">{{ itemsSummary.totalQuantity }}</span>
              </div>
              <!-- One line per figure the customer pays (the same block as
                   Review's "Quote total"); this used to repeat the item total
                   four times as Total / Net Total, each in two currencies. -->
              <div v-for="row in quoteTotals.rows.filter((r) => r.label !== 'Taxes / duties')" :key="row.label" class="qw-totals-box">
                <span class="qw-totals-box__k">{{ row.label }}</span>
                <span class="qw-totals-box__v">{{ row.inr }}</span>
                <span v-if="row.fc" class="qw-derived__hint" style="margin: 2px 0 0;">{{ row.fc }}</span>
              </div>
              <div class="qw-totals-box">
                <span class="qw-totals-box__k">Grand total</span>
                <span class="qw-totals-box__v">{{ quoteTotals.grandInr }}</span>
                <span v-if="quoteTotals.grandFc" class="qw-derived__hint" style="margin: 2px 0 0;">{{ quoteTotals.grandFc }}</span>
              </div>
              <!-- The ERPNext totals above are always in company currency
                   (INR) -- this wizard never converts them itself. For a
                   non-INR quote the freight engine's own quote-currency
                   figure (`hitech_item_deal_value_fc`, Quotation header)
                   is shown alongside, labelled with that currency. -->
              <div v-if="quoteIsForeignCurrency" class="qw-totals-box">
                <span class="qw-totals-box__k">Item Deal Value ({{ quoteCurrency }})</span>
                <span class="qw-totals-box__v">{{ money(quotationHeaderFrm?.doc?.hitech_item_deal_value_fc, quoteCurrency) }}</span>
                <span v-if="!anyItemSaved" class="qw-derived__hint" style="margin: 2px 0 0;">Fills after the item is saved</span>
                <span v-else-if="itemExchangeRateChip && !itemExchangeRateChip.missing" class="qw-derived__hint" style="margin: 2px 0 0;">
                  at {{ itemExchangeRateChip.value }} ₹ per {{ quoteCurrency }} · {{ itemExchangeRateChip.when }}
                </span>
              </div>
              <div v-if="itemsSummary.showContainers" class="qw-totals-box">
                <span class="qw-totals-box__k">Total Containers Required (est.)</span>
                <span v-if="itemsSummary.hasNonFitting" class="qw-derived__warning">
                  {{
                    itemsPricingRows.some((r) => r.containersRequiredPreview === 0 && r.dimensionsMissing)
                      ? "Enter each tank's external dimensions (Costing Sheet → Dimensions) to plan the containers"
                      : "One or more items don't fit their container — see the row above"
                  }}
                </span>
                <span v-else class="qw-totals-box__v">{{ itemsSummary.totalContainersRequired }}</span>
              </div>
            </div>

            <!-- Container / Logistics — Mode of Transport, Container Type and
                 the container-load-fit numbers, one item at a time (see
                 `CONTAINER_LOGISTICS_FIELDS` above for why these moved off
                 the per-item Dimensions step). Reuses the SAME
                 `activeItem`/`activeItemKey` state as the "Costing Sheet"
                 page step's own item tabs, just a smaller selector since
                 add/remove already live in the table above. -->
            <div v-if="items.length" class="qw-terms-notes">
              <h3 class="qw-terms-notes__title">Container / Logistics</h3>
              <div v-if="items.length > 1" class="qw-item-tabs" style="margin-bottom: 16px;">
                <span class="qw-item-tabs__eyebrow">Item</span>
                <button
                  v-for="(item, i) in items"
                  :key="item.key"
                  type="button"
                  class="qw-item-tab"
                  :class="{ 'is-active': item.key === activeItemKey }"
                  @click="activeItemKey = item.key"
                >
                  {{ itemLabel(item, i) }}
                </button>
              </div>
              <template v-if="activeItem">
                <fieldset :disabled="activeItemLocked" style="border: none; padding: 0; margin: 0;">
                  <WizardStep
                    :frm="activeItem.frm"
                    :fields="layoutFields('pricing_container', CONTAINER_LOGISTICS_FIELDS)"
                    :keep-read-only="layoutReadOnly('pricing_container')"
                    read-only-filter="exclude"
                  />
                </fieldset>
                <div v-if="containerLogisticsRows.length" class="qw-derived__rows qw-derived__rows--inline" style="margin-top: 16px;">
                  <div
                    v-for="row in containerLogisticsRows"
                    :key="row.label"
                    class="qw-derived__row"
                    :class="{ 'qw-derived__row--low': row.low }"
                  >
                    <span class="qw-derived__k">{{ row.label }}</span>
                    <span class="qw-derived__v">{{ row.value }}</span>
                    <span v-if="row.warning" class="qw-derived__warning">{{ row.warning }}</span>
                  </div>
                </div>
                <!-- One line per container for the active item -- see
                     `activeContainerBreakdown`. Containers fill in order,
                     each at its own capacity; Gap / Pallet are editable per
                     container (`setContainerOverride`), rows keyed by
                     container number so a preview re-render keeps focus.
                     The totals row's utilization is the same figure as
                     "Utilization (this order)" above. Scrolls both ways so
                     a big order or a narrow screen stays usable. -->
                <template v-if="activeContainerBreakdown">
                  <div class="qw-derived__k qw-container-split__heading">
                    Load per container
                    <span class="qw-container-split__muted">
                      · {{ activeContainerBreakdown.quantity }} units in {{ activeContainerBreakdown.containers }}
                      {{ activeContainerBreakdown.containers === 1 ? 'container' : 'containers' }}
                    </span>
                  </div>
                  <div class="qw-pricing-table-wrap qw-container-split">
                    <table class="qw-quotation-items qw-pricing-table">
                      <thead>
                        <tr>
                          <th>Container</th>
                          <th>Gap (mm)</th>
                          <th>Pallet (mm)</th>
                          <th>Capacity</th>
                          <th>Units loaded</th>
                          <th>Weight</th>
                          <th>Utilization</th>
                        </tr>
                      </thead>
                      <tbody>
                        <tr
                          v-for="row in activeContainerBreakdown.rows"
                          :key="row.containerNo"
                          :class="{ 'qw-container-split__row--override': row.overridden }"
                        >
                          <td class="qw-pricing-table__label">
                            Container {{ row.containerNo }}
                            <button
                              v-if="row.overridden && canEditContainerOverrides"
                              type="button"
                              class="qw-container-split__reset"
                              title="Use the item's gap and pallet for this container"
                              @click="resetContainerOverrides(activeItem, [row.containerNo])"
                            >
                              reset
                            </button>
                          </td>
                          <td v-for="field in PACKING_FIELDS" :key="field">
                            <input
                              type="number"
                              min="0"
                              step="1"
                              inputmode="decimal"
                              class="qw-inline-input qw-inline-input--mm"
                              :value="containerOverrideInputValue(activeItem, row, field)"
                              :disabled="!canEditContainerOverrides"
                              :aria-label="`Container ${row.containerNo} ${field === 'standard_gap_mm' ? 'standard gap' : 'pallet thickness'} (mm)`"
                              @input="onContainerOverrideInput(activeItem, row.containerNo, field, $event)"
                              @blur="onContainerOverrideBlur(activeItem, row.containerNo, field)"
                            />
                          </td>
                          <td class="qw-pricing-table__num">{{ row.capacity }}</td>
                          <td class="qw-pricing-table__num">
                            <span v-if="!row.fits && !row.loaded" class="qw-derived__warning">Doesn't fit</span>
                            <template v-else>
                              {{ row.loaded }} of {{ row.capacity }}
                              <span v-if="row.free" class="qw-container-split__muted">· {{ row.free }} free</span>
                            </template>
                          </td>
                          <td class="qw-pricing-table__num" :class="{ 'qw-container-split__over': row.overweight }">
                            {{ formatKg(row.weightKg) }}
                            <span v-if="activeContainerBreakdown.maxPayloadKg" class="qw-container-split__muted">
                              of {{ formatKg(activeContainerBreakdown.maxPayloadKg) }} max
                            </span>
                          </td>
                          <td class="qw-pricing-table__num">{{ formatPercent(row.utilization) }}</td>
                        </tr>
                      </tbody>
                      <tfoot>
                        <tr>
                          <td class="qw-pricing-table__label">Total</td>
                          <td></td>
                          <td></td>
                          <td></td>
                          <td class="qw-pricing-table__num">{{ activeContainerBreakdown.quantity }} units</td>
                          <td class="qw-pricing-table__num">{{ formatKg(activeContainerBreakdown.totalWeightKg) }}</td>
                          <td class="qw-pricing-table__num">{{ formatPercent(activeContainerBreakdown.shipmentUtilization) }}</td>
                        </tr>
                      </tfoot>
                    </table>
                  </div>
                  <p
                    v-if="activeContainerBreakdown.unusedOverrideNos.length"
                    class="qw-derived__hint qw-container-split__note"
                  >
                    {{ activeContainerBreakdown.unusedOverrideNos.length === 1 ? 'Container' : 'Containers' }}
                    {{ activeContainerBreakdown.unusedOverrideNos.join(', ') }}
                    {{ activeContainerBreakdown.unusedOverrideNos.length === 1 ? 'has its' : 'have their' }}
                    own gap / pallet saved but {{ activeContainerBreakdown.unusedOverrideNos.length === 1 ? "isn't" : "aren't" }}
                    needed at this quantity.
                    <button
                      v-if="canEditContainerOverrides"
                      type="button"
                      class="qw-container-split__reset"
                      @click="resetContainerOverrides(activeItem, activeContainerBreakdown.unusedOverrideNos)"
                    >
                      clear
                    </button>
                  </p>
                </template>
                <!-- Live container-fit preview status -- see
                     `runContainerFitPreview()`. Quiet by design: this fires
                     automatically as a side effect of picking a Container
                     Type / editing dimensions, so neither state should read
                     as an error or block the step. -->
                <p v-if="containerFitPreviewPending" class="qw-step-lede" style="margin-top: 10px;">
                  Calculating container fit…
                </p>
                <p v-else-if="containerFitPreviewError" class="qw-derived__warning" style="margin-top: 10px;">
                  Container fit preview unavailable right now ({{ containerFitPreviewError }}) — figures above may be out of date.
                </p>
                <div v-if="canViewContainerFit3D" class="qw-step-actions">
                  <button type="button" class="qw-ghost-btn" :disabled="containerFitPreviewPending" @click="openContainerFit3D">
                    <LucideIcon name="box" /> View container load in 3D
                  </button>
                </div>
                <p v-if="canViewContainerFit3D && activeItemHasContainerOverrides" class="qw-derived__hint qw-container-split__note">
                  Containers with their own gap / pallet are drawn at those values in the 3D view; the load plan's gaps apply to the rest.
                </p>
              </template>
            </div>
          </div>
          <div v-if="stepSaveError" class="qw-step-error">{{ stepSaveError }}</div>
          <p v-else-if="stepSaveMessage" class="qw-derived__hint" style="text-align: right;">{{ stepSaveMessage }}</p>
          <div class="qw-footer">
            <button type="button" class="qw-back-btn" @click="pageBack">← Back</button>
            <div class="qw-footer__actions">
                <button
                  type="button"
                  class="qw-back-btn"
                  :disabled="stepSaving || activeItemLocked"
                  @click="saveProgress"
                >
                  {{ stepSaving ? 'Saving…' : 'Save' }}
                </button>
              <button type="button" class="qw-next-btn" @click="pageNext">Next</button>
            </div>
          </div>
        </section>

        <!-- 04 · Address & delivery (shared, once) -->
        <section v-else-if="activePageStep === 'address'">
          <div class="qw-step-card">
            <h2 class="qw-step-title"><span class="qw-step-title__n">04</span>Address & Delivery</h2>
            <p v-if="customerAddressCount === 0" class="qw-step-lede qw-address-missing">
              {{ orderFrm?.doc?.customer }} has no address on file, so nothing could be filled in.
              <RouterLink :to="`/form/Customer/${encodeURIComponent(orderFrm?.doc?.customer || '')}`" target="_blank">Add an address to the customer</RouterLink>,
              then pick it here.
            </p>
            <fieldset :disabled="activeItemLocked" style="border: none; padding: 0; margin: 0;">
              <WizardStep
                :frm="quotationHeaderFrm"
                :fields="layoutFields('address', visibleAddressFields)"
                :keep-read-only="layoutReadOnly('address')"
                read-only-filter="exclude"
              />
            </fieldset>
            <!-- `address_display`/`shipping_address` are `read_only`, so the
                 "exclude" step above never renders them — same "only" split
                 the Complexity step's Calculated rail uses, just inline here
                 rather than off to the side, since these read as a caption
                 under each address picker, not a separate calculated panel. -->
            <WizardStep
              :frm="quotationHeaderFrm"
              :fields="layoutFields('address_display', ['address_display', 'shipping_address'])"
              read-only-filter="only"
              style="margin-top: 14px;"
            />
          </div>
          <div v-if="stepSaveError" class="qw-step-error">{{ stepSaveError }}</div>
          <p v-else-if="stepSaveMessage" class="qw-derived__hint" style="text-align: right;">{{ stepSaveMessage }}</p>
          <div class="qw-footer">
            <button type="button" class="qw-back-btn" @click="pageBack">← Back</button>
            <div class="qw-footer__actions">
                <button
                  type="button"
                  class="qw-back-btn"
                  :disabled="stepSaving || activeItemLocked"
                  @click="saveProgress"
                >
                  {{ stepSaving ? 'Saving…' : 'Save' }}
                </button>
              <button type="button" class="qw-next-btn" @click="pageNext">Next</button>
            </div>
          </div>
        </section>

        <!-- 05 · Exim / Incoterms (shared, once) -->
        <section v-else-if="activePageStep === 'exim'">
          <div class="qw-step-card">
            <h2 class="qw-step-title"><span class="qw-step-title__n">05</span>Exim / Incoterms</h2>
            <ExchangeRateMissingBanner
              v-if="missingExchangeRates.length"
              :missing="missingExchangeRates"
              :checking="exchangeRateRecheckPending"
              @recheck="recheckExchangeRates"
            />
            <!-- The standalone Currency / Exchange Rate / Transaction Date
                 block that used to head this step is gone (client spec,
                 2026-09-17): the freight table below states what each leg
                 converts FROM and AT in its own From and Ex. rate columns, so
                 repeating the trio here only invited a second, conflicting
                 answer. Currency is now chosen once, on Items & Pricing (see
                 `ITEMS_CURRENCY_FIELDS`), and `conversion_rate` /
                 `transaction_date` still ride along on this same frm —
                 see `CURRENCY_FIELDS`' own note for why the list survives
                 without a control. The CIF / DAP / Item rate chips went with
                 it; the Items & Pricing Item-rate line is where a missing
                 quarterly rate gets reported now, and the
                 `hitech_exchange_rate_flags` block below still calls out any
                 leg the engine had to cost at ₹0. -->


            <fieldset :disabled="activeItemLocked" style="border: none; padding: 0; margin: 0;">
              <WizardStep
                :frm="quotationHeaderFrm"
                :fields="layoutFields('exim', visibleEximFields)"
                :keep-read-only="layoutReadOnly('exim')"
                read-only-filter="exclude"
              />
            </fieldset>
            <WizardStep
              :frm="quotationHeaderFrm"
              :fields="layoutFields('exim_calculated', eximRailFields)"
              read-only-filter="only"
              style="margin-top: 14px;"
            />

            <!-- Freight Cost, per the client's target layout (2026-09-16).
                 One table for an international quote, a single figure for a
                 domestic one, never both and never neither: domestic freight
                 comes from the Domestic Freight Rate Master, is already in
                 INR, and has no CIF/DAP legs to convert. Every number is the
                 engine's; see `freightLegRows` / `freightRateChain`. -->
            <div class="qw-fx-divider" />
            <h3 class="qw-terms-notes__title">Freight Cost</h3>

            <template v-if="isDomesticQuote">
              <div class="qw-freight-domestic">
                <span class="qw-totals-box__k">Domestic Freight (INR)</span>
                <span class="qw-freight-total__v">{{ money(freightTotal) }}</span>
                <p class="qw-derived__hint qw-items-currency__note">
                  From the Domestic Freight Rate Master for this destination and vehicle type, plus whatever the
                  Incoterm adds. This is the <strong>Freight &amp; Logistics</strong> line on the quotation.
                </p>
              </div>
            </template>

            <template v-else>
              <div v-if="freightLegRows.length" class="qw-pricing-table-wrap qw-container-split">
                <table class="qw-quotation-items qw-pricing-table">
                  <thead>
                    <tr>
                      <th>Leg</th>
                      <th>Amount</th>
                      <th>From</th>
                      <th>To</th>
                      <th>Ex. rate</th>
                      <th>Converted amount</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr v-for="row in freightLegRows" :key="row.leg">
                      <td class="qw-pricing-table__label">{{ row.leg }}</td>
                      <td class="qw-pricing-table__num">{{ money(row.amount, row.from) }}</td>
                      <td class="qw-pricing-table__num">{{ row.from }}</td>
                      <td class="qw-pricing-table__num">{{ row.to }}</td>
                      <td class="qw-pricing-table__num">
                        <span v-if="row.from === row.to" class="qw-container-split__muted">—</span>
                        <template v-else>{{ row.rate }}</template>
                      </td>
                      <td class="qw-pricing-table__num qw-pricing-table__final">{{ money(row.converted) }}</td>
                    </tr>
                  </tbody>
                </table>
              </div>
              <!-- Names the fields the rate is actually matched on, which
                   changed with the backend's new keying: Customer + Freight
                   Region + the quarter of the quotation date. Port of
                   Discharge only breaks ties between rows that already
                   matched, so telling the estimator to go and set it (as this
                   hint did until 2026-09-17) sent them to the wrong field. -->
              <p v-else class="qw-derived__hint qw-items-currency__note">
                No freight legs yet — pick an Incoterm and a Freight Region with a matching International Freight Rate
                Master row for this customer and quarter.
              </p>

              <!-- The per-container chain behind each Amount, so the figures
                   above can be checked rather than trusted. -->
              <p v-if="freightRateChain" class="qw-derived__hint qw-items-currency__note">
                Amount = base rate per container × {{ freightRateChain.containers }}
                {{ freightRateChain.containers === 1 ? 'container' : 'containers' }} ×
                <strong>{{ freightRateChain.factor }}</strong> rate factor<template v-if="freightRateChain.containerType">
                  for {{ freightRateChain.containerType }}</template>.<template v-for="(base, i) in freightRateChain.bases" :key="base.label">{{ i ? ',' : '' }}
                  {{ base.label }} base {{ money(base.amount, freightRateChain.currency) }}</template><template
                  v-if="freightRateChain.bases.length">.</template>
              </p>

              <div class="qw-freight-total">
                <span class="qw-freight-total__k">Total Freight Cost (INR)</span>
                <span class="qw-freight-total__v">{{ money(freightTotal) }}</span>
              </div>
              <p v-if="freightTotalMismatch" class="qw-derived__warning qw-items-currency__note">
                The rows above add up to {{ money(freightRowsTotal) }}, not {{ money(freightTotal) }} — a leg is
                missing from this breakdown. Tell the developer before quoting this.
              </p>
              <p class="qw-derived__hint qw-items-currency__note">
                Becomes the <strong>Freight &amp; Logistics</strong> line on the quotation. Freight per kg
                {{ money(quotationHeaderFrm?.doc?.hitech_freight_inr_per_kg) }} = this total ÷
                {{ quotationHeaderFrm?.doc?.hitech_total_gross_weight_kg || 0 }} kg gross weight.
              </p>
            </template>
            <!-- `hitech_exchange_rate_flags`, pulled out of the rail above
                 (see `eximRailFields`): non-empty means a quarter's rate is
                 missing and that leg was costed at 0 INR, never 1:1. -->
            <div v-if="otherFreightFlags" class="qw-fx-flags">
              <span class="qw-fx-flags__title">
                <LucideIcon name="triangle-alert" /> Missing rate configuration
              </span>
              <span class="qw-derived__warning qw-fx-flags__text">{{ otherFreightFlags }}</span>
            </div>
            <!-- The Item Deal Value figures moved to Items & Pricing, where
                 the item is priced (EXIM_HIDDEN_FIELDS), so this tab no
                 longer warns about them filling in. -->
            <!-- Live freight preview status -- see `runFreightPreview()`. Quiet
                 by design: this fires automatically as a side effect of typing,
                 so neither state should read as an error or block the step. -->
            <p v-if="freightPreviewPending" class="qw-step-lede" style="margin-top: 10px;">
              Calculating freight preview…
            </p>
            <p v-else-if="freightPreviewError" class="qw-derived__warning" style="margin-top: 10px;">
              Freight preview unavailable right now ({{ freightPreviewError }}) — figures below may be out of date.
            </p>
          </div>
          <div v-if="stepSaveError" class="qw-step-error">{{ stepSaveError }}</div>
          <p v-else-if="stepSaveMessage" class="qw-derived__hint" style="text-align: right;">{{ stepSaveMessage }}</p>
          <div class="qw-footer">
            <button type="button" class="qw-back-btn" @click="pageBack">← Back</button>
            <div class="qw-footer__actions">
                <button
                  type="button"
                  class="qw-back-btn"
                  :disabled="stepSaving || activeItemLocked"
                  @click="saveProgress"
                >
                  {{ stepSaving ? 'Saving…' : 'Save' }}
                </button>
              <button type="button" class="qw-next-btn" @click="pageNext">Next</button>
            </div>
          </div>
        </section>

        <!-- 06 · Terms & conditions (shared, once) -->
        <section v-else-if="activePageStep === 'terms'">
          <div class="qw-step-card">
            <h2 class="qw-step-title"><span class="qw-step-title__n">06</span>Terms & Conditions</h2>
            <p class="qw-step-lede">
              {{ currentTerms.length || 26 }} terms, sensible defaults pre-ticked. Selection is per quote.
            </p>
            <div v-if="termConflicts.length" class="qw-submit-warnings" role="alert">
              <div class="qw-submit-warnings__title">These terms don't match the quote</div>
              <ul class="qw-submit-warnings__list" style="margin-bottom:0;">
                <li v-for="c in termConflicts" :key="c">{{ c }}</li>
              </ul>
            </div>
            <fieldset :disabled="activeItemLocked" style="border: none; padding: 0; margin: 0;">
            <div v-if="termsError" class="qw-step-error">{{ termsError }}</div>
            <p v-else-if="termsLoading" class="qw-step-lede">Loading terms…</p>
            <div v-else class="qw-terms-grid">
              <label v-for="(entry, i) in currentTerms" :key="entry.key" class="qw-term-item">
                <input type="checkbox" :checked="entry.row?.selected == 1" @change="toggleTerm(entry)" />
                <span class="qw-term-item__n">{{ String(i + 1).padStart(2, '0') }}</span>
                <span class="qw-term-item__text">{{ entry.text }}</span>
              </label>
            </div>
            <div v-if="!termsError && !termsLoading && retiredTerms.length" class="qw-terms-retired">
              <h3 class="qw-terms-notes__title">Retired terms on this quote</h3>
              <p class="qw-step-lede">
                From before the client's current T&amp;C sheet. Ticked ones still print — untick any that no longer apply.
              </p>
              <div class="qw-terms-grid">
                <label v-for="entry in retiredTerms" :key="entry.key" class="qw-term-item qw-term-item--retired">
                  <input type="checkbox" :checked="entry.row?.selected == 1" @change="toggleTerm(entry)" />
                  <span class="qw-term-item__badge">Retired</span>
                  <span class="qw-term-item__text">{{ entry.text }}</span>
                </label>
              </div>
            </div>
            <div class="qw-terms-notes">
              <h3 class="qw-terms-notes__title">Notes & exclusions</h3>
              <WizardStep
                :frm="quotationHeaderFrm"
                :fields="layoutFields('terms_notes', TERMS_FIELDS)"
                :keep-read-only="layoutReadOnly('terms_notes')"
                read-only-filter="exclude"
              />
            </div>
            <div class="qw-terms-notes">
              <h3 class="qw-terms-notes__title">Terms and Conditions</h3>
              <div v-if="tcError" class="qw-step-error">{{ tcError }}</div>
              <WizardStep :frm="quotationHeaderFrm" :fields="tcLayoutFields.filter((f) => f !== 'terms')" :keep-read-only="layoutReadOnly('terms_template')" read-only-filter="exclude" />
              <!-- Term Details gets its own rich-text box: the SDK shows an
                   editable Text Editor field as raw HTML (see RichTextEditor.vue). -->
              <div v-if="tcLayoutFields.includes('terms')" class="qw-tc-details">
                <div class="qw-tc-details__label">{{ quotationHeaderFrm.fields_dict?.terms?.df?.label || 'Term Details' }}</div>
                <RichTextEditor
                  :model-value="quotationHeaderFrm.doc?.terms || ''"
                  :disabled="quotationSubmitted() || layoutReadOnly('terms_template').includes('terms')"
                  placeholder="Pick a Terms template above, or type the terms here."
                  @update:model-value="(v) => quotationHeaderFrm.set_value('terms', v)"
                />
              </div>
            </div>
            </fieldset>
          </div>
          <div v-if="stepSaveError" class="qw-step-error">{{ stepSaveError }}</div>
          <p v-else-if="stepSaveMessage" class="qw-derived__hint" style="text-align: right;">{{ stepSaveMessage }}</p>
          <div class="qw-footer">
            <button type="button" class="qw-back-btn" @click="pageBack">← Back</button>
            <div class="qw-footer__actions">
                <button
                  type="button"
                  class="qw-back-btn"
                  :disabled="stepSaving || activeItemLocked"
                  @click="saveProgress"
                >
                  {{ stepSaving ? 'Saving…' : 'Save' }}
                </button>
              <button type="button" class="qw-next-btn" @click="pageNext">Next</button>
            </div>
          </div>
        </section>

        <!-- 07 · Delivery & Payment terms (shared, once) -- this app's Delivery
             Terms field, then the Quotation's own "Terms" tab -->
        <section v-else-if="activePageStep === 'payment'">
          <div class="qw-step-card">
            <h2 class="qw-step-title"><span class="qw-step-title__n">07</span>Delivery & Payment Terms</h2>
            <p class="qw-step-lede">
              State the delivery terms (e.g. "10-12 weeks from drawing approval"), then pick a Payment Terms Template
              to fill the schedule, or add the rows yourself. Amounts are recalculated from the quotation's grand
              total when it is saved.
            </p>
            <fieldset :disabled="activeItemLocked" style="border: none; padding: 0; margin: 0;">
              <WizardStep
                :frm="quotationHeaderFrm"
                :fields="layoutFields('payment', PAYMENT_FIELDS)"
                :keep-read-only="layoutReadOnly('payment')"
                read-only-filter="exclude"
              />
              <WizardStep :frm="quotationHeaderFrm" :fields="layoutFields('payment_schedule', [PAYMENT_TABLE_FIELD])" />
            </fieldset>
            <div v-if="deliveryIncotermConflict" class="qw-submit-warnings" role="alert" style="margin-top: 12px;">
              <div class="qw-submit-warnings__title">{{ deliveryIncotermConflict }}</div>
            </div>
            <div v-if="paymentTermsError" class="qw-step-error">{{ paymentTermsError }}</div>
          </div>
          <div v-if="stepSaveError" class="qw-step-error">{{ stepSaveError }}</div>
          <p v-else-if="stepSaveMessage" class="qw-derived__hint" style="text-align: right;">{{ stepSaveMessage }}</p>
          <div class="qw-footer">
            <button type="button" class="qw-back-btn" @click="pageBack">← Back</button>
            <div class="qw-footer__actions">
                <button
                  type="button"
                  class="qw-back-btn"
                  :disabled="stepSaving || activeItemLocked"
                  @click="saveProgress"
                >
                  {{ stepSaving ? 'Saving…' : 'Save' }}
                </button>
              <button type="button" class="qw-next-btn" @click="pageNext">Next</button>
            </div>
          </div>
        </section>

        <!-- 08 · Review & submit -->
        <section v-else-if="activePageStep === 'review'">
          <ExchangeRateMissingBanner
            v-if="missingExchangeRates.length"
            :missing="missingExchangeRates"
            :checking="exchangeRateRecheckPending"
            @recheck="recheckExchangeRates"
          />
          <!-- The number the customer will be quoted, first: Review used to
               list every section but never the total. -->
          <div class="qw-quote-total">
            <div class="qw-quote-total__head">Quote total</div>
            <div v-for="row in quoteTotals.rows" :key="row.label" class="qw-quote-total__row">
              <span>{{ row.label }}<span v-if="row.hint" class="qw-quote-total__hint"> · {{ row.hint }}</span></span>
              <span class="qw-quote-total__v">{{ row.inr }}<span v-if="row.fc" class="qw-quote-total__fc">{{ row.fc }}</span></span>
            </div>
            <div class="qw-quote-total__row qw-quote-total__row--grand">
              <span>Grand total</span>
              <span class="qw-quote-total__v">{{ quoteTotals.grandInr }}<span v-if="quoteTotals.grandFc" class="qw-quote-total__fc">{{ quoteTotals.grandFc }}</span></span>
            </div>
          </div>
          <div v-for="sec in reviewSections" :key="sec.key" class="qw-review-card">
            <div class="qw-review-card__head">
              <span class="qw-review-card__n">{{ sec.n }}</span>
              <span class="qw-review-card__title">{{ sec.title }}</span>
              <button type="button" class="qw-review-card__edit" @click="activePageStep = sec.key">Edit section</button>
            </div>
            <div class="qw-review-card__rows">
              <div
                v-for="row in sec.rows"
                :key="row.label"
                class="qw-review-card__row"
                :class="{ 'qw-review-card__row--full': row.list }"
              >
                <span class="qw-review-card__k">{{ row.label }}</span>
                <span v-if="!row.list" class="qw-review-card__v">{{ row.value }}</span>
                <ul v-else class="qw-review-terms-list">
                  <li v-for="(text, i) in row.list" :key="i" class="qw-review-terms-list__item">
                    <LucideIcon name="check" />
                    <span>{{ text }}</span>
                  </li>
                </ul>
              </div>
            </div>
          </div>

          <div class="qw-review-card">
            <div class="qw-review-card__head">
              <span class="qw-review-card__title">Items ({{ items.length }})</span>
              <button type="button" class="qw-review-card__edit" @click="activePageStep = 'pricing'">Edit section</button>
            </div>
            <table class="qw-quotation-items">
              <thead>
                <tr>
                  <th>Item</th>
                  <th>Quantity</th>
                  <th>Final amount</th>
                  <th>Status</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                <template v-for="row in itemsPricingRows" :key="row.key">
                  <tr>
                    <td>{{ row.label }}</td>
                    <td>{{ row.quantity }}</td>
                    <td>{{ row.finalAmount }}</td>
                    <td>
                      <span class="qw-submit-badge" :class="`qw-submit-badge--${row.submitState}`">{{ row.submitState }}</span>
                    </td>
                    <td>
                      <button type="button" class="qw-review-card__edit" @click="goToItem(row.key)">Costing →</button>
                    </td>
                  </tr>
                  <tr v-if="row.item.submitState === 'failed' && row.item.submitError">
                    <td colspan="5" class="qw-submit-error-row">{{ row.item.submitError }}</td>
                  </tr>
                </template>
              </tbody>
            </table>
          </div>

          <div v-if="submitPhase === 'partial-failure'" class="qw-error-banner">
            <span class="qw-error-banner__icon"><LucideIcon name="x" /></span>
            <div style="min-width:0;">
              <div class="qw-error-banner__title">
                {{ items.filter((i) => i.submitState === 'succeeded').length }} of {{ items.length }} items submitted and
                mapped to Quotation {{ quotationName }}
              </div>
              <div class="qw-error-banner__body">
                An item failed and submitted items cannot be undone here. Fix the issue below, then Retry — items already
                submitted are skipped.
              </div>
            </div>
          </div>

          <div v-if="submitWarnings.length && !activeItemLocked" class="qw-submit-warnings" role="alert">
            <div class="qw-submit-warnings__title">Before you submit</div>
            <ul class="qw-submit-warnings__list">
              <li v-for="w in submitWarnings" :key="w.key || w.step">
                {{ w.text }}
                <button type="button" class="qw-submit-warnings__fix" @click="selectPageStep(PAGE_STEPS.findIndex((p) => p.key === w.step))">Fix</button>
              </li>
            </ul>
            <label class="qw-submit-warnings__ack">
              <input v-model="submitAnyway" type="checkbox" /> Submit anyway
            </label>
          </div>

          <div v-if="stepSaveError" class="qw-step-error">{{ stepSaveError }}</div>
          <p v-else-if="stepSaveMessage" class="qw-derived__hint" style="text-align: right;">{{ stepSaveMessage }}</p>
          <div v-if="submitAllError" class="qw-step-error">{{ submitAllError }}</div>

          <div class="qw-footer">
            <button type="button" class="qw-back-btn" @click="pageBack">← Back</button>
            <div class="qw-footer__actions">
              <button
                v-if="!allSucceeded && !activeItemLocked"
                type="button"
                class="qw-back-btn"
                :disabled="stepSaving"
                @click="saveProgress"
              >
                {{ stepSaving ? 'Saving…' : 'Save' }}
              </button>
              <button
                v-if="canDuplicate"
                type="button"
                class="qw-back-btn"
                :disabled="duplicating"
                title="Start a new quotation pre-filled from this one"
                @click="duplicateQuotation"
              >
                Duplicate
              </button>
              <button
                v-if="quotationName"
                type="button"
                class="qw-back-btn"
                :disabled="pdfDownloading"
                @click="downloadQuotationPdf"
              >
                {{ pdfDownloading ? 'Preparing PDF…' : 'Download PDF' }}
              </button>
              <button
                v-if="!activeItemLocked"
                type="button"
                class="qw-next-btn"
                :disabled="!canSubmit || finishSubmitting || (submitWarnings.length > 0 && !submitAnyway)"
                :title="submitWarnings.length > 0 && !submitAnyway ? 'Check “Before you submit” above, then tick “Submit anyway”.' : undefined"
                @click="submitQuotation"
              >
                {{ submitPhase === 'running' || finishSubmitting ? 'Submitting…' : submitPhase === 'partial-failure' ? 'Retry' : 'Submit' }}
              </button>
            </div>
          </div>
        </section>
      </div>

      <ChildRowDrawer :frm="activeItem?.frm ?? null" :root="wizardEl" :read-only="activeItemLocked" />
      <ContainerFit3D
        :open="containerFit3DOpen"
        :layout="activeItem?.containerFitLayout ?? null"
        :quantity="activeItem ? normalizedQuantity(activeItem) : 1"
        :item-label="activeItem ? itemLabel(activeItem, items.indexOf(activeItem)) : ''"
        :costing-worksheet="activeItemWorksheetName"
        :container-type="activeItem?.frm?.doc?.container_type ?? null"
        :ext-length-mm="Number(activeItem?.frm?.doc?.ext_length_mm) || 0"
        :ext-width-mm="Number(activeItem?.frm?.doc?.ext_width_mm) || 0"
        :ext-height-mm="Number(activeItem?.frm?.doc?.ext_height_mm) || 0"
        :total-weight-kg="Number(activeItem?.frm?.doc?.total_weight_kg) || 0"
        :standard-gap-mm="numberOrNull(activeItem?.frm?.doc?.standard_gap_mm)"
        :pallet-thickness-mm="numberOrNull(activeItem?.frm?.doc?.pallet_thickness_mm)"
        :container-overrides="activeItem ? containerOverridesPayload(containerOverrideRows(activeItem)) : []"
        :locked="activeItemLocked"
        @refresh="onContainerFitPlanChanged"
        @close="containerFit3DOpen = false"
      />
    </template>
  </div>
</template>

<style scoped>
/* Hi-Tech Radiators brandbook (Nunito / IBM Plex Mono, navy-on-canvas
   palette), scoped to this page only — see src/assets/brand.css for the
   shared tokens this mirrors, and frappe-form.css for the SDK-control
   tokens re-tinted the same way. */
.qw-wizard {
  --qw-primary: #0B3465;
  --qw-primary-dark: #0B3465;
  --qw-primary-hover: #0E4079;
  --qw-primary-tint: #E9EFF7;
  --qw-border: #D7DEE8;
  --qw-row-border: #EDF1F6;
  --qw-text: #0E1B2B;
  --qw-body: #33414F;
  --qw-muted: #5E6B7A;
  --qw-faint: #94A0AE;
  font-family: 'Nunito', system-ui, sans-serif;
  color: var(--qw-body);
  padding: 30px 36px 80px;
  margin: 0 auto;
  max-width: 1400px;
}

.qw-crumbtrail {
  display: flex;
  align-items: center;
  gap: 6px;
  font: 500 11px/1 'IBM Plex Mono', monospace;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--qw-faint);
  margin-bottom: 10px;
}

.qw-crumbtrail__link {
  color: var(--qw-muted);
}

.qw-crumbtrail__link:hover {
  color: var(--qw-primary-dark);
}

.qw-crumbtrail__current {
  color: var(--qw-primary-dark);
}

.qw-heading {
  margin: 0 0 22px;
  font: 900 32px/1.15 'Nunito', system-ui, sans-serif;
  letter-spacing: -0.02em;
  color: var(--qw-text);
}

.qw-notice {
  display: flex;
  align-items: center;
  gap: 14px;
  background: var(--qw-primary-tint);
  border: 1px solid var(--qw-border);
  border-radius: 8px;
  padding: 15px 18px;
  margin-bottom: 18px;
  font-size: 13px;
  color: var(--qw-primary-dark);
}

.qw-notice--locked {
  justify-content: space-between;
  flex-wrap: wrap;
}

.qw-notice__hint {
  margin-top: 4px;
  color: var(--qw-muted);
}

.qw-error-banner {
  display: flex;
  align-items: flex-start;
  gap: 12px;
  background: #fef2f2;
  border: 1px solid #fecaca;
  border-radius: 8px;
  padding: 15px 18px;
  margin-bottom: 18px;
}

.qw-error-banner__icon {
  color: #e63946;
  font-size: 17px;
  flex: none;
}

.qw-error-banner__title {
  font-size: 14.5px;
  font-weight: 700;
  color: #991b1b;
}

.qw-error-banner__body {
  font-size: 13px;
  color: #b91c1c;
  margin-top: 3px;
  word-break: break-word;
}

.qw-loading {
  background: #fff;
  border: 1px solid var(--qw-border);
  border-radius: 8px;
  padding: 48px;
  text-align: center;
  color: var(--qw-faint);
  font-size: 14px;
  font-weight: 600;
}

.qw-topline {
  display: flex;
  align-items: center;
  gap: 14px;
}

.qw-topline :deep(.wizard-crumbs) {
  flex: 1;
  margin-bottom: 0;
}

.qw-save-pill {
  flex: none;
  font: 700 11px/1 'Nunito', system-ui, sans-serif;
  color: var(--qw-muted);
  background: var(--qw-row-border);
  border-radius: 999px;
  padding: 8px 12px;
  white-space: nowrap;
}

.qw-step-layout {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 16px;
  align-items: start;
  margin-top: 22px;
}

/* The second track exists only while the Calculated rail does. A step with
   nothing derived (Product Line) would otherwise keep 300px of empty column
   beside its card. */
@media (min-width: 1080px) {
  .qw-step-layout--rail {
    grid-template-columns: minmax(0, 1fr) 300px;
  }
}

.qw-step-main {
  display: flex;
  flex-direction: column;
  gap: 16px;
  min-width: 0;
}

.qw-step-card {
  min-width: 0;
  background: #fff;
  border: 1px solid var(--qw-border);
  border-radius: 8px;
  padding: 24px;
  box-shadow: 0 2px 8px rgba(38, 38, 38, 0.08);
  margin-top: 22px;
}

.qw-step-lede {
  margin: 0 0 18px;
  font: 400 15px/22px 'Nunito', system-ui, sans-serif;
  color: var(--qw-muted);
  max-width: 64ch;
}

.qw-review-card {
  min-width: 0;
  background: #fff;
  border: 1px solid var(--qw-border);
  border-radius: 8px;
  padding: 18px 20px;
  box-shadow: 0 2px 8px rgba(38, 38, 38, 0.08);
  margin-top: 14px;
}

.qw-review-card__head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 16px;
  border-bottom: 1px solid var(--qw-border);
  padding-bottom: 10px;
}

.qw-review-card__n {
  font: 500 14px/1 'IBM Plex Mono', monospace;
  color: var(--qw-primary);
  font-variant-numeric: tabular-nums;
  margin-right: 12px;
}

.qw-review-card__title {
  font: 800 20px/1.2 'Nunito', system-ui, sans-serif;
  color: var(--qw-text);
}

.qw-review-card__edit {
  margin-left: auto;
  background: transparent;
  border: none;
  padding: 6px 10px;
  border-radius: 8px;
  font: 700 13px/1 'Nunito', system-ui, sans-serif;
  color: var(--qw-primary-dark);
  cursor: pointer;
}

.qw-review-card__edit:hover {
  background: var(--qw-primary-tint);
}

.qw-review-card__edit--danger {
  color: #b91c1c;
}

.qw-review-card__edit--danger:hover {
  background: #fef2f2;
}

.qw-review-card__rows {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 10px 22px;
  margin-top: 14px;
}

.qw-review-card__row {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.qw-review-card__k {
  font: 600 12px/16px 'Nunito', system-ui, sans-serif;
  color: var(--qw-faint);
}

.qw-review-card__v {
  font: 400 15px/20px 'Nunito', system-ui, sans-serif;
  color: var(--qw-text);
  overflow-wrap: anywhere;
  /* Lets `address_display`/`shipping_address`'s <br>-to-newline conversion
     (see `brJoinedToLines` above) actually render as line breaks — has no
     effect on every other value here, none of which contain newlines. */
  white-space: pre-line;
}

/* The selected-terms checklist needs the full card width, not the 1/3 column
   every other fact-row gets — a run of 20 items crammed into one column reads
   worse than the flattened semicolon-joined string it replaced. */
.qw-review-card__row--full {
  grid-column: 1 / -1;
}

.qw-items-totals-heading {
  margin-top: 16px;
  padding-top: 14px;
  border-top: 1px solid var(--qw-border);
}

/* Currency for this quote, sitting between the item rows and the totals --
   the decision belongs next to the pricing it changes. */
.qw-items-currency {
  margin-top: 16px;
  padding-top: 14px;
  border-top: 1px solid var(--qw-border);
  max-width: 560px;
}

.qw-items-currency__field {
  display: flex;
  flex-direction: column;
  gap: 6px;
  max-width: 230px;
}

.qw-items-currency__label {
  font-size: 13px;
  font-weight: 600;
  color: var(--app-label);
}

.qw-items-currency__select {
  height: var(--app-input-h);
}

.qw-items-currency__note {
  margin: 6px 0 0;
}

/* Freight Cost block on the Exim step: the leg table and the total banner
   under it. (The Freight Rate Source / Container Type / Number of
   Containers traceability row that used to sit above the table was removed
   2026-10-12, client instruction -- it was confusing rather than helpful on
   the common single-item quote where none of those three vary.) */
.qw-freight-total {
  margin-top: 12px;
  padding: 12px 16px;
  border-radius: 10px;
  background: var(--qw-navy, #0b3465);
  color: #fff;
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
}

.qw-freight-total__k {
  font: 500 11px/1 'IBM Plex Mono', monospace;
  letter-spacing: 0.09em;
  text-transform: uppercase;
  opacity: 0.85;
}

.qw-freight-total__v {
  font: 700 19px/1.2 'IBM Plex Mono', monospace;
}

.qw-freight-domestic {
  margin-top: 12px;
  padding: 12px 16px;
  border: 1px solid var(--qw-border);
  border-radius: 10px;
  display: flex;
  flex-direction: column;
  gap: 4px;
  max-width: 560px;
}

.qw-freight-domestic .qw-freight-total__v {
  color: var(--qw-text, #0e1b2b);
}

/* The divider now lives on the heading above, so the totals grid itself
   doesn't need its own — avoids a doubled-up border/gap. */
.qw-items-totals-grid {
  margin-top: 10px;
  padding-top: 0;
  border-top: none;
}

.qw-review-terms-list {
  list-style: none;
  margin: 4px 0 0;
  padding: 0;
  display: grid;
  grid-template-columns: repeat(2, 1fr);
  gap: 7px 22px;
}

.qw-review-terms-list__item {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  font: 400 14px/1.5 'Nunito', system-ui, sans-serif;
  color: var(--qw-text);
}

.qw-review-terms-list__item :deep(.lucide) {
  flex: none;
  margin-top: 3px;
  width: 14px;
  height: 14px;
  color: var(--qw-primary);
}

.qw-quotation-items {
  width: 100%;
  border-collapse: collapse;
  margin-top: 16px;
  font: 400 13.5px/1.4 'Nunito', system-ui, sans-serif;
}

.qw-quotation-items th {
  text-align: left;
  font: 600 11px/1 'IBM Plex Mono', monospace;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  color: var(--qw-faint);
  padding: 0 10px 8px;
  border-bottom: 1px solid var(--qw-border);
}

.qw-quotation-items td {
  padding: 9px 10px;
  border-bottom: 1px solid var(--qw-row-border);
  color: var(--qw-text);
}

/* Items & Pricing: one row per item, child-table style, instead of a card
   per item — same shell as `.qw-quotation-items` (Review & Submit's own
   read-only items table) but with inline-editable Qty/Description cells and
   a per-row actions cell. */
.qw-pricing-table-wrap {
  overflow-x: auto;
  margin-top: 16px;
  border: 1px solid var(--qw-border);
  border-radius: 8px;
}

.qw-pricing-table {
  margin-top: 0;
  white-space: nowrap;
}

.qw-pricing-table th {
  background: var(--qw-row-border);
  padding: 8px 10px;
  white-space: nowrap;
}

.qw-pricing-table td {
  vertical-align: middle;
}

.qw-pricing-table tbody tr:hover {
  background: var(--qw-row-border);
}

.qw-pricing-table tbody tr:last-child td {
  border-bottom: none;
}

.qw-pricing-table__label {
  font-weight: 600;
}

.qw-pricing-table__num {
  font: 700 13px/1 'IBM Plex Mono', monospace;
}

.qw-pricing-table__fx {
  display: block;
  margin-top: 2px;
  font-size: 11.5px;
  font-weight: 500;
  color: var(--app-muted, #64748b);
}

.qw-pricing-table__final {
  color: var(--qw-primary);
}

.qw-pricing-table td:has(> .qw-inline-input) {
  min-width: 150px;
}

/* Container / Logistics: one line per container for the active item (see
   `activeContainerBreakdown`). Same shell as the pricing table; capped in
   height with a sticky header and totals row so a many-container order
   doesn't push the rest of the page away. */
.qw-container-split__heading {
  display: block;
  margin-top: 18px;
}

.qw-container-split {
  margin-top: 8px;
  max-height: 360px;
  overflow: auto;
}

.qw-container-split thead th {
  position: sticky;
  top: 0;
  z-index: 1;
  padding-top: 8px;
}

.qw-container-split tfoot td {
  position: sticky;
  bottom: 0;
  background: #fff;
  border-top: 1px solid var(--qw-border);
  border-bottom: none;
}

.qw-container-split__muted {
  font: 500 12px/1 'Nunito', system-ui, sans-serif;
  color: var(--qw-faint);
}

.qw-container-split__over {
  color: #E63946;
}

/* Per-container Gap / Pallet inputs: compact, overriding the pricing table's
   150px min for inline-input cells. Overridden rows get a faint primary tint
   (kept on hover) and a small text "reset". */
.qw-container-split td:has(> .qw-inline-input--mm) {
  min-width: 0;
}

.qw-inline-input--mm {
  width: 76px;
  min-width: 76px;
  padding: 4px 7px;
  font-family: 'IBM Plex Mono', monospace;
}

.qw-container-split tbody tr.qw-container-split__row--override,
.qw-container-split tbody tr.qw-container-split__row--override:hover {
  background: color-mix(in srgb, var(--qw-primary) 7%, transparent);
}

.qw-container-split__reset {
  margin-left: 6px;
  padding: 0;
  border: none;
  background: none;
  font: 600 11.5px/1 'Nunito', system-ui, sans-serif;
  color: var(--qw-primary);
  cursor: pointer;
  text-decoration: underline;
}

.qw-container-split__note {
  margin: 8px 0 0;
}

.qw-pricing-table__actions {
  display: flex;
  align-items: center;
  gap: 4px;
  white-space: nowrap;
}

.qw-totals-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
  gap: 10px 18px;
  margin-top: 24px;
  padding-top: 20px;
  border-top: 1px solid var(--qw-border);
}

.qw-totals-box {
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.qw-totals-box__k {
  font: 600 12px/16px 'Nunito', system-ui, sans-serif;
  color: var(--qw-faint);
}

.qw-totals-box__v {
  font: 700 14px/1 'IBM Plex Mono', monospace;
  color: var(--qw-text);
  background: var(--qw-row-border);
  border: 1px solid var(--qw-border);
  border-radius: 6px;
  padding: 7px 10px;
}

.qw-inline-input {
  width: 100%;
  min-width: 120px;
  font: 400 13.5px/1.4 'Nunito', system-ui, sans-serif;
  color: var(--qw-text);
  background: #fff;
  border: 1px solid var(--qw-border);
  border-radius: 8px;
  padding: 6px 9px;
}

.qw-inline-input:disabled {
  background: var(--qw-row-border);
  color: var(--qw-faint);
  cursor: not-allowed;
}

.qw-inline-input:focus {
  outline: none;
  border-color: var(--qw-primary);
}

.qw-inline-input--qty {
  width: 72px;
  min-width: 72px;
}

.qw-terms-grid {
  display: grid;
  grid-template-columns: repeat(2, 1fr);
  gap: 4px 28px;
}

.qw-terms-retired {
  margin-top: 22px;
}

.qw-term-item__badge {
  flex: none;
  font: 700 10.5px/1 'Nunito', system-ui, sans-serif;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  padding: 3px 6px;
  border-radius: 4px;
  background: #fef3c7;
  color: #92400e;
}

.qw-term-item--retired .qw-term-item__text {
  color: var(--qw-muted);
}

.qw-term-item {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 9px 0;
  border-bottom: 1px solid var(--qw-row-border);
  cursor: pointer;
  font: 400 14px/1.4 'Nunito', system-ui, sans-serif;
  color: var(--qw-text);
}

.qw-term-item input[type='checkbox'] {
  flex: none;
  width: 16px;
  height: 16px;
  accent-color: var(--qw-primary);
}

.qw-term-item__n {
  flex: none;
  font: 500 12px/1 'IBM Plex Mono', monospace;
  color: var(--qw-faint);
}

.qw-term-item__text {
  min-width: 0;
}

.qw-terms-notes {
  margin-top: 22px;
  padding-top: 20px;
  border-top: 1px solid var(--qw-border);
}

.qw-tc-details {
  margin-top: 14px;
}
.qw-tc-details__label {
  margin-bottom: 6px;
  font-size: 13px;
  font-weight: 600;
  color: var(--qw-text);
}
.qw-terms-notes__title {
  margin: 0 0 12px;
  font: 700 15px/1.2 'Nunito', system-ui, sans-serif;
  color: var(--qw-text);
}

.qw-submit-badge {
  font: 700 11px/1 'Nunito', system-ui, sans-serif;
  border-radius: 999px;
  padding: 5px 9px;
  text-transform: capitalize;
  white-space: nowrap;
}

.qw-submit-badge--pending {
  background: var(--qw-row-border);
  color: var(--qw-muted);
}

.qw-submit-badge--submitting {
  background: #fff7e6;
  color: #92600a;
}

.qw-submit-badge--succeeded {
  background: #e8f7ee;
  color: #1a7f4b;
}

.qw-submit-badge--failed {
  background: #fef2f2;
  color: #b91c1c;
}

.qw-submit-error-row {
  padding: 0 10px 12px !important;
  font-size: 12.5px;
  color: #b91c1c;
  border-bottom: 1px solid var(--qw-row-border);
}

.qw-item-tabs {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

/* Item switcher row on the Costing Sheet step: breathing room between the
   wizard tabs above and the per-item sub-step tabs below. */
.qw-item-tabs--switcher {
  margin: 14px 0;
}

.qw-item-tabs__eyebrow {
  font: 700 11px/1 'Nunito', system-ui, sans-serif;
  color: var(--qw-faint);
  letter-spacing: 0.08em;
  text-transform: uppercase;
  margin-right: 4px;
}

.qw-item-tab {
  font: 700 13px/1 'Nunito', system-ui, sans-serif;
  border-radius: 8px;
  padding: 9px 14px;
  cursor: pointer;
  background: #fff;
  color: var(--qw-muted);
  border: 1px solid var(--qw-border);
  display: flex;
  align-items: center;
  gap: 6px;
}

.qw-item-tab:hover {
  background: var(--qw-row-border);
}

.qw-item-tab.is-active {
  background: var(--qw-primary);
  color: #fff;
  border-color: var(--qw-primary);
}

.qw-item-tab__badge {
  color: inherit;
  opacity: 0.85;
}

.qw-step-title {
  display: flex;
  align-items: baseline;
  gap: 10px;
  margin: 0 0 18px;
  font: 800 20px/1.2 'Nunito', system-ui, sans-serif;
  color: var(--qw-text);
}

.qw-step-title__n {
  font: 500 14px/1 'IBM Plex Mono', monospace;
  color: var(--qw-primary);
  font-variant-numeric: tabular-nums;
}

.qw-derived {
  min-width: 0;
  background: #fff;
  border: 1px solid var(--qw-border);
  border-radius: 8px;
  padding: 20px;
  box-shadow: 0 2px 8px rgba(38, 38, 38, 0.08);
  margin-top: 22px;
}

.qw-derived__eyebrow {
  font: 500 11px/1 'IBM Plex Mono', monospace;
  letter-spacing: 0.1em;
  color: var(--qw-primary-dark);
}

.qw-derived__hint {
  font: 400 12px/17px 'Nunito', system-ui, sans-serif;
  color: var(--qw-faint);
  margin: 5px 0 14px;
}

.qw-derived__hint--stale {
  color: var(--ht-danger);
}

.qw-derived--stale .qw-derived__rows {
  opacity: 0.45;
}

.qw-derived__rows {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.qw-derived__row {
  display: flex;
  flex-direction: column;
  gap: 5px;
}

/* Container / Logistics' three load-fit numbers (Units per Container /
   Containers Required / Container Utilization %) read better side by side
   than stacked — the other `.qw-derived__rows` users (Pure Margin etc.)
   keep the default vertical stack. */
.qw-derived__rows--inline {
  flex-direction: row;
}

.qw-derived__rows--inline .qw-derived__row {
  flex: 1;
  min-width: 0;
}

.qw-derived__k {
  font: 600 12px/16px 'Nunito', system-ui, sans-serif;
  color: var(--qw-muted);
}

.qw-derived__v {
  font: 700 14px/1 'IBM Plex Mono', monospace;
  color: var(--qw-text);
  background: var(--qw-row-border);
  border: 1px solid var(--qw-border);
  border-radius: 8px;
  padding: 10px 11px;
}

/* A calculated value flagged on the rail, e.g. a container nothing fits in. */
.qw-derived__row--low .qw-derived__v {
  background: rgba(230, 57, 70, .08);
  border-color: #E63946;
  color: #E63946;
}

.qw-derived__warning {
  font: 600 11.5px/1.4 'Nunito', system-ui, sans-serif;
  color: #E63946;
}

/* Exim step: the divider above the Freight Cost block, and the
   `hitech_exchange_rate_flags` warning block below it (see
   `exchangeRateFlags`).

   The `.qw-fx-chip*` rules that used to sit here styled the CIF / DAP / Item
   exchange-rate chips beside the Exim currency picker; both went with that
   block (client spec, 2026-09-17), so the rules went too rather than being
   left as dead CSS. `runExchangeRateLookup()` itself still runs -- the Items
   & Pricing Item-rate line reads it as plain text, not chips. */
.qw-fx-divider {
  height: 1px;
  background: var(--qw-border);
  margin: 18px 0 16px;
}

/* Quotation Date and Valid Till, side by side on Customer & Order. */
.qw-order-dates {
  display: flex;
  flex-wrap: wrap;
  gap: 16px;
}

/* Step 01's blocks (field grid, date boxes) in whatever order the layout puts
   them, with the same space between them either way round. */
.qw-item-position {
  margin: 0 0 8px;
  font-size: 13px;
  font-weight: 700;
  color: #475569;
}

.qw-address-missing {
  color: #b45309;
}

.qw-margin-hint {
  margin: 10px 0 0;
  font-size: 13px;
  color: #475569;
}

/* Commercials price cards: Cost and Margin side by side, the Selling Rate
   across the full width, reference figures under it. */
.qw-bento {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
  margin-top: 16px;
}
.qw-bento__card {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 16px 18px;
  border: 1px solid var(--qw-border);
  border-radius: 12px;
  background: #fff;
  min-width: 0;
}
.qw-bento__card--input {
  border-color: var(--qw-primary);
  cursor: text;
}
.qw-bento__card--input:focus-within {
  box-shadow: 0 0 0 3px rgba(11, 52, 101, 0.15);
}
.qw-bento__card--selling {
  grid-column: 1 / -1;
  flex-direction: row;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  background: #111827;
  border-color: #111827;
  color: #fff;
}
.qw-bento__card--selling .qw-bento__label,
.qw-bento__card--selling .qw-bento__note {
  color: #d1d5db;
}
.qw-bento__card--low {
  border-color: #fca5a5;
  background: #fef2f2;
}
.qw-bento__card--low .qw-bento__note {
  color: #b91c1c;
}
.qw-bento__card--low .qw-bento__input {
  border-bottom-color: #dc2626;
}
.qw-bento__card--low:focus-within {
  box-shadow: 0 0 0 3px rgba(220, 38, 38, 0.15);
}
.qw-bento__label {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 13px;
  font-weight: 600;
  color: #475569;
}
.qw-bento__label :deep(svg) {
  width: 14px;
  height: 14px;
}
.qw-bento__value {
  font: 800 26px/1.15 'Nunito', system-ui, sans-serif;
  color: var(--qw-text);
  overflow-wrap: anywhere;
}
.qw-bento__value--selling {
  font-size: 32px;
  color: #fff;
  white-space: nowrap;
}
.qw-bento__value--small {
  font-size: 20px;
}
.qw-bento__input {
  width: 100%;
  padding: 4px 0;
  border: none;
  border-bottom: 2px solid var(--qw-primary);
  background: transparent;
  font: 800 26px/1.15 'Nunito', system-ui, sans-serif;
  color: var(--qw-text);
  outline: none;
}
.qw-bento__input:disabled {
  border-bottom-color: transparent;
}
.qw-bento__note {
  font-size: 12px;
  color: #64748b;
}
@media (max-width: 640px) {
  .qw-bento {
    grid-template-columns: minmax(0, 1fr);
  }
  .qw-bento__card--selling {
    flex-direction: column;
    align-items: flex-start;
  }
}

.qw-quote-total {
  margin: 0 0 18px;
  padding: 16px 20px;
  border: 1px solid var(--qw-border);
  border-radius: 12px;
  background: #fff;
}
.qw-quote-total__head {
  font: 800 15px/1.2 'Nunito', system-ui, sans-serif;
  margin-bottom: 10px;
  color: var(--qw-text);
}
.qw-quote-total__row {
  display: flex;
  justify-content: space-between;
  gap: 16px;
  padding: 7px 0;
  border-top: 1px solid #f1f5f9;
  font-size: 14px;
  color: #334155;
}
.qw-quote-total__row--grand {
  font-weight: 800;
  font-size: 16px;
  color: #0b3465;
  border-top: 2px solid #dbe3ec;
}
.qw-quote-total__v {
  text-align: right;
  font-variant-numeric: tabular-nums;
}
.qw-quote-total__fc {
  display: block;
  font-size: 12.5px;
  font-weight: 600;
  color: #64748b;
}
.qw-quote-total__hint {
  color: #b45309;
  font-size: 12.5px;
}

.qw-submit-warnings {
  margin: 0 0 16px;
  padding: 14px 16px;
  border: 1px solid #f5c26b;
  border-radius: 10px;
  background: #fff8eb;
  color: #7a4b00;
  font-size: 13.5px;
}
.qw-submit-warnings__title {
  font-weight: 800;
  margin-bottom: 6px;
}
.qw-submit-warnings__list {
  margin: 0 0 10px;
  padding-left: 18px;
  line-height: 1.55;
}
.qw-submit-warnings__fix {
  margin-left: 6px;
  border: none;
  background: none;
  color: #0b3465;
  font: inherit;
  font-weight: 700;
  text-decoration: underline;
  cursor: pointer;
}
.qw-submit-warnings__ack {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-weight: 700;
  cursor: pointer;
}

.qw-order-blocks {
  display: flex;
  flex-direction: column;
  gap: 18px;
}

.qw-order-dates .qw-exim-date {
  flex: 1 1 280px;
  margin-bottom: 0;
}

/* Quotation Date's own block on the Exim step: a single control plus the one
   line explaining what the date decides. Boxed rather than inline with the
   rest of the Exim fields because the whole point of re-adding it is that it
   should be hard to walk past (client request, 17 Sep 2026). */
.qw-exim-date {
  padding: 14px 16px 4px;
  margin: 0 0 18px;
  border: 1px solid var(--qw-border);
  border-radius: 8px;
  background: #FBFCFD;
  max-width: 420px;
}

.qw-exim-date__note {
  margin: 2px 0 10px;
  font: 400 13px/18px 'Nunito', system-ui, sans-serif;
  color: var(--qw-muted);
}

.qw-fx-flags {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-top: 14px;
  padding: 12px 14px;
  border-radius: 8px;
  border: 1px solid #E63946;
  background: rgba(230, 57, 70, .08);
}

.qw-fx-flags__title {
  display: flex;
  align-items: center;
  gap: 6px;
  font: 700 12.5px/1.3 'Nunito', system-ui, sans-serif;
  color: #E63946;
}

.qw-fx-flags__text {
  white-space: pre-line;
}

.qw-step-actions {
  margin-top: 16px;
  display: flex;
  gap: 10px;
}

.qw-ghost-btn {
  background: transparent;
  color: var(--qw-muted);
  border: 1px solid var(--qw-border);
  padding: 9px 15px;
  border-radius: 10px;
  font: 600 13.5px/1 'Nunito', system-ui, sans-serif;
  cursor: pointer;
}

.qw-ghost-btn:hover {
  background: var(--qw-row-border);
}

.qw-ghost-btn:disabled {
  color: var(--qw-faint);
  cursor: not-allowed;
}

.qw-ghost-btn:has(.lucide) {
  display: inline-flex;
  align-items: center;
  gap: 7px;
}

.qw-ghost-btn :deep(.lucide) {
  width: 15px;
  height: 15px;
  flex: none;
}

.qw-ghost-btn--dashed {
  background: #fff;
  color: var(--qw-primary-dark);
  border-style: dashed;
  border-color: var(--qw-primary);
}

/* Amber, not the red of .qw-step-error: the job is costed, with a rate that
   needs a second look, rather than blocked. */
.qw-rate-warning {
  margin-top: 18px;
  padding: 12px 16px;
  border: 1px solid #fde68a;
  border-radius: 8px;
  background: #fffbeb;
  color: #92400e;
  font-size: 13px;
  line-height: 1.5;
}

.qw-rate-warning__title {
  display: flex;
  align-items: center;
  gap: 7px;
  font-weight: 700;
}

.qw-rate-warning ul {
  margin: 6px 0 0;
  padding-left: 22px;
}

.qw-rate-warning__text {
  margin: 6px 0 0;
}

/* Red: unlike a rate warning, the figures on screen are not this item's. */
.qw-rate-warning--error {
  border-color: #fecaca;
  background: #fef2f2;
  color: #991b1b;
}

.qw-step-error {
  color: #e63946;
  font-size: 13px;
  font-weight: 600;
  margin: 18px 0 0;
}

.qw-footer {
  position: sticky;
  bottom: 0;
  margin-top: 18px;
  background: #fff;
  border-top: 1px solid var(--qw-border);
  padding: 14px 4px;
  display: flex;
  justify-content: space-between;
  gap: 10px;
  box-shadow: 0 -2px 8px rgba(38, 38, 38, 0.05);
}

.qw-footer__actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 10px;
}

.qw-back-btn {
  background: #fff;
  color: var(--qw-primary-dark);
  border: 2px solid var(--qw-primary);
  padding: 11px 20px;
  border-radius: 10px;
  font: 700 14px/1 'Nunito', system-ui, sans-serif;
  cursor: pointer;
}

.qw-back-btn:hover:not(:disabled) {
  background: var(--qw-primary-tint);
}

.qw-back-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.qw-next-btn {
  background: var(--qw-primary);
  color: #fff;
  border: none;
  padding: 11px 22px;
  border-radius: 10px;
  font: 700 14px/1 'Nunito', system-ui, sans-serif;
  cursor: pointer;
  box-shadow: 0 4px 12px rgba(11, 52, 101, 0.22);
}

.qw-next-btn:hover:not(:disabled) {
  background: var(--qw-primary-hover);
}

.qw-next-btn:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}

/* Re-tint the SDK-rendered form controls (WizardStep -> controlFor(...)) to
   this page's palette, scoped to .qw-wizard only. `:deep()` is required here
   because these inputs are rendered deep inside child/SDK components, not in
   this component's own template. */
.qw-wizard :deep(.frappe-form) {
  --fv-primary: #0B3465;
  --fv-border: #D7DEE8;
  --fv-radius: 5px;
  --app-input-h: 44px;
  --app-label: #33414F;
  --app-muted: #5E6B7A;
  --app-faint: #94A0AE;
  --app-card-border: #D7DEE8;
  --app-row-border: #EDF1F6;
  --app-head-bg: #F4F6F9;
}

/* Read-only "calculated" values (WizardStep read-only-filter="only", e.g.
   the Exim step's rail and the Address step's caption fields) should read
   as clearly as the .qw-derived__v rows do -- same near-black --qw-text,
   not the near-invisible --qw-faint that's meant for placeholder-level hints. */
.qw-wizard :deep(.control input:disabled),
.qw-wizard :deep(.control select:disabled),
.qw-wizard :deep(.control textarea:disabled) {
  background: var(--qw-row-border);
  color: var(--qw-text);
}
</style>
