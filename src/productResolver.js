'use strict';
/**
 * Product resolver for v0.2.2: match Carrefour lines by EAN/code ONLY (no fuzzy names),
 * auto-create missing products, fix duplicates with tie-breakers.
 * 
 * Root cause fix for: "SARATELE CHIMEN 400G" matching "SARATELE FENICUL CARBUNE 400G"
 * due to fuzzy name scoring. Now: EAN/Carrefour code exact match only.
 */

const norm = s => String(s || '').toUpperCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^A-Z0-9]+/g, ' ').trim();

/**
 * GTIN normalization: strip non-digits, remove leading zeros, 8-14 digits.
 * Fixes: '0739113583031' != '739113583031' issue in v0.2.1 setup.
 */
function gtin(s) {
  const d = String(s ?? '').replace(/\D/g, '').replace(/^0+/, '');
  return (d.length >= 8 && d.length <= 14) ? d : null;
}

/**
 * Code normalization: any cell that looks like a code (digits>=6 or alnum SKU).
 */
function isCodeLike(val) {
  const s = String(val ?? '').trim();
  if (!s) return false;
  // Pure digits >= 6 characters (codes, EANs, Carrefour codes)
  if (/^\d{6,}$/.test(s)) return true;
  // Alphanumeric SKU patterns (e.g. "14534188", "F0123", "ABC-123")
  if (s.length >= 4 && /^[A-Za-z0-9]/.test(s) && /[0-9]/.test(s)) return true;
  return false;
}

/**
 * Unit vocabulary for detection (pieces vs weight/volume).
 */
const UNIT_VOCAB = {
  pieces: ['BUC', 'BUCATA', 'BUCATI', 'PCE', 'A', 'UNIT', 'UNITATE', 'PCS', 'PC', 'BK', 'XPP'],
  weight: ['KG', 'KILOGRAM', 'G', 'GRAM', 'GRAME', 'GRM'],
  volume: ['L', 'LITRU', 'LITRI', 'ML', 'MILILITRU'],
};

function normalizeUnit(val) {
  const s = norm(String(val ?? '').trim());
  if (!s) return null;
  for (const [cls, list] of Object.entries(UNIT_VOCAB)) {
    if (list.includes(s)) return cls;
  }
  return null;
}

/**
 * Detect column types by CONTENT, not header names.
 * SmartBill discovered-smartbill.json has shifted headers: Cod column missing, codes in Descriere.
 * 
 * Returns: { id, name, codes: [{col, raw, gtin}], unit, vat, price }
 */
