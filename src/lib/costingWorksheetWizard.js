/**
 * Step layout for the Costing Worksheet wizard.
 *
 * A phone-setup-style alternative to the generic card form for one DocType:
 * fill the worksheet a few fields at a time instead of one long page, each
 * step unlocking the next. The field groupings below are hand-picked for how
 * an estimator actually fills this document (see docs/quotation-wizard-flow.md
 * in the hitech_costing app) — they do not follow the DocType's own Section
 * Break labels the way `formSections.js` does for the generic form.
 *
 * Split into three shapes because the wizard now builds one Quotation from
 * SEVERAL Costing Worksheets in one sitting (see CostingWorksheetWizard.vue):
 *
 *   - `SHARED_STEP` — filled once, applied to every item (these fields don't
 *     exist per-item on the backend).
 *   - `ITEM_STEPS` — the per-item costing sheet, one full pass per product;
 *     whichever item tab is active runs through these.
 *   - `TAX_FIELDS` / `ADDRESS_FIELDS` / `TERMS_FIELDS` — real, standard
 *     Quotation fields (ERPNext core, plus this app's own
 *     `hitech_port_of_discharge`), filled once against a throwaway Quotation
 *     frm and only actually written to a document once the first item's
 *     `submit_and_map` creates the real Quotation.
 *
 * `ITEM_STEPS`' first (`product`) and third (`volumes`) and last
 * (`commercials`) entries carry fields that can ever be mandatory on
 * `Costing Worksheet` (checked against the DocType JSON) — `volumes`'
 * mandatory field is on the child table's own DocType (Finished Weight (kg)
 * per row), not on the Costing Worksheet doc itself, which is why it's easy
 * to miss. The rest have none, so their "Next" never needs a completeness
 * gate.
 */

import { float, percent } from '@/utils/format'

export const SHARED_STEP = {
  key: 'customer',
  title: 'Customer & Order',
  // 'opportunity' and 'company' dropped: 'opportunity' isn't a real field on
  // Costing Worksheet (was rendering as a dead fallback text box), and
  // 'company' is auto-defaulted by the backend from Global Defaults when
  // left unset (see costing_worksheet.py's on-save default), so it doesn't
  // need a wizard input.
  fields: ['customer', 'rating_mva', 'rating_kv', 'region']
}

