# Phase 0: Refactor Plan & Recommendations

**Status:** Ready for User Review & Approval  
**Audit Date:** 2026-09-04  
**Scope:** Production-readiness, optimization, code cleanup

---

## SUMMARY OF FINDINGS

### Codebase Health
- **Size:** 134 JS files, ~2,800 lines of routes + services
- **Tests:** 43 test files, 515 total tests (all passing)
- **Architecture:** Monolithic Node.js + React SPA
- **Database:** SQLite (synchronous, built-in, no native modules)
- **API:** 127 endpoints, mostly authenticated

### Key Observations
1. ✅ **Well-structured:** Clear separation (routes, services, utils)
2. ✅ **Heavily tested:** 515 passing tests across features
3. ✅ **Recent activity:** Multiple features added (CV Database, Tardy Points, Interview Eval, multi-channel)
4. ⚠️ **Synchronous bottleneck:** node:sqlite blocks entire process on every query
5. ⚠️ **Performance risk:** Polling every 1.5-3s on multiple endpoints without caching/pagination limits
6. ⚠️ **Code gaps:** 5 services untested (Google Sheets/Drive/OAuth, LLM, Company Info)
7. ⚠️ **Error handling:** Inconsistent, some unguarded async/await, no structured logging

---

## PHASE 1 REPORT BREAKDOWN

### SAFE TO REMOVE (Confidence: HIGH)

| Item | Location | Why | Removal Impact | Recommendation |
|------|----------|-----|---|---|
| `scratch-tardy-inspect/` | Root directory | Never imported; standalone inspection tool | None | **REMOVE** |
| `/api/conversations/:contactId/delete` (POST) | routes/admin.js | DELETE version exists; POST is deprecated | Backwards compat only | **DEPRECATE** (keep for 1 release) |
| `/api/webhook` (catch-all POST) | routes/webhook.js | `/api/webhook/whatsapp` is specific handler | None | **CHECK** (verify all Meta calls use specific routes) |

### NEEDS REVIEW (Confidence: MEDIUM)

| Item | Location | Risk Level | Notes |
|------|----------|---|---|
| Interview scheduling endpoints | routes/admin.js | MEDIUM | Not called from UI; verify no external services use them |
| Tardy flag/delete endpoints | routes/admin.js | MEDIUM | Backend ready but no UI buttons to trigger them |
| Social media chat delete | routes/admin.js | MEDIUM | No frontend call found |
| `services/companyInfo.js` | services/ | LOW | Untested but used (might have edge case bugs) |
| Unused `requireSection` arguments | routes/admin.js | LOW | Some permission checks may not match frontend permissions |

### UNSAFE TO REMOVE (Confidence: HIGH)

| Item | Location | Why | Recommendation |
|------|----------|-----|---|
| All 8 Meta API routes | routes/webhook.js | Critical for bot operation | KEEP |
| All Google Sheets/Drive routes | routes/admin.js | Sync to Sheets + Drive uploads | KEEP |
| All Tardy Points routes | routes/admin.js | Core business feature | KEEP |
| All Interview Evaluation routes | routes/admin.js | Recent feature, HR-facing | KEEP |
| All CV Database routes | routes/admin.js | Walk-in candidate management | KEEP |

---

## SECURITY & RELIABILITY ISSUES (Ordered by Severity)

### CRITICAL (Fix Before Deployment)

1. **No Helmet Security Headers**
   - **File:** server.js
   - **Issue:** Express app missing security headers (X-Frame-Options, CSP, X-Content-Type-Options, etc.)
   - **Risk:** Clickjacking, MIME sniffing, XSS
   - **Fix:** Add `npm install helmet` + `app.use(helmet())`
   - **Effort:** 5 minutes
   - **Test:** Check response headers

2. **No Request Input Validation on Protected Routes**
   - **Files:** routes/admin.js (all PATCH/POST), routes/publicForms.js
   - **Issue:** User input not validated/sanitized; relies on database UNIQUE constraints
   - **Risk:** Injection attacks, malformed data in DB
   - **Fix:** Add input validation middleware (joi, zod, or express-validator)
   - **Effort:** 4-8 hours (implement per endpoint category)
   - **Test:** Existing tests still pass + new validation tests