function normalizeCatalog(rows, log = () => {}) {
  if (!rows || !rows.length) return [];
  
  const headers = Object.keys(rows[0]);
  const columnTypes = {}; // col -> type
  let loggedOnce = false;
  
  // Detect column types by sampling first 10 rows
  const sample = rows.slice(0, 10);
  for (const col of headers) {
    const values = sample.map(r => r[col]).filter(v => v != null && String(v).trim());
    if (!values.length) continue;
    
    // ID: numeric, usually "ID produs" or similar
    if (col.match(/id/i) && values.every(v => /^\d+$/.test(String(v)))) {
      if (!columnTypes.id) columnTypes.id = col;
    }
    
    // Name: "Denumire" or text column, often the longest text values
    if (col.match(/denumire|nume|name/i)) {
      if (!columnTypes.name) columnTypes.name = col;
    }
    
    // VAT: pattern like "11%" or "11 %"
    if (values.some(v => /^\d+\s*%/.test(String(v)))) {
      if (!columnTypes.vat) columnTypes.vat = col;
    }
    
    // Price: numeric, often in price/pret/valoare columns
    if (col.match(/pret|price|valoare|suma/i) && values.every(v => !isNaN(parseFloat(String(v).replace(',', '.'))))) {
      if (!columnTypes.price) columnTypes.price = col;
    }
    
    // Unit: matches unit vocabulary
    if (values.some(v => normalizeUnit(v))) {
      if (!columnTypes.unit) columnTypes.unit = col;
    }
  }
  
  // ID fallback: first numeric column
  if (!columnTypes.id) {
    for (const col of headers) {
      if (rows.slice(0, 5).every(r => r[col] != null && /^\d+$/.test(String(r[col])))) {
        columnTypes.id = col;
        break;
      }
    }
  }
  
  // Name fallback: Look for the column with longest average text length (likely product names)
  if (!columnTypes.name && headers.length > 1) {
    const avgLengths = headers.map(col => {
      const lens = sample.map(r => String(r[col] || '').length);
      const avg = lens.reduce((a, b) => a + b, 0) / lens.length;
      return { col, avg };
    }).filter(x => x.avg > 10); // Names are typically longer than 10 chars
    
    if (avgLengths.length > 0) {
      avgLengths.sort((a, b) => b.avg - a.avg);
      columnTypes.name = avgLengths[0].col;
    } else {
      // Last resort: second column
      columnTypes.name = headers[1];
    }
  }
  
  if (!loggedOnce) {
    log(`[productResolver] Detected columns: ${JSON.stringify(columnTypes)}`);
    loggedOnce = true;
  }
  
  return rows.map((row, idx) => {
    const id = row[columnTypes.id] ? String(row[columnTypes.id]) : null;
    const name = row[columnTypes.name] ? String(row[columnTypes.name]).trim() : null;
    
    // Extract codes from ALL columns that look like codes
    const codes = [];
    for (const [col, val] of Object.entries(row)) {
      if (!val) continue;
      const raw = String(val).trim();
      if (isCodeLike(raw)) {
        const g = gtin(raw);
        codes.push({ col, raw, gtin: g });
      }
    }
    
    const unit = columnTypes.unit ? normalizeUnit(row[columnTypes.unit]) : null;
    const vatRaw = columnTypes.vat ? String(row[columnTypes.vat] ?? '') : '';
    const vat = parseFloat(vatRaw.replace(/[^\d.,]/g, '').replace(',', '.'));
    const price = columnTypes.price ? parseFloat(String(row[columnTypes.price] ?? '').replace(',', '.')) : null;
    
    return {
      id: id || `row${idx}`,
      name,
      codes,
      unit,
      vat: Number.isFinite(vat) ? vat : null,
      price: Number.isFinite(price) ? price : null,
      _raw: row, // Keep for debugging
    };
  }).filter(p => p.name); // Skip rows without name
}

/**
 * Match a Carrefour order line to catalog products.
 * 
 * Matching order (stop at first step with candidates):
 * 0) Explicit pin smartbillId (only if codes don't contradict)
 * 1) EAN GTIN-normalized vs every code cell
 * 2) Carrefour code exact (trim, case-insens) vs every code cell
 * 3) NOTHING else - no fuzzy names
 * 
 * Returns: { match: 'pin'|'ean'|'carrefourCode'|'duplicate'|'missing', candidates: [...], chosen: {...} }
 *          or { match: 'conflict', candidates: [...], reason: '...' }
 */