export const ITEM_STEPS = [
  {
    key: 'product',
    title: 'Product Line',
    fields: [
      'tank_type',
      'labour_rate_source',
      'manual_labour_rate_inr_per_kg',
      'labour_override_reason',
      'labour_rate_inr_per_kg'
    ]
  },
  {
    key: 'dimensions',
    title: 'Dimensions',
    fields: [
      'length_mm',
      'width_mm',
      'height_mm',
      'ext_length_mm',
      'ext_width_mm',
      'ext_height_mm',
      'internal_surface_area_sqm',
      'external_surface_area_sqm',
      // Box, From Weight (CRG, 14 Dec 2026) or Actual: how the areas above
      // were worked out.
      'surface_area_basis',
      // Moved here from Paint System: testers looked for them beside the
      // tank's own areas and filed them as missing (3 Dec 2026).
      'accessory_surface_internal_sqm',
      'accessory_surface_external_sqm',
      // Pad tanks: the cabinet's outside size. Its area is painted outside
      // only and adds to the external paint area (client, 8 Dec 2026).
      'cabinet_length_mm',
      'cabinet_width_mm',
      'cabinet_height_mm',
      'cabinet_surface_area_sqm',
      // Flat Wall: two cable boxes and a conservator, painted outside only
      // and added to the external area (client, 12 Dec 2026). Shown only on a
      // Tank Type with "Cable Boxes & Conservator" ticked (`depends_on`).
      'cable_box_1_length_mm',
      'cable_box_1_width_mm',
      'cable_box_1_height_mm',
      'cable_box_1_surface_area_sqm',
      'cable_box_2_length_mm',
      'cable_box_2_width_mm',
      'cable_box_2_height_mm',
      'cable_box_2_surface_area_sqm',
      'conservator_length_mm',
      'conservator_diameter_mm',
      'conservator_surface_area_sqm',
      // The HV trunking's cylindrical parts, 4 to a tank on the Flat Wall
      // sheet (J15:J17; Simran, 18 Dec 2026).
      'hv_trunking_cylinder_length_mm',
      'hv_trunking_cylinder_diameter_mm',
      'hv_trunking_cylinder_qty',
      'hv_trunking_cylinder_surface_area_sqm'
      // Mode of Transport / Container Type and the container-load-fit
      // numbers (`units_per_container`, `containers_required`,
      // `container_utilization_percent`) used to live here too, but moved to
      // a "Container / Logistics" sub-section on the page-level Items &
      // Pricing step (see CostingWorksheetWizard.vue's `activePageStep ===
      // 'pricing'` branch) — that's the page where an item's order Quantity
      // actually gets typed in, so seeing container fit right there beats a
      // step four pages earlier. Same fields, same DocType, same
      // `mode_of_transport == "Sea"` `depends_on` gating on
      // `container_type`/the three fit numbers; just relocated.
    ]
  },
  {
    key: 'volumes',
    title: 'Volumes & Weights',
    fields: [
      'volumes',
      'tank_weight_kg',
      'accessory_weight_kg',
      'total_weight_kg',
      'total_material_cost',
      // (weight + scrap) x rate, scrap included and no resale credit -- the
      // client's working sheets (18 Dec 2026). CRCA and HR are separate rows.
      'material_cost_inr_kg',
      // SS is priced separately, outside the per-kg cost; every INR/kg figure
      // is per kg of MS (client, 8 Dec 2026).
      'ms_weight_kg',
      'separate_material_weight_kg',
      'separate_material_cost',
      // Bought-in accessories, a flat INR per tank.
      'accessories_cost_per_tank',
      'accessories_cost_inr_kg',
      // Touch-up paint, a flat INR per tank from the Tank Type: Pad 1,300,
      // Flat Wall 1,500, CRG 0 (client working sheets, 18 Dec 2026).
      'extra_paint_per_tank',
      'extra_paint_cost_inr_kg'
    ]
  },
  {
    key: 'paint',
    title: 'Paint System',
    fields: [
      'paint_method',
      'paint_make',
      'dft_internal',
      'dft_external',
      // Real paint area off the drawing: replaces the plain-box estimate when
      // entered. CRG fins make the box 6-12x too small (Simran, 30 Nov 2026).
      'internal_surface_area_actual_sqm',
      'external_surface_area_actual_sqm',
      'internal_paint_price_sqm',
      'external_paint_price_sqm',
      // Read-only, from the Tank Type: 30% Flat Wall / Pad, 0% CRG (client,
      // 2 Dec 2026). Shown so the paint cost can be checked by hand.
      'paint_area_allowance_percent',
      'derived_internal_paint_cost',
      'derived_external_paint_cost',
      'total_paint_cost',
      'paint_cost_inr_kg',
      'hdg_required',
      'galvanizing_cost_inr_kg'
    ]
  },
  {
    // The key stays 'complexity' so the wizard layout's `item_complexity`
    // section and any saved step position still match. The complexity
    // questionnaire that lived here was retired on 18 Dec 2026: the client's
    // working sheets apply one flat overhead (Commercials step) instead.
    key: 'complexity',
    title: 'Production Cost',
    fields: [
      // "Processing and Labour" on the real DocType: every field is
      // read_only, so this step is calculated values only.
      //
      // Nothing here is multiplied by anything any more: the four
      // consumable/utility rates are copied straight off the item's Tank
      // Type (its own `*_inr` fields, which replaced the retired Processing
      // Cost Band table on Costing Settings),
      // `total_processing_cost_inr_kg` is their plain sum, and
      // `labour_cost_inr_kg` is just `labour_rate_inr_per_kg` from the
      // Product Line step. The worksheet fieldnames below are unchanged.
      'packaging_consumable_inr_kg',
      'processing_consumable_inr_kg',
      'energy_utilities_inr_kg',
      'total_processing_cost_inr_kg',
      'labour_cost_inr_kg',
      // Item Price, CRG weight band, derived rate or manual override.
      'labour_rate_basis'
    ]
  },
  {
    key: 'commercials',
    title: 'Commercials',
    fields: [
      // Selling Rate (INR/kg): Total FG Cost + Pure Margin, calculated. It
      // and the margin are drawn on the step's own cards (COMMERCIALS_CARD_
      // FIELDS in CostingWorksheetWizard.vue), not in the field grid.
      'deal_price_fg_inr_per_kg',
      // 'payment_terms_days' and 'transport_rate_inr_per_kg' hidden on
      // request — not needed for this workflow. Left as real fields on the
      // DocType (and still contribute to Total Freight if ever set via the
      // desk form directly); just not shown in this step.
      'sea_freight_rate_inr_per_kg',
      'total_freight_inr_kg',
      // Container-load-fit numbers moved off ITEM_STEPS entirely, onto the
      // page-level Items & Pricing step's "Container / Logistics"
      // sub-section (see CostingWorksheetWizard.vue) — that's where
      // Container Type itself is now picked.
      'financial_cost_inr_kg',
      // Per worksheet, on the whole unit price (SS included).
      'commission_percent',
      // The item's final built-up cost and margin, in the working sheets'
      // order: Total Cost of Tank, the flat overhead (Costing Settings, 20%),
      // MS Ex-Works, then Total FG Cost with freight, finance and commission.
      // Displayed only — never recomputed here.
      'total_cost_of_tank_inr_kg',
      'overhead_percent',
      'ex_works_cost_inr_kg',
      'total_fg_cost_inr_kg',
      'pure_margin_inr_kg',
      'pure_margin_percent',
      'total_fg_cost',
      'total_deal_value',
      'total_margin'
    ]
  }
]

/** Real, standard Quotation fields (ERPNext core) covering taxes, address and
 *  delivery — see `QUOTATION_HEADER_FIELDS` in the backend's
 *  `costing_worksheet.py`, which this must stay in sync with.
 *
 *  `disable_rounded_total` is the one exception: the backend allowlist
 *  doesn't cover it yet, so toggling it before a Quotation exists previews
 *  the rounding math client-side (see CostingWorksheetWizard.vue's totals
 *  block) but won't carry into the Quotation the first item creates —
 *  it only actually persists once resuming/editing a Quotation that
 *  already exists, via the Taxes step's own Save Changes. */
/** `custom_type` (Tank/Radiator) on Quotation — chosen on the "What type of
 *  quotation?" screen (QuotationNewView.vue) before the wizard even opens,
 *  since there's no per-item reason to ask twice. Both values run this same
 *  wizard (Radiator is just a different Tank Type record, e.g. "Radiator
 *  Line"), and the choice rides through to `quotationHeaderFrm`'s initial
 *  doc via `takePendingDoc('Quotation')` (see CostingWorksheetWizard.vue,
 *  falling back to "Tank" if the wizard is opened without going through that
 *  screen) — this list exists so that value actually gets picked up and sent
 *  as part of `quotation_header` on submit, same as every other real header
 *  field below. */