3. **Sensitive Data in Error Messages & Logs**
   - **Files:** routes/admin.js (error handlers), services/googleAuth.js
   - **Issue:** API responses may leak sensitive info (error details, stack traces, credentials)
   - **Risk:** Information disclosure
   - **Fix:** Sanitize error messages, use generic user-facing errors
   - **Effort:** 2-3 hours
   - **Test:** Check logs don't contain credentials/API keys

4. **No Rate Limiting (Except Login)**
   - **File:** routes/adminAuth.js
   - **Issue:** Only login attempts throttled; other endpoints open to abuse
   - **Risk:** Brute force on API endpoints, DoS via export/sync endpoints
   - **Fix:** Add express-rate-limit to high-risk endpoints (sync, export, login)
   - **Effort:** 2-3 hours
   - **Test:** Verify rate limits trigger correctly

### HIGH (Fix In Phase 2)

5. **Unguarded Async/Await in Some Routes**
   - **Files:** routes/admin.js (various endpoints)
   - **Issue:** Some `async` route handlers lack try/catch; unhandled promise rejection
   - **Risk:** Unhandled exceptions crash process
   - **Fix:** Add try/catch to all async handlers; return consistent error format
   - **Effort:** 3-4 hours
   - **Test:** Verify error 500 responses; check server doesn't crash

6. **No Transaction Boundaries on Multi-Step Operations**
   - **Example:** Interview scheduling (reserve slot + set date + sync to sheet)
   - **Issue:** If operation fails mid-way, partial state remains
   - **Risk:** Data inconsistency (candidate has date but no slot, etc.)
   - **Fix:** Wrap multi-step operations in DB transactions (node:sqlite supports BEGIN/COMMIT)
   - **Effort:** 4-6 hours
   - **Test:** Simulate failures mid-operation; verify rollback

7. **No Idempotency Guards on Mutations (Except Webhooks)**
   - **Issue:** Retry requests may double-apply (e.g., interview outcome set twice)
   - **Risk:** Duplicate records, incorrect state
   - **Fix:** Implement idempotency keys on POST/PATCH (check `idempotency-key` header)
   - **Effort:** 3-4 hours

### MEDIUM (Fix In Phase 2)

8. **No Pagination on List Endpoints**
   - **Issue:** `/api/admin/conversations`, `/api/admin/leads`, `/api/admin/call-log` fetch ALL rows
   - **Risk:** Memory explosion if database grows large; slow response times
   - **Fix:** Add `?limit=50&offset=0` query params; return total count
   - **Effort:** 4-5 hours
   - **Test:** Verify pagination works; test large datasets

9. **No Query Result Caching**
   - **Issue:** Same query polled every 1.5-3s without caching
   - **Risk:** Redundant DB queries block process unnecessarily
   - **Fix:** Add in-memory cache with TTL (30-60s) for read queries
   - **Effort:** 3-4 hours (or defer to Redis if multi-process)

10. **Untested Services (5 files, ~200 lines)**
    - **Files:** googleSheets.js, googleDrive.js, googleOAuth.js, llm.js, companyInfo.js
    - **Issue:** No automated tests; edge cases unknown
    - **Fix:** Add integration tests (mock Google APIs)
    - **Effort:** 6-8 hours

11. **No Structured Logging**
    - **Issue:** console.log/error used throughout; no log levels, timestamps, or context
    - **Risk:** Difficult to debug production issues; hard to parse logs
    - **Fix:** Replace with winston/pino; add context (user, operation, elapsed time)
    - **Effort:** 4-6 hours
    - **Test:** Verify logs are machine-readable

---

## DEAD CODE & CLEANUP (Ordered by Confidence)

### SAFE TO REMOVE

| Item | File | Type | Confidence | Action |
|------|------|------|---|---|
| `scratch-tardy-inspect/` | Root | Directory | 95% | DELETE entire directory |
| POST `/api/conversations/:contactId/delete` | routes/admin.js | Duplicate route | 95% | REMOVE (deprecate 1 version first) |
| `requireSection` on some endpoints | routes/admin.js | Unused check | 70% | VERIFY then remove |