function matchProduct(line, catalog, pins = {}, log = () => {}) {
  const { name, ean, carrefourCode, qty, price, vat, unitCode } = line;
  
  // Step 0: Explicit pin
  if (pins[ean]) {
    const pinId = String(pins[ean]);
    const pinned = catalog.find(p => String(p.id) === pinId);
    if (pinned) {
      // Check if pin contradicts line's EAN/code
      const lineGtin = gtin(ean);
      const pinHasLineEan = lineGtin && pinned.codes.some(c => c.gtin === lineGtin);
      const lineCode = carrefourCode ? String(carrefourCode).trim().toUpperCase() : null;
      const pinHasLineCode = lineCode && pinned.codes.some(c => c.raw.trim().toUpperCase() === lineCode);
      
      // If pin has codes but none match line, reject pin
      if (pinned.codes.length > 0 && lineGtin && !pinHasLineEan) {
        log(`[matchProduct] Pin ${pinId} rejected: EAN mismatch (line ${ean}, pin has ${pinned.codes.map(c => c.raw).join(', ')})`);
      } else if (pinned.codes.length > 0 && lineCode && !pinHasLineCode) {
        log(`[matchProduct] Pin ${pinId} rejected: code mismatch (line ${carrefourCode}, pin has ${pinned.codes.map(c => c.raw).join(', ')})`);
      } else {
        return { match: 'pin', candidates: [pinned], chosen: pinned };
      }
    }
  }
  
  let candidates = [];
  let matchType = null;
  
  // Step 1: EAN match
  const lineGtin = gtin(ean);
  if (lineGtin) {
    candidates = catalog.filter(p => p.codes.some(c => c.gtin === lineGtin));
    if (candidates.length > 0) {
      matchType = 'ean';
      log(`[matchProduct] EAN match: ${lineGtin} -> ${candidates.length} products`);
    }
  }
  
  // Step 2: Carrefour code match
  if (candidates.length === 0 && carrefourCode) {
    const lineCode = String(carrefourCode).trim().toUpperCase();
    candidates = catalog.filter(p => p.codes.some(c => c.raw.trim().toUpperCase() === lineCode));
    if (candidates.length > 0) {
      matchType = 'carrefourCode';
      log(`[matchProduct] Carrefour code match: ${carrefourCode} -> ${candidates.length} products`);
    }
  }
  
  // Step 3: No fuzzy matching - stop here
  if (candidates.length === 0) {
    return { match: 'missing', candidates: [], chosen: null, needsCreate: true };
  }
  
  // Single match - done
  if (candidates.length === 1) {
    return { match: matchType, candidates, chosen: candidates[0] };
  }
  
  // Duplicates - apply tie-breakers
  return resolveDuplicates(line, candidates, matchType, log);
}

/**
 * Resolve duplicate matches with tie-breakers (in order):
 * 1. Unit class (pieces vs weight/volume) - prefer line's unit
 * 2. VAT match
 * 3. Price match (±0.005)
 * 4. Exact normalized name match
 * 5. If all identical on name+unit+VAT+price -> lowest ID
 * 6. Otherwise -> conflict
 */
function resolveDuplicates(line, candidates, matchType, log = () => {}) {
  let remaining = [...candidates];
  const steps = [];
  
  // Tie-break 1: Unit class
  if (line.unitCode) {
    const lineUnitClass = normalizeUnit(line.unitCode);
    if (lineUnitClass) {
      const matchingUnit = remaining.filter(p => p.unit === lineUnitClass);
      if (matchingUnit.length > 0 && matchingUnit.length < remaining.length) {
        steps.push(`unit=${lineUnitClass}`);
        remaining = matchingUnit;
      }
    }
  }
  
  // Tie-break 2: VAT
  if (remaining.length > 1 && line.vat != null) {
    const matchingVat = remaining.filter(p => p.vat != null && Math.abs(p.vat - line.vat) < 0.01);
    if (matchingVat.length > 0 && matchingVat.length < remaining.length) {
      steps.push(`vat=${line.vat}%`);
      remaining = matchingVat;
    }
  }
  
  // Tie-break 3: Price
  if (remaining.length > 1 && line.price != null) {
    const matchingPrice = remaining.filter(p => p.price != null && Math.abs(p.price - line.price) < 0.005);
    if (matchingPrice.length > 0 && matchingPrice.length < remaining.length) {
      steps.push(`price=${line.price}`);
      remaining = matchingPrice;
    }
  }
  
  // Tie-break 4: Exact name
  if (remaining.length > 1 && line.name) {
    const lineName = norm(line.name);
    const matchingName = remaining.filter(p => norm(p.name) === lineName);
    if (matchingName.length > 0 && matchingName.length < remaining.length) {
      steps.push('exactName');
      remaining = matchingName;
    }
  }
  
  if (remaining.length === 1) {
    log(`[resolveDuplicates] Resolved to ${remaining[0].id} via ${steps.join(', ')}`);
    return { match: matchType + '+tieBreak', candidates, chosen: remaining[0], tieBreakSteps: steps };
  }
  
  // All identical on key attributes? Pick lowest ID
  if (remaining.length > 1) {
    const allSame = remaining.every(p => 
      norm(p.name || '') === norm(remaining[0].name || '') &&
      p.unit === remaining[0].unit &&
      (p.vat === remaining[0].vat || (p.vat == null && remaining[0].vat == null)) &&
      (p.price === remaining[0].price || (p.price == null && remaining[0].price == null) || 
       (Number.isFinite(p.price) && Number.isFinite(remaining[0].price) && Math.abs(p.price - remaining[0].price) < 0.005))
    );
    
    if (allSame) {
      const chosen = remaining.sort((a, b) => Number(a.id) - Number(b.id))[0];
      log(`[resolveDuplicates] All ${remaining.length} identical, picked lowest ID ${chosen.id}`);
      return {
        match: matchType + '+lowestId',
        candidates,
        chosen,
        duplicatesIgnored: remaining.filter(p => p.id !== chosen.id).map(p => p.id),
      };
    }
  }
  
  // Still multiple? Conflict
  log(`[resolveDuplicates] Conflict: ${remaining.length} products after tie-breaks`);
  return {
    match: 'conflict',
    candidates: remaining,
    chosen: null,
    reason: `${remaining.length} products match but differ on key attributes`,
  };
}