export const TYPE_FIELDS = ['custom_type']
export const TAX_FIELDS = ['taxes_and_charges', 'disable_rounded_total']
/** Quotation-level pricing on Items & Pricing: the additional discount
 *  (moved off Address & Delivery, 2026-10-13 -- a discount is pricing, not
 *  delivery). */
export const PRICING_HEADER_FIELDS = ['additional_discount_percentage']

export const ADDRESS_FIELDS = [
  'customer_address',
  // Real, read-only core Quotation field — the formatted address text the
  // real desk form shows under "Customer Address" on its own Address &
  // Contact tab. CostingWorksheetWizard.vue keeps it filled in the same way
  // core Frappe does (`frappe.utils.get_address_display`): re-fetched
  // whenever `customer_address` changes.
  'address_display',
  'shipping_address_name',
  // Same pairing for the shipping side — core fieldname is `shipping_address`
  // (not `shipping_address_name_display` or similar), despite sharing a label
  // with the Link field above it.
  'shipping_address',
]
/** The Exim / Incoterms step's fields — the freight-calc custom field set
 *  added to Quotation/Sales Order by the backend's Phase 1
 *  (`hitech_costing/setup/install.py`'s `EXIM_FIELDS`, which this must stay
 *  in sync with, along with `QUOTATION_HEADER_FIELDS` in
 *  `costing_worksheet.py`). `incoterm`/`named_place`/`hitech_port_of_discharge`
 *  used to live in `ADDRESS_FIELDS` above; moved here now that Exim exists as
 *  its own step/concept.
 *
 *  `hitech_region` (Domestic/Export) now lives directly on Quotation/Sales
 *  Order too, right after `named_place` — the freight engine reads THIS
 *  field, not the Costing Worksheet's own `region` (that field only ever
 *  drove the wizard's Items & Pricing step Container Type gating, a
 *  different doc entirely). `hitech_vehicle_type`/`hitech_domestic_destination`
 *  (Domestic) and `hitech_sector`/`hitech_basic_freight` (Export) now carry
 *  real native `depends_on` on `hitech_region`, same frm as everything else
 *  here — so, like every Incoterm-gated field below (insurance, ports,
 *  pre-carriage, destination costs), they need no client-side gating logic
 *  at all (see `WizardStep.vue`'s `isVisible`). CostingWorksheetWizard.vue's
 *  `visibleEximFields` used to cross-filter these off the Costing Worksheet
 *  frm's `region` before `hitech_region` existed; simplified now that it
 *  doesn't need to. */
export const EXIM_FIELDS = [
  'incoterm',
  'named_place',
  'hitech_region',
  // Europe / Canada-Americas / Gulf & Far East / Africa-Australia & Colombo —
  // NOT the same field as `hitech_region` above (Domestic/Export), which is
  // why both are listed: the International Freight Rate Master is now keyed
  // on Customer + THIS field + the quarter of `transaction_date`, so with it
  // blank no international rate can ever match and every leg prices at 0.
  // Its own native `depends_on`/`mandatory_depends_on` (`hitech_region ==
  // 'Export'`) hides it on a domestic quote, so no client-side gating here.
  'hitech_freight_region',
  'hitech_country_of_origin',
  'hitech_country_of_destination',
  'hitech_domestic_destination',
  'hitech_mode_of_transport',
  'hitech_vehicle_type',
  'hitech_port_of_loading',
  'hitech_port_of_discharge',
  'hitech_pre_carriage_by',
  'hitech_place_of_pre_carrier',
  // Insurance % / Insurance Value and Partial / Trans-Shipment were removed
  // 2026-10-12 and are `hidden` on the backend, so they no longer render.
  // Kept in this list only so old quotations still carry their values.
  'hitech_insurance_percent',
  'hitech_insurance_value',
  'hitech_insurance_cost',
  'hitech_destination_inland_cost',
  'hitech_unloading_cost_at_destination',
  'hitech_import_duty_tax',
  'hitech_total_gross_weight_kg',
  'hitech_partial_shipment',
  'hitech_trans_shipment',
  // `hitech_sector`/`hitech_basic_freight` fed the FOB Cost + Basic Freight +
  // Region Margin fallback formula `_international_freight()` used to run
  // when no International Freight Rate Master row matched. Removed
  // 2026-10-12 -- the engine no longer estimates a freight figure for that
  // case at all. Both fields stay here (and in the backend's `EXIM_FIELDS`)
  // purely so a quotation priced by the OLD formula still shows the numbers
  // it used; their native `depends_on` (`hitech_freight_rate_source=='Fallback
  // Formula'`) can no longer actually be true on a freshly-calculated quote,
  // so neither renders any more in practice.
  'hitech_sector',
  'hitech_basic_freight',
  // The replacement: a manual total, used only when the engine lands on "No
  // Master Rate" (or this field's own resulting "Manual Override") instead of
  // a real Freight Rate Master row. See `hitech_total_freight_cost_override`
  // in exim.py / install.py.
  'hitech_total_freight_cost_override',
  // Removed from the freight engine 2026-10-12 (client instruction) and
  // marked `hidden` on the backend -- stays in this list (same reasoning as
  // `hitech_sector`/`hitech_basic_freight` above) only so a quotation priced
  // with it before that date still shows the figure it used.
  'hitech_containers_override',
  'hitech_containers_estimated',
  'hitech_containers_applied',
  'hitech_freight_rate_source',
  'hitech_total_freight_cost',
  'hitech_fob_cost_applied',
  'hitech_region_margin_applied',
  'hitech_freight_inr_per_kg',
  // "Currency Conversion" section (backend Phase 2) — every one of these is
  // `read_only`, engine-computed alongside the freight numbers above, so
  // they all land in the Exim step's Calculated rail. The CIF/DAP legs are
  // priced in `hitech_freight_currency` (the Freight Master's own currency)
  // and converted to INR at that quarter's Currency Exchange Master rate;
  // `hitech_exchange_rate_flags` is non-empty whenever a quarter's rate is
  // missing — that leg is then 0 INR, never silently 1:1 — and the wizard
  // renders it as a warning block rather than a plain rail row. The two
  // Item Deal Value figures only fill once the linked worksheets are saved.
  'hitech_freight_currency',
  'hitech_cif_leg_native',
  'hitech_cif_exchange_rate',
  // Manual rate, used only when `hitech_cif_exchange_rate` above comes back
  // empty (no Currency Exchange Master row for that currency/quarter) — see
  // `_rate_for()` in exim.py. An editable field among all these read-only
  // ones, so it is NOT added to EXIM_FREIGHT_TABLE_FIELDS (that list is the
  // Freight Cost table's own read-only columns) — it falls through to the
  // ordinary Exim step field grid instead, same as `hitech_basic_freight`.
  'hitech_cif_exchange_rate_override',
  // Which currency that manual rate is for (1 unit = rate INR).
  'hitech_exchange_rate_override_currency',
  'hitech_cif_leg_inr',
  'hitech_dap_addon_native',
  'hitech_dap_exchange_rate',
  // Same manual-override pairing as the CIF one above, for the DAP leg.
  'hitech_dap_exchange_rate_override',
  'hitech_dap_addon_inr',
  // Handover charge — the origin-side leg the seller stops paying at on
  // EXW / FCA / FAS, priced per container in the freight currency and
  // converted like the CIF leg. Zero on every other Incoterm, and the
  // freight table's "skip a leg that contributed nothing" rule is what keeps
  // its row out of sight then, rather than restating the Incoterm rules.
  'hitech_handover_base_rate',
  'hitech_handover_native',
  'hitech_handover_exchange_rate',
  'hitech_handover_inr',
  'hitech_item_deal_value_inr',
  'hitech_item_exchange_rate',
  'hitech_item_deal_value_fc',
  'hitech_exchange_rate_flags',
  // The per-container chain behind each leg's Amount, and what each
  // destination-side extra actually contributed. Both added for the Freight
  // Cost table (client's target layout, 2026-09-16) — see
  // EXIM_FREIGHT_TABLE_FIELDS.
  'hitech_freight_container_type',
  'hitech_freight_rate_factor',
  'hitech_cif_base_rate',
  'hitech_dap_base_rate',
  'hitech_destination_inland_applied',
  'hitech_unloading_applied',
  'hitech_import_duty_applied',
  // The fallback formula's whole amount, as its own row in the freight table
  // so the table reconciles to the banner on that path too.
  'hitech_fallback_freight_applied'
]

