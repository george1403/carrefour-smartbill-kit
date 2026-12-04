'use strict';
// Diagnostic report v0.2.0: version, OS, masked CIF, SmartBill state, Carrefour login, errors, BT status
// Output < 4 KB, no passwords/tokens/full CIFs, clipboard-ready .txt
const fs = require('fs');
const path = require('path');
const os = require('os');
const { redact, secretValues } = require('./support');

function maskCif(cif) {
  const c = String(cif || '').replace(/^RO/i, '').replace(/\D/g, '');
  if (c.length <= 4) return '****';
  return '*'.repeat(c.length - 4) + c.slice(-4);
}

async function generateDiagnostic(profile, { log = () => {} } = {}) {
  const lines = [];
  const add = (...args) => lines.push(args.join(' '));
  
  // Version & system
  let version = '?'; try { version = require(path.join(profile.root, 'package.json')).version; } catch {}
  let commit = 'necunoscut'; try { commit = fs.readFileSync(path.join(profile.root, '.kit-commit'), 'utf8').trim(); } catch {}
  add('=== Diagnostic Carrefour SmartBill Kit v0.2.0 ===');
  add(`Versiune: ${version}`);
  add(`Commit: ${commit}`);
  add(`Data: ${new Date().toISOString()}`);
  add(`OS: ${process.platform} ${os.release()} ${process.arch}`);
  add(`Node.js: ${process.versions.node}`);
  add('');
  
  // Profile & CIF
  add(`Profil: ${profile.name}`);
  const cif = profile.cfg.company?.cif || '?';
  add(`CIF: ${maskCif(cif)}`);
  add('');
  
  // SmartBill state from discovered-smartbill.json
  const discFile = path.join(profile.dirs.out, 'discovered-smartbill.json');
  let sbState = { found: false };
  if (fs.existsSync(discFile)) {
    try {
      const disc = JSON.parse(fs.readFileSync(discFile, 'utf8'));
      sbState = {
        found: true,
        cifs: (disc.cifs || []).map(c => maskCif(c)),
        hasCifSelector: disc.cifs && disc.cifs.length > 1,
        series: disc.series?.map(s => s.name).join(', ') || '?',
        vat: (disc.vat || []).join(', ') || '?',
        productCount: disc.products?.length || 0,
        carrefourClientExists: (disc.carrefourClients || []).length > 0,
      };
    } catch (e) {
      sbState.error = e.message.split('\n')[0];
    }
  }
  
  add('=== SmartBill ===');
  if (sbState.found) {
    add(`CIF-uri disponibile: ${sbState.cifs.length ? sbState.cifs.join(', ') : 'N/A'}`);
    add(`Selector #company_cifs: ${sbState.hasCifSelector ? 'DA (multi-CIF)' : 'NU (single-company)'}`);
    add(`Serie: ${profile.cfg.smartbill?.series || sbState.series}`);
    add(`Cote TVA: ${sbState.vat}`);
    add(`Produse in nomenclator: ${sbState.productCount}`);
    add(`Client Carrefour exista: ${sbState.carrefourClientExists ? 'DA' : 'NU'}`);
    add(`productMode: ${profile.cfg.smartbill?.productMode || 'catalog'}`);
    add(`sgr: ${profile.cfg.smartbill?.sgr || 'on'}`);
  } else {
    add('Status: necitit (ruleaza "node bin/kit.js discover")');
    if (sbState.error) add(`Eroare: ${sbState.error}`);
  }
  add('');
  
  // Carrefour portal login
  add('=== Carrefour Portal ===');
  const cfState = profile.cfg.carrefourPortal;
  if (cfState) {
    add(`Status: ${cfState.status || '?'}`);
    if (cfState.error) add(`Eroare: ${cfState.error.slice(0, 200)}`);
    if (cfState.orders != null) add(`Comenzi la ultima citire: ${cfState.orders}`);
  } else {
    add('Status: neconfigurat');
  }
  add('');
  
  // Last error
  add('=== Ultima Eroare ===');
  const errFile = path.join(profile.root, 'logs', 'ultima-eroare.txt');
  if (fs.existsSync(errFile)) {
    try {
      const err = fs.readFileSync(errFile, 'utf8');
      const lines = err.split('\n').filter(Boolean);
      // Extract step, line, and first error message
      const stepLine = lines.find(l => /Step|Linia/i.test(l));
      const errLine = lines.find(l => /Error|Eroare|ATENTIE/i.test(l));
      if (stepLine) add(`Pas: ${stepLine.slice(0, 150)}`);
      if (errLine) add(`Mesaj: ${errLine.slice(0, 200)}`);
      if (!stepLine && !errLine && lines.length) {
        add(lines.slice(0, 3).join(' / ').slice(0, 300));
      }
    } catch {}
  } else {
    add('Nicio eroare inregistrata');
  }
  add('');
  
  // BT field status (from recent drafts/issued)
  add('=== Campuri e-Factura (BT) ===');
  let btStatus = { checked: false };
  for (const ledger of ['issued.json', 'drafts.json']) {
    const lf = path.join(profile.dirs.out, ledger);
    if (!fs.existsSync(lf)) continue;
    try {
      const L = JSON.parse(fs.readFileSync(lf, 'utf8'));
      const recent = Object.values(L).filter(e => e.xmlCheck).slice(-5);
      if (recent.length) {
        btStatus.checked = true;
        btStatus.bt13 = recent.every(e => e.xmlCheck['BT-13 (order ref)']);
        btStatus.bt71 = recent.every(e => e.xmlCheck['BT-71 (delivery GLN 0088)']);
        btStatus.bt157 = recent.every(e => e.xmlCheck['BT-157 (EAN 0160 toate liniile)']);
        btStatus.bt46 = recent.every(e => e.xmlCheck['BT-46 (buyer J40)']);
        break;
      }
    } catch {}
  }
  
  if (btStatus.checked) {
    add(`BT-13 (order ref): ${btStatus.bt13 ? 'OK' : 'LIPSESTE'}`);
    add(`BT-71 (delivery GLN): ${btStatus.bt71 ? 'OK' : 'LIPSESTE'}`);
    add(`BT-157 (EAN pe linii): ${btStatus.bt157 ? 'OK' : 'LIPSESTE'}`);
    add(`BT-46 (buyer J40): ${btStatus.bt46 ? 'OK' : 'LIPSESTE'}`);
  } else {
    add('Status: nicio factura emisa/ciorna recent');
  }
  add('');
  
  add('=== Note ===');
  add('- CIF mascat: numai ultimele 4 cifre vizibile');
  add('- Nicio parola, token sau sesiune in acest raport');
  add('- Pentru suport complet: optiunea 13 (Trimite raport la suport)');
  
  const text = lines.join('\n');
  
  // Redact any leaked secrets
  const vals = secretValues(profile.root);
  const redacted = redact(text, vals);
  
  // Ensure under 4 KB
  const final = redacted.slice(0, 4000);
  if (redacted.length > 4000) {
    return final + '\n... (trunghiat la 4 KB)';
  }
  
  return final;
}

async function run(profile, { output = null } = {}) {
  const diagnostic = await generateDiagnostic(profile);
  
  if (output) {
    fs.writeFileSync(output, diagnostic, 'utf8');
    return { file: output, text: diagnostic, size: diagnostic.length };
  }
  
  return { text: diagnostic, size: diagnostic.length };
}

module.exports = { run, generateDiagnostic };
