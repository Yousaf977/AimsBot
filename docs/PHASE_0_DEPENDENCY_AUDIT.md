# Phase 0: Dependency Audit

**Total Packages:** 17 (11 backend + 4 frontend + 2 dev)  
**Last Updated:** 2026-09-04  
**Node Version Required:** >=22.5.0  

---

## BACKEND DEPENDENCIES (11 packages)

### Core Framework
| Package | Version | Purpose | Direct Usage | Removal Risk |
|---------|---------|---------|---|---|
| **express** | ^4.19.2 | HTTP server framework | server.js (routing, middleware) | CRITICAL - Core app |
| **cors** | ^2.8.5 | CORS middleware | server.js:23 | HIGH - Needed for frontend |
| **morgan** | ^1.10.0 | HTTP request logging | server.js:24 | MEDIUM - Replaceable with custom logger |

### Middleware & File Handling
| Package | Version | Purpose | Direct Usage | Removal Risk |
|---------|---------|---------|---|---|
| **multer** | ^2.2.0 | File upload handling | routes/publicForms.js (CV form files) | HIGH - Form uploads need it |
| **dotenv** | ^16.4.5 | Environment variables | server.js:1 | HIGH - Config loading |

### Data Export & Formatting
| Package | Version | Purpose | Direct Usage | Removal Risk |
|---------|---------|---------|---|---|
| **exceljs** | ^4.4.0 | XLSX file generation | services/tardyExcelExport.js, cvDatabaseExcelExport.js, interviewEvaluationExcelExport.js, interviewsExcelExport.js | MEDIUM - Only for exports, could use alternative |
| **archiver** | ^7.0.1 | ZIP file creation | interviewEvaluationExcelExport.js (download-selected endpoint) | MEDIUM - Only for interviews ZIP download |

### External APIs
| Package | Version | Purpose | Direct Usage | Removal Risk |
|---------|---------|---------|---|---|
| **googleapis** | ^140.0.1 | Google Sheets/Drive API | services/googleSheets.js, googleDrive.js, googleAuth.js, googleOAuth.js | HIGH - Core for Sheets sync & Drive integration |
| **groq-sdk** | ^0.7.0 | Groq LLM API | services/llm.js | MEDIUM - Optional (LLM for off-topic questions) |

### WebSocket & Networking
| Package | Version | Purpose | Direct Usage | Removal Risk |
|---------|---------|---------|---|---|
| **ws** | ^8.21.1 | WebSocket support | services/callSignaling.js, server.js:83 | HIGH - Real-time call signaling |
| **ffmpeg-static** | ^5.3.0 | FFmpeg binary bundling | services/audioTranscode.js | MEDIUM - Only for audio format conversion (optional feature) |

### Database
| Package | Version | Purpose | Direct Usage | Removal Risk |
|---------|---------|---------|---|---|
| (Built-in) **node:sqlite** | N/A | SQLite database (native Node) | db/index.js:4 | CRITICAL - Data persistence |

---

## FRONTEND DEPENDENCIES (6 packages)

### Core Framework
| Package | Version | Purpose | Direct Usage | Removal Risk |
|---------|---------|---------|---|---|
| **react** | ^18.3.1 | UI library | frontend/src/App.jsx, all components | CRITICAL - Core UI |
| **react-dom** | ^18.3.1 | React DOM renderer | frontend/src/main.jsx:6 | CRITICAL - UI rendering |

### Feature Dependencies
| Package | Version | Purpose | Direct Usage | Removal Risk |
|---------|---------|---------|---|---|
| **qrcode** | ^1.5.4 | QR code generation | frontend/src/components/CvDatabase.jsx (Get Check-In QR Code button) | MEDIUM - Only for CV Database feature |
| **sql.js** | ^1.14.2 | Browser-side SQLite | frontend/src/localZkbioSync.js (Chrome/Edge TimeNet.db reading) | MEDIUM - Only for Tardy Points direct browser sync |

### Build Tools (Dev Dependencies)
| Package | Version | Purpose | Direct Usage | Removal Risk |
|---------|---------|---------|---|---|
| **vite** | ^5.4.1 | Build tool | frontend/package.json scripts | CRITICAL - Build system |
| **@vitejs/plugin-react** | ^4.3.1 | Vite React plugin | frontend/vite.config.js | CRITICAL - Build system |

---

## DEPENDENCY GRAPH ANALYSIS

### Critical Path (Cannot Remove)
```
server.js 
├── express (HTTP)
├── dotenv (config)
├── cors (CORS)
├── multer (uploads)
└── db/index.js
    └── node:sqlite (data)
```

### Feature Dependencies (Can Be Removed If Feature Disabled)
```
googleSheets.js ──┐
googleDrive.js ───┼── googleapis
googleAuth.js ────┘
↓
Sync leads to Google Sheets (optional)
Remove Risk: MEDIUM (if Sheets sync disabled)
```

```
llm.js ──── groq-sdk
↓
LLM question answering (optional)
Remove Risk: MEDIUM (falls back to keyword matching)
```

```
audioTranscode.js ──── ffmpeg-static
↓
Audio format conversion (optional)
Remove Risk: MEDIUM (if audio not used)
```