/**
 * Read-only engine fields the Exim step's Freight Cost table renders itself,
 * so the Calculated rail must not repeat them as flat rows.
 *
 * The client's target layout (2026-09-16) replaces that rail with one table —
 * Leg / Amount / From / To / Ex. Rate / Converted Amount — a Total Freight
 * Cost banner, and the per-container chain above and below it. Everything
 * listed here appears somewhere in that block.
 */
export const EXIM_FREIGHT_TABLE_FIELDS = [
  'hitech_freight_rate_source',
  'hitech_containers_estimated',
  'hitech_containers_applied',
  'hitech_freight_container_type',
  'hitech_freight_rate_factor',
  'hitech_cif_base_rate',
  'hitech_dap_base_rate',
  'hitech_freight_currency',
  'hitech_cif_leg_native',
  'hitech_cif_exchange_rate',
  'hitech_cif_leg_inr',
  'hitech_dap_addon_native',
  'hitech_dap_exchange_rate',
  'hitech_dap_addon_inr',
  // Handover charge: its own row in the table (and its base rate in the
  // per-container chain line below it), so it must not also appear as a rail
  // row — see `freightLegRows` in CostingWorksheetWizard.vue.
  'hitech_handover_base_rate',
  'hitech_handover_native',
  'hitech_handover_exchange_rate',
  'hitech_handover_inr',
  'hitech_insurance_cost',
  'hitech_destination_inland_applied',
  'hitech_unloading_applied',
  'hitech_import_duty_applied',
  // Its own row in the table on the fallback path, so it must not also show
  // up as a rail row — see `freightLegRows`.
  'hitech_fallback_freight_applied',
  'hitech_total_freight_cost',
  'hitech_freight_inr_per_kg'
]

/**
 * Read-only engine fields dropped from the Exim step altogether, per the same
 * layout: FOB Cost is already inside the CIF row's Amount, Freight Rate
 * Currency is the table's own From column, and the three Item Deal Value
 * figures now live where the item is priced (Items & Pricing). The engine
 * still computes every one of them — this only hides them here.
 *
 * `hitech_region_margin_applied` joined them on 2026-09-17 on the client's
 * instruction: "hide the field, keep the formula". It still loads a real
 * engine-computed margin into every quote — nothing about the calculation
 * changed — the estimator just isn't shown it on this tab or in the Review
 * summary any more. Do NOT read this list as "unused fields".
 */