/**
 * Propose fixes for chosen product: set Cod=EAN if empty, Descriere=CF code if empty.
 * Never overwrite existing non-empty values.
 */
function proposeFix(product, line, log = () => {}) {
  const fixes = [];
  
  // Check if Cod is empty or only has non-EAN codes
  const hasEanInCod = product.codes.some(c => c.col.match(/^Cod/i) && c.gtin);
  if (!hasEanInCod && line.ean) {
    fixes.push({ field: 'Cod', from: null, to: line.ean, reason: 'EAN missing in Cod' });
  }
  
  // Check if Descriere has Carrefour code
  const hasCarrefourCodeInDescriere = product.codes.some(c => 
    c.col.match(/descriere/i) && 
    line.carrefourCode && 
    c.raw.trim().toUpperCase() === String(line.carrefourCode).trim().toUpperCase()
  );
  if (!hasCarrefourCodeInDescriere && line.carrefourCode) {
    // Only propose if Descriere column exists and is empty
    const descriereEmpty = !product._raw?.Descriere || !String(product._raw.Descriere).trim();
    if (descriereEmpty) {
      fixes.push({ field: 'Descriere', from: null, to: line.carrefourCode, reason: 'Carrefour code missing' });
    }
  }
  
  if (fixes.length > 0) {
    log(`[proposeFix] Product ${product.id}: ${fixes.length} fixes proposed`);
  }
  
  return fixes.length > 0 ? { productId: product.id, fixes } : null;
}

/**
 * Plan for creating a missing product in SmartBill nomenclator.
 * Default: nomenclatorAutoCreate=true for generic profiles, false for delios/pure-therapy.
 */
function planAutoCreate(line, profile, log = () => {}) {
  const { name, ean, carrefourCode, vat, price, unitCode } = line;
  
  const plan = {
    Denumire: name,
    Cod: ean || carrefourCode || '', // EAN preferred, fallback to CF code
    Descriere: carrefourCode || '',
    'U.M.': 'PCE', // Default XPP
    'Tip produs': '', // Let SmartBill default
    'Cota TVA': vat != null ? `${vat}%` : '11%',
    Pret: price != null ? price : 0,
    Moneda: 'RON',
  };
  
  log(`[planAutoCreate] ${name}: Cod=${plan.Cod}, Descriere=${plan.Descriere}, VAT=${plan['Cota TVA']}, Price=${plan.Pret}`);
  
  return plan;
}

