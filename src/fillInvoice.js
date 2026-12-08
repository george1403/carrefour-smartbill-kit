'use strict';
const { wf, af, mv } = require('./fsx');
/**
 * Completeaza factura Carrefour in SmartBill (web) cu campurile e-Factura, deterministic (Playwright, fara AI).
 * Implicit: DOAR completare + poza. Nicio cerere de scriere nu iese din browser (Guard).
 * --issue : emite factura (o singura data per comanda; verificare idempotenta in jurnalul local + raportul SmartBill).
 */
const fs = require('fs');
const path = require('path');
const { openSession, dismissCookies, firstVisible } = require('./smartbillWeb');
const { loadOrder } = require('./orderInput');
const { matchLine } = require('./productMatch');

const BASE = 'https://cloud.smartbill.ro';
const pad = n => String(n).padStart(2, '0');
const dmy = iso => { const [y, m, d] = String(iso).split('-'); return { d, m, y }; };
const todayIso = () => { const t = new Date(); return `${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())}`; };
const addDays = (iso, n) => { const t = new Date(iso + 'T12:00:00'); t.setDate(t.getDate() + n); return `${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())}`; };
const rnd15 = () => { let s = String(1 + Math.floor(Math.random() * 9)); while (s.length < 15) s += Math.floor(Math.random() * 10); return s; };

// Timeouts are generous for slower computers; KIT_SLOW=2 doubles them.
const SLOW = Math.max(1, Number(require('./testenv').hook('KIT_SLOW') || 1));
const T = ms => Math.round(ms * SLOW);
// "Brasov" matches "Brașov"/"Braşov"/"BRASOV" (Romanian diacritics, both comma and cedilla forms)
const roRe = (txt, { start = false } = {}) => new RegExp((start ? '^\\s*' : '') + String(txt).normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  .replace(/a/gi, '[aăâAĂÂ]').replace(/i/gi, '[iîIÎ]').replace(/s/gi, '[sșşSȘŞ]').replace(/t/gi, '[tțţTȚŢ]').replace(/\s+/g, '[\\s-]*'), 'i');
/** Clear an input (works on macOS too: no Ctrl+A), type, pick the exact autocomplete item if one appears, blur, verify. */
async function setField(page, sel, text, { blurTo = '#quantity', pickExact = true, delay = 50 } = {}) {
  const el = page.locator(sel).first(); text = String(text);
  for (let attempt = 0; attempt < 2; attempt++) {
    await el.click(); await el.fill(''); await el.evaluate(e => { e.value = ''; e.dispatchEvent(new Event('input', { bubbles: true })); });
    await el.pressSequentially(text, { delay }); await page.waitForTimeout(T(1200));
    if (pickExact) { const li = page.locator('ul.ui-autocomplete:visible li.ui-menu-item').filter({ hasText: new RegExp(`^\\s*${text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`) });
      if (await li.count()) { await li.first().click(); await page.waitForTimeout(T(600)); } }
    if (blurTo) { await page.locator(blurTo).click(); await page.waitForTimeout(T(600)); }
    const v = await el.inputValue(); if (v.trim() === text.trim()) return v;
  }
  return el.inputValue();
}

async function typeAndPick(page, input, text, liFilter, { timeout = 20000 } = {}) { timeout = T(timeout);
  const el = page.locator(input).first();
  await el.click(); await el.fill('');
  await el.pressSequentially(text, { delay: 40 });
  const li = page.locator('ul.ui-autocomplete:visible li.ui-menu-item').filter(liFilter).first();
  try {
    await li.waitFor({ state: 'visible', timeout: Math.min(timeout, T(8000)) });
    await li.click();
  } catch (e) {
    // DOM fallback (same Mentolime/Sokata class of failure: menu in DOM, :visible lies)
    const want = String(text || '');
    const clicked = await page.evaluate((needle) => {
      const soft = s => String(s || '').replace(/\s+/g, ' ').trim().toLowerCase();
      const n = soft(needle);
      const hit = [...document.querySelectorAll('ul.ui-autocomplete li.ui-menu-item')]
        .find(li => soft(li.innerText || li.textContent).includes(n));
      if (!hit) return false;
      try {
        hit.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
        hit.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
        hit.click();
      } catch { try { hit.click(); } catch { return false; } }
      return true;
    }, want).catch(() => false);
    if (!clicked) {
      throw new Error(`Timeout waiting for dropdown after typing "${text}" in ${input}. SmartBill slow or element not found (waited ${timeout}ms). Original: ${e.message}`);
    }
  }
  await page.waitForTimeout(T(900));
}

/** Decode SmartBill HTML entities in autocomplete labels (&amp; → &, &#x27; → '). */
function softNorm(s) {
  return String(s || '')
    .replace(/&amp;/gi, '&').replace(/&#x27;|&apos;|&#39;/gi, "'").replace(/&nbsp;/gi, ' ')
    .replace(/\s+/g, ' ').trim().toLowerCase();
}

/**
 * Collect product autocomplete rows for ONE input only.
 * Prefer jQuery UI widget tied to the field; fall back to shown product menus.
 * ALWAYS try exact stock id first (even if menu fails Playwright :visible / getClientRects).
 */
function productAutocompleteItemsScript() {
  return ({ inputSel, id, sku, name }) => {
    const soft = s => String(s || '').replace(/&amp;/gi, '&').replace(/&#x27;|&apos;|&#39;/gi, "'").replace(/&nbsp;/gi, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
    const label = (li) => soft(li.innerText || li.textContent || li.getAttribute('aria-label') || '');
    const noise = t => {
      const x = soft(t);
      if (!x) return true;
      if (/^adauga client|client-add-new/.test(x)) return true;
      if (/^carrefour romania\b/.test(x)) return true;
      if (/^(pce|xpp|buc|kg|lei|ron)$/.test(x)) return true;
      if (/^0160\b|gtin\s*-|global trade item/.test(x)) return true;
      return false;
    };
    // Same rule as countForField — do NOT require getClientRects (Mentolime: n=1, Vazute:[])
    const shown = (ul) => {
      if (!ul) return false;
      const st = getComputedStyle(ul);
      return st.display !== 'none' && st.visibility !== 'hidden' && Number(st.opacity || 1) > 0;
    };
    // SmartBill select handler is window.productAutocompleteSelect({ item }) — plain .click() on <li>
    // often leaves #product_name unchanged (Mentolime / Sokata "picked" but fields empty).
    const itemFromLi = (li) => {
      try {
        if (window.$) {
          const $li = window.$(li);
          return $li.data('item.autocomplete') || $li.data('ui-autocomplete-item') || $li.data('autocompleteItem') || null;
        }
      } catch {}
      return null;
    };
    const selectProductItem = (item, via) => {
      if (!item || item.id == null) return { ok: false, via };
      try {
        if (typeof window.productAutocompleteSelect === 'function') {
          window.productAutocompleteSelect({ item });
          return { ok: true, id: String(item.id), text: soft(item.label || item.value || item.name || ''), n: 1, via };
        }
      } catch {}
      return { ok: false, via };
    };
    const clickLi = (hit) => {
      const data = itemFromLi(hit);
      if (data) {
        const r = selectProductItem(data, 'ac-select');
        if (r.ok) return r;
      }
      // Build minimal item from DOM id + label if SmartBill data missing
      if (hit.id && /^\d{5,}$/.test(String(hit.id))) {
        const t = (hit.innerText || hit.textContent || '').replace(/\s+/g, ' ').trim();
        const codeMatch = /\(([^)]+)\)\s*$/.exec(t);
        const r = selectProductItem({
          id: Number(hit.id) || hit.id,
          label: t,
          value: t.replace(/\s*\([^)]+\)\s*$/, '').trim(),
          name: t.replace(/\s*\([^)]+\)\s*$/, '').trim(),
          code: codeMatch ? codeMatch[1].trim() : (sku || ''),
          nomenclator: true,
          is_composed: false,
          measuring_unit_name: 'buc',
          is_vat_included: false,
          is_service: false,
          additionalData: {},
        }, 'ac-select-built');
        if (r.ok) return r;
      }
      try {
        if (window.$ && window.$(hit).length) {
          const $hit = window.$(hit);
          try { window.$(hit).parent().menu('focus', null, $hit); } catch {}
          $hit.trigger('mouseenter');
          $hit.find('a, .ui-menu-item-wrapper').first().click();
          $hit.click();
        } else {
          hit.scrollIntoView({ block: 'nearest' });
          hit.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
          hit.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
          hit.click();
        }
      } catch { try { hit.click(); } catch {} }
      return { ok: true, id: hit.id, text: label(hit), n: 1, via: 'dom-click' };
    };

    // 0) Exact stock id anywhere in autocomplete DOM (most reliable)
    if (id) {
      const byId = [...document.querySelectorAll('ul.ui-autocomplete li.ui-menu-item')]
        .find(li => String(li.id) === String(id));
      if (byId) {
        const r = clickLi(byId);
        if (r && r.ok) return { ...r, n: 1 };
      }
    }

    const input = document.querySelector(inputSel);
    let items = [];
    let widget = null;
    try {
      if (input && window.$) {
        const ac = window.$(input).data('ui-autocomplete') || window.$(input).data('autocomplete');
        if (ac) {
          widget = window.$(input).autocomplete('widget')[0] || null;
          if (widget) items = [...widget.querySelectorAll('li.ui-menu-item')];
        }
      }
    } catch {}
    if (!items.length && input) {
      const owns = input.getAttribute('aria-owns') || input.getAttribute('aria-controls');
      if (owns) {
        const w = document.getElementById(owns);
        if (w) items = [...w.querySelectorAll('li.ui-menu-item')];
      }
    }
    if (!items.length) {
      const uls = [...document.querySelectorAll('ul.ui-autocomplete')].filter(shown);
      for (const ul of uls) {
        const lis = [...ul.querySelectorAll('li.ui-menu-item')];
        const texts = lis.map(label);
        const looksProduct = lis.some(li => li.id && /^\d{5,}$/.test(String(li.id)))
          || texts.some(t => t && !noise(t) && t.length > 8);
        const looksClient = lis.some(li => /client-add-new|adauga client/i.test(li.className + ' ' + (li.innerText || '')))
          || texts.some(t => /carrefour romania|adauga client/.test(t));
        if (looksClient && !looksProduct) continue;
        if (lis.length && lis.every(li => noise(label(li)))) continue;
        items = lis;
        break;
      }
    }
    // Keep candidates for diagnostics even if later filtered
    const rawTexts = items.map(li => ({ id: li.id || '', text: label(li) }));
    items = items.filter(li => !noise(label(li)));
    const texts = items.map(li => ({ id: li.id || '', text: label(li) }));

    let hit = id && items.find(li => String(li.id) === String(id));
    if (!hit && sku) {
      const sk = soft(sku);
      hit = items.find(li => soft(li.id) === sk || label(li).includes(sk)
        || (/\(([^)]+)\)\s*$/.test(li.innerText || li.textContent || '') && soft(RegExp.$1) === sk));
    }
    if (!hit && name) {
      const nrm = soft(name).replace(/[&+/]/g, ' ');
      const toks = nrm.split(' ').filter(t => t.length > 2 && !['furori', 'kombucha', 'ikombucha', 'ml', 'buc', 'si', 'cu', 'de'].includes(t));
      const sz = (nrm.match(/\b(330|500|750|1000)\b/) || [])[1];
      hit = items.find(li => {
        const t = label(li);
        if (sz && !t.includes(sz)) return false;
        const need = toks.filter(x => !/^\d+$/.test(x));
        return need.filter(x => t.includes(x)).length >= Math.min(2, need.length);
      });
    }
    // Single leftover row after a SKU/name search — accept only if id/SKU matches (never junk PET/sticla alone)
    if (!hit && items.length === 1) {
      const only = items[0];
      const t = label(only);
      const idOk = id && String(only.id) === String(id);
      const skuOk = sku && soft(sku).length >= 3 && (t.includes(soft(sku)) || soft(only.id) === soft(sku)
        || (/\(([^)]+)\)\s*$/.test(only.innerText || only.textContent || '') && soft(RegExp.$1) === soft(sku)));
      const nameToks = soft(name || '').replace(/[&+/]/g, ' ').split(' ').filter(x => x.length > 3 && !['furori', 'kombucha', 'ikombucha'].includes(x));
      const nameOk = nameToks.length >= 2 && nameToks.slice(0, 2).every(tok => t.includes(tok));
      // Exact SKU typed into #product_code: one stock row with matching id OR label containing SKU
      const typedExactSku = sku && soft(sku).length >= 3 && only.id && /^\d{5,}$/.test(String(only.id))
        && (idOk || skuOk || soft(t).includes(soft(sku)));
      if (idOk || skuOk || (nameOk && id && String(only.id) === String(id)) || typedExactSku) hit = only;
    }
    if (!hit) return { ok: false, texts: (texts.length ? texts : rawTexts).slice(0, 15), n: items.length || rawTexts.length };
    const picked = clickLi(hit);
    if (picked && picked.ok) return { ...picked, n: items.length, via: picked.via || 'menu' };
    return { ok: true, id: hit.id, text: label(hit), n: items.length, via: 'menu' };
  };
}

async function closeAllAutocompletes(page) {
  // Only jQuery close + Escape. NEVER set ul.style.display='none' — that stuck inline and
  // made later product searches report items=0 (Mentolime 922903, SGR, Sokata fallout).
  await page.evaluate(() => {
    try {
      if (window.$) {
        document.querySelectorAll('input').forEach(el => {
          try {
            const $el = window.$(el);
            if ($el.data('ui-autocomplete') || $el.data('autocomplete')) $el.autocomplete('close');
          } catch {}
        });
      }
    } catch {}
  }).catch(() => {});
  await page.keyboard.press('Escape').catch(() => {});
}

/** Force jQuery UI to search after typing (SmartBill sometimes ignores pressSequentially alone). */
async function triggerProductSearch(page, inputSel, text) {
  await page.evaluate(({ inputSel, text }) => {
    const e = document.querySelector(inputSel);
    if (!e) return;
    e.focus();
    e.value = text;
    e.dispatchEvent(new Event('input', { bubbles: true }));
    e.dispatchEvent(new Event('keyup', { bubbles: true }));
    e.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'ArrowDown', keyCode: 40 }));
    try {
      if (window.$) {
        const $e = window.$(e);
        if ($e.data('ui-autocomplete') || $e.data('autocomplete')) $e.autocomplete('search', text);
      }
    } catch {}
  }, { inputSel, text });
}

/**
 * NUCLEAR bypass: call SmartBill's own productAutocompleteSelect with a known stock item.
 * Works when autocomplete returns items=0 (Mentolime &, gestiune stock filter, slow cache).
 * Does NOT invent products — requires real SmartBill id + Shopify SKU from match/pin.
 */
async function forceSelectKnownProduct(page, { id, sku, name, isService = false, unit = 'PCE' }) {
  const result = await page.evaluate(({ id, sku, name, isService, unit }) => {
    if (typeof window.productAutocompleteSelect !== 'function') {
      return { ok: false, err: 'productAutocompleteSelect lipsa' };
    }
    const nm = String(name || sku || '').replace(/&amp;/gi, '&').trim();
    const code = String(sku || '').trim();
    const item = {
      label: code ? `${nm} (${code})` : nm,
      value: nm,
      name: nm,
      id: /^\d+$/.test(String(id)) ? Number(id) : id,
      code,
      measuring_unit_name: String(unit || 'PCE'),
      price: '',
      is_vat_included: false,
      is_service: !!isService,
      description: '',
      nomenclator: true,
      is_composed: false,
      additionalData: {},
      hasRecycleWarranty: null,
      recycleWarranties: null,
    };
    try {
      window.productAutocompleteSelect({ item });
    } catch (e) {
      return { ok: false, err: String(e && e.message || e) };
    }
    return {
      ok: true,
      code: (document.querySelector('#product_code') || {}).value || '',
      name: (document.querySelector('#product_name') || {}).value || '',
      via: 'force-select',
    };
  }, { id: String(id), sku: sku || '', name: name || '', isService: !!isService, unit: unit || 'PCE' });
  await page.waitForTimeout(T(600));
  return result;
}

/** Clear product line inputs between attempts / lines so leftover Mentolime search state dies.
 *  Do NOT touch #product_gestiune — clearing it left invoice lines without warehouse. */
async function resetProductLineInputs(page) {
  await closeAllAutocompletes(page);
  await page.evaluate(() => {
    for (const sel of ['#product_name', '#product_code', '#product_description', '#price', '#quantity']) {
      const e = document.querySelector(sel);
      if (!e) continue;
      e.value = '';
      e.dispatchEvent(new Event('input', { bubbles: true }));
      e.dispatchEvent(new Event('change', { bubbles: true }));
    }
  }).catch(() => {});
  await page.waitForTimeout(T(200));
}

/**
 * Type into product field and click the BEST autocomplete row for this stock product.
 * SmartBill often keeps the ul in DOM with items but Playwright :visible fails (opacity/offscreen).
 * Wait for item COUNT on THIS field's menu, then click via DOM (id / SKU / name tokens + size).
 */