export const EXIM_HIDDEN_FIELDS = [
  'hitech_fob_cost_applied',
  'hitech_region_margin_applied',
  'hitech_item_deal_value_inr',
  'hitech_item_exchange_rate',
  'hitech_item_deal_value_fc'
]
/** The quote's own currency trio — real, standard Quotation fields (ERPNext
 *  core), staged on the throwaway Quotation header frm and sent with the rest
 *  of the header on submit. `currency` is what the Item Deal Value (FC)
 *  figure is expressed in; `conversion_rate` is ERPNext's own
 *  quote→company-currency rate (kept at 1 for INR, otherwise the quarter's
 *  Item rate, else ERPNext's own lookup — see CostingWorksheetWizard.vue);
 *  `transaction_date` picks which quarter's Currency Exchange Master rates
 *  the freight engine uses.
 *
 *  NO LONGER RENDERED AS A STEP. Until 2026-09-17 these three were the
 *  editable block at the top of Exim / Incoterms; the client's spec removed
 *  it, because the freight table's own From and Ex. Rate columns already say
 *  what each leg converts from and at, and `currency` is chosen once on Items
 *  & Pricing (see `ITEMS_CURRENCY_FIELDS`). The list stays because all three
 *  values still travel: `conversion_rate` is filled by the currency watcher /
 *  freight preview and `transaction_date` defaults to today, and both are
 *  persisted through the draft autosave and `submitAll()`'s header. Don't
 *  re-add a WizardStep for the trio without the client asking.
 *
 *  `transaction_date` does have a control again as of 17 Sep 2026 — but a
 *  separate, single-field one, `EXIM_DATE_FIELDS` below, not this trio. */
export const CURRENCY_FIELDS = ['currency', 'conversion_rate', 'transaction_date']
/**
 * Quotation Date, on its own, as the Exim step's one editable header control.
 *
 * This is the same `transaction_date` that `CURRENCY_FIELDS` carries, but it
 * is deliberately a SEPARATE list and a separate block: when the currency
 * trio came off Exim (2026-09-17) the date went with it, and the date is the
 * only one of the three that an estimator genuinely has to set by hand. It
 * picks the quarter, and the quarter picks both the International Freight
 * Rate Master row and the Currency Exchange Master rates, so quoting a
 * different quarter means changing this field and nothing else. It came back
 * at the client's request (17 Sep 2026): visible, plain and not buried in a
 * currency block nobody was looking at any more.
 *
 * Do NOT fold this back into `CURRENCY_FIELDS` — that list is exactly the
 * set of fields with no control on this step.
 */
export const EXIM_DATE_FIELDS = ['transaction_date']
/**
 * Valid Till — the Quotation's own `valid_till`, set on Customer & Order
 * beside Quotation Date. Defaults to one month after the quote date, as the
 * desk Quotation form does; ERPNext rejects a date before `transaction_date`.
 */
export const VALIDITY_FIELDS = ['valid_till']
/**
 * The currency field offered on the Items & Pricing step — now the ONLY
 * place the quote's currency is chosen.
 *
 * Same core `currency` field as `CURRENCY_FIELDS` above, one frm, one value.
 * It was added here because the item is priced on Items & Pricing (step 03)
 * while the currency trio used to live on Exim (step 05), so an estimator
 * pricing an export job had no way to choose the customer's currency until
 * after the pricing step and the converted Item Deal Value below the totals
 * looked simply absent. With the Exim currency block gone (see above) this is
 * no longer a second control but the only one.
 */
// History: removed on 2026-10-12 (the currency was set silently from the
// customer's default / the freight rate's currency / INR), and back on
// 2026-10-19 at the client's request so the estimator chooses at prep time.
// The control is NOT the generic Link control any more: it offers exactly
// three choices (company currency INR, USD, the customer's own default
// currency) — see `currencyChoices` / `pickCurrency` in
// CostingWorksheetWizard.vue, which render a plain select for this one
// field. `hitech_item_exchange_rate_override` ("Exchange Rate") used to sit
// beside it; that manual-rate input stayed removed (a missing quarterly rate
// is fixed in Exchange Rates, not typed into the quote).
export const ITEMS_CURRENCY_FIELDS = ['currency']
/** The one `EXIM_FIELDS` entry that is NOT rendered as a Calculated-rail
 *  row — see the Exim step's own warning block in CostingWorksheetWizard.vue. */
export const EXIM_FLAGS_FIELD = 'hitech_exchange_rate_flags'
/** The two engine-computed Item Deal Value fields (INR and quote currency)
 *  that stay 0 until at least one linked Costing Worksheet has been saved. */
export const EXIM_ITEM_DEAL_VALUE_FIELDS = ['hitech_item_deal_value_inr', 'hitech_item_deal_value_fc']
/** The Terms step's free-text box — a real custom field (`hitech_terms_notes`,
 *  see `costing_worksheet.py`'s `QUOTATION_HEADER_FIELDS` and the backend's
 *  `setup/install.py`). The step's 26-item checklist isn't a flat field
 *  list — it's the `hitech_quotation_terms` Table field, built and staged
 *  directly by CostingWorksheetWizard.vue rather than through `WizardStep`.
 *  Supersedes the old single `tc_name` template picker for this flow;
 *  `tc_name` itself still exists on Quotation, just isn't part of the wizard. */
export const TERMS_FIELDS = ['hitech_terms_notes']
/** The Quotation's own standard "Terms and Conditions" section, shown on the
 *  Terms step under the checklist to match the desk: a Terms and Conditions
 *  template (`tc_name`) and the rich text it fills in (`terms`, editable
 *  per quote). Picking a template fills `terms` — see
 *  `applyTermsTemplate` in CostingWorksheetWizard.vue. */