### VERIFY BEFORE REMOVING

| Item | File | Type | Confidence | Action |
|------|------|------|---|---|
| `/api/admin/interviews/available-slots` | routes/admin.js | Endpoint | 70% | Check external API consumers |
| `/api/admin/leads/:id/schedule-interview` | routes/admin.js | Endpoint | 70% | Check if unused (conversationFlow used instead) |
| `PATCH /api/admin/tardy/flag` | routes/admin.js | Endpoint | 60% | UI might call this later; verify |
| `DELETE /api/admin/tardy/records*` | routes/admin.js | Endpoints (2) | 60% | UI might have hidden buttons |

### RISKY (Keep For Now)

| Item | File | Type | Confidence | Action |
|------|------|------|---|---|
| ffmpeg-static | package.json | Dependency | 60% | KEEP (might be used; lazy-load later) |
| sql.js | package.json | Dependency | 50% | KEEP (used for Tardy browser sync) |
| archiver | package.json | Dependency | 40% | KEEP (Interview ZIP download) |

---

## PERFORMANCE BOTTLENECKS

### Query Performance

| Query | Frequency | Index | Status | Fix |
|-------|-----------|---|---|---|
| `WHERE phone = ? ORDER BY id DESC LIMIT 300` | 1.5s per tab | idx_message_logs_phone_id_desc | ✅ Exists | None |
| `WHERE office = ? and unread AND channel = ?` | 3s per user | idx_conversations_unread_channel | ✅ Exists | None |
| `SELECT * FROM leads` (no filter, all offices) | Admin only | idx_leads_updated_at | ✅ Exists | None |
| Tardy monthly summary (complex agg) | On demand | None | ⚠️ Slow | Implement caching |

### Frontend Performance

| Issue | Location | Impact | Fix |
|-------|----------|--------|-----|
| Polling every 1.5s | App.jsx, ConversationsInbox.jsx | High CPU, network | Increase to 3-5s + WebSocket fallback |
| No React.memo() | Components | Re-renders on every parent update | Wrap expensive components in memo() |
| State in individual components | All components | No shared state optimization | Consider Context API or Zustand |
| No query deduplication | api.js | Duplicate requests if user clicks twice | Add request debouncing |

### Database Performance

| Risk | Cause | Impact | Fix |
|---|---|---|---|
| Synchronous queries block entire process | node:sqlite | Other users wait if one query slow | Acceptable for <50 concurrent users; monitor |
| No connection pooling | Built-in SQLite | Single DB connection shared | N/A (SQLite limitation) |
| Full table scans on unindexed queries | Missing indices | Slow "All offices" views | Add indices as needed |

---

## REFACTORING TASKS (Ordered by Priority)

### PHASE 2A: SECURITY (Weeks 1-2, 40 hours estimated)