async function typeAndPickProduct(page, input, text, { id, sku, name }, { timeout = 20000 } = {}) {
  timeout = T(timeout);
  await closeAllAutocompletes(page);
  const el = page.locator(input).first();
  await el.click({ timeout: T(5000) });
  await el.fill('');
  await el.pressSequentially(text, { delay: 40 });
  await triggerProductSearch(page, input, text);
  const deadline = Date.now() + timeout;
  let n = 0;
  const countForField = async () => page.evaluate(({ inputSel, wantId }) => {
    const soft = s => String(s || '').replace(/&amp;/gi, '&').replace(/\s+/g, ' ').trim().toLowerCase();
    const noise = t => {
      const x = soft(t);
      return !x || /^adauga client|client-add-new/.test(x) || /^carrefour romania\b/.test(x)
        || /^(pce|xpp|buc|kg|lei|ron)$/.test(x) || /^0160\b|gtin\s*-|global trade item/.test(x);
    };
    const shown = (ul) => {
      if (!ul) return false;
      const st = getComputedStyle(ul);
      return st.display !== 'none' && st.visibility !== 'hidden' && Number(st.opacity || 1) > 0;
    };
    // Ready as soon as the wanted stock id exists in any autocomplete list
    if (wantId && [...document.querySelectorAll('ul.ui-autocomplete li.ui-menu-item')]
      .some(li => String(li.id) === String(wantId))) return 1;
    const inputEl = document.querySelector(inputSel);
    try {
      if (inputEl && window.$) {
        const $in = window.$(inputEl);
        if ($in.data('ui-autocomplete') || $in.data('autocomplete')) {
          const w = $in.autocomplete('widget')[0];
          if (w) {
            const lis = [...w.querySelectorAll('li.ui-menu-item')].filter(li => !noise(li.innerText || li.textContent || ''));
            if (lis.length) return lis.length;
          }
        }
      }
    } catch {}
    let best = 0;
    for (const ul of document.querySelectorAll('ul.ui-autocomplete')) {
      if (!shown(ul)) continue;
      const lis = [...ul.querySelectorAll('li.ui-menu-item')].filter(li => !noise(li.innerText || li.textContent || ''));
      if (lis.some(li => /client-add-new|adauga client/i.test(li.className + ' ' + (li.innerText || '')))) continue;
      best = Math.max(best, lis.length);
    }
    return best;
  }, { inputSel: input, wantId: id || null }).catch(() => 0);

  while (Date.now() < deadline) {
    n = await countForField();
    if (n > 0) break;
    if (Date.now() > deadline - timeout / 2) await triggerProductSearch(page, input, text).catch(() => {});
    await page.waitForTimeout(T(250));
  }
  if (!n) throw new Error(`Dropdown produs lipsă după "${text}" in ${input} (waited ${timeout}ms, items=0)`);
  await page.waitForTimeout(T(250));
  let clicked = await page.evaluate(productAutocompleteItemsScript(), {
    inputSel: input, id: id || null, sku: sku || null, name: name || null,
  });
  if (!clicked || !clicked.ok) {
    // one retry: re-search then click by id/sku again (menu sometimes redraws)
    await triggerProductSearch(page, input, text).catch(() => {});
    await page.waitForTimeout(T(800));
    clicked = await page.evaluate(productAutocompleteItemsScript(), {
      inputSel: input, id: id || null, sku: sku || null, name: name || null,
    });
  }
  if (!clicked || !clicked.ok) {
    throw new Error(`Dropdown produs are ${clicked && clicked.n || n} iteme dar niciunul nu e stock id=${id} sku=${sku}. Vazute: ${JSON.stringify((clicked && clicked.texts) || [])}`);
  }
  await page.waitForTimeout(T(900));
  return clicked;
}

/** Carrefour pieces: SmartBill UI often shows PCE; e-Factura / some products show XPP (UNECE). Same meaning. */
function sameCarrefourUnit(a, b) {
  const n = s => String(s || '').trim().toUpperCase();
  const piece = new Set(['PCE', 'XPP', 'A', 'BUC', 'BUC.', 'PCS', 'EA', 'H87', 'C62']);
  const aa = n(a), bb = n(b);
  if (aa === bb) return true;
  return piece.has(aa) && piece.has(bb);
}
/** Digits-only GTIN/EAN-looking product codes (8–14) — never invent these as new Cod. */
function gtinLike(s) {
  const d = String(s || '').replace(/\D/g, '').replace(/^0+/, '');
  return d.length >= 8 && d.length <= 14 && d === String(s || '').replace(/\D/g, '').replace(/^0+/, '');
}

/** Carrefour already sends SGR deposit as its own 0% line (GARANTIE PET/STICLA/SGR).
 *  Do NOT rely on SmartBill "Produs cu garantie SGR = Da" (that auto-adds a duplicate Garantie line).
 *  Use their EXISTING services: "Garantie SGR Plastic" (SGR plastic) / "Garantie SGR Sticla" (SGR sticla). */
function isSgrDepositLine(l) {
  if (Number(l.vat) !== 0) return false;
  return /GARANTIE|SGR|\bPET\b|\bSTICLA\b|\bSTICL[AĂ]\b/i.test(String(l.name || '') + ' ' + String(l.carrefourCode || '') + ' ' + String(l.ean || ''));
}

/** True when selected VAT option text matches the resolved SmartBill label (ignore spaces/% formatting). */
function vatTextsMatch(selected, want) {
  const a = softNorm(selected);
  const b = softNorm(typeof want === 'object' && want ? want.text : want);
  if (!b) return true;
  if (!a) return false;
  return a === b || a.startsWith(b) || b.startsWith(a) || a.includes(b) || b.includes(a);
}

/** Uncheck "Descarca gestiune" so free-text/SGR lines without stock can save as draft. */
async function disableStockDischarge(page, log) {
  const info = await page.evaluate(() => {
    // Only descarc* checkboxes — NEVER bare [name*=gestiune] (unrelated warehouse toggles).
    const candidates = [
      ...document.querySelectorAll('input[type=checkbox][name*="descarca" i], input[type=checkbox][id*="descarca" i]'),
    ];
    // also match by nearby label text
    for (const inp of document.querySelectorAll('input[type=checkbox]')) {
      const lab = (inp.labels && inp.labels[0] && inp.labels[0].innerText) || '';
      const near = (inp.parentElement && inp.parentElement.innerText) || '';
      if (/descarc[aă].*gestiune|gestiune.*descarc/i.test(lab + ' ' + near)) candidates.push(inp);
    }
    const seen = new Set(); const out = [];
    for (const el of candidates) {
      if (!el || seen.has(el)) continue; seen.add(el);
      out.push({ id: el.id || null, name: el.name || null, checked: !!el.checked });
      if (el.checked) {
        el.checked = false;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        if (typeof window.$ === 'function') try { window.$(el).prop('checked', false).trigger('change'); } catch {}
      }
    }
    return out;
  });
  if (info.length) log(`Descarcare gestiune: debifat pentru linii free-text/SGR (${info.map(x => (x.id || x.name || '?') + '=' + x.checked).join(', ')})`);
  else log('Descarcare gestiune: nu am gasit checkbox (salvez oricum; SmartBill poate cere stoc)');
  await page.waitForTimeout(T(400));
  return info;
}

/** Force #product_name to Carrefour description (BT-153). Autocomplete often clears the field on blur -> empty name error. */
async function setProductLineName(page, name) {
  const want = String(name || '');
  await page.keyboard.press('Escape').catch(() => {});
  for (let attempt = 0; attempt < 3; attempt++) {
    await page.evaluate(v => {
      const e = document.querySelector('#product_name');
      if (!e) return;
      e.focus();
      e.value = v;
      e.dispatchEvent(new Event('input', { bubbles: true }));
      e.dispatchEvent(new Event('change', { bubbles: true }));
      e.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true }));
      // hide jQuery UI autocomplete if open (do not pick an item)
      try { if (window.$) window.$(e).autocomplete('close'); } catch {}
    }, want);
    await page.keyboard.press('Escape').catch(() => {});
    await page.waitForTimeout(T(300));
    // blur without relying on autocomplete selection
    await page.locator('#quantity').click({ timeout: 3000 }).catch(() => {});
    await page.waitForTimeout(T(400));
    let got = (await page.inputValue('#product_name').catch(() => '')) || '';
    if (got.trim() === want.trim()) return got;
    // SmartBill cleared it: type again more slowly
    const pn = page.locator('#product_name');
    await pn.click(); await pn.fill('');
    await pn.pressSequentially(want, { delay: 25 });
    await page.keyboard.press('Escape').catch(() => {});
    await page.locator('#price').click({ timeout: 3000 }).catch(() => {});
    await page.waitForTimeout(T(500));
    // re-force after blur if emptied
    got = (await page.inputValue('#product_name').catch(() => '')) || '';
    if (got.trim() !== want.trim()) {
      await page.evaluate(v => { const e = document.querySelector('#product_name'); if (e) { e.value = v; e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true })); } }, want);
      await page.keyboard.press('Escape').catch(() => {});
    }
    got = (await page.inputValue('#product_name').catch(() => '')) || '';
    if (got.trim() === want.trim()) return got;
  }
  return (await page.inputValue('#product_name').catch(() => '')) || '';
}

/**
 * Search attempts for stock/SGR pick — pure (testable). #product_code first, then name, SKU variants.
 * Never starts with generic "Furori kombucha …" alone (too many hits / chrome).
 */
function pickSearchAttempts(skuRaw, nameRaw) {
  const sku = String(skuRaw || '').trim();
  const name = String(nameRaw || '').replace(/&amp;/gi, '&').trim();
  const attempts = [];
  const push = (field, text) => {
    const t = String(text || '').replace(/\s+/g, ' ').trim();
    if (!t) return;
    if (attempts.some(a => a.field === field && a.text === t)) return;
    attempts.push({ field, text: t });
  };
  if (sku) {
    push('#product_code', sku);
    push('#product_name', sku);
    if (/\s/.test(sku)) {
      push('#product_code', sku.replace(/\s+/g, ''));
      push('#product_name', sku.replace(/\s+/g, ''));
    }
    // "fr pas500" → "fr pas 500", "frpas500"
    const spacedSize = sku.match(/^(.+?)\s*(\d{3,4})$/i);
    if (spacedSize && /\s/.test(sku)) {
      push('#product_code', `${spacedSize[1].trim()} ${spacedSize[2]}`);
      push('#product_name', `${spacedSize[1].trim()} ${spacedSize[2]}`);
    }
    if (/^sgr\b/i.test(sku)) {
      const short = sku.replace(/^sgr\s+/i, '').trim();
      if (short) {
        push('#product_code', `SGR ${short}`);
        push('#product_name', `SGR ${short}`);
        push('#product_code', short);
        push('#product_name', short);
      }
      push('#product_name', 'SGR');
    }
    // sokataF500 → sokata500 / "sokata 500" (non-greedy so "F" is the Furori marker, not eaten by [a-z]+)
    const mF = sku.match(/^([a-z]+?)F(\d{3,4})$/i);
    if (mF) {
      push('#product_code', `${mF[1]}${mF[2]}`);
      push('#product_name', `${mF[1]}${mF[2]}`);
      push('#product_name', `${mF[1]} ${mF[2]}`);
    }
  }
  if (name) {
    // Keep "&" — SmartBill indexes "menta & lamaie"; stripping it caused Mentolime items=0.
    const toks = softNorm(name).split(' ').filter(Boolean);
    const sz = (toks.find(t => /^(330|500|750)$/.test(t)) || '');
    const flavor = toks.filter(t => !['furori', 'kombucha', 'ikombucha', 'ml', 'buc', 'garantie', 'sgr', 'si', 'cu', 'de', '&', sz].includes(t) && !/^\d+$/.test(t));
    if (flavor.length >= 2 && sz) {
      push('#product_name', `${flavor[0]} & ${flavor[1]} ${sz}`);
      push('#product_name', `${flavor[0]} ${flavor[1]} ${sz}`);
    }
    if (flavor.length && sz) push('#product_name', `${flavor.slice(0, 2).join(' ')} ${sz}`);
    if (flavor.length === 1 && sz) push('#product_name', `${flavor[0]} ${sz}`);
    if (flavor.length >= 2) push('#product_name', flavor.slice(0, 3).join(' '));
    const withAmp = name.replace(/\s+/g, ' ').trim();
    push('#product_name', withAmp.split(/\s+/).slice(0, 5).join(' '));
    push('#product_name', withAmp.split(/\s+/).slice(0, 7).join(' '));
  }
  return attempts;
}

/**
 * Verify pick landed on the expected Shopify/SGR SKU (or known stock id).
 * NEVER rewrite #product_code on mismatch — that hid junk PET/sticla picks behind the right SKU.
 */
async function verifyPickedProduct(page, { id, sku, name }) {
  const codeNow = ((await page.inputValue('#product_code').catch(() => '')) || '').trim();
  const nameNow = softNorm(await page.inputValue('#product_name').catch(() => ''));
  const skuOk = !!(sku && (softNorm(codeNow) === softNorm(sku)
    || softNorm(codeNow).replace(/\s+/g, '') === softNorm(sku).replace(/\s+/g, '')));
  // Optional: confirm stock id from SmartBill internal product form state when exposed
  const idNow = await page.evaluate(() => {
    const e = document.querySelector('#product_id, input[name="product_id"], #id_product');
    return e ? String(e.value || '').trim() : null;
  }).catch(() => null);
  const idOk = !!(id && idNow && String(idNow) === String(id));
  const nameToks = softNorm(name || '').replace(/[&+/]/g, ' ').split(' ').filter(t => t.length > 2 && !['furori', 'kombucha', 'ikombucha', 'garantie', 'sgr', 'ml', 'buc'].includes(t));
  const nameOk = nameToks.length >= 2 && nameToks.slice(0, 2).every(t => nameNow.includes(t));
  // Accept only SKU match, or id match with name tokens (never name-only — junk GARANTIE STICLA passes "sticla")
  const ok = skuOk || (idOk && nameOk);
  return { ok, codeNow, nameNow, skuOk, nameOk, idOk, id };
}

/**
 * Pick EXISTING SmartBill stock/SGR service.
 * 1) SKU via #product_code / #product_name (short timeout)
 * 2) NUCLEAR: productAutocompleteSelect with known id+SKU (Mentolime items=0 bypass)
 * 3) Remaining name-token attempts only if force-select unavailable
 * Never invents products.
 */
async function pickExistingProduct(page, l, log) {
  const id = String(l.smartbill.id);
  const sku = String(l.smartbill.code || l.smartbill.Cod || '').trim();
  const name = String(l.smartbill.name || l.smartbill.Denumire || '').replace(/&amp;/gi, '&').trim();
  const isService = !!(l._sgrService || isSgrDepositLine(l) || /^sgr\b/i.test(sku) || /garantie\s*sgr/i.test(name));
  const attempts = pickSearchAttempts(sku, name);
  // Prefer SKU-only attempts first (fast). Long names with "&" last — they often return items=0.
  const skuAttempts = attempts.filter(a => softNorm(a.text) === softNorm(sku) || softNorm(a.text).replace(/\s+/g, '') === softNorm(sku).replace(/\s+/g, '') || /^sgr\b/i.test(a.text) || /^(sticla|plastic|sokata|mentolime|ghimbir)/i.test(a.text));
  const firstWave = (skuAttempts.length ? skuAttempts : attempts.slice(0, 4)).slice(0, 6);

  await resetProductLineInputs(page);
  await dismissBlockingDialogs(page, log);

  let lastErr;
  for (const a of firstWave) {
    try {
      await resetProductLineInputs(page);
      await dismissBlockingDialogs(page, log);
      const used = await typeAndPickProduct(page, a.field, a.text, { id, sku, name }, { timeout: 10000 });
      await page.waitForTimeout(T(400));
      const v = await verifyPickedProduct(page, { id, sku, name });
      if (!v.ok) throw new Error(`dupa click, cod="${v.codeNow}" nume="${v.nameNow}" (asteptam SKU ${sku})`);
      log(`Linie pick OK: SmartBill id ${id} SKU "${sku || v.codeNow}" via ${a.field}="${a.text}" (cod=${v.codeNow || sku}, dd=${used.text || ''}, ${used.via || ''})`);
      return { ...a, via: used.via || 'menu' };
    } catch (e) {
      lastErr = e;
      log(`Linie pick try ${a.field}="${a.text}" id ${id}: ${String(e.message || e).split('\n')[0]}`);
    }
  }

  // Mentolime 922903 etc.: dropdown items=0 — call SmartBill select directly with known stock id.
  try {
    await resetProductLineInputs(page);
    await dismissBlockingDialogs(page, log);
    log(`Linie pick FORCE select id ${id} SKU "${sku}" (bypass autocomplete items=0)`);
    const unit = isService ? 'buc' : 'PCE';
    const forced = await forceSelectKnownProduct(page, { id, sku, name, isService, unit });
    if (!forced || !forced.ok) throw new Error(forced && forced.err || 'force-select failed');
    const v = await verifyPickedProduct(page, { id, sku, name });
    if (!v.ok) throw new Error(`force-select: cod="${v.codeNow}" nume="${v.nameNow}" (asteptam ${sku})`);
    log(`Linie pick OK: SmartBill id ${id} SKU "${sku}" via force-select (cod=${v.codeNow})`);
    return { field: '#product_name', text: sku, via: 'force-select' };
  } catch (e) {
    lastErr = e;
    log(`Linie pick force-select id ${id}: ${String(e.message || e).split('\n')[0]}`);
  }

  // Last resort: remaining name attempts (without burning 20s each)
  const rest = attempts.filter(a => !firstWave.some(f => f.field === a.field && f.text === a.text)).slice(0, 4);
  for (const a of rest) {
    try {
      await resetProductLineInputs(page);
      await dismissBlockingDialogs(page, log);
      const used = await typeAndPickProduct(page, a.field, a.text, { id, sku, name }, { timeout: 8000 });
      const v = await verifyPickedProduct(page, { id, sku, name });
      if (!v.ok) throw new Error(`dupa click, cod="${v.codeNow}" nume="${v.nameNow}"`);
      log(`Linie pick OK: SmartBill id ${id} SKU "${sku}" via ${a.field}="${a.text}" (fallback name)`);
      return { ...a, via: used.via || 'menu' };
    } catch (e) {
      lastErr = e;
      log(`Linie pick try ${a.field}="${a.text}" id ${id}: ${String(e.message || e).split('\n')[0]}`);
    }
  }

  throw lastErr || new Error(`Nu am putut selecta produsul din stock SmartBill id ${id} (${sku || name})`);
}