export const TC_FIELDS = ['tc_name', 'terms']
/** The standard Quotation child table the Taxes step stages real tax rows
 *  onto (fetched from the chosen `taxes_and_charges` template) — see
 *  `computeTaxRow` below for the client-side preview math, and
 *  `QUOTATION_HEADER_FIELDS` for why staging real rows (not just the
 *  template name) is what makes the real Quotation actually charge tax. */
export const TAX_TABLE_FIELD = 'taxes'
/** The custom child table the Terms step's checklist selection is staged
 *  onto — one row per `Quotation Term` master record. */
export const TERMS_TABLE_FIELD = 'hitech_quotation_terms'
/** The Delivery & Payment Terms step. `hitech_delivery_terms` (Data,
 *  "Delivery Terms", e.g. "10-12 weeks from drawing approval") is this app's
 *  own Quotation custom field, added 2026-10-19 at the client's request and
 *  carried in the draft Save header and the `submit_and_map` header like
 *  `hitech_terms_notes`. The rest is the Quotation's own standard ERPNext
 *  "Terms" tab: a Payment Terms Template and the Payment Schedule it expands
 *  into. Picking a template fills the schedule (see
 *  `applyPaymentTermsTemplate` in CostingWorksheetWizard.vue); ERPNext's own
 *  `set_payment_schedule()` recomputes every row's amount from the final
 *  grand total on save, so only the portions / due dates here matter.
 *
 *  A site without the custom field yet simply doesn't render it: WizardStep
 *  and `sectionRows` skip a fieldname the frm has no definition for, and
 *  `pick()` sends `undefined`, which JSON drops. */
export const PAYMENT_FIELDS = ['hitech_delivery_terms', 'payment_terms_template']
export const PAYMENT_TABLE_FIELD = 'payment_schedule'

/** Only these ITEM_STEPS can ever have a mandatory field — see the file header. */
export const GATED_STEP_INDEXES = new Set([0, 2, 5])

/** Index of the last item step (Commercials) — the only point a per-item save happens. */
export const COMMERCIALS_STEP_INDEX = ITEM_STEPS.length - 1

const isEmpty = (value) => value === undefined || value === null || value === ''

/**
 * Whether every row of a Table field has its own mandatory child fields
 * filled — the row-level counterpart of the mandatory check below, which
 * only ever sees the Table field itself (i.e. "does it have rows"), not
 * what's mandatory on its child DocType. Static `reqd` only: rows don't go
 * through `fieldState`-style `mandatory_depends_on` evaluation here, since
 * `volumes` (the only case today) doesn't use it.
 */
function tableRowsComplete(frm, fieldname) {
  const doctype = frm.fields_dict?.[fieldname]?.df?.options
  const meta = doctype ? frm.frappe?.get_meta?.(doctype) : null
  const rows = frm.doc?.[fieldname]
  if (!meta || !Array.isArray(rows)) return true

  const mandatoryFields = (meta.fields ?? []).filter((df) => df.reqd)
  if (!mandatoryFields.length) return true
  return rows.every((row) => mandatoryFields.every((df) => !isEmpty(row[df.fieldname])))
}

/**
 * Whether every mandatory, currently-visible field in `step` has a value.
 *
 * Uses the SDK's own `fieldState` so `depends_on` / `mandatory_depends_on`
 * (the Manual Override pair in the Product Line step) are honoured without
 * special-casing — a field the form is not showing can never block Next.
 *
 * Takes an arbitrary `frm`/`step` pair, so it works the same whether `frm` is
 * the shared order frm, one item's frm, or (never gated today, but harmless)
 * the throwaway Quotation header frm.
 */
export function stepIsComplete(frm, step, fieldState) {
  return step.fields.every((fieldname) => {
    const df = frm.fields_dict?.[fieldname]?.df
    if (!df) return true
    if (df.fieldtype === 'Table') return tableRowsComplete(frm, fieldname)
    const state = fieldState(frm, df)
    if (!state.mandatory) return true
    return !isEmpty(frm.doc[fieldname])
  })
}

/**
 * Mirrors the backend's submit-time check (`costing_worksheet.py`,
 * `submit_and_map`) that Tank Weight + Accessory Weight reconcile with the
 * Volumes table's Total Finished Weight. Run here too, on the Volumes &
 * Weights step itself, so a mismatch is caught before an estimator fills in
 * the rest of the item and only learns about it at Review & Submit — see the
 * matching wiring in `itemNext()` in CostingWorksheetWizard.vue.
 */
export function volumesSplitError(frm) {
  const tank = Number(frm.doc?.tank_weight_kg) || 0
  const accessory = Number(frm.doc?.accessory_weight_kg) || 0
  const total = Number(frm.doc?.total_weight_kg) || 0
  const split = tank + accessory
  if (Math.abs(split - total) < 0.005) return ''
  // Weights are Floats, so they read at the site's float precision (6dp,
  // trailing zeros trimmed) rather than 2dp: the tolerance above is 0.005, and
  // at 2dp a message could otherwise print two numbers that look identical and
  // still refuse to move on.
  return `Tank Weight (${float(tank)} kg) + Accessory Weight (${float(accessory)} kg) = ${float(split)} kg, which does not match Total Finished Weight (${float(total)} kg) from the Volumes table. Fix the split before continuing.`
}

/** A save / submit error in plain words. Frappe's validation messages name
 *  the DocType ("Error: Value missing for Costing Worksheet: Customer"), which
 *  reads as a system fault; the estimator only needs which field to fill. Any
 *  other message passes through, minus a leading "Error:". */
