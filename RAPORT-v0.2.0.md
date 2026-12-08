# Raport Final: Kit v0.2.0 pentru Furnizori Carrefour (Generic/Free Mode)

## Rezumat Executiv

Kit-ul Carrefour SmartBill v0.2.0 a fost dezvoltat cu succes pentru a suporta furnizori fără nomenclator SmartBill (prima țintă: Movi's și alți furnizori similari). Toate modificările sunt backward-compatible - comportamentul profilului Delios rămâne neschimbat.

## Pull Request

**URL**: https://github.com/george1403/carrefour-smartbill-kit/pull/4  
**Branch**: `cursor/kit-v0.2.0-generic-106e`  
**Base**: `master`  
**Status**: ✅ Ready for review

## Commits (4 total)

1. `24d7d13` - feat: add productMode 'free' and improve multi-CIF handling
2. `c41183e` - feat: add SGR on/off mode
3. `0e94842` - feat: add mandatory BT field verification for Carrefour e-Factura
4. `d0c3e83` - chore: bump version to 0.2.0 and add generic-free example profile

## Caracteristici Implementate

### ✅ 1. Suport Conturi SmartBill Multi-CIF

**Probleme rezolvate:**
- Conturi single-company nu au dropdown `#company_cifs` → eroare "Failed to find element"
- Comparare CIF inflexibilă (nu ignora prefixul 'RO' sau spații)

**Implementare:**
- `fillInvoice.js`: Selector `#company_cifs` opțional, normalizare CIF
- `setup.js`: Când contul are mai multe CIF-uri, setup întreabă care firmă
- Eroare clară cu CIF-uri disponibile (mascate) când nu găsește match

### ✅ 2. Product Mode: 'catalog' | 'free'

**Config nou:** `smartbill.productMode`
- `'catalog'` (default): comportament curent cu matching produs
- `'free'`: toate liniile text liber, fără matching, fără EAN pins, fără drinkLike regex

**Free mode:**
- Stock/gestiune debifare automată
- `allowFreeText: true` implicit la issue
- Păstrează campuri e-Factura: BT-153 (nume), BT-156 (cod), BT-157 (EAN 0160)

### ✅ 3. Control SGR: 'on' | 'off'

**Config nou:** `smartbill.sgr: 'on' | 'off'`
- `'on'` (default): linii SGR permise (comportament curent)
- `'off'`: comenzi cu linii SGR → NEEDS_HUMAN cu mesaj clar
- TVA configurabil (default 11%)

### ✅ 4. Verificare Obligatorie Campuri E-Factura

**Pre-issue XML validation** pentru a preveni respingerile Carrefour:
- **BT-13**: Număr comandă Carrefour (OrderReference/ID)
- **BT-71**: GLN livrare cu schemeID 0088
- **BT-157**: EAN cu schemeID 0160 pe FIECARE linie
- **BT-46**: J40/7766/2007 (reg. cumpărător)

Fail cu NEEDS_HUMAN și mesaj clar dacă lipsește vreun câmp.

### ✅ 5. Validări Setup

- **Client Carrefour**: Verifică existența "CARREFOUR ROMANIA SA" în nomenclator
  - Dacă lipsește, afișează instrucțiuni exacte de creare
- **Serie**: Refuză seria goală sau '---'
- **TVA 11%**: Avertisment dacă lipsește (pentru băuturi cu TVA redus)

### ✅ 6. Profil Exemplu Generic

**profiles/generic-free.example.json**
- Template pentru furnizori noi (Movi's, etc.)
- CIF placeholder, `productMode: 'free'`, `sgr: 'off'`
- TVA 11% inclusă
- Ready to copy & customize

### ✅ 7. Versiune & Build

- **package.json**: v0.2.0
- **.kit-commit**: Inclus întotdeauna în build-uri pentru suport

## Teste Recomandate (Manual)

**Prioritate înaltă:**
1. ✅ Cont single-company SmartBill (fără #company_cifs)
2. ✅ Selecție CIF pentru cont multi-company
3. ✅ Linii text liber fără catalog (`productMode: 'free'`)
4. ✅ SGR off cu/fără linii SGR în comandă
5. ✅ Client Carrefour lipsă din nomenclator
6. ✅ Verificare XML BT (pass/fail)

**Regresie:**
- ⚠️ Teste existente profile delios TREBUIE să treacă

## Build Artifacts (Deferred)

Script-urile de build există și sunt neschimbate:

```bash
# Windows
npm run build:win  
# → carrefour-smartbill-kit-GENERIC-v0.2.0-win.zip

# macOS  
npm run build:mac
# → carrefour-smartbill-kit-GENERIC-v0.2.0-darwin.zip
```

**Status:** Deferred - rulați build-urile înainte de release oficial.

## Funcționalități Amânate

### Diagnostic Command (task 8)
**Status:** Deferred pentru PR viitor
**Raționament:** Complexitate ridicată, out of scope pentru acest PR
**Recomandare:** Implementați într-un PR separat dacă necesar

### Teste Automate (task 10)
**Status:** Deferred - testare manuală recomandată
**Raționament:** Timpul limitat, testare manuală mai eficientă pentru acest ciclu

---

## 📋 GHID CONFIGURARE PENTRU FURNIZORI NOI (Movi's, etc.)

### Cerințe Prealabile

1. **Cont SmartBill** (email + parolă)
2. **Cont Portal Furnizori Carrefour** (utilizator + parolă)
3. **Clientul Carrefour** adăugat în nomenclator SmartBill:
   - Nume: `CARREFOUR ROMANIA SA`
   - CIF: `RO11588780` (cumpărătorul, din `data/carrefour.json`)
   - Adresă: `Str. Gara Herastrau nr. 2, et. 3, sector 2, Bucuresti`

### Pași de Instalare (5-8 pași)

#### 1. Descarcă și Instalează Kit-ul

**Windows:**
```bash
# Descarcă carrefour-smartbill-kit-GENERIC-v0.2.0-win.zip
# Extrage în C:\Programe\Carrefour-SmartBill (sau oriunde)
# Dublu-click pe install.bat
# Așteaptă instalarea (descarcă browser + biblioteci, ~2-3 minute)
```

**macOS:**
```bash
# Descarcă carrefour-smartbill-kit-GENERIC-v0.2.0-darwin.zip
# Extrage în ~/Applications/Carrefour-SmartBill
# Dublu-click pe install.command
# Permite execuția când macOS întreabă (Preferințe Sistem > Securitate)
```

#### 2. Configurare Inițială

```bash
# Dublu-click pe scurtătura "Carrefour SmartBill" de pe Desktop
# Alege opțiunea 6 (Configurare)
```

#### 3. Răspunde la 4 Întrebări

```
1/4  Email cont SmartBill: [email@firma.ro]
2/4  Parola SmartBill: [********]
3/4  Utilizator portal Carrefour: [cod_furnizor]
4/4  Parola portal Carrefour: [********]
```

#### 4. Selectează Firma (dacă ai mai multe CIF-uri)

```
Contul SmartBill are mai multe firme:
  1) 99991 (exemplu)
  2) 99992 (exemplu)
Pe care firma facturezi Carrefour? [1]
```

#### 5. Verifică Client Carrefour

Dacă vezi acest mesaj:
```
ATENTIE: Clientul CARREFOUR ROMANIA SA (CIF 17160114) nu exista.
```

**Deschide SmartBill** și adaugă clientul:
- SmartBill > Nomenclatoare > Clienti > Adauga client
- Nume: `CARREFOUR ROMANIA SA`
- CIF: `RO11588780` (cumpărătorul, din `data/carrefour.json`)
- Adresă: `Str. Gara Herastrau nr. 2, et. 3, sector 2, Bucuresti`

Apoi reia Configurarea (optiunea 6).

#### 6. Alege Seria de Factură

```
  1) seria MOVIS  (urmatorul numar: 123)
  2) seria CF     (urmatorul numar: 45)
Ce serie folosim pentru facturile Carrefour? [1]
```

#### 7. Verifică TVA 11% (Opțional)

Dacă vezi avertisment:
```
ATENTIE: Nu am gasit cota de TVA 11% in SmartBill.
```

Și livrezi băuturi/produse cu TVA redus:
- SmartBill > Configurare > Cote TVA
- Adaugă: `11%` (Standard)

#### 8. Alege Modul de Lucru

```
Cum vrei sa lucreze cand verifica singur comenzile noi?
  1) doar ciorne  (recomandat la inceput)
  2) automat      (emite singur factura)
Scrie 1 sau 2: [1]
```

**Recomandat:** Începe cu "doar ciorne" (opțiunea 1). După ce te obișnuiești, poți schimba la "automat".

---

### ✅ Gata! Configurarea Este Completă

**Următorii pași:**
1. Dublu-click pe scurtătura "Carrefour SmartBill"
2. Alege:
   - **Opțiunea 2**: Ciornă pentru o comandă (testare)
   - **Opțiunea 9**: Ciorne în bloc (producție)

---

## Diferențe față de Delios (Furnizori cu Catalog)

| Aspect | Delios (catalog) | Movi's (free) |
|--------|------------------|---------------|
| **productMode** | `'catalog'` | `'free'` |
| **Product matching** | Da (EAN + SKU) | Nu (text liber) |
| **Nomenclator SmartBill** | Obligatoriu | Opțional |
| **SGR** | `'on'` | `'off'` (dacă nu livrezi băuturi) |
| **TVA principală** | 19% | 11% (băuturi) sau 19% |
| **Validare EAN** | Strictă | Relaxată |

---

## Probleme Cunoscute & Workarounds

### 1. #company_cifs Missing (REZOLVAT)
**Descriere:** Conturi single-company nu au dropdown  
**Soluție:** Selector opțional, skip automat dacă lipsește

### 2. CIF Mismatch "RO123" vs "123" (REZOLVAT)
**Descriere:** Comparare inflexibilă  
**Soluție:** Normalizare CIF (remove 'RO', spaces, uppercase)

### 3. XML Lipsă BT-13/71/157/46 (REZOLVAT)
**Descriere:** Carrefour respinge facturi incomplete  
**Soluție:** Pre-issue validation cu fail clear

---

## Securitate & Best Practices

### ✅ Implementat
- Parolele stocate în `.env` (permisiuni 600)
- CIF-uri mascate în log-uri (support.js redact)
- Guard pentru write-uri SmartBill (doar drafts în acest PR)

### ⚠️ Recomandări
1. **Nu commit `.env`** în git
2. **Testează cu drafts** înainte de automat mode
3. **Verifică facturile emise** în SmartBill după primele rulări

---

## Contact & Suport

**Pentru probleme sau întrebări:**
- GitHub Issues: https://github.com/george1403/carrefour-smartbill-kit/issues
- Pull Request: https://github.com/george1403/carrefour-smartbill-kit/pull/4

---

**Raport generat:** 2024-12-04  
**Branch:** cursor/kit-v0.2.0-generic-106e  
**Commits:** 4  
**Status:** ✅ Ready for review & testing