/** True free-text ONLY when no Shopify match exists (e.g. rare SGR). No CF-* codes — those created junk products. */
async function fillFreeTextProduct(page, l, i, result) {
  await setProductLineName(page, l.name);
  // Leave #product_code empty or keep whatever SmartBill set — never invent CF-{ean}/EAN codes.
  (result.freeTextLines = result.freeTextLines || []).push({
    line: i + 1, name: l.name, code: await page.inputValue('#product_code'), sgrFallback: !!l._sgrFreeTextFallback,
  });
}
// Alexandru §4: due date read-back and retry (SmartBill may reset to client default)
async function setDate(page, prefix, iso, { retries = 3, log = () => {} } = {}) {
  const { d, m, y } = dmy(iso);
  for (let attempt = 1; attempt <= retries; attempt++) {
    for (const [k, val] of [['day', d], ['month', m], ['year', y]]) {
      const sel = prefix ? `#${prefix}_${k}` : `#${k}`;
      await page.locator(sel).fill(val); await page.locator(sel).dispatchEvent('change');
    }
    await page.keyboard.press('Escape').catch(() => {});
    await page.waitForTimeout(1500); // Wait for SmartBill's async recalculation
    
    // Read back
    const readBack = {};
    for (const k of ['day', 'month', 'year']) {
      const sel = prefix ? `#${prefix}_${k}` : `#${k}`;
      readBack[k] = await page.inputValue(sel).catch(() => '');
    }
    
    if (readBack.day === d && readBack.month === m && readBack.year === y) {
      if (attempt > 1) log(`[setDate] ${prefix || 'issue'} date set after ${attempt} attempts`);
      return true;
    }
    
    if (attempt < retries) {
      log(`[setDate] ${prefix || 'issue'} date mismatch (expected ${d}/${m}/${y}, got ${readBack.day}/${readBack.month}/${readBack.year}), retrying...`);
    }
  }
  
  // Final check failed
  throw Object.assign(new Error(
    `Data ${prefix === 'due' ? 'scadenta' : 'emiterii'} nu se poate seta la ${iso} (${d}/${m}/${y}). ` +
    `SmartBill o reseteaza automat (posibil la termenul implicit al clientului). ` +
    `Verifica configurarea clientului CARREFOUR ROMANIA SA (termen implicit de plata).`
  ), { code: 'NEEDS_HUMAN' });
}
async function selectByText(page, sel, re) {
  const val = await page.$eval(sel, (s, src) => { const r = new RegExp(src, 'i'); const o = [...s.options].find(o => r.test(o.text.trim())); return o ? o.value : null; }, re.source);
  if (!val) { if (sel === '#vat_code') throw Object.assign(new Error(`Cota de TVA ceruta de comanda (${(re.source.match(/[\d.]+/) || ['?'])[0]}%) nu exista in SmartBill. Verifica cotele TVA in SmartBill (Configurare > Taxe) si comanda in portal.`), { code: 'NEEDS_HUMAN' });
    throw new Error(`optiunea ${re} nu exista in ${sel}`); }
  await page.selectOption(sel, val); await page.waitForTimeout(500);
  return val;
}

/**
 * Pure VAT picker for SmartBill option labels (Pure Therapy: "21 %", "0 % - SGR", "0 % - SDD", …).
 * 0% → SGR first, then SDD, then any 0%; never prefer bare "0 %" over named SGR/SDD.
 */
function resolveVatOption(availableTexts, vatRate) {
  const available = (availableTexts || []).map(t => String(t || '').trim()).filter(Boolean);
  const rate = Number(vatRate);
  if (rate === 0) {
    const sgr = available.find(t => /^SGR$/i.test(t))
      || available.find(t => /0\s*%\s*-\s*SGR/i.test(t))
      || available.find(t => /\bSGR\b/i.test(t));
    if (sgr) return { kind: 'SGR', text: sgr };
    const sdd = available.find(t => /^SDD$/i.test(t))
      || available.find(t => /0\s*%\s*-\s*SDD/i.test(t))
      || available.find(t => /\bSDD\b/i.test(t))
      || available.find(t => /scutit.*taxa|exempt/i.test(t) && /0\s*%/.test(t));
    if (sdd) return { kind: 'SDD', text: sdd };
    const zero = available.find(t => /^0\s*%/i.test(t));
    if (zero) return { kind: '0%', text: zero };
    return { kind: null, text: null, available };
  }
  const exact = available.find(t => new RegExp(`^${rate}\\s*%$`).test(t));
  if (exact) return { kind: 'rate', text: exact };
  // "21 % - Normal" / "21%" with trailing note
  const prefix = available.find(t => new RegExp(`^${rate}\\s*%`).test(t));
  if (prefix) return { kind: 'rate', text: prefix };
  return { kind: null, text: null, available };
}

/** Select VAT rate with 0% SGR/SDD mapping: 0% lines -> "SGR" first, fallback "SDD", never bare "0%" over SGR. */
async function selectVatCode(page, vatRate) {
  const opts = await page.$$eval('#vat_code option', opts => opts.map(o => ({ text: o.text, value: o.value })));
  const available = opts.map(o => o.text.trim());
  if (process.env.KIT_DEBUG) console.log('DEBUG selectVatCode options:', JSON.stringify(available));
  const resolved = resolveVatOption(available, vatRate);
  if (!resolved || !resolved.text) {
    if (Number(vatRate) === 0) {
      throw Object.assign(new Error(`Cota de TVA 0% (SGR/garanție returabilă) cerută de comandă nu există în SmartBill. Opțiuni disponibile: ${available.join(', ')}. Adaugă o cotă numită "SGR" la 0% / E - Scutit în SmartBill (Configurare > Cote TVA).`), { code: 'NEEDS_HUMAN', availableOptions: available });
    }
    throw Object.assign(new Error(`Cota de TVA ceruta de comanda (${vatRate}%) nu exista in SmartBill. Verifica cotele TVA in SmartBill (Configurare > Taxe) si comanda in portal. Opțiuni: ${available.join(', ')}`), { code: 'NEEDS_HUMAN', availableOptions: available });
  }
  const esc = resolved.text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  await selectByText(page, '#vat_code', new RegExp(`^\\s*${esc}`));
  if (resolved.kind === 'SGR') return `SGR (matched: ${resolved.text})`;
  if (resolved.kind === 'SDD') return `SDD (matched: ${resolved.text})`;
  if (resolved.kind === '0%') return `0% (${resolved.text})`;
  return `${vatRate}%`;
}

async function dismissNotices(page) {
  for (let i = 0; i < 3; i++) {
    const b = page.locator('.modal.in a, .modal.in button, .modal.show a, .modal.show button').filter({ hasText: /^\s*(Am inteles|Inchide|OK)\s*$/i }).first();
    if (!(await b.count()) || !(await b.isVisible().catch(() => false))) return;
    await b.click().catch(() => {}); await page.waitForTimeout(700);
  }
}

/** If #product_gestiune exists and is empty/0, select the first real warehouse option. */
async function ensureLineGestiune(page, log = () => {}) {
  const info = await page.evaluate(() => {
    const g = document.querySelector('#product_gestiune');
    if (!g) return { found: false };
    const opts = [...g.options].map(o => ({ v: String(o.value || ''), t: (o.text || '').trim() }));
    const cur = String(g.value || '');
    if (cur && cur !== '0' && cur !== '-1') return { found: true, value: cur, text: g.selectedOptions[0] && g.selectedOptions[0].text.trim(), kept: true };
    const pick = opts.find(o => o.v && o.v !== '0' && o.v !== '-1' && o.t && !/^select|alege|fara|fără|nici/i.test(o.t));
    if (!pick) return { found: true, value: cur, options: opts.slice(0, 8), picked: null };
    g.value = pick.v;
    g.dispatchEvent(new Event('change', { bubbles: true }));
    try { if (window.$) window.$(g).val(pick.v).trigger('change'); } catch {}
    return { found: true, value: pick.v, text: pick.t, picked: true };
  });
  if (info.found && info.picked) log(`Gestiune linie: selectat "${info.text}" (${info.value})`);
  else if (info.found && info.kept) log(`Gestiune linie: pastrat "${info.text}" (${info.value})`);
  else if (info.found) log('Gestiune linie: camp prezent dar fara optiune utila');
  return info;
}

/**
 * Prevent SmartBill from writing invoice line names into the stock nomenclator.
 * Live proof (Delios): after Carrefour rename, add_product becomes true while id stays set —
 * that is what renamed Pure Therapy products. Gate: add_product=false always; detach id when
 * line name ≠ Shopify/stock name; keep Shopify SKU on product_code.
 */
async function applyNomenclatorSafetyGate(page, plan, cfg) {
  const keepPayload = (plan.lines || []).map(l => {
    const sku = String((l.smartbill && (l.smartbill.code || l.smartbill.Cod)) || '').trim() || null;
    const shopifyName = String((l.smartbill && (l.smartbill.name || l.smartbill.Denumire)) || '').replace(/&amp;/gi, '&').trim();
    const renamed = !!(cfg.smartbill?.carrefourLineName && l.name && shopifyName && softNorm(l.name) !== softNorm(shopifyName));
    return {
      sku,
      keepId: !!(l._pickedExisting && l.smartbill && l.smartbill.id && !l.freeText && !renamed),
      id: l.smartbill && l.smartbill.id ? String(l.smartbill.id) : null,
      renamed,
    };
  });
  const was = await page.evaluate((payload) => (window.products || []).map((p, i) => {
    const prev = { id: p.id, add_product: p.add_product, code: p.product_code, name: p.product_name };
    if (!p.is_discount) {
      p.add_product = false;
      const row = payload[i] || {};
      if (row.sku) p.product_code = row.sku;
      if (row.keepId && row.id) p.id = row.id;
      else {
        p.id = null;
        if (/^CF-/i.test(String(p.product_code || ''))) p.product_code = '';
      }
    }
    return prev;
  }), keepPayload);
  const state = await page.evaluate(() => (window.products || []).map(p => ({
    name: p.product_name, um: p.measuring_unit, code: p.product_code, id: p.id, add_product: p.add_product, description: p.product_description,
  })));
  for (const [i, st] of state.entries()) {
    if (st.add_product) throw new Error(`STOP: linia ${i + 1} ar salva/modifica produsul in nomenclator (${JSON.stringify(st)})`);
    if (/^CF-/i.test(String(st.code || ''))) throw new Error(`STOP: linia ${i + 1} are cod CF-* (${st.code}) — ar crea produs nou. Foloseste SKU Shopify.`);
    if (keepPayload[i] && keepPayload[i].renamed && st.id) {
      throw new Error(`STOP: linia ${i + 1} are nume Carrefour dar inca e legata de produsul stock id=${st.id} — ar redenumi nomenclatorul.`);
    }
  }
  return { was, state, keepPayload };
}

/** Close SmartBill blocking dialogs that intercept clicks (product-code prefill, nomenclator, info).
 *  Prefill "Exista un produs cu acest cod..." -> Nu: keep Carrefour typed line (name/VAT/SGR), never pull nomenclator SGR auto. */
async function dismissBlockingDialogs(page, log = () => {}) {
  for (let i = 0; i < 5; i++) {
    const wrap = page.locator('.ui-dialog-wrapper.visible, .ui-dialog:visible, .modal.in, .modal.show, .swal2-popup:visible').first();
    if (!(await wrap.count().catch(() => 0)) || !(await wrap.isVisible().catch(() => false))) return;
    const text = ((await wrap.innerText().catch(() => '')) || '').replace(/\s+/g, ' ').trim();
    // product exists with this code -> prefill? Always Nu for Carrefour free-text / SGR path
    if (/Exista un produs cu acest cod|precompletarea datelor/i.test(text)) {
      const nu = wrap.locator('button, a.btn, .ui-button').filter({ hasText: /^\s*Nu\s*$/i }).first();
      if (await nu.count()) { await nu.click(); await page.waitForTimeout(T(800)); log('Dialog precompletare produs: Nu'); continue; }
    }
    if (/Introducere in nomenclator|Actualiz.*nomenclator|salvezi produsul|modific.*produs.*nomenclator/i.test(text)) {
      const nu = wrap.locator('button, a.btn, .ui-button').filter({ hasText: /^\s*Nu\s*$/i }).first();
      if (await nu.count()) { await nu.click(); await page.waitForTimeout(T(800)); log('Dialog nomenclator: Nu'); continue; }
    }
    const ok = wrap.locator('button, a.btn, .ui-button').filter({ hasText: /^\s*(OK|Am inteles|Inchide|Nu)\s*$/i }).first();
    if (await ok.count() && await ok.isVisible().catch(() => false)) { await ok.click().catch(() => {}); await page.waitForTimeout(T(700)); continue; }
    await page.keyboard.press('Escape').catch(() => {});
    await page.waitForTimeout(T(400));
  }
}