export function plainError(e) {
  const text = String(e?.message ?? e ?? '').replace(/^\s*(Error|ValidationError|MandatoryError):\s*/i, '').trim()
  // Valid Till is reqd on Quotation server-side too (Property Setter, 2026-10-19).
  // The wizard checks it before every Save / Submit, but should a blank one
  // still reach the server -- "Value missing for Quotation: Valid Till", or
  // Frappe's own "[Quotation, SAL-QTN-...]: valid_till" -- say where to fix it.
  if (/valid[_ ]?till/i.test(text) && /missing|mandatory|required|\]:\s*valid_till/i.test(text)) {
    return 'Please fill in Valid Till on Customer & Order — the quotation needs an expiry date.'
  }
  const missing = text.match(/^Value missing for [^:]+:\s*(.+)$/i)
  if (missing) return `Please fill in: ${missing[1]}.`
  const mandatory = text.match(/^\[?[^\]]*\]?\s*Missing Fields?\s*:?\s*(.+)$/i)
  if (mandatory) return `Please fill in: ${mandatory[1]}.`
  return text
}

/** The costing inputs every item needs before its figures mean anything.
 *  Mandatory-field checks pass a worksheet with an empty Volumes table and
 *  0 mm dimensions (they default to 0, which is "filled"), and such an item
 *  prices at ₹0 / "doesn't fit" any container -- found by an end-to-end test
 *  on 2026-10-13 that submitted one. `stepKey` narrows the check to one
 *  sub-step; omitted, every check runs (Save item, Submit). Returns the first
 *  problem in plain words, or ''. */
const DIMENSION_FIELDS = [
  ['length_mm', 'internal length'],
  ['width_mm', 'internal width'],
  ['height_mm', 'internal height'],
  ['ext_length_mm', 'external length'],
  ['ext_width_mm', 'external width'],
  ['ext_height_mm', 'external height']
]

export function costingInputsError(frm, stepKey = null) {
  const doc = frm?.doc ?? {}
  if (!stepKey || stepKey === 'dimensions') {
    const missing = DIMENSION_FIELDS.filter(([f]) => !(Number(doc[f]) > 0)).map(([, label]) => label)
    if (missing.length) return `Enter the tank's ${missing.join(', ')} (mm) on Dimensions. They size the paint area and the container load.`
  }
  if (!stepKey || stepKey === 'volumes') {
    const rows = (doc.volumes ?? []).filter((r) => r.material && Number(r.weight_kg) > 0)
    if (!rows.length) return 'Add at least one material row with its finished weight (kg) on Volumes & Weights. Without it the item costs ₹0.'
  }
  return ''
}

/** Mirrors the backend's submit-time check (`costing_worksheet.py`,
 *  `_validate_before_submit`'s `MIN_PURE_MARGIN_PERCENT` guard) that Pure
 *  Margin % never goes to submission below the floor. Run here too, on the
 *  Commercials step itself, so a thin-or-negative margin is caught before
 *  "Save item" instead of only at Review & Submit. */
export const MIN_PURE_MARGIN_PERCENT = 20

/** The Selling Rate's precision: quoted to the paisa (`SELLING_RATE_PRECISION`
 *  in costing_worksheet.py). */
const SELLING_RATE_DECIMALS = 2
const toPaisa = (n) => Math.round((n + Number.EPSILON) * 100) / 100

/** A margin % to two decimals, cut rather than rounded, so a margin just under
 *  the floor never reads as the floor: 19.9975 is "19.99%", not "20%".
 *  Mirrors `margin_percent_text` in costing_worksheet.py. */
export function marginPercentText(value) {
  const cut = Math.floor((Number(value) || 0) * 100 + 1e-9) / 100
  return `${cut.toFixed(2)}%`
}

/** The lowest Pure Margin (INR/kg) that reaches the margin floor, from the
 *  backend's own formula (`costing_worksheet.py`, `_calculate_totals`):
 *  Selling Rate S = (A + margin) / (1 - k), rounded to the paisa, where A is
 *  Total FG Cost before the financial cost and k that cost's share of S
 *  (commission included); margin % = (S - Total FG Cost) / S. Starts from the
 *  exact answer and steps up a paisa at a time until the rounded rate really
 *  clears the floor. Null until there is a cost. */
export function minPureMarginForFloor(frm, floorPercent = MIN_PURE_MARGIN_PERCENT) {
  const doc = frm?.doc ?? {}
  const cost = Number(doc.total_fg_cost_inr_kg) || 0
  if (!(cost > 0)) return null
  const commission = 1 + (Number(doc.commission_percent) || 0) / 100
  const finance = (Number(doc.financial_cost_inr_kg) || 0) * commission
  const rate = Number(doc.deal_price_fg_inr_per_kg) || 0
  const share = rate > 0 ? finance / rate : 0
  const floor = floorPercent / 100
  if (!(1 - share - floor > 0)) return null
  const before = cost - finance
  const percentFor = (margin) => {
    const selling = Number((before + margin) / (1 - share)).toFixed(SELLING_RATE_DECIMALS) * 1
    return selling > 0 ? (selling - (before + selling * share)) / selling : 0
  }
  let margin = Math.ceil(((floor * before) / (1 - share - floor)) * 100 - 1e-6) / 100
  for (let i = 0; i < 100 && percentFor(margin) < floor; i++) margin = toPaisa(margin + 0.01)
  // Rounding the rate up can clear the floor a paisa sooner.
  for (let i = 0; i < 100 && margin > 0 && percentFor(toPaisa(margin - 0.01)) >= floor; i++) margin = toPaisa(margin - 0.01)
  return margin
}