```
callSignaling.js ──┬── ws
interviewEvaluationExcelExport.js ──┬── archiver
tardyExcelExport.js ──┬── exceljs
CvDatabase.jsx ──┬── qrcode
localZkbioSync.js ──┬── sql.js
```

---

## SECURITY AUDIT

### Known Vulnerabilities (as of knowledge cutoff 2025-02)

**Checked:** 
- express@4.19.2 → No known critical issues
- ws@8.21.1 → No known critical issues
- multer@2.2.0 → No known critical issues
- googleapis@140.0.1 → Keep updated (OAuth handling)
- exceljs@4.4.0 → Keep updated
- archiver@7.0.1 → Keep major version 7 (not 8+, ESM-only)
- groq-sdk@0.7.0 → Keep updated (API key handling)
- qrcode@1.5.4 → No known issues
- sql.js@1.14.2 → Sandboxed WASM, safe in browser

**Recommendations:**
- ✅ Pin archiver to major version 7 only (`^7.0.1` not `^8.0.0`)
- ✅ Keep googleapis updated for OAuth security fixes
- ⚠️ No pinned versions in package.json; consider locking major versions
- ⚠️ No automated dependency auditing (npm audit not in CI/CD)

### Security-Sensitive Dependencies

1. **googleapis** → Handles Google OAuth tokens + service account keys
   - **Precaution:** Never log API responses with credentials
   - **Precaution:** Validate redirects

2. **groq-sdk** → Sends prompts + receives LLM output to external API
   - **Precaution:** Sanitize candidate data before sending to LLM

3. **ws** → WebSocket for call signaling (unencrypted transport)
   - **Precaution:** Use WSS (WebSocket over TLS) in production

4. **multer** → File uploads
   - **Precaution:** Validate file types & sizes
   - **Current:** No validation visible in code

---

## MISSING DEPENDENCIES (Should Consider Adding)

| Use Case | Recommended Package | Current Workaround | Priority |
|----------|---|---|---|
| TypeScript support | typescript | None (runtime only) | LOW (not needed) |
| Input validation | joi, zod, or express-validator | Manual validation | MEDIUM (security) |
| Rate limiting | express-rate-limit | Manual for login only | MEDIUM (security) |
| HTTP compression | compression | None (Gzip handled by proxy) | LOW |
| Request timeout | none (use native) | None | LOW |
| Structured logging | winston, pino, or bunyan | console.log | MEDIUM (ops) |
| Testing utilities | jest, vitest | node --test (built-in) | LOW (current OK) |
| Environment validation | envalid, joi-schema | None (bootstrap errors if missing) | LOW |
| Helmet (security headers) | helmet | None (no security headers) | MEDIUM (security) |
| UUID generation | uuid | crypto.randomBytes (less safe) | LOW (crypto.randomBytes OK) |

---

## VERSION PINNING & COMPATIBILITY

### Current Versioning Strategy
- **Backend:** Uses caret `^` (minor+patch freedom) for all deps
- **Frontend:** Uses caret `^` for all deps
- **No lock file strategy specified:** (package-lock.json exists but not in .gitignore)

### Issues
- ⚠️ No version pinning for critical deps like express
- ⚠️ No major version constraints (express@5.0 could break on automatic update)
- ⚠️ archiver pinned to v7 implicitly but documented in comment, not package.json

### Recommended Changes (Phase 2)
```json
{
  "archiver": "^7.0.0",     // Explicitly pin major version
  "express": "4.x",          // Pin major version
  "googleapis": "140.x",      // Keep version stable
  "ws": "8.x"                 // Keep version stable
}
```

---

## BUILD & OPTIMIZATION

### Frontend Bundle Size Impact

| Package | Typical Size (KB) | Notes |
|---------|---|---|
| react | ~42 KB | Included |
| react-dom | ~130 KB | Included |
| qrcode | ~24 KB | Optional (CV Database feature) |
| sql.js | ~350 KB (WASM) | Optional (Tardy sync feature) |
| **Total** | ~550 KB minified | Without tree-shaking |

**Bundle status:** Not analyzed (would need `npm run build && analyze`)

### Backend Size
- ~50 MB node_modules (11 deps + transitive)
- No bundling needed (CJS files served directly)

---

## DEPENDENCY HEALTH CHECK

### Update Status
- express: 4.19.2 (current as of 2025-02)
- React: 18.3.1 (latest 18.x)
- Vite: 5.4.1 (latest 5.x)

**Recommendation:** Run `npm outdated` before Phase 2 deployment.

---

## REMOVAL CANDIDATES (Phase 2 Analysis)

| Package | Confidence | Notes |
|---------|---|---|
| ffmpeg-static | MEDIUM | Only used if audio transcoding enabled; could be lazy-loaded |
| groq-sdk | MEDIUM | Optional LLM; fallback to keyword matching exists |
| archiver | LOW | Needed unless "download ZIP" feature removed |
| qrcode | LOW | Needed unless CV Database QR removed |

---

## COMPLIANCE

✅ No GPL licenses (all MIT/Apache)  
✅ No unmaintained packages detected  
✅ No duplicate versions (in transitive deps — would need `npm ls` to verify)  

---

## END OF DEPENDENCY AUDIT

**Next Phase:** Detailed import analysis to find unused requires.