// Duplicate check, fail-closed. Local ledgers first, then the SmartBill invoice report from the order date to today
// (all pages). A Carrefour invoice whose mentions carry this order number blocks the run: issued -> duplicate,
// cancelled -> a human decides (never re-issued automatically), draft -> finish/delete the draft first.
/** Read the SmartBill invoice report (read-only, all pages) from fromIso to today -> Carrefour rows (text). */
const retryWait = (t, ra) => { const base = Number(require('./testenv').hook('KIT_RETRY_MS') || 20000); const sec = Number(ra); return Number.isFinite(sec) && sec > 0 ? Math.min(sec * 1000, 120000) : base * (t + 1) * 2; };
async function readInvoiceReport(page, profile, cf, fromIso) {
  const from = dmy(fromIso); const to = dmy(todayIso());
  // SmartBill busy (429 = too many requests, 5xx) or slow: wait and retry (max 3 tries); still failing -> RATE/NETWORK error
  // (nothing saved yet: auto/bulk stop the run WITHOUT counting it against the order, and retry at the next check)
  let resp = null;
  for (let t = 0; t < 3; t++) {
    const respP = page.waitForResponse(r => /\/raport\/facturi\/ajax\/?$/.test(new URL(r.url()).pathname) && r.request().method() === 'POST', { timeout: 45000 }).catch(() => null);
    try { await page.goto(`${BASE}/raport/facturi/?startDate=${from.d}%2F${from.m}%2F${from.y}&endDate=${to.d}%2F${to.m}%2F${to.y}`, { waitUntil: 'domcontentloaded' }); }
    catch (e) { if (t === 2) throw Object.assign(new Error('SmartBill nu raspunde (raportul de facturi nu s-a deschis). Nu am salvat nimic.'), { code: 'NETWORK' }); await page.waitForTimeout(retryWait(t)); continue; }
    resp = await respP; if (resp && resp.ok()) break;
    if (resp && !(resp.status() === 429 || resp.status() >= 500)) break; // 4xx other than 429: not transient
    if (t < 2) await page.waitForTimeout(retryWait(t, resp && resp.headers()['retry-after']));
  }
  if (!resp) throw Object.assign(new Error('SmartBill nu a raspuns la timp (raportul de facturi, verificare anti-dublura). Nu am salvat nimic.'), { code: 'NETWORK' });
  if (resp.status() === 429) throw Object.assign(new Error('SmartBill cere sa incetinim (prea multe cereri, HTTP 429). Nu am salvat nimic.'), { code: 'RATE' });
  if (resp.status() >= 500) throw Object.assign(new Error(`SmartBill are o problema temporara (HTTP ${resp.status()}). Nu am salvat nimic.`), { code: 'NETWORK' });
  if (!resp.ok()) throw new Error('STOP: nu pot citi raportul de facturi din SmartBill (verificare anti-dublura).');
  let j; try { j = await resp.json(); } catch { throw new Error('STOP: raportul de facturi nu e JSON (verificare anti-dublura).'); }
  const body = resp.request().postData() || ''; let raw = j.aaData || [];
  const total = Number(j.iTotalDisplayRecords || j.iTotalRecords || raw.length);
  for (let startAt = raw.length; startAt < total && startAt < 20000; startAt += 500) {
    const b = body.replace(/iDisplayStart=\d+/, `iDisplayStart=${startAt}`).replace(/iDisplayLength=\d+/, 'iDisplayLength=500');
    let more = null, st = 0;
    for (let t = 0; t < 3 && !more; t++) {
      const r = await page.evaluate(bb => new Promise(res => window.$.ajax({ url: '/raport/facturi/ajax/', type: 'POST', data: bb, dataType: 'json', cache: false, timeout: 60000 }).done(d => res({ rows: d.aaData || [] })).fail(x => res({ status: x.status }))), b);
      if (r.rows) more = r.rows; else { st = r.status; if (!(st === 429 || st >= 500 || st === 0) || t === 2) break; await page.waitForTimeout(retryWait(t)); }
    }
    if (!more && (st === 429)) throw Object.assign(new Error('SmartBill cere sa incetinim (prea multe cereri, HTTP 429) la citirea raportului. Nu am salvat nimic.'), { code: 'RATE' });
    if (!more && (st >= 500 || st === 0)) throw Object.assign(new Error('SmartBill nu raspunde la citirea raportului de facturi. Nu am salvat nimic.'), { code: 'NETWORK' });
    if (!more) throw new Error('STOP: raportul de facturi nu s-a putut citi complet (verificare anti-dublura).');
    raw = raw.concat(more); if (!more.length) break;
  }
  const rows = raw.map(r => (Array.isArray(r) ? r : Object.values(r)).map(c => String(c && typeof c === 'object' ? JSON.stringify(c) : c ?? '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim()).join(' | '));
  wf(path.join(profile.dirs.out, `invoices-${from.y}${from.m}${from.d}-${to.y}${to.m}${to.d}.json`), JSON.stringify(rows, null, 2));
  const cif = String(cf.client.cif).replace(/\D/g, '');
  return rows.filter(r => r.includes(cif) || /CARREFOUR/i.test(r));
}
/** Which Carrefour orders already have an invoice / draft / cancelled invoice in SmartBill (by the "Comanda Carrefour: N" mention). */
function classify(rows, orderNo, series, netTotal = null, excludeDraftIds = []) {
  const n = String(orderNo).replace(/^0+/, '');
  const re = new RegExp(`Comanda Carrefour:\\s*0*${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![0-9])`, 'i');
  const hits = rows.filter(r => re.test(r));
  // SmartBill drafts carry no mentions in the report: a Carrefour DRAFT with the same net total (+-0.05 lei) counts as this order's draft
  // (drafts already recorded for ANOTHER order with the same total are not counted: two orders can have the same total)
  if (!hits.length && netTotal != null) { const d = rows.find(r => /"is_draft": ?true/.test(r) && !excludeDraftIds.includes(String(r.split(' | ')[0]).trim()) && Math.abs(Number(r.split(' | ')[6]) - netTotal) <= 0.05);
    if (d) return { kind: 'draft', row: d, draftId: d.split(' | ')[0] }; }
  if (!hits.length) return null;
  const num = r => { const m = r.match(new RegExp(`\\b${String(series || '[A-Z]+').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*(?:nr\\.?\\s*)?(\\d{1,10})\\b`)); return m ? `${series || ''} ${m[1]}`.trim() : null; };
  const ann = hits.filter(r => /"is_annulled": ?true/.test(r)); const dr = hits.filter(r => /"is_draft": ?true/.test(r)); const live = hits.filter(r => !ann.includes(r) && !dr.includes(r));
  if (live.length) return { kind: 'issued', number: num(live[0]), row: live[0] };
  if (dr.length) return { kind: 'draft', row: dr[0], draftId: String(dr[0].split(' | ')[0]).trim() || null };
  return { kind: 'cancelled', number: num(ann[0]), row: ann[0] };
}
async function alreadyIssued(page, profile, order, cf) {
  for (const f of ['issued.json', 'drafts.json']) {
    const file = path.join(profile.dirs.out, f); const L = require('./fsx').readLedger(file);
    const nzk = k => String(k).replace(/^0+/, ''); const k = Object.keys(L).find(x => nzk(x) === nzk(order.orderNo)); const e = k && L[k];
    // issued.json: ONLY "issued" means a final invoice. Any other state (draft-saved, draft-stopped, finalizing, finalize-unknown,
    // issued-unverified ...) = a run stopped half-way -> a person checks; never reported as "already invoiced".
    if (e && (e.status === 'pending' || e.status === 'unknown' || (f === 'issued.json' && e.status !== 'issued'))) return { kind: 'unclear', text: `Comanda ${order.orderNo}: o salvare anterioara in SmartBill s-a intrerupt sau e neclara (${f}, stare ${e.status}). Verifica in SmartBill (Facturi si Ciorne) daca exista deja factura/ciorna; nu continui automat.` };
    if (e && e.status !== 'pending' && e.status !== 'unknown') return f === 'issued.json'
      ? { kind: 'issued', text: `Comanda ${order.orderNo} este deja facturata: factura ${e.number || 'id ' + e.invoiceId}. Nu o mai completez.` }
      : { kind: 'draft', draftId: e.invoiceId ? String(e.invoiceId) : null, text: `Pentru comanda ${order.orderNo} exista deja o ciorna in SmartBill (id ${e.invoiceId}). Emite-o sau sterge-o din SmartBill > Rapoarte > Facturi > Filtrare > Ciorna.` };
  }
  const rows = await readInvoiceReport(page, profile, cf, order.orderDate && order.orderDate <= todayIso() ? addDays(order.orderDate, -1) : addDays(todayIso(), -30));
  const net = Math.round(order.lines.reduce((t, l) => t + Number(l.qty) * Number(l.price), 0) * 100) / 100;
  const others = []; for (const f of ['issued.json', 'drafts.json']) { const L = (() => { try { return JSON.parse(fs.readFileSync(path.join(profile.dirs.out, f), 'utf8')); } catch { return {}; } })();
    for (const [k, e] of Object.entries(L)) if (String(k).replace(/^0+/, '') !== String(order.orderNo).replace(/^0+/, '') && e && e.invoiceId) others.push(String(e.invoiceId)); }
  const c = classify(rows, order.orderNo, profile.cfg.smartbill?.series, net, others); if (!c) return null;
  if (c.kind === 'issued') return { kind: 'issued', text: `Comanda ${order.orderNo} este deja facturata in SmartBill: factura ${c.number || c.row.slice(0, 120)}. Nu o mai completez.` };
  if (c.kind === 'draft') return { kind: 'draft', draftId: c.draftId || null, text: `Pentru comanda ${order.orderNo} exista deja o ciorna in SmartBill${c.draftId ? ' (id ' + c.draftId + ', acelasi total)' : ''}. Emite-o sau sterge-o din SmartBill > Rapoarte > Facturi > Filtrare > Ciorna.` };
  return { kind: 'cancelled', text: `Factura ${c.number || ''} pentru comanda ${order.orderNo} a fost ANULATA in SmartBill; nu o refac automat (decide tu).` };
}

async function run(profile, opts = {}) {
  const { orderNo, orderFile, headed = false, log = console.log, draftOnly = false } = opts; const issue = !!opts.issue || draftOnly;
  const order = await loadOrder(profile, { orderNo, orderFile });
  const out = path.join(profile.dirs.out, 'fill', `${order.orderNo}-${Date.now()}`); fs.mkdirSync(out, { recursive: true });
  // rule: the invoice line name is ALWAYS the Carrefour portal description (BT-153), whatever older profiles say
  const cfg = { ...profile.cfg, smartbill: { ...(profile.cfg.smartbill || {}), carrefourLineName: true } }; const cf = JSON.parse(fs.readFileSync(path.join(profile.root, 'data/carrefour.json'), 'utf8'));
  // v0.2.2: PR7-REVIEW - pass dueDays from profile to order for XML check
  order.dueDays = cfg.smartbill?.dueDays || 7;
  const disc = path.join(profile.dirs.out, 'discovered-smartbill.json');
  const productMode = cfg.smartbill?.productMode || 'catalog';
  let products = fs.existsSync(disc) ? JSON.parse(fs.readFileSync(disc, 'utf8')).products || [] : [];
  const pinned = Object.fromEntries((cfg.products || []).filter(p => p.smartbillId).map(p => [p.ean, p.smartbillId]));
  
  // v0.2.2: productResolver for 'resolve' mode
  const { normalizeCatalog, matchProduct: matchProductResolver } = productMode === 'resolve' ? require('./productResolver') : {};
  const catalogNormalized = productMode === 'resolve' ? normalizeCatalog(products, log) : null;
  
  // already invoiced at Carrefour (portal shows an invoice number): refuse before opening SmartBill
  if (order.invoicedAtCarrefour && String(order.invoicedAtCarrefour).trim())
    throw Object.assign(new Error(`Comanda ${order.orderNo} este deja facturata (factura ${order.invoicedAtCarrefour} inregistrata in portalul Carrefour). Nu o mai completez.`), { code: 'DUPLICATE', kind: 'issued' });
  // a product added in SmartBill after setup: re-read the product list (read-only) when a line has no match
  if (productMode === 'catalog' && order.lines.some(l => { const m = matchLine(l, products, pinned); return !m || m.ambiguous; })) {
    log('Recitesc lista de produse din SmartBill (doar citire)...');
    try { products = (await require('./discoverSmartbill').discoverSmartbill(profile, { log: () => {} })).products || products; } catch (e) { log('  nu am putut reciti produsele: ' + e.message.split('\n')[0]); }
  }
  // lines with quantity 0 (product refused/edited out by Carrefour) are not invoiced; units: pieces only, packages need a person
  const zero = order.lines.filter(l => !(Number(l.qty) > 0));
  if (zero.length) { log(`Atentie: ${zero.length} linii cu cantitate 0 nu se pun pe factura: ${zero.map(l => l.name).join(', ')}`); order.lines = order.lines.filter(l => Number(l.qty) > 0); }
  if (!order.lines.length) throw Object.assign(new Error(`Comanda ${order.orderNo} nu are nicio linie cu cantitate mai mare ca 0. Nu fac factura.`), { code: 'NEEDS_HUMAN' });
  const PIECE = /^(A|PCE|PCS|BUC|H87|C62|XPP|EA)$/i; // portal "A" = bucata (README: A->buc); kg/l/baxuri: a person checks
  const pack = order.lines.filter(l => l.unitCode && !PIECE.test(String(l.unitCode).trim()));
  if (pack.length) throw Object.assign(new Error(`Comanda ${order.orderNo} are cantitati in ${[...new Set(pack.map(l => l.unitCode))].join('/')} (baxuri/cutii?), nu in bucati: ${pack.map(l => l.name).join(', ')}. Verifica in portal cate bucati sunt; nu fac factura automat.`), { code: 'NEEDS_HUMAN' });
  if (order.lines.some(l => l.vat == null || !(Number(l.price) > 0))) throw Object.assign(new Error(`Comanda ${order.orderNo} are linii fara pret sau fara cota TVA in portal. Nu fac factura automat.`), { code: 'NEEDS_HUMAN' });
  if (!cfg.smartbill?.series) throw Object.assign(new Error('Nu e aleasa seria de factura. Alege optiunea 6 (Configurare).'), { code: 'CONFIG' });
  const sgrMode = cfg.smartbill?.sgr || 'on';
  const plan = { order, issueDate: todayIso(), dueDate: addDays(todayIso(), cfg.smartbill?.dueDays || 7), series: cfg.smartbill?.series,
    despatchId: order.despatchId || rnd15(), clientCif: cf.client.cif, lines: [] };
  for (const l of order.lines) {
    // smartbill.sgr='off': skip SGR lines, fail if order has them
    if (isSgrDepositLine(l) && sgrMode === 'off') {
      throw Object.assign(new Error(`Comanda ${order.orderNo} contine linie de garantie SGR "${l.name}" dar profilul are smartbill.sgr='off'. Verifica comanda sau seteaza smartbill.sgr='on' in profiles/${profile.name}.json.`), { code: 'NEEDS_HUMAN' });
    }
    // productMode: 'free' skips product matching, EAN pins, drinkLike regex
    if (productMode === 'free') {
      plan.lines.push({ ...l, smartbill: null, freeText: true, _sgrService: isSgrDepositLine(l) });
      continue;
    }
    
    // v0.2.2: 'resolve' mode - EAN/code-only matching, auto-create missing
    if (productMode === 'resolve') {
      const result = matchProductResolver(l, catalogNormalized, pinned, log);
      
      // SGR must resolve to existing services
      if (isSgrDepositLine(l)) {
        if (result.match === 'missing' || result.match === 'conflict') {
          throw Object.assign(new Error(
            `Linia SGR "${l.name}" (EAN ${l.ean}): trebuie serviciul existent „Garantie SGR Plastic" (cod SGR plastic) sau „Garantie SGR Sticla" (cod SGR sticla). Nu creez produs nou.`
          ), { code: 'NEEDS_HUMAN' });
        }
        const code = String(result.chosen?.codes?.[0]?.raw || '').trim();
        if (!/^SGR\b/i.test(code)) {
          throw Object.assign(new Error(
            `Linia SGR "${l.name}": gasit produs ${result.chosen.id} dar codul "${code}" nu e SGR. Verifica nomenclatorul.`
          ), { code: 'NEEDS_HUMAN' });
        }
      }
      
      // Handle missing products
      if (result.match === 'missing') {
        // R3.5: auto-create ON by default for generic profiles, OFF for legacy (delios/pure-therapy)
        // Legacy profiles stay OFF; generic profiles ON unless explicitly false
        const isLegacy = profile.name && /delios|pure-therapy|puretherapy/i.test(profile.name);
        const autoCreate = !isLegacy && cfg.smartbill?.nomenclatorAutoCreate !== false;
        if (!autoCreate) {
          // R4.7-5: legacy profiles (Delios/Pure Therapy) should NOT set autoCreate=true
          const suggestion = isLegacy 
            ? 'Adauga-l manual in Nomenclatoare > Produse (profilul foloseste matching fuzzy, fara auto-creare).'
            : 'Adauga-l manual in Nomenclatoare > Produse sau seteaza nomenclatorAutoCreate=true.';
          throw Object.assign(new Error(
            `Produsul "${l.name}" (EAN ${l.ean}, cod Carrefour ${l.carrefourCode || '-'}) nu exista in SmartBill. ${suggestion}`
          ), { code: 'NEEDS_HUMAN' });
        }
        // Mark for auto-create (will be created before filling)
        plan.lines.push({ ...l, smartbill: null, needsCreate: true, _sgrService: isSgrDepositLine(l) });
        continue;
      }
      
      // Handle conflicts
      if (result.match === 'conflict') {
        const ids = result.candidates.map(p => `${p.id} ${p.name} (${p.codes.map(c => c.raw).join(', ')})`);
        throw Object.assign(new Error(
          `Produsul "${l.name}" (EAN ${l.ean}) se potriveste cu ${result.candidates.length} produse din SmartBill: ${ids.join('; ')}. ` +
          `Rezolva duplicatele (atribute diferite) sau sterge produsele gresite.`
        ), { code: 'NEEDS_HUMAN' });
      }
      
      // Success: map normalized product back to old format for compatibility
      const chosen = result.chosen;
      const smartbillMatch = {
        id: chosen.id,
        name: chosen.name,
        code: chosen.sku || null, // Use actual SKU from "Cod produs" column, not ID
        Denumire: chosen.name,
        Cod: chosen.sku || null, // Use actual SKU from "Cod produs" column, not ID
        how: result.match,
      };
      
      // Check if product needs fixes (R2.4-b: only when matched by neither EAN nor CF)
      const { proposeFix } = require('./productResolver');
      const proposedFixes = proposeFix(chosen, l, result.match, log);
      
      if (proposedFixes && proposedFixes.fixes.length > 0) {
        plan.lines.push({ ...l, smartbill: smartbillMatch, _sgrService: isSgrDepositLine(l), needsFix: true, proposedFixes: proposedFixes.fixes });
      } else {
        plan.lines.push({ ...l, smartbill: smartbillMatch, _sgrService: isSgrDepositLine(l) });
      }
      continue;
    }
    
    // catalog mode: normal product matching (legacy for delios/pure-therapy)
    let m = matchLine(l, products, pinned);
    // SGR must resolve to existing services SGR plastic / SGR sticla — never invent a new GARANTIE line
    if (isSgrDepositLine(l)) {
      const code = m && !m.ambiguous ? String(m.code || m.Cod || '').trim() : '';
      if (!m || m.ambiguous || !/^SGR\b/i.test(code)) {
        throw Object.assign(new Error(
          `Linia SGR "${l.name}" (EAN ${l.ean}): trebuie serviciul existent „Garantie SGR Plastic” (cod SGR plastic) sau „Garantie SGR Sticla” (cod SGR sticla). Nu creez produs nou${code ? ` (gasit cod "${code}")` : ''}.`
        ), { code: 'NEEDS_HUMAN' });
      }
    }
    // Unmatched drink / kombucha lines must NEVER free-text (that created PET/EVA junk and wrong ciorne).
    // Optional free-text only for non-drink unknowns when auto.allowFreeTextDraft is set.
    if ((!m || m.ambiguous) && !isSgrDepositLine(l)) {
      const drinkLike = /KOMBUCHA|IKOMBUCHA|SOKATA|ZMEUR|MENTOLIME|GHIMBIR|PASSION|PASIUN|ROOIB|TRANDAFIR|\bMENTA\b|\bSOC\b/i.test(String(l.name || ''));
      if (drinkLike || !cfg.auto?.allowFreeTextDraft) {
        throw Object.assign(new Error(`Produsul "${l.name}" (EAN ${l.ean}) ${m && m.ambiguous ? 'se potriveste cu mai multe produse din SmartBill: ' + m.ambiguous.join('; ') : 'nu exista / nu se potriveste unic in lista de produse SmartBill'}. Adauga-l in SmartBill (Nomenclatoare > Produse) cu SKU-ul Shopify corect, apoi incearca din nou.`), { code: 'NEEDS_HUMAN' });
      }
      if (cfg.smartbill?.carrefourLineName && l.name && l.vat != null && l.price != null) {
        plan.lines.push({ ...l, smartbill: null, freeText: true });
        continue;
      }
    }
    if (!m || m.ambiguous) throw Object.assign(new Error(`Produsul "${l.name}" (EAN ${l.ean}) ${m ? 'se potriveste cu mai multe produse din SmartBill: ' + m.ambiguous.join('; ') : 'nu exista in lista de produse SmartBill'}. Adauga-l in SmartBill (Nomenclatoare > Produse) cu acelasi cod EAN, apoi incearca din nou.`), { code: 'NEEDS_HUMAN' });
    plan.lines.push({ ...l, smartbill: m, _sgrService: isSgrDepositLine(l) });
  }
  // automat/--issue: free text lines default to allowFreeText: true when productMode='free'
  const allowFreeForMode = productMode === 'free' || cfg.auto?.allowFreeText;
  if (opts.issue && !draftOnly && plan.lines.some(l => l.freeText) && !allowFreeForMode)
    throw Object.assign(new Error(`Comanda ${order.orderNo} are produse care nu sunt in lista SmartBill: ${plan.lines.filter(l => l.freeText).map(l => `"${l.name}" (EAN ${l.ean || '-'})`).join(', ')}. Nu emit factura automat. Adauga produsul in SmartBill (Nomenclatoare > Produse) cu acelasi cod EAN, sau fa o ciorna (optiunea 2) si verific-o.`), { code: 'NEEDS_HUMAN' });
  wf(path.join(out, 'plan.json'), JSON.stringify(plan, null, 2));
  log(`Plan: comanda ${order.orderNo}, magazin ${order.store.name} GLN ${order.store.gln}, ${plan.lines.length} linii, serie ${plan.series}, aviz ${plan.despatchId}`);
  
  // R2.4-f: --plan-only must return right after plan.json (never open SmartBill)
  if (opts.planOnly) {
    return { planOnly: true, plan, out };
  }
  
  // v0.2.2: Execute nomenclator changes (create/fix) before opening SmartBill invoice form
  const nomenclatorChanges = { created: [], fixed: [] };
  if (productMode === 'resolve' && (plan.lines.some(l => l.needsCreate) || plan.lines.some(l => l.needsFix))) {
    log('Opening SmartBill session for nomenclator changes...');
    const s = await openSession({ profile, headless: !headed, log });
    const page = s.page;
    
    try {
      // Create missing products
      const toCreate = plan.lines.filter(l => l.needsCreate);
      for (const line of toCreate) {
        log(`Creating product: ${line.name} (EAN ${line.ean})`);
        const createPlan = require('./productResolver').planAutoCreate(line, profile, log);
        await require('./productResolver').createProduct(page, s.guard, createPlan, { log });
        
        // Verify exactly one match
        const verified = await require('./productResolver').verifyProductCreated(page, line, { log });
        nomenclatorChanges.created.push({ line: line.name, ean: line.ean, productId: verified.id, name: verified.name });
        
        // Update plan line with matched product
        line.smartbill = { id: verified.id, name: verified.name, code: verified.codes[0]?.raw || null, how: 'autoCreated' };
        line.needsCreate = false;
        line._pickedExisting = true;
      }
      
      // Fix existing products
      const toFix = plan.lines.filter(l => l.needsFix);
      for (const line of toFix) {
        const fixes = line.proposedFixes;
        if (fixes && fixes.length > 0) {
          log(`Fixing product ${line.smartbill.id}: ${fixes.map(f => `${f.field}=${f.to}`).join(', ')}`);
          // R3.7-2: pass product name for search
          await require('./productResolver').fixProduct(page, s.guard, line.smartbill.id, fixes, { name: line.smartbill.name, log });
          
          // Verify still matches
          const verified = await require('./productResolver').verifyProductCreated(page, line, { log });
          nomenclatorChanges.fixed.push({ productId: line.smartbill.id, fixes, verifiedId: verified.id });
          
          line.needsFix = false;
        }
      }
      
      // Update plan.json with nomenclator changes
      wf(path.join(out, 'plan.json'), JSON.stringify({ ...plan, nomenclatorChanges }, null, 2));
      
    } finally {
      await s.browser.close().catch(() => {});
    }
  }

  const s = await openSession({ profile, headless: !headed, log });
  const page = s.page; page.__guard = s.guard; const shot = async n => { const f = path.join(out, `${n}.png`); await page.screenshot({ path: f, fullPage: true }); return f; };
  const result = { out, plan: path.join(out, 'plan.json'), mode: issue ? 'issue' : 'fill-only' };
  try {
    { const dup = await alreadyIssued(page, profile, order, cf); result.duplicateCheck = dup || 'ok'; if (dup) throw Object.assign(new Error(dup.text), { code: dup.kind === 'unclear' ? 'NEEDS_HUMAN' : 'DUPLICATE', kind: dup.kind, draftId: dup.draftId || null }); }
    await page.goto(`${BASE}/documente/emitere/factura/`, { waitUntil: 'domcontentloaded', timeout: 60000 }); await page.waitForTimeout(7000); await dismissCookies(page);

    // header
    // company CIF selector: optional (SmartBill UI may not show it for single-company accounts)
    if (cfg.company?.cif) {
      const normCif = c => String(c || '').replace(/^RO/i, '').replace(/\s+/g, '').toUpperCase();
      const wantCif = normCif(cfg.company.cif);
      const hasCifSelector = await page.locator('#company_cifs').count().catch(() => 0);
      if (hasCifSelector) {
        const availCifs = await page.$eval('#company_cifs', s => [...s.options].map(o => o.text.trim()));
        const matchOpt = availCifs.find(c => normCif(c) === wantCif);
        if (matchOpt) {
          await selectByText(page, '#company_cifs', new RegExp(`^${matchOpt.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`));
          result.companyCifSelected = true;
        } else {
          const { redact, secretValues } = require('./support');
          const vals = secretValues(profile.root);
          const masked = availCifs.map(c => redact(c, vals)).join(', ');
          throw Object.assign(new Error(`CIF-ul din configurare (${cfg.company.cif}) nu se gaseste in contul SmartBill. CIF-uri disponibile: ${masked}. Alege optiunea 6 (Configurare) si selecteaza CIF-ul corect.`), { code: 'CONFIG', availableCifs: availCifs });
        }
      } else result.companyCifSelector = 'not-found-skipped';
    }
    await typeAndPick(page, '#client_name', cf.client.cif.replace(/^RO/i, ''), { hasText: cf.client.cif.replace(/^RO/i, '') });
    await page.waitForTimeout(2500);
    {
      const wantCif = String(cf.client.cif || '').replace(/^RO/i, '');
      const clientCheck = await page.evaluate((want) => {
        const dig = s => String(s || '').replace(/\D/g, '');
        const fields = ['#client_cif', '#client_vat_code', 'input[name="client_cif"]', '#cif'];
        let cif = '';
        for (const sel of fields) {
          const e = document.querySelector(sel);
          if (e && e.value) { cif = e.value; break; }
        }
        const name = ((document.querySelector('#client_name') || {}).value || '').trim();
        const bodyHit = dig(document.body.innerText || '').includes(dig(want));
        return { cif, name, ok: dig(cif).includes(dig(want)) || (dig(want) && bodyHit && /carrefour/i.test(name)) };
      }, wantCif);
      result.clientCheck = clientCheck;
      if (!clientCheck.ok) {
        throw new Error(`Clientul selectat nu e Carrefour (CIF asteptat ${cf.client.cif}, gasit cif="${clientCheck.cif}" name="${clientCheck.name}")`);
      }
    }
    await setDate(page, '', plan.issueDate, { log });
    // Alexandru §4: due date with read-back (SmartBill may reset to client default "30 de zile")
    await setDate(page, 'due', plan.dueDate, { log });
    await dismissNotices(page);

    // Alexandru fix: delivery address when client has no addresses (only link visible)
    // delivery address = store, with "Identif. loc livrare" = GLN (BT-71)
    await dismissNotices(page);
    // BT-70 = store name only; the GLN goes ONLY in "Identif. loc livrare" (BT-71), like DocProcess
    const label = order.store.name;
    const known = await page.evaluate(async ([cid, gln]) => new Promise(res => window.$.ajax({ url: '/nomenclator/delivery-addresses/get-list/', dataType: 'json', type: 'POST', cache: false, data: { clientId: cid } })
      .done(r => res((r.addresses || []).filter(a => a.locationId === gln && !a.isDeleted))).fail(() => res([]))), [cfg.smartbill?.carrefourClientId || Number(((fs.existsSync(disc) ? JSON.parse(fs.readFileSync(disc, 'utf8')).carrefourClients : [])[0] || {}).raw?.col7) || 0, order.store.gln]).catch(() => []);
    result.knownAddresses = known.map(a => ({ id: a.id, description: a.description, locationId: a.locationId }));
    
    // R7: Alexandru §2 fix - if client has no addresses, input is hidden
    const addressInput = page.locator('#client_delivery_address_input');
    const inputVisible = await addressInput.isVisible().catch(() => false);
    
    // R7: if input hidden but addresses exist, don't click hidden input
    if (!inputVisible && known.length === 0) {
      // No addresses exist: click the link to open add-address modal
      log('[Alexandru] Client has no delivery addresses, clicking add link...');
      
      try {
        // R7: :visible filter, exclude modal title (.modal-title), prefer a/button
        const addLink = page.locator('a:visible, button:visible').filter({ hasText: /Adauga adresa de livrare/i }).first();
        
        if (await addLink.count() === 0) {
          throw new Error('Link not found');
        }
        
        await addLink.click({ timeout: 10000 });
        await page.waitForSelector('.modal:visible #mida-name', { state: 'visible', timeout: 5000 });
      } catch (linkErr) {
        // R7: Dump HTML on ANY failure (not just missing link)
        const clientHtml = await page.evaluate(() => {
          const el = document.querySelector('#client_name');
          return el?.closest('.row, .form-group, .panel-body')?.outerHTML || document.body.innerHTML.slice(0, 5000);
        }).catch(() => '<failed to capture>');
        const dumpPath = path.join(out, '98-adresa-blocat.html');
        fs.writeFileSync(dumpPath, clientHtml, 'utf8');
        throw Object.assign(new Error(
          `Clientul nu are adrese de livrare si nu pot deschide dialogul de adaugare (${linkErr.message}). ` +
          `Verifica clientul CARREFOUR ROMANIA SA in SmartBill (Nomenclatoare > Clienti) si ` +
          `adauga manual o adresa de livrare. HTML salvat in ${dumpPath}`
        ), { code: 'NEEDS_HUMAN' });
      }
    } else if (inputVisible) {
      // R7: Only click if visible (not hidden even when addresses exist)
      await addressInput.click(); await page.waitForTimeout(1500);
    }
    // Alexandru: if modal already opened (no-address case), skip autocomplete search
    const modalAlreadyOpen = await page.locator('.modal:visible #mida-name').count() > 0;
    
    if (!modalAlreadyOpen && known[0]) { await page.locator('#client_delivery_address_input').pressSequentially(known[0].description.slice(0, 18), { delay: 50 }); await page.waitForTimeout(2500); }
    if (!modalAlreadyOpen) {
      result.addressItems = await page.evaluate(() => [...document.querySelectorAll('ul.ui-autocomplete li')].filter(e => e.offsetParent).map(e => e.innerText.replace(/\s+/g, ' ').trim()).slice(0, 10));
      const streetRe = new RegExp(String(order.store.street || order.store.gln).slice(0, 12).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      let existing = page.locator('ul.ui-autocomplete:visible li.ui-menu-item').filter({ hasText: order.store.gln });
      if (!(await existing.count()) && known[0]) existing = page.locator('ul.ui-autocomplete:visible li.ui-menu-item').filter({ hasText: known[0].description }).filter({ hasText: String(known[0].address || '').slice(0, 10) });
      if (!(await existing.count())) existing = page.locator('ul.ui-autocomplete:visible li.ui-menu-item').filter({ hasText: streetRe });
      if (await existing.count()) { await existing.first().click(); result.deliveryAddress = 'existenta'; }
      else if (known[0]) {
        // the address list does not appear in the dropdown: select the known address with SmartBill's own setter (same call it makes after "Adauga")
        await page.keyboard.press('Escape').catch(() => {});
        const ok = await page.evaluate(a => { try { window.SmartBill.require('js/src/issuing/delivery-address/utils').setDeliveryAddress(a); return true; } catch (e) { return String(e); } }, known[0]);
        await page.waitForTimeout(1200);
        const sel = await page.evaluate(() => { try { return window.SmartBill.require('js/src/issuing/delivery-address/utils').getSelectedDeliveryAddrId(); } catch (e) { return null; } });
        if (ok !== true || String(sel) !== String(known[0].id)) throw new Error(`Adresa de livrare existenta nu s-a putut selecta (${ok}, selectat=${sel})`);
        result.deliveryAddress = `existenta (id ${sel}: ${known[0].description})`;
      }
      else {
        await page.locator('ul.ui-autocomplete:visible li.client-add-new').first().click(); await page.waitForTimeout(2000);
      }
    }
    
    // Fill modal if it's open (either from no-address link or from add-new button)
    if (modalAlreadyOpen || await page.locator('.modal:visible #mida-name').count() > 0) {
      // Fill modal fields
      await page.fill('#mida-name', label);
      await page.fill('#mida-address', order.store.street || order.store.name);
      const rawCity = order.store.city || ''; const sector = (order.store.rawCity || '').match(/Sector\s*\d/i) || (JSON.stringify(order.store).match(/Sector\s*\d/i));
      const county = order.store.county || (/bucuresti/i.test(rawCity) ? 'Bucuresti' : null);
      if (county) await typeAndPick(page, '#mida-county-input', county, { hasText: roRe(county) }).catch(e => { log('judet: ' + e.message.split('\n')[0]); });
      const cityQ = /bucuresti/i.test(rawCity) && sector ? sector[0].replace(/\s+/, ' ') : rawCity;
      // city: type the first letters only (diacritics differ), pick the item matching the full name; retry with a shorter query
      let cityOk = false;
      for (const q of [cityQ, cityQ.slice(0, 4)]) { if (cityOk || !q) continue;
        cityOk = await typeAndPick(page, '#mida-city-input', q, { hasText: roRe(cityQ, { start: true }) }).then(() => true).catch(() => false); }
      if (!cityOk) { await page.fill('#mida-city-input', cityQ); result.cityWarning = `localitatea "${cityQ}" nu a aparut in lista SmartBill; scrisa direct`; }
      result.city = await page.inputValue('#mida-city-input').catch(() => null); result.county = await page.inputValue('#mida-county-input').catch(() => null);
      await page.fill('#mida-location-id', order.store.gln);
      await typeAndPick(page, '#mida-location-type-id-input', '0088', { hasText: '0088' }).catch(e => log('tip GLN: ' + e.message.split('\n')[0]));
      await shot('10-adresa-livrare');
      if (issue) {
        s.guard.writeRe = /^\/nomenclator\/delivery-addresses\/[a-z_-]+\/?$/i;
        // R9: the real no-address page keeps #client_delivery_address_input hidden (stale "Fara adresa de livrare"); SmartBill holds the selection in its own state.
        // Verify by SmartBill's selected id (and the add response / server list), never by the hidden input's text.
        const addRespPromise = page.waitForResponse(r => { try { return /^\/nomenclator\/delivery-addresses\/add\/?$/.test(new URL(r.url()).pathname); } catch { return false; } }, { timeout: 8000 }).catch(() => null);
        await page.locator('.modal:visible a.btn-primary', { hasText: 'Adauga' }).first().click();
        const addResp = await addRespPromise;
        const addBody = addResp ? await addResp.json().catch(() => null) : null;
        for (let i = 0; i < 16 && await page.locator('.modal:visible #mida-name').count(); i++) await page.waitForTimeout(500);   // modal closes on success
        s.guard.writeRe = null;
        // proof 1 (works on the page that already has addresses): the VISIBLE input shows the new address
        const cur = await page.inputValue('#client_delivery_address_input').catch(() => ''); const streetKey = String(order.store.street || '').slice(0, 12);
        const inputProof = await addressInput.isVisible().catch(() => false) && (cur.includes(order.store.gln) || cur.includes(order.store.name) || (streetKey && cur.toUpperCase().includes(streetKey.toUpperCase())));
        if (inputProof) result.deliveryAddress = 'adaugata la clientul Carrefour'; else {
        const U = () => page.evaluate(() => { try { const u = window.SmartBill.require('js/src/issuing/delivery-address/utils'); return { sel: u.getSelectedDeliveryAddrId() }; } catch (e) { return { err: String(e) }; } });
        const listNow = async () => page.evaluate(async ([cid, gln]) => new Promise(res => window.$.ajax({ url: '/nomenclator/delivery-addresses/get-list/', dataType: 'json', type: 'POST', cache: false, data: { clientId: cid } })
          .done(r => res((r.addresses || []).filter(a => a.locationId === gln && !a.isDeleted))).fail(() => res([]))), [cfg.smartbill?.carrefourClientId || Number(((fs.existsSync(disc) ? JSON.parse(fs.readFileSync(disc, 'utf8')).carrefourClients : [])[0] || {}).raw?.col7) || 0, order.store.gln]).catch(() => []);
        const blockAddr = async why => {
          const modalText = await page.evaluate(() => [...document.querySelectorAll('.modal:visible')].map(m => m.innerText.replace(/\s+/g, ' ').trim().slice(0, 500)).join(' | ')).catch(() => '');
          const state = await page.evaluate(() => { const i = document.querySelector('#client_delivery_address_input'); return JSON.stringify({ inputVisible: !!(i && i.offsetParent), inputValue: i && i.value, addLinkVisible: [...document.querySelectorAll('a:visible, a')].some(a => a.offsetParent && /Adauga adresa de livrare/i.test(a.textContent)) }); }).catch(() => '{}');
          const html = await page.evaluate(() => document.querySelector('#client_name')?.closest('.row, .form-group, .panel-body')?.outerHTML || document.body.innerHTML.slice(0, 5000)).catch(() => '<failed to capture>');
          const dump = path.join(out, '98-adresa-blocat.html'); fs.writeFileSync(dump, `<!-- ${why} | add-response: ${JSON.stringify(addBody)} | state: ${state} | modal: ${modalText} -->\n` + html, 'utf8');
          throw Object.assign(new Error(`Adresa de livrare nu s-a putut adauga/selecta (${why}). ${modalText ? 'SmartBill spune: ' + modalText + '. ' : ''}Adauga manual o adresa la clientul CARREFOUR ROMANIA SA (Nomenclatoare > Clienti) si ruleaza din nou. Detalii salvate in ${dump}`), { code: 'NEEDS_HUMAN' });
        };
        if (addBody && addBody.successfully === false) await blockAddr(`SmartBill a refuzat adresa: ${addBody.errorText || addBody.message || 'fara motiv'}`);
        if (await page.locator('.modal:visible #mida-name').count()) await blockAddr('fereastra de adaugare a ramas deschisa (adresa nesalvata)');
        const created = (addBody && addBody.clientDeliveryAddress) || (await listNow())[0];
        let u = await U(); const want = created && created.id;
        if (!want) await blockAddr('adresa nu apare nici in raspunsul de salvare, nici in lista clientului');
        if (String(u.sel) !== String(want)) {   // saved but not selected: use SmartBill's own setter, then re-verify
          await page.evaluate(a => window.SmartBill.require('js/src/issuing/delivery-address/utils').setDeliveryAddress(a), created).catch(() => {});
          await page.waitForTimeout(1200); u = await U();
        }
        if (String(u.sel) !== String(want)) await blockAddr(`adresa ${want} salvata dar neselectata (selectat=${u.sel}${u.err ? ', ' + u.err : ''})`);
        result.deliveryAddress = 'adaugata la clientul Carrefour'; }
      } else { await page.locator('.modal:visible a.btn-secondary', { hasText: 'Renunta' }).first().click(); result.deliveryAddress = 'NEADAUGATA (fill-only: ar fi adaugata la emitere)'; }
    }

    // series (set after client/address: picking the client can reset it), then verify
    const serRe = new RegExp(`^${plan.series.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\(`);
    { const all = await page.$$eval('#serie option', os => os.map(o => o.text.trim()));
      if (!all.some(x => serRe.test(x))) throw Object.assign(new Error(`Seria "${plan.series}" aleasa la configurare nu mai exista in SmartBill (acum exista: ${all.map(x => x.replace(/\s*\(.*$/, '')).join(', ') || 'niciuna'}). Alege optiunea 6 (Configurare) si alege seria din nou.`), { code: 'CONFIG' }); }
    for (let i = 0; i < 3; i++) {
      await selectByText(page, '#serie', serRe); await page.locator('#serie').dispatchEvent('change'); await page.waitForTimeout(1200); await dismissNotices(page);
      const cur = await page.$eval('#serie', e => e.selectedOptions[0]?.text.trim());
      if (serRe.test(cur)) { result.series = cur;
        // refresh the visible dropdown widget too, so the preview/screenshot shows the chosen series (the form posts #serie)
        result.seriesShown = await page.evaluate(() => { const s = document.querySelector('#serie'); [...s.options].forEach(o => { o.defaultSelected = o.selected; }); // screenshots show the 'selected' attribute
          return s.selectedOptions[0]?.text.trim() || null; }).catch(() => null);
        break; }
      if (i === 2) throw new Error(`Seria nu se poate selecta (acum: ${cur})`);
    }

    // BT-13, BT-16, delivery date
    await page.fill('#id-additional-field-acquisitionOrderNr', String(order.orderNo));
    await page.fill('#aviz', String(plan.despatchId));
    // BT-46 buyer identifier (Identificator cumparator) = Carrefour trade register number
    if (cf.client.regCom && await page.locator('#id-additional-field-buyerId').count()) await page.fill('#id-additional-field-buyerId', cf.client.regCom).catch(e => log('BT-46: ' + e.message.split('\n')[0]));
    // order no., store GLN and despatch advice also as visible text (BT-22 note) so they show in the ANAF render
    plan.mentions = `Comanda Carrefour: ${order.orderNo} | GLN livrare: ${order.store.gln} | Aviz: ${plan.despatchId}`;
    { const cur = (await page.inputValue('#mentions').catch(() => '')).trim(); await page.fill('#mentions', cur && !cur.includes(plan.mentions) ? `${plan.mentions}\n${cur}` : plan.mentions); result.mentions = await page.inputValue('#mentions'); }
    if (order.deliveryDate) { if (!(await page.isChecked('#deliveryDateCB'))) await page.check('#deliveryDateCB'); await setDate(page, 'delivery', order.deliveryDate, { log }); }

    // lines
    // Drinks: pick EXISTING Shopify/SmartBill stock by SKU.
    // SGR: pick EXISTING services "Garantie SGR Plastic" / "Garantie SGR Sticla" (Tip=serviciu). Never invent.
    for (const [i, l] of plan.lines.entries()) {
      const sgrLine = isSgrDepositLine(l) || !!l._sgrService;
      await dismissBlockingDialogs(page, log);
      if (!sgrLine && (l.freeText || !l.smartbill || !l.smartbill.id)) {
        l.freeText = true;
        await fillFreeTextProduct(page, l, i, result);
        await dismissBlockingDialogs(page, log);
      } else {
        try {
          const used = await pickExistingProduct(page, l, log);
          l._pickedExisting = true;
          (result.pickedExisting = result.pickedExisting || []).push({
            line: i + 1, name: l.name, smartbillId: l.smartbill.id, shopifySku: l.smartbill.code || l.smartbill.Cod || null, via: used,
          });
        } catch (pickErr) {
          // Do NOT invent a new product. Fail this order so a human picks the real Shopify SKU.
          throw Object.assign(new Error(
            `Comanda ${order.orderNo} linia ${i + 1} (${l.name}): am gasit produsul Shopify in lista (id ${l.smartbill.id}, cod ${l.smartbill.code || l.smartbill.Cod || '?'}) dar SmartBill autocomplete nu l-a selectat. Reincearca (opt. 2) sau alege manual produsul cu SKU-ul Shopify. Detaliu: ${String(pickErr.message || pickErr).split('\n')[0]}`
          ), { code: 'NEEDS_HUMAN' });
        }
        await dismissBlockingDialogs(page, log);
      }
      // If SmartBill shows a gestiune dropdown on the line, keep/select a real warehouse
      // (we no longer clear it during pick). Empty gestiune forces manual fix on invoices.
      (result.gestiuneLine = result.gestiuneLine || []).push({ line: i + 1, ...(await ensureLineGestiune(page, log)) });
      await page.fill('#quantity', String(l.qty));
      await page.fill('#price', String(l.price));
      const selectedVat = await selectVatCode(page, l.vat);
      await page.check('#is_vat_included_no');
      (result.vatMapping = result.vatMapping || []).push({ line: i + 1, requested: l.vat, selected: selectedVat, sgrDeposit: sgrLine, freeTextFallback: !!l._sgrFreeTextFallback });
      const bt156 = page.locator('#id-product-additional-field-buyersItemIdentification');
      if (!(await bt156.isVisible())) { await page.locator('xpath=//*[normalize-space(text())="DETALII PRODUS"]/ancestor::*[contains(@class,"row") or contains(@class,"flex")][1]//*[contains(@class,"edit") or contains(@class,"pencil") or contains(@class,"pen")]').first().click(); await page.waitForTimeout(800); }
      await bt156.fill(String(l.carrefourCode || ''));
      await page.fill('#id-product-additional-field-standardItemIdentifier', String(l.ean || ''));
      if (l.ean) await typeAndPick(page, '#id-product-additional-field-standardItemIdentifierTypeId', '0160', { hasText: '0160' }).catch(e => log('tip EAN: ' + e.message.split('\n')[0]));
      await dismissBlockingDialogs(page, log); // e.g. "Exista un produs cu acest cod...?" after code/EAN
      result.lineDescription = result.lineDescription || [];
      // BT-154 item description = Carrefour product name (line only; the product itself is not renamed)
      try {
        const before = await page.inputValue('#product_description');
        await page.evaluate(v => { const e = document.querySelector('#product_description'); e.value = v; e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true })); }, cfg.smartbill?.carrefourLineName ? '' : String(l.name || ''));
        result.lineDescription.push({ line: i + 1, before, now: await page.inputValue('#product_description') });
      } catch (e) { result.lineDescription.push({ line: i + 1, error: e.message.split('\n')[0] }); }
      // Carrefour-only unit (mapped to UNECE XPP in SmartBill; "buc" stays H87 for everybody else)
      await dismissBlockingDialogs(page, log);
      if (cfg.smartbill?.carrefourUnit) { const v = await setField(page, '#measuring_unit', cfg.smartbill.carrefourUnit, { blurTo: '#quantity' });
        if (!sameCarrefourUnit(v, cfg.smartbill.carrefourUnit)) throw new Error(`U.M. nu s-a putut seta: este "${v}", trebuia "${cfg.smartbill.carrefourUnit}"`); }
      // supplier item code (BT-155) only when explicitly enabled; never saved to the product list (see nomenclature gate)
      if (cfg.smartbill?.useOrderSellerCode && l.sellerCode) { const pc = page.locator('#product_code'); await pc.click(); await pc.fill(''); await pc.pressSequentially(String(l.sellerCode), { delay: 60 }); await page.waitForTimeout(1500); await dismissBlockingDialogs(page, log); await page.locator('#price').click(); await page.waitForTimeout(800);
        result.afterCode = { code: await pc.inputValue(), name: await page.inputValue('#product_name'), um: await page.inputValue('#measuring_unit'), price: await page.inputValue('#price'), desc: await page.inputValue('#product_description').catch(() => null),
          dialogs: await page.evaluate(() => [...document.querySelectorAll('.modal, .ui-dialog')].filter(m => m.offsetParent || getComputedStyle(m).display === 'block').map(m => m.innerText.replace(/\s+/g, ' ').trim().slice(0, 200))) }; }
      // BT-153 line name = Carrefour description, typed over the picked product's name ON THIS LINE ONLY.
      // The product itself is never renamed: the line is sent with add_product=false / id=null (see below + gate).
      if (cfg.smartbill?.carrefourLineName && l.name) {
        const already = ((await page.inputValue('#product_name').catch(() => '')) || '').trim();
        const got = already === String(l.name).trim() ? already : await setProductLineName(page, l.name);
        // re-apply unit / buyer code / price if SmartBill reset them while renaming the line
        if (cfg.smartbill?.carrefourUnit) {
          const umNow = ((await page.inputValue('#measuring_unit').catch(() => '')) || '').trim();
          if (!sameCarrefourUnit(umNow, cfg.smartbill.carrefourUnit)) {
            await setField(page, '#measuring_unit', cfg.smartbill.carrefourUnit, { blurTo: '#quantity' });
          }
        }
        // Carrefour e-Factura ids on the LINE (not the Shopify SKU): BT-156 buyer code, BT-157 EAN
        if (l.carrefourCode) await bt156.fill(String(l.carrefourCode));
        if (l.ean) await page.fill('#id-product-additional-field-standardItemIdentifier', String(l.ean));
        if (String(await page.inputValue('#price')) !== String(l.price) && Number(await page.inputValue('#price')) !== Number(l.price)) {
          await page.fill('#price', String(l.price));
        }
        result.afterName = { name: got, code: await page.inputValue('#product_code'), um: await page.inputValue('#measuring_unit'), price: await page.inputValue('#price'), vat: await page.$eval('#vat_code', e => e.selectedOptions[0]?.text.trim()).catch(() => null), bt156: await bt156.inputValue() };
        if (String(result.afterName.name || '').trim() !== String(l.name).trim()) {
          throw new Error(`Numele liniei nu s-a putut seta (${result.afterName.name || ''}) — SmartBill a golit campul dupa scriere; reincerca.`);
        }
        // PCE (SmartBill display) and XPP (e-Factura UNECE) are the same Carrefour "bucati" unit
        if (cfg.smartbill?.carrefourUnit && !sameCarrefourUnit(result.afterName.um, cfg.smartbill.carrefourUnit)) {
          throw new Error('U.M. s-a schimbat dupa numele liniei: ' + JSON.stringify(result.afterName));
        }
        if (String(result.afterName.price) !== String(l.price) && Number(result.afterName.price) !== Number(l.price)) throw new Error('Pretul s-a schimbat dupa numele liniei: ' + JSON.stringify(result.afterName));
        // BT-153 rename can reset VAT (SGR services often default to SDD) — re-select and assert.
        // Compare option TEXT only (resolveVatOption returns {kind,text}; selectVatCode returns a log label).
        const vatWant = resolveVatOption(await page.$$eval('#vat_code option', opts => opts.map(o => (o.text || '').trim()).filter(Boolean)), l.vat);
        const vatNow = result.afterName.vat;
        if (vatWant && vatWant.text && !vatTextsMatch(vatNow, vatWant.text)) {
          await selectVatCode(page, l.vat);
          const afterVat = await page.$eval('#vat_code', e => e.selectedOptions[0]?.text.trim()).catch(() => null);
          result.afterName.vat = afterVat;
          result.afterName.vatReselected = true;
          if (!vatTextsMatch(afterVat, vatWant.text)) {
            throw new Error(`TVA s-a schimbat dupa numele liniei: este "${afterVat}", trebuia "${vatWant.text}"`);
          }
        }
        const qtyNow = ((await page.inputValue('#quantity').catch(() => '')) || '').trim();
        if (Number(qtyNow) !== Number(l.qty)) {
          await page.fill('#quantity', String(l.qty));
          result.afterName.qtyRestored = true;
        }
      }
      // Product mapping for Carrefour:
      //  - PICK existing SmartBill/Shopify product (SKU as Cod)
      //  - Invoice LINE gets Carrefour name (BT-153), buyer code BT-156, EAN BT-157, PCE unit
      //  - product_code stays the Shopify SKU — never CF-{ean} (that created junk nomenclator rows)
      await dismissBlockingDialogs(page, log);
      {
        const shopifySku = String((l.smartbill && (l.smartbill.code || l.smartbill.Cod)) || '').trim();
        const matched = !!(l._pickedExisting && l.smartbill && l.smartbill.id && !l.freeText);
        const codeWant = matched && shopifySku ? shopifySku : '';
        const codeNow = ((await page.inputValue('#product_code').catch(() => '')) || '').trim();
        // Strip accidental CF-/EAN codes; restore Shopify SKU after pick
        if (matched && shopifySku && (codeNow !== shopifySku || /^CF-/i.test(codeNow) || (gtinLike(codeNow) && codeNow !== shopifySku))) {
          await page.evaluate(v => { const e = document.querySelector('#product_code'); if (e) e.value = v; }, shopifySku);
          await page.keyboard.press('Escape').catch(() => {});
          await dismissBlockingDialogs(page, log);
        } else if (!matched && /^CF-/i.test(codeNow)) {
          // free-text: clear CF junk code so SmartBill does not offer "Introducere in nomenclator"
          await page.evaluate(() => { const e = document.querySelector('#product_code'); if (e) e.value = ''; });
          await page.keyboard.press('Escape').catch(() => {});
        }
        (result.productCodeEnsured = result.productCodeEnsured || []).push({
          line: i + 1, code: await page.inputValue('#product_code'), shopifySku: shopifySku || null, matched, carrefourEan: l.ean || null, carrefourCode: l.carrefourCode || null,
        });
        (result.lineMapping = result.lineMapping || []).push({
          line: i + 1,
          carrefourName: l.name,
          shopifyName: (l.smartbill && l.smartbill.name) || null,
          shopifySku: shopifySku || null,
          smartbillId: (l.smartbill && l.smartbill.id) || null,
          how: (l.smartbill && l.smartbill.how) || (l.freeText ? 'free-text' : null),
          ean: l.ean || null,
          carrefourCode: l.carrefourCode || null,
          pickedExisting: !!l._pickedExisting,
        });
        if (matched && !((await page.inputValue('#product_code').catch(() => '')) || '').trim()) {
          throw new Error(`Linia ${i + 1} (${l.name}): dupa pick, codul Shopify SKU e gol — opresc ca sa nu creez produs nou.`);
        }
      }
      await shot(`20-linie-${i + 1}-inainte-adauga`);
      await dismissBlockingDialogs(page, log);
      // silent re-ensure code one last time (shot/dialogs may have cleared it)
      {
        const c = ((await page.inputValue('#product_code').catch(() => '')) || '').trim();
        const ens = (result.productCodeEnsured || []).slice(-1)[0];
        if (!c && ens && ens.code) await page.evaluate(v => { const e = document.querySelector('#product_code'); if (e) e.value = v; }, ens.code);
      }
      try {
        await page.click('#add_product_btn', { timeout: 15000 });
      } catch (addErr) {
        await dismissBlockingDialogs(page, log);
        const ens = (result.productCodeEnsured || []).slice(-1)[0];
        if (ens && ens.code) await page.evaluate(v => { const e = document.querySelector('#product_code'); if (e) e.value = v; }, ens.code);
        await page.locator('#add_product_btn').click({ force: true, timeout: 10000 });
        (result.addProductForceClick = result.addProductForceClick || []).push({ line: i + 1, why: String(addErr.message || addErr).split('\n')[0] });
      }
      await page.waitForTimeout(2000);
      await dismissBlockingDialogs(page, log);
      (result.afterAdd = result.afterAdd || []).push({ line: i + 1, series: await page.$eval('#serie', e => e.selectedOptions[0]?.text.trim()).catch(() => null),
        dialogs: await page.evaluate(() => [...document.querySelectorAll('.modal, .ui-dialog, .swal2-popup, [role=dialog]')].filter(m => m.offsetParent || getComputedStyle(m).display === 'block').map(m => m.innerText.replace(/\s+/g, ' ').trim().slice(0, 300)).filter(Boolean)),
        rows: await page.evaluate(() => (window.products || []).length) });
      { const err = page.locator('.swal2-popup:visible, .modal:visible, .ui-dialog:visible').filter({ hasText: /Au aparut erori/i });
        if (await err.count()) { const t = (await err.first().innerText()).replace(/\s+/g, ' ').trim(); throw new Error(`SmartBill nu a adaugat linia ${i + 1} (${l.name}): ${t}`); } }
      // Assert qty/price landed on the invoice row (rename / dialogs can silently drop them)
      {
        const row = await page.evaluate(() => {
          const rows = (window.products || []).filter(p => !p.is_discount);
          const p = rows[rows.length - 1];
          if (!p) return null;
          return { qty: p.quantity, price: p.price, name: p.product_name, code: p.product_code };
        });
        if (!row) throw new Error(`Linia ${i + 1} (${l.name}): dupa Add, window.products e gol`);
        if (Number(row.qty) !== Number(l.qty)) throw new Error(`Linia ${i + 1} (${l.name}): cantitate pe factura=${row.qty}, trebuia ${l.qty}`);
        if (Number(row.price) !== Number(l.price)) throw new Error(`Linia ${i + 1} (${l.name}): pret pe factura=${row.price}, trebuia ${l.price}`);
        (result.afterAddAssert = result.afterAddAssert || []).push({ line: i + 1, ...row });
      }
      // "Doresti sa salvezi / actualizezi produsul in Nomenclator?" -> always "Nu"
      const ask = page.locator('.ui-dialog:visible, .modal:visible, .swal2-popup:visible').filter({ hasText: /Introducere in nomenclator|Actualiz.*nomenclator|salvezi produsul|modific.*nomenclator/i });
      if (await ask.count()) {
        const nu = ask.locator('button, a.btn, .swal2-confirm, .swal2-cancel').filter({ hasText: /^\s*Nu\s*$/i });
        if (await nu.count()) await nu.first().click();
        else await ask.locator('button', { hasText: /Nu/i }).first().click().catch(() => {});
        await page.waitForTimeout(1200);
        (result.nomenclatorDialog = result.nomenclatorDialog || []).push({ line: i + 1, answered: 'Nu' });
      }
      // Immediately after add: never let SmartBill sync Carrefour line name back into the stock product.
      // Changing #product_name while id is set marks add_product=true → renames nomenclator on save.
      {
        const shopifySku = String((l.smartbill && (l.smartbill.code || l.smartbill.Cod)) || '').trim();
        const shopifyName = String((l.smartbill && (l.smartbill.name || l.smartbill.Denumire)) || '').replace(/&amp;/gi, '&').trim();
        const lineIsCarrefourRename = !!(cfg.smartbill?.carrefourLineName && l.name
          && shopifyName && softNorm(l.name) !== softNorm(shopifyName));
        await page.evaluate(({ sku, detachId }) => {
          const rows = window.products || [];
          const p = rows[rows.length - 1];
          if (!p || p.is_discount) return;
          p.add_product = false;
          if (sku) p.product_code = sku;
          // Detach stock id when invoice line name ≠ nomenclator name (BT-153 Carrefour text on LINE only).
          if (detachId) p.id = null;
        }, { sku: shopifySku || null, detachId: lineIsCarrefourRename || !!l.freeText });
      }
    }
    // Final nomenclature gate (also re-applied in issueNow right before Spre salvare).
    result.nomenclatorGate = await applyNomenclatorSafetyGate(page, plan, cfg);
    result.lineNomenclator = result.nomenclatorGate.was;
    result.lineState = result.nomenclatorGate.state;
    if (cfg.smartbill?.carrefourLineName) { const names = await page.evaluate(() => (window.products || []).map(p => p.product_name));
      plan.lines.forEach((l, i) => { if (names[i] !== l.name) throw new Error(`STOP: linia ${i + 1} are numele "${names[i]}" in loc de "${l.name}"`); }); }
    result.seriesAtEnd = await page.$eval('#serie', e => e.selectedOptions[0]?.text.trim()).catch(() => null);
    if (!new RegExp(`^${plan.series.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\(`).test(result.seriesAtEnd || '')) throw new Error(`Seria s-a schimbat in ${result.seriesAtEnd}`);
    if (!(await page.evaluate(() => (window.products || []).length))) throw new Error('Nicio linie adaugata pe factura: ' + JSON.stringify(result.afterAdd));
    result.seriesWidgets = await page.evaluate(() => [...document.querySelectorAll('select')].filter(e => /seri/i.test(e.id + e.name)).map(e => ({ id: e.id, name: e.name, visible: !!e.offsetParent, text: e.selectedOptions[0]?.text.trim(), value: e.value,
      sib: (e.parentElement?.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 80), styled: [...(e.parentElement?.querySelectorAll('.select2-selection__rendered, .filter-option, button') || [])].map(x => x.innerText.trim()).slice(0, 3) })));
    result.filledShot = await shot('30-formular-completat');
    result.form = await page.evaluate(() => ({ rows: [...document.querySelectorAll('table tbody tr')].map(r => r.innerText.replace(/\s+/g, ' ').trim()).filter(t => /\d/.test(t)).slice(0, 20),
      totals: (document.body.innerText.match(/Total[^\n]{0,80}/gi) || []).slice(0, 8) }));

    // Free-text / SGR / Carrefour-renamed lines (stock id detached) have no gestiune link.
    // SmartBill rejects save with: "Nu ai facut nicio achizitie... emite fara descarcare de gestiune."
    const needsNoDischarge = plan.lines.some(l => l.freeText || isSgrDepositLine(l))
      || (result.nomenclatorGate && result.nomenclatorGate.state || []).some(st => !st.id && !st.is_discount);
    if (needsNoDischarge) {
      result.descarcaGestiune = await disableStockDischarge(page, log);
    }

    // Alexandru §4: final due date check before save (after all other fields filled)
    const finalDue = { day: await page.inputValue('#due_day').catch(() => ''), month: await page.inputValue('#due_month').catch(() => ''), year: await page.inputValue('#due_year').catch(() => '') };
    const { d, m, y } = dmy(plan.dueDate);
    if (finalDue.day !== d || finalDue.month !== m || finalDue.year !== y) {
      throw Object.assign(new Error(
        `Data scadenta finala ${finalDue.day}/${finalDue.month}/${finalDue.year} nu corespunde cu ${d}/${m}/${y}. ` +
        `SmartBill o reseteaza automat. Verifica termenul implicit al clientului CARREFOUR ROMANIA SA.`
      ), { code: 'NEEDS_HUMAN' });
    }
    
    if (opts.probeSave && !issue) {
      await page.click('#saveInvoiceBtn'); await page.waitForTimeout(4000); result.probeShot = await shot('40-dupa-spre-salvare-BLOCAT');
      result.probe = await page.evaluate(() => [...document.querySelectorAll('button, a.btn, .modal:not([style*="none"]) *')].filter(e => e.offsetParent && /btn/.test(e.className) && e.innerText.trim()).map(e => `${e.tagName}#${e.id} ${e.innerText.trim().slice(0, 60)} .${String(e.className).slice(0, 50)}`).slice(0, 60));
    }
    if (issue) result.issued = await issueNow(page, s, profile, order, shot, log, { draftOnly, plan, cfg });
  } catch (e) {
    result.error = e.message.split('\n')[0];
    await shot('99-eroare').catch(() => {});
    result.openModals = await page.evaluate(() => [...document.querySelectorAll('.modal.in, .modal.show')].map(m => m.innerText.replace(/\s+/g, ' ').trim().slice(0, 600))).catch(() => []);
    throw e;
  } finally {
    result.guardBlocked = s.guard.blocked.map(b => `${b.method} ${b.url}`);
    wf(path.join(out, "guard-blocked.json"), JSON.stringify(s.guard.blocked, null, 2));
    wf(path.join(out, 'result.json'), JSON.stringify(result, null, 2));
    await s.browser.close();
  }
  log(`Rezultat: ${path.join(out, 'result.json')}`);
  return result;
}

// Issue exactly once. A 'pending' ledger entry is written BEFORE the click, so a crash can never lead to a 2nd invoice.
// draftOnly: "Spre salvare" creates a DRAFT (ciorna, no definitive number, not sent to SPV), its XML is previewed, and we STOP:
// nothing is finalized; the draft is recorded in drafts.json (separate from the issue ledger). Drafts are never deleted by the kit.
/** Draft e-Factura XML must carry: order no., delivery GLN, each line Name (BT-153) EXACTLY = Carrefour portal description, unitCode = data/carrefour.json unitCode (XPP).
 *  v0.2.0: mandatory BT-13 (order ref), BT-71 (delivery GLN 0088), BT-157 (EAN 0160 per line), BT-46 (buyer reg J40/7766/2007).
 *  v0.2.2: fix XML verification - strip comments/xmlns, use match() instead of RegExp.$1, add more checks. */
const xmlEsc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
function checkDraftXml(x, order, unitCode = 'XPP', series = null) {
  // Strip XML comments and empty xmlns attributes
  const xml = x.replace(/<!--[\s\S]*?-->/g, '').replace(/\s+xmlns=""/g, '');
  
  const items = [...xml.matchAll(/<cac:InvoiceLine\b[^>]*>([\s\S]*?)<\/cac:InvoiceLine>/g)].map(m => m[1]);
  const names = items.map(b => {
    const m = b.match(/<cac:Item>[\s\S]*?<cbc:Name>([^<]*)<\/cbc:Name>/);
    return m ? m[1].trim() : '';
  });
  const units = items.map(b => {
    const m = b.match(/<cbc:InvoicedQuantity[^>]*unitCode="([^"]+)"/);
    return m ? m[1] : null;
  });
  const qtys = items.map(b => {
    const m = b.match(/<cbc:InvoicedQuantity[^>]*>([^<]*)<\/cbc:InvoicedQuantity>/);
    return m ? parseFloat(m[1].replace(',', '.')) : NaN;
  });
  const prices = items.map(b => {
    const netM = b.match(/<cbc:PriceAmount[^>]*>([^<]*)<\/cbc:PriceAmount>/);
    const lineM = b.match(/<cbc:LineExtensionAmount[^>]*>([^<]*)<\/cbc:LineExtensionAmount>/);
    return {
      net: netM ? parseFloat(netM[1].replace(',', '.')) : NaN,
      line: lineM ? parseFloat(lineM[1].replace(',', '.')) : NaN,
    };
  });
  const want = order.lines.map(l => xmlEsc(String(l.name).trim()));
  const linesWithQty = order.lines.filter(l => l.qty != null && Number(l.qty) > 0);
  const linesWithPrice = order.lines.filter(l => l.price != null && Number(l.price) > 0);
  const qtyOk = !linesWithQty.length || order.lines.every((l, i) => {
    if (l.qty == null) return true;
    const q = qtys[i];
    return Number.isFinite(q) && Math.abs(q - Number(l.qty)) < 0.001;
  });
  const priceOk = !linesWithPrice.length || order.lines.every((l, i) => {
    if (l.price == null) return true;
    const p = prices[i];
    if (!p || !Number.isFinite(p.net)) return false;
    // v0.2.2 PR7-REVIEW: PriceAmount-only mutation must FAIL (SmartBill stores price in gestiune,
    // never editable after save, so invoice with mutated price cannot be completed).
    // Require exact PriceAmount match (allow tiny float noise only)
    if (Math.abs(p.net - Number(l.price)) < 0.02) return true;
    // No fallback to line extension for price mismatch: reject any PriceAmount mutation
    return false;
  });
  
  // v0.2.0: mandatory e-Factura fields for Carrefour
  // v0.2.2: fix BT-13 to match OrderReference with optional xmlns, BT-71 direct DeliveryLocation/ID
  const bt13Match = xml.match(/<cac:OrderReference(?:\s[^>]*)?>[\s\S]*?<cbc:ID>([^<]*)<\/cbc:ID>/);
  const bt13OrderRef = bt13Match ? bt13Match[1].trim() : null;
  
  // BT-71: DeliveryLocation > <cbc:ID schemeID="0088">GLN</cbc:ID> directly (no PartyIdentification wrapper)
  const bt71Match = xml.match(/<cac:DeliveryLocation>[\s\S]*?<cbc:ID\s+schemeID="0088">([^<]*)<\/cbc:ID>/);
  const bt71DeliveryId = bt71Match ? bt71Match[1].trim() : null;
  
  // BT-46: buyer PartyIdentification ID J40/... (separate from CompanyID RO...)
  const bt46Match = xml.match(/<cac:AccountingCustomerParty>[\s\S]*?<cac:PartyIdentification>[\s\S]*?<cbc:ID>([^<]*J40[^<]*)<\/cbc:ID>/);
  const bt46BuyerReg = bt46Match ? bt46Match[1] : null;
  const bt157Eans = items.map(b => {
    const m = b.match(/<cac:Item>[\s\S]*?<cac:StandardItemIdentification>[\s\S]*?<cbc:ID\s+schemeID="0160">([^<]*)<\/cbc:ID>/);
    return m ? m[1].trim() : null;
  });
  // v0.2.2 PR7-REVIEW: fix line number bug - track original index, not filter index
  const eansMissing = [];
  for (let i = 0; i < order.lines.length; i++) {
    const l = order.lines[i];
    if (l.ean && !bt157Eans[i]) {
      eansMissing.push(`linia ${i + 1} ${l.name} (EAN ${l.ean})`);
    }
  }
  
  // v0.2.2: Additional checks - BT-156 (buyer item id = Carrefour code), due date, series/number, totals
  const bt156ItemIds = items.map(b => {
    const m = b.match(/<cac:BuyersItemIdentification>[\s\S]*?<cbc:ID>([^<]*)<\/cbc:ID>/);
    return m ? m[1].trim() : null;
  });
  const bt156Missing = order.lines.filter((l, i) => l.carrefourCode && bt156ItemIds[i] !== String(l.carrefourCode)).map((l, i) => `linia ${i + 1} ${l.name} (CF ${l.carrefourCode})`);
  
  // Check series and number present and matches profile series prefix (v0.2.2 PR7-REVIEW)
  const seriesMatch = xml.match(/<cbc:ID>([^<]+)<\/cbc:ID>/);
  const seriesNumber = seriesMatch ? seriesMatch[1] : null;
  const seriesOk = !!seriesNumber && (!series || seriesNumber.startsWith(series));
  
  // Check due date = issue date + dueDays (default 7)
  const issueDateMatch = xml.match(/<cbc:IssueDate>(\d{4}-\d{2}-\d{2})<\/cbc:IssueDate>/);
  const dueDateMatch = xml.match(/<cbc:DueDate>(\d{4}-\d{2}-\d{2})<\/cbc:DueDate>/);
  const dueDays = order.dueDays || 7;
  let dueDateOk = false;
  if (issueDateMatch && dueDateMatch) {
    const issueDate = new Date(issueDateMatch[1]);
    const dueDate = new Date(dueDateMatch[1]);
    const diff = Math.round((dueDate - issueDate) / (1000 * 60 * 60 * 24));
    dueDateOk = diff === dueDays;
  }

  const out = { 
    [String(order.orderNo).replace(/^0+/, '')]: xml.includes(String(order.orderNo).replace(/^0+/, '')), 
    [order.store.gln]: xml.includes(String(order.store.gln)),
    [`linii=${want.length}`]: items.length === want.length, 
    'nume linie = descriere Carrefour (BT-153)': want.length > 0 && want.every(w => names.includes(w)),
    [`U.M. ${unitCode}`]: units.length > 0 && units.every(u => u === unitCode),
    'BT-13 (order ref)': !!bt13OrderRef && bt13OrderRef === String(order.orderNo).replace(/^0+/, ''),
    'BT-71 (delivery GLN 0088)': !!bt71DeliveryId && bt71DeliveryId === String(order.store.gln),
    'BT-46 (buyer J40)': !!bt46BuyerReg,
    'BT-156 (buyer item id)': bt156Missing.length === 0,
    'BT-157 (EAN 0160 toate liniile)': eansMissing.length === 0,
    'series/number': seriesOk,
    'due date': dueDateOk,
  };
  if (linesWithQty.length) out['cantitati = comanda'] = qtyOk;
  if (linesWithPrice.length) out['preturi = comanda'] = priceOk;
  
  // v0.2.0: fail fast if mandatory Carrefour fields are missing
  const errors = [];
  if (!bt13OrderRef) errors.push('BT-13 (OrderReference/ID) lipseste - Carrefour cere numarul comenzii');
  else if (bt13OrderRef !== String(order.orderNo).replace(/^0+/, '')) errors.push(`BT-13 (OrderReference/ID) gresit: asteptat ${order.orderNo}, gasit ${bt13OrderRef}`);
  if (!bt71DeliveryId) errors.push('BT-71 (Delivery GLN schemeID=0088) lipseste - Carrefour cere GLN-ul magazinului');
  else if (bt71DeliveryId !== String(order.store.gln)) errors.push(`BT-71 (DeliveryLocation GLN) gresit: asteptat ${order.store.gln}, gasit ${bt71DeliveryId}`);
  if (!bt46BuyerReg) errors.push('BT-46 (PartyIdentification ID J40) lipseste - Carrefour cere J40/7766/2007');
  if (eansMissing.length) errors.push(`BT-157 (EAN schemeID=0160) lipseste pe ${eansMissing.length} linii: ${eansMissing.slice(0, 3).join(', ')}${eansMissing.length > 3 ? ` +${eansMissing.length - 3}` : ''}`);
  if (!seriesNumber) errors.push('Serie/numar factura lipseste');
  if (!dueDateOk) errors.push(`Data scadenta gresita: asteptata ${dueDays} zile de la emitere`);
  if (errors.length) throw Object.assign(new Error(`XML e-Factura incomplet, Carrefour va respinge factura: ${errors.join('; ')}. Verifica configurarea campurilor e-Factura in SmartBill.`), { code: 'NEEDS_HUMAN', xmlErrors: errors });
  
  return out;
}