| # | Task | Files | Effort | Impact |
|---|------|-------|--------|--------|
| 1 | Add Helmet security headers | server.js | 0.5h | CRITICAL |
| 2 | Add input validation to all routes | routes/admin.js, routes/publicForms.js | 6h | CRITICAL |
| 3 | Sanitize error messages (no leaks) | routes/*, services/* | 3h | CRITICAL |
| 4 | Add rate limiting to high-risk endpoints | routes/adminAuth.js, routes/admin.js | 2h | HIGH |
| 5 | Unguarded async/await → try/catch | routes/admin.js | 3h | HIGH |
| 6 | Implement idempotency keys | routes/admin.js | 3h | HIGH |
| 7 | Add transaction boundaries | services/leads.js, interviewEvaluations.js | 4h | HIGH |
| 8 | Add request logging middleware | server.js, routes/* | 2h | MEDIUM |

**Subtotal:** ~23h

### PHASE 2B: CODE QUALITY (Weeks 3-4, 30 hours estimated)

| # | Task | Files | Effort | Impact |
|---|------|-------|--------|--------|
| 9 | Add pagination to list endpoints | routes/admin.js (6 endpoints) | 4h | MEDIUM |
| 10 | Implement query caching (in-memory TTL) | services/conversationsAdmin.js, leads.js | 3h | MEDIUM |
| 11 | Extract magic strings to constants | All service files | 2h | MEDIUM |
| 12 | Remove duplicate endpoint (POST delete) | routes/admin.js | 1h | LOW |
| 13 | Verify & remove unused endpoints | routes/admin.js | 2h | LOW |
| 14 | Add structured logging | server.js, routes/*, services/* | 4h | MEDIUM |
| 15 | Add tests for untested services | tests/ (new files) | 8h | HIGH |

**Subtotal:** ~24h

### PHASE 2C: PERFORMANCE (Weeks 5-6, 20 hours estimated)

| # | Task | Files | Effort | Impact |
|---|------|-------|--------|--------|
| 16 | Frontend: Increase polling to 3-5s | App.jsx, components | 1h | LOW |
| 17 | Frontend: Add React.memo() to expensive components | components/* | 2h | MEDIUM |
| 18 | Frontend: Request deduplication | api.js | 2h | MEDIUM |
| 19 | Backend: Query result caching | services/* | 3h | MEDIUM |
| 20 | Load testing & optimization | (new file) | 4h | MEDIUM |
| 21 | Remove unused dependencies (if any) | package.json | 1h | LOW |

**Subtotal:** ~13h

### PHASE 2D: CLEANUP (Week 7, 10 hours estimated)

| # | Task | Files | Effort | Impact |
|---|------|-------|--------|--------|
| 22 | Remove scratch-tardy-inspect/ | (delete) | 0.5h | LOW |
| 23 | Update documentation & migration guide | docs/ | 3h | MEDIUM |
| 24 | Full regression test suite | tests/ | 4h | HIGH |
| 25 | Deploy to staging, verify | (ops) | 2h | CRITICAL |

**Subtotal:** ~9.5h

### TOTAL ESTIMATED EFFORT: ~70 hours (2 developers, 2-3 weeks)

---

## APPROVAL CHECKLIST (User Decision Points)

**Before proceeding to Phase 2, user must approve:**

1. ☐ **Removal of `scratch-tardy-inspect/`** (Safe)
2. ☐ **Deprecation of POST `/api/conversations/:contactId/delete`** (Safe)
3. ☐ **Adding Helmet security headers** (Critical, safe)
4. ☐ **Adding input validation** (Critical, safe)
5. ☐ **Sanitizing error messages** (Critical, safe)
6. ☐ **Adding rate limiting** (High, safe)
7. ☐ **Adding 5 untested service tests** (High, safe)
8. ☐ **Priority order: Security first, then reliability, then performance**
9. ☐ **Proceed with Phase 2A (Security) immediately** (Yes/No)

---

## KNOWN RISKS & MITIGATION

### Risk: Removing Interview Scheduling Endpoints
- **If removed, breaks:** External service calling those routes
- **Mitigation:** Check all external integrations first; deprecate 1 version before removal

### Risk: Modifying DB Schema
- **If changed, breaks:** Old app versions
- **Mitigation:** Use additive migrations only; test migration on staging DB backup first

### Risk: Changing API Response Format
- **If changed, breaks:** Frontend code expecting old format
- **Mitigation:** Maintain backwards compatibility; version API if needed

### Risk: Adding Security Validations
- **If too strict, breaks:** Legitimate users
- **Mitigation:** Test with real data first; add warnings to logs

---

## NEXT STEPS

### Immediate (User Decision)
1. Review this Phase 0 report
2. Approve removals/changes in "Approval Checklist" above
3. Prioritize tasks (security first recommended)

### Phase 2 (Implementation)
1. Create feature branch
2. Apply security fixes (critical)
3. Add tests
4. Run full test suite
5. Performance testing
6. Stage deployment
7. Merge to main

### Post-Phase 2
1. Monitor production metrics
2. Track performance improvements
3. Plan Phase 3 (scalability: caching layer, read replicas, etc.)

---

## END OF PHASE 0 REFACTOR PLAN

**Status:** AWAITING USER APPROVAL TO PROCEED TO PHASE 2