/** The area each side's paint is actually charged on, mirroring the backend's
 *  `_calculate_paint_cost`: (tank area + accessory area) x (1 + allowance),
 *  with a Pad tank's cabinet and a Flat Wall tank's cable boxes and
 *  conservator on the external side.
 *  The tank area fields show the area before the allowance, which read as a
 *  mismatch with the paint cost (Aniruddha's query tracker, 3 Dec 2026).
 *  Null until there is an area. */
/** Cable boxes + conservator + HV trunking cylinders area (sqm), 0 on a Tank
 *  Type without them. */
export function flatWallAddOnArea(doc) {
  const n = (v) => Number(v) || 0
  return n(doc?.cable_box_1_surface_area_sqm) + n(doc?.cable_box_2_surface_area_sqm) + n(doc?.conservator_surface_area_sqm) + n(doc?.hv_trunking_cylinder_surface_area_sqm)
}

export function paintAreaCharged(frm) {
  const doc = frm?.doc ?? {}
  const n = (v) => Number(v) || 0
  const allowance = n(doc.paint_area_allowance_percent)
  const internal = (n(doc.internal_surface_area_sqm) + n(doc.accessory_surface_internal_sqm)) * (1 + allowance / 100)
  const external =
    (n(doc.external_surface_area_sqm) +
      n(doc.cabinet_surface_area_sqm) +
      flatWallAddOnArea(doc) +
      n(doc.accessory_surface_external_sqm)) *
    (1 + allowance / 100)
  if (!(internal > 0 || external > 0)) return null
  return { allowance, internal, external }
}

/** What the accessories carry of the cost. They are Volumes rows like the
 *  tank's own, so their cost is already inside the totals at the same per-kg
 *  rates; this only splits it out by weight so it can be seen. The per-kg
 *  rates are per kg of MS, so the share is of the MS weight when SS is priced
 *  separately (`basis`: 'MS' then). Null without an accessory weight. */
export function accessoryCostShare(frm) {
  const doc = frm?.doc ?? {}
  const kg = Number(doc.accessory_weight_kg) || 0
  const ms = Number(doc.ms_weight_kg) || 0
  const separate = Number(doc.separate_material_weight_kg) || 0
  const total = separate > 0 && ms > 0 ? ms : Number(doc.total_weight_kg) || 0
  if (!(kg > 0 && total > 0)) return null
  return {
    kg,
    percent: Math.min((kg / total) * 100, 100),
    basis: separate > 0 && ms > 0 ? 'MS' : 'finished',
    material: kg * (Number(doc.material_cost_inr_kg) || 0),
    fgCost: kg * (Number(doc.total_fg_cost_inr_kg) || 0)
  }
}

export function pureMarginError(frm) {
  const margin = Number(frm.doc?.pure_margin_percent) || 0
  if (margin >= MIN_PURE_MARGIN_PERCENT) return ''
  const minMargin = minPureMarginForFloor(frm)
  // Same reason as `volumesSplitError`: a margin of 19.999951% is below the
  // floor and must not read as "20.00%".
  return (
    `Pure Margin % (${marginPercentText(margin)}) is below the minimum required margin of ${MIN_PURE_MARGIN_PERCENT}%. ` +
    (minMargin
      ? `Set Pure Margin to at least ₹${minMargin.toFixed(2)}/kg, or reduce cost.`
      : 'Increase the Pure Margin or reduce cost before continuing.')
  )
}

/* ── Taxes & Charges step ────────────────────────────────────────────────── */

/** Human label for a tax row's basis column — mirrors ERPNext's own
 *  `charge_type` options, just worded for the wizard's read-only table. */
export function taxBasisLabel(chargeType) {
  return (
    {
      'On Net Total': 'Taxable value',
      Actual: 'Actual',
      'On Previous Row Amount': 'Previous row amount',
      'On Previous Row Total': 'Previous row total',
      'On Item Quantity': 'Item quantity'
    }[chargeType] ?? chargeType ?? '—'
  )
}

/**
 * A PREVIEW amount for one tax row — not what actually gets charged. The
 * wizard only ever knows its own local estimate of the taxable value (items
 * total, less the discount entered on a later step); the real Quotation's
 * `tax_amount` is recomputed authoritatively by ERPNext's own
 * `calculate_taxes_and_totals` once the real Quotation Items exist (see
 * `QUOTATION_HEADER_FIELDS` in `costing_worksheet.py`). This exists purely so
 * the estimator sees a plausible number while building the quote.
 *
 * `rows` are the raw dicts `erpnext.controllers.accounts_controller.
 * get_taxes_and_charges` returns for the chosen template (`charge_type`,
 * `rate`, `row_id`, ...). `row_id` is the 1-based `idx` of an earlier row in
 * the SAME list for the two "previous row" charge types.
 */
export function computeTaxRow(row, rows, taxableValue) {
  const rate = Number(row.rate) || 0
  switch (row.charge_type) {
    case 'Actual':
      return Number(row.tax_amount) || 0
    case 'On Previous Row Amount': {
      const prevRow = rows.find((r) => r.idx === row.row_id)
      return prevRow ? (computeTaxRow(prevRow, rows, taxableValue) * rate) / 100 : 0
    }
    case 'On Previous Row Total': {
      const priorRows = rows.filter((r) => r.idx < row.idx)
      const runningTotal = taxableValue + priorRows.reduce((sum, r) => sum + computeTaxRow(r, rows, taxableValue), 0)
      return (runningTotal * rate) / 100
    }
    case 'On Net Total':
    default:
      return (taxableValue * rate) / 100
  }
}