const kerr = (code, msg, extra = {}) => Object.assign(new Error(msg), { code, ...extra });
// Indirection so the offline tests can replace the SmartBill-touching steps (XML preview, final save, report lookups) with mocks.
const D = { downloadXml: (...a) => downloadXml(...a), finalizeDraft: (...a) => finalizeDraft(...a), readReport: (...a) => readInvoiceReport(...a) };

async function issueNow(page, s, profile, order, shot, log, { draftOnly = false, plan = null, cfg = null } = {}) {
  const ledgerFile = path.join(profile.dirs.out, draftOnly ? 'drafts.json' : 'issued.json');
  const { readLedger } = require('./fsx'); const nzk = k => String(k).replace(/^0+/, '');
  const L = readLedger(ledgerFile); const prevKey = Object.keys(L).find(k => nzk(k) === nzk(order.orderNo));
  if (prevKey) throw kerr('NEEDS_HUMAN', `STOP: comanda ${order.orderNo} figureaza deja in jurnalul ${path.basename(ledgerFile)} (stare ${L[prevKey].status}): o salvare anterioara s-a intrerupt sau e neclara. Verifica in SmartBill (Facturi si Ciorne); nu reincerc automat.`);
  // merge-save: re-read the file and replace ONLY this order, so a parallel run never loses entries
  const save = () => { const cur = readLedger(ledgerFile); cur[order.orderNo] = L[order.orderNo]; wf(ledgerFile, JSON.stringify(cur, null, 2)); };
  L[order.orderNo] = { status: 'pending', at: new Date().toISOString() }; save();
  // Re-assert nomenclator safety immediately before Spre salvare (SmartBill may flip add_product back on).
  if (plan && cfg) {
    const gate = await applyNomenclatorSafetyGate(page, plan, cfg);
    log(`Nomenclator gate pre-salvare: ${gate.state.length} linii, add_product=${gate.state.map(x => !!x.add_product)}, ids=${gate.state.map(x => x.id)}`);
  } else {
    // Fallback: force every line add_product=false even without plan context
    await page.evaluate(() => { for (const p of (window.products || [])) { if (!p.is_discount) p.add_product = false; } });
  }
  const before = page.url();
  s.guard.writeRe = /^\/documente\/(emitere\/factura|validare_data)\/?$/i;
  const respP = page.waitForResponse(r => r.request().method() === 'POST' && /\/documente\/emitere\/factura\/?$/.test(new URL(r.url()).pathname), { timeout: 60000 }).catch(() => null);
  await page.click('#saveInvoiceBtn');
  const resp = await respP;
  let body = null; try { body = resp ? await resp.text() : null; } catch {}
  await page.waitForTimeout(6000);
  s.guard.writeRe = null;
  await dismissNotices(page);
  const after = page.url();
  const info = await page.evaluate(() => ({ title: document.title, h: (document.body.innerText.match(/Factura[^\n]{0,80}\d{3,}/g) || []).slice(0, 6),
    links: [...document.querySelectorAll('a, button')].filter(e => e.offsetParent).map(e => ({ t: (e.innerText || e.title || '').trim().replace(/\s+/g, ' ').slice(0, 60), h: e.getAttribute('href'), id: e.id || null })).filter(x => x.t).slice(0, 120) }));
  let jb = null; try { jb = JSON.parse(body || ''); } catch {}
  const m = jb && jb.id ? [null, String(jb.id)] : (after.match(/\/(?:raport|compact-view)\/factura\/(\d+)/) || (body || '').match(/factura\/(\d+)/) || []);
  const num = (info.title.match(/nr\.?\s*0*(\d+)/i) || [])[1] || null;
  const sbErr = jb && (jb.errorText || jb.message) ? String(jb.errorText || jb.message).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() : null;
  const rec = { status: jb && jb.successfully ? (jb.is_draft ? 'draft-saved' : 'issued') : 'unknown', at: new Date().toISOString(), httpStatus: resp ? resp.status() : null, invoiceId: m[1] || null, number: num, urlBefore: before, urlAfter: after,
    responseSnippet: (body || '').slice(0, 1500), smartbillError: sbErr || null, writes: s.guard.writes.map(w => `${w.method} ${w.url}`) };
  L[order.orderNo] = rec; save();
  rec.shot = await shot(draftOnly ? '50-ciorna-salvata' : '50-factura-emisa');
  wf(path.join(path.dirname(rec.shot), 'after-issue-page.json'), JSON.stringify(info, null, 2));
  wf(path.join(path.dirname(rec.shot), 'issue-post.txt'), (s.guard.writes.find(w => /emitere\/factura/.test(w.url)) || {}).post || '');
  log(`SALVAT: ${JSON.stringify({ status: rec.status, invoiceId: rec.invoiceId, smartbillError: sbErr || undefined })}`);
  if (draftOnly && rec.status !== 'draft-saved') { L[order.orderNo] = rec; save(); throw kerr('SAVE_UNKNOWN', `STOP: am apasat "Spre salvare" pentru comanda ${order.orderNo}, dar SmartBill nu a confirmat ciorna (stare ${rec.status}${rec.httpStatus ? ', HTTP ' + rec.httpStatus : ''}, id ${rec.invoiceId || '?'}${sbErr ? ': ' + sbErr : ''}). Verifica in SmartBill > Rapoarte > Facturi > Filtrare > Ciorna (si Facturi); nu reincerc automat.`, { invoiceId: rec.invoiceId }); }
  // AUTOMAT / --issue: the ONLY accepted path is "draft saved with an id" -> XML checks -> final save. Anything else = doubt -> stop.
  // The ledger entry stays, so the order is never saved again automatically (no retry of a save whose result is unknown).
  if (!draftOnly && !(rec.status === 'draft-saved' && rec.invoiceId)) {
    rec.status = rec.status === 'issued' ? 'issued-unchecked' : 'unknown'; rec.needsHuman = true; L[order.orderNo] = rec; save();
    throw kerr('SAVE_UNKNOWN', `STOP: dupa "Spre salvare" SmartBill nu a raspuns cu o ciorna verificabila (stare ${rec.status}, id ${rec.invoiceId || '?'}). Verifica in SmartBill (Facturi si Ciorne) comanda ${order.orderNo}; nu reincerc automat.`, { invoiceId: rec.invoiceId });
  }
  if (rec.status === 'draft-saved' && rec.invoiceId) {
    // preview the e-Factura XML of the DRAFT (read-only) and stop before finalizing if order no. / GLN / names / unit are wrong
    let pv = null; try { pv = await D.downloadXml(page, rec.invoiceId, path.dirname(rec.shot)); } catch (e) { pv = { xmlError: e.message.split('\n')[0] }; }
    rec.draftXml = pv.xml || pv.xmlError || null;
    if (pv.xml) { const x = fs.readFileSync(pv.xml, 'utf8'); const cfj = JSON.parse(fs.readFileSync(path.join(profile.root, 'data', 'carrefour.json'), 'utf8'));
      rec.draftXmlCheck = checkDraftXml(x, order, cfj.unitCode || 'XPP', cfg?.smartbill?.series || null);
      if (Object.values(rec.draftXmlCheck).some(v => !v)) { rec.status = draftOnly ? 'draft-only' : 'draft-stopped'; L[order.orderNo] = rec; save(); throw kerr('NEEDS_HUMAN', 'STOP: XML-ul ciornei nu contine ' + JSON.stringify(rec.draftXmlCheck) + ' (ciorna ramane nefinalizata)'); } }
    if (draftOnly) { rec.status = 'draft-only'; L[order.orderNo] = rec; save(); log(`CIORNA (nefinalizata): id ${rec.invoiceId}; XML: ${rec.draftXml}`); return rec; }
    // automat: no XML, or SmartBill reports e-Factura validation errors -> do not finalize (a final invoice cannot be edited)
    if (!pv.xml || (Array.isArray(pv.xmlErrors) ? pv.xmlErrors.length : pv.xmlErrors)) {
      rec.status = 'draft-stopped'; rec.needsHuman = true; L[order.orderNo] = rec; save();
      throw kerr('NEEDS_HUMAN', `STOP: nu am putut verifica XML-ul ciornei ${rec.invoiceId} (${pv.xml ? 'erori e-Factura: ' + JSON.stringify(pv.xmlErrors).slice(0, 200) : rec.draftXml}). Ciorna ramane nefinalizata in SmartBill > Rapoarte > Facturi > Filtrare > Ciorna.`);
    }
    // race: another run / a person may have issued this order meanwhile -> re-read the report just before the final save
    let againRows; try { againRows = await D.readReport(page, profile, JSON.parse(fs.readFileSync(path.join(profile.root, 'data', 'carrefour.json'), 'utf8')), order.orderDate && order.orderDate <= todayIso() ? addDays(order.orderDate, -1) : addDays(todayIso(), -30)); }
    catch (e) { rec.status = 'draft-stopped'; rec.needsHuman = true; rec.recheckError = e.message.split('\n')[0]; L[order.orderNo] = rec; save();
      throw kerr('NEEDS_HUMAN', `STOP: ciorna ${rec.invoiceId} pentru comanda ${order.orderNo} e salvata, dar verificarea finala anti-dublura nu s-a putut face (${rec.recheckError}). Ciorna NU a fost finalizata; verific-o si emite-o tu din SmartBill > Rapoarte > Facturi > Filtrare > Ciorna.`, { invoiceId: rec.invoiceId }); }
    const again = classify(againRows || await D.readReport(page, profile, JSON.parse(fs.readFileSync(path.join(profile.root, 'data', 'carrefour.json'), 'utf8')), order.orderDate && order.orderDate <= todayIso() ? addDays(order.orderDate, -1) : addDays(todayIso(), -30)), order.orderNo, profile.cfg.smartbill?.series, null);
    if (again && again.kind !== 'draft') { rec.status = 'draft-stopped'; rec.needsHuman = true; L[order.orderNo] = rec; save(); throw kerr('DUPLICATE', `STOP: intre timp a aparut in SmartBill o factura ${again.kind} pentru comanda ${order.orderNo} (${again.number || ''}); ciorna ${rec.invoiceId} NU a fost finalizata.`, { kind: again.kind }); }
    if (require('./testenv').hook('KIT_STOP_BEFORE_FINAL') === '1') { rec.status = 'draft-stopped'; rec.stoppedBeforeFinal = true; L[order.orderNo] = rec; save(); throw kerr('STOP_BEFORE_FINAL', `Test: oprit inainte de "Salveaza" (ciorna ${rec.invoiceId}, XML verificat).`); }
    rec.status = 'finalizing'; L[order.orderNo] = rec; save();
    try { Object.assign(rec, await D.finalizeDraft(page, s, rec.invoiceId, shot, log)); }
    catch (e) { rec.status = 'finalize-unknown'; rec.needsHuman = true; rec.finalizeError = e.message.split('\n')[0]; L[order.orderNo] = rec; save();
      throw kerr('SAVE_UNKNOWN', `STOP: "Salveaza" pentru ciorna ${rec.invoiceId} (comanda ${order.orderNo}) nu s-a terminat clar: ${rec.finalizeError}. Verifica in SmartBill daca factura e emisa; nu reincerc automat.`, { invoiceId: rec.invoiceId }); }
    L[order.orderNo] = rec; save();
    // capture the definitive number BEFORE continuing: page title, else the SmartBill report (now carries the mention)
    if (rec.status === 'issued' && !rec.number) {
      try { const c = classify(await D.readReport(page, profile, JSON.parse(fs.readFileSync(path.join(profile.root, 'data', 'carrefour.json'), 'utf8')), addDays(todayIso(), -1)), order.orderNo, profile.cfg.smartbill?.series, null);
        if (c && c.kind === 'issued' && c.number) { rec.number = c.number; rec.numberFrom = 'raport'; } } catch (e) { rec.numberLookupError = e.message.split('\n')[0]; }
    }
    if (rec.status !== 'issued' || !rec.number) {
      rec.status = rec.status === 'issued' ? 'issued-unverified' : 'finalize-unknown'; rec.needsHuman = true; L[order.orderNo] = rec; save();
      throw kerr('SAVE_UNKNOWN', `STOP: dupa "Salveaza" nu pot confirma numarul facturii (ciorna/factura id ${rec.invoiceId}, stare ${rec.status}). Verifica in SmartBill; nu reincerc automat.`, { invoiceId: rec.invoiceId });
    }
  }
  L[order.orderNo] = rec; save();
  if (rec.status === 'issued' && rec.invoiceId) rec.files = await downloadDocs(page, rec.invoiceId, path.dirname(rec.shot), log);
  L[order.orderNo] = rec; save();
  return rec;
}