/**
 * Create a product in SmartBill nomenclator via web UI.
 * Navigates to Nomenclatoare > Produse > Adauga, fills form, saves.
 * Returns { created: true, productId } or throws.
 */
async function createProduct(page, guard, plan, { log = () => {} } = {}) {
  const BASE = 'https://cloud.smartbill.ro';
  const dismissCookies = async () => {
    const b = await page.locator('#onetrust-accept-btn-handler').first();
    if (await b.isVisible().catch(() => false)) await b.click().catch(() => {});
  };
  
  log(`[createProduct] Creating: ${plan.Denumire}`);
  
  // Navigate to products page
  await page.goto(`${BASE}/nomenclator/produse/`, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForTimeout(3000);
  await dismissCookies();
  
  // Click "Adauga produs"
  const addBtn = page.locator('a.btn, button').filter({ hasText: /Adauga produs/i }).first();
  await addBtn.click({ timeout: 10000 });
  await page.waitForTimeout(2000);
  
  // Wait for form modal/page
  await page.waitForSelector('input[name="name"], #product_name, #name', { timeout: 10000 });
  
  // Fill form fields - try multiple possible selectors
  const fillField = async (selectors, value) => {
    for (const sel of selectors) {
      const el = page.locator(sel).first();
      if (await el.count() > 0 && await el.isVisible().catch(() => false)) {
        await el.fill(String(value || ''));
        return;
      }
    }
    log(`[createProduct] Warning: could not find field for ${selectors[0]}`);
  };
  
  await fillField(['input[name="name"]', '#product_name', '#name'], plan.Denumire);
  await fillField(['input[name="code"]', '#product_code', '#code'], plan.Cod);
  await fillField(['textarea[name="description"]', '#product_description', '#description'], plan.Descriere);
  
  // Unit: try to select from dropdown
  const unitSel = page.locator('select[name="measuring_unit"], #measuring_unit').first();
  if (await unitSel.count() > 0) {
    await unitSel.selectOption({ label: plan['U.M.'] }).catch(async () => {
      // Fallback: select by value
      await unitSel.selectOption({ value: plan['U.M.'] }).catch(() => {
        log(`[createProduct] Warning: could not select unit ${plan['U.M.']}`);
      });
    });
  }
  
  // VAT: fill or select
  await fillField(['input[name="vat"]', '#vat', 'select[name="vat"]'], String(plan['Cota TVA']).replace('%', ''));
  
  // Price
  await fillField(['input[name="price"]', '#price'], plan.Pret);
  
  // Currency: try to select RON
  const currencySel = page.locator('select[name="currency"], #currency').first();
  if (await currencySel.count() > 0) {
    await currencySel.selectOption({ label: 'RON' }).catch(() => {});
  }
  
  // Product type: usually defaults to "Produs"
  
  // Save - scope guard to product save endpoint
  guard.writeRe = /^\/nomenclator\/produse\/(add|save|create)\/?$/i;
  
  const saveBtn = page.locator('button, a.btn').filter({ hasText: /Salveaza|Save/i }).first();
  await saveBtn.click({ timeout: 10000 });
  await page.waitForTimeout(3000);
  
  guard.writeRe = null;
  
  log(`[createProduct] Save clicked for: ${plan.Denumire}`);
  
  return { created: true };
}

/**
 * Fix existing product: set Cod=EAN if Cod empty, Descriere=CF code if Descriere empty.
 * Never overwrites non-empty values.
 */
async function fixProduct(page, guard, productId, fixes, { log = () => {} } = {}) {
  const BASE = 'https://cloud.smartbill.ro';
  const dismissCookies = async () => {
    const b = await page.locator('#onetrust-accept-btn-handler').first();
    if (await b.isVisible().catch(() => false)) await b.click().catch(() => {});
  };
  
  log(`[fixProduct] Fixing product ${productId}: ${fixes.length} changes`);
  
  // Navigate to edit product page
  await page.goto(`${BASE}/nomenclator/produse/edit/${productId}/`, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForTimeout(3000);
  await dismissCookies();
  
  // Wait for form
  await page.waitForSelector('input[name="name"], #product_name, #name', { timeout: 10000 });
  
  // Apply fixes
  for (const fix of fixes) {
    if (fix.field === 'Cod') {
      const selectors = ['input[name="code"]', '#product_code', '#code'];
      for (const sel of selectors) {
        const el = page.locator(sel).first();
        if (await el.count() > 0 && await el.isVisible().catch(() => false)) {
          const current = await el.inputValue();
          if (!current || !current.trim()) {
            await el.fill(fix.to);
            log(`[fixProduct] Set Cod=${fix.to}`);
          } else {
            log(`[fixProduct] Cod already set to "${current}", not overwriting`);
          }
          break;
        }
      }
    } else if (fix.field === 'Descriere') {
      const selectors = ['textarea[name="description"]', '#product_description', '#description'];
      for (const sel of selectors) {
        const el = page.locator(sel).first();
        if (await el.count() > 0 && await el.isVisible().catch(() => false)) {
          const current = await el.inputValue();
          if (!current || !current.trim()) {
            await el.fill(fix.to);
            log(`[fixProduct] Set Descriere=${fix.to}`);
          } else {
            log(`[fixProduct] Descriere already set to "${current}", not overwriting`);
          }
          break;
        }
      }
    }
  }
  
  // Save - scope guard to product save endpoint
  guard.writeRe = /^\/nomenclator\/produse\/(edit|save|update)\/\d+\/?$/i;
  
  const saveBtn = page.locator('button, a.btn').filter({ hasText: /Salveaza|Save/i }).first();
  await saveBtn.click({ timeout: 10000 });
  await page.waitForTimeout(3000);
  
  guard.writeRe = null;
  
  log(`[fixProduct] Save clicked for product ${productId}`);
  
  return { fixed: true, productId, fixes };
}

/**
 * Re-read product list and verify exactly one match by EAN.
 * Returns the matched product or throws if 0 or >1 found.
 */
async function verifyProductCreated(page, line, { log = () => {} } = {}) {
  const BASE = 'https://cloud.smartbill.ro';
  
  log(`[verifyProductCreated] Re-reading products to verify: ${line.name}`);
  
  // Re-read the product list
  const { readList, rowsToObjects } = require('./discoverSmartbill');
  const prod = await readList(page, '/nomenclator/produse/', '/nomenclator/produse/ajax/', { length: 2000 });
  const products = rowsToObjects(prod);
  
  // Normalize and match by EAN
  const catalog = normalizeCatalog(products, log);
  const lineGtin = gtin(line.ean);
  
  if (!lineGtin) {
    throw new Error(`[verifyProductCreated] Cannot verify: line has no valid EAN (${line.ean})`);
  }
  
  const matches = catalog.filter(p => p.codes.some(c => c.gtin === lineGtin));
  
  if (matches.length === 0) {
    throw Object.assign(
      new Error(`[verifyProductCreated] STOP: Re-read found 0 products matching EAN ${line.ean} for "${line.name}". Create may have failed.`),
      { code: 'NEEDS_HUMAN' }
    );
  }
  
  if (matches.length > 1) {
    const ids = matches.map(p => `${p.id} ${p.name}`).join(', ');
    throw Object.assign(
      new Error(`[verifyProductCreated] STOP: Re-read found ${matches.length} products matching EAN ${line.ean}: ${ids}. Duplicates exist.`),
      { code: 'NEEDS_HUMAN' }
    );
  }
  
  log(`[verifyProductCreated] ✓ Verified: exactly 1 product found (ID ${matches[0].id})`);
  
  return matches[0];
}

module.exports = {
  gtin,
  normalizeCatalog,
  matchProduct,
  resolveDuplicates,
  proposeFix,
  planAutoCreate,
  createProduct,
  fixProduct,
  verifyProductCreated,
  normalizeUnit,
  isCodeLike,
};