// "Spre salvare Factura" stores a DRAFT (ciorna, temporary number). The draft viewer's "Salveaza" finalizes it
// (definitive number). "Trimite email" / "Trimite e-Factura" are never clicked and are hard-blocked by the Guard.
async function finalizeDraft(page, s, id, shot, log) {
  await page.goto(`${BASE}/documente/compact-view/factura/${id}/`, { waitUntil: 'domcontentloaded' }); await page.waitForTimeout(7000); await dismissCookies(page);
  const isDraft = async () => /\bCIORNA\b/.test(await page.evaluate(() => document.body.innerText));
  if (!(await isDraft())) { const e = new Error(`STOP: documentul ${id} nu (mai) apare ca CIORNA inainte de "Salveaza"; nu fac nimic.`); e.code = 'SAVE_UNKNOWN'; throw e; }
  else {
    await shot('45-ciorna-inainte-de-salvare');
    s.guard.writeRe = /^\/documente\//i; // hard blocks (spv/trimite/email/delete/anulare) still apply
    const respP = page.waitForResponse(r => r.request().method() === 'POST' && /^\/documente\//.test(new URL(r.url()).pathname) && !/validare_data/.test(r.url()), { timeout: 60000 }).catch(() => null);
    await page.click('#viewer_save_id');
    const resp = await respP; await page.waitForTimeout(8000); s.guard.writeRe = null;
    await dismissNotices(page);
    var finalizeResp = resp ? { url: resp.url(), status: resp.status(), body: (await resp.text().catch(() => '')).slice(0, 1500) } : null;
  }
  await page.goto(`${BASE}/documente/compact-view/factura/${id}/`, { waitUntil: 'domcontentloaded' }); await page.waitForTimeout(7000);
  const title = await page.title(); const draft = await isDraft();
  const number = (title.match(/nr\.?\s*(\d+)/i) || [])[1] || null;
  const shotFile = await shot('55-factura-finalizata');
  log(`FINALIZAT: ${title} ciorna=${draft}`);
  return { status: draft ? 'draft-saved' : 'issued', number, title, finalizeResp, finalShot: shotFile, writes: s.guard.writes.map(w => `${w.method} ${w.url}`) };
}

async function downloadDocs(page, id, dir, log) {
  const files = {};
  try {
    const r = await page.request.get(`${BASE}/documente/pdf/factura/${id}/?layout_id=4&print_id=3`);
    if (r.ok() && /pdf/i.test(r.headers()['content-type'] || '')) { files.pdf = path.join(dir, `factura-${id}.pdf`); wf(files.pdf, await r.body()); }
    else files.pdfError = `${r.status()} ${r.headers()['content-type']}`;
  } catch (e) { files.pdfError = e.message; }
  log(`PDF: ${files.pdf || files.pdfError}`);
  try { Object.assign(files, await downloadXml(page, id, dir)); } catch (e) { files.xmlError = e.message; }
  log(`XML: ${files.xml || files.xmlError}`);
  return files;
}

// "Genereaza XML pentru e-Factura": same calls SmartBill's own viewer makes (read-only; nothing is sent to SPV).
async function downloadXml(page, id, dir) {
  const guard = page.__guard; if (guard) guard.xmlDownload = true;
  try {
    if (!/compact-view\/factura\//.test(page.url())) { await page.goto(`${BASE}/documente/compact-view/factura/${id}/`, { waitUntil: 'domcontentloaded' }); await page.waitForTimeout(6000); }
    const r = await page.evaluate(async docId => {
      const call = url => new Promise(res => window.$.ajax({ url, dataType: 'json', type: 'POST', cache: false, data: { documentId: docId } }).done(d => res({ ok: true, d })).fail(x => res({ ok: false, status: x.status, text: String(x.responseText || '').slice(0, 500) })));
      return { mappings: await call('/documente/get_mappings/'), xml: await call('/documente/send_xml/') };
    }, String(id));
    const files = { mappings: r.mappings.ok ? r.mappings.d : r.mappings };
    if (!r.xml.ok) return { ...files, xmlError: `send_xml ${r.xml.status} ${r.xml.text}` };
    const d = r.xml.d; const xml = d.message || d.xmlContent || d.xml;
    files.xmlErrors = d.eInvoiceXmlErrors || null; files.xmlWarnings = d.eInvoiceXmlWarnings || null;
    if (!xml || !/<Invoice|<\?xml/.test(xml)) return { ...files, xmlError: 'raspuns fara XML: ' + JSON.stringify(d).slice(0, 400) };
    files.xml = path.join(dir, `efactura-${id}.xml`); wf(files.xml, xml);
    return files;
  } finally { if (guard) guard.xmlDownload = false; }
}

async function finalizeFromLedger(profile, orderNo, opts = {}) {
  const log = opts.log || console.log;
  const ledgerFile = path.join(profile.dirs.out, 'issued.json');
  const L = JSON.parse(fs.readFileSync(ledgerFile, 'utf8')); const rec = L[orderNo];
  if (!rec || !rec.invoiceId) throw new Error(`Nicio ciorna in jurnal pentru ${orderNo}`);
  if (rec.status === 'issued' && rec.number && !opts.downloadOnly) throw new Error(`Comanda ${orderNo} e deja emisa: nr ${rec.number} (pentru PDF/XML: download ${orderNo})`);
  const out = path.join(profile.dirs.out, 'fill', `${orderNo}-finalize-${Date.now()}`); fs.mkdirSync(out, { recursive: true });
  const s = await openSession({ profile, log }); const page = s.page; page.__guard = s.guard; const shot = async n => { const f = path.join(out, `${n}.png`); await page.screenshot({ path: f, fullPage: true }); return f; };
  try {
    if (opts.downloadOnly) { rec.files = await downloadDocs(page, rec.invoiceId, out, log); L[orderNo] = rec; wf(ledgerFile, JSON.stringify(L, null, 2)); return rec; }
    const r = await finalizeDraft(page, s, rec.invoiceId, shot, log);
    Object.assign(rec, r, { finalizedAt: new Date().toISOString() });
    if (rec.status === 'issued') rec.files = await downloadDocs(page, rec.invoiceId, out, log);
    L[orderNo] = rec; wf(ledgerFile, JSON.stringify(L, null, 2));
    wf(path.join(out, 'guard-blocked.json'), JSON.stringify(s.guard.blocked, null, 2));
    return rec;
  } finally { await s.browser.close(); }
}

module.exports = { _deps: D, _alreadyIssued: (...a) => alreadyIssued(...a), issueNow, checkDraftXml, roRe, readInvoiceReport, classify, run, addDays, todayIso, finalizeFromLedger, downloadDocs, dismissNotices, pickExistingProduct, typeAndPickProduct, resolveVatOption, pickSearchAttempts, isSgrDepositLine, sameCarrefourUnit, forceSelectKnownProduct, applyNomenclatorSafetyGate, ensureLineGestiune, verifyPickedProduct, vatTextsMatch };
