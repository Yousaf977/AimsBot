# Phase 2A: Input Validation Implementation Guide

**Status:** Foundation complete (middleware created), waiting for systematic application  
**Validation Middleware:** `/backend/src/middleware/validation.js`  
**Security Middleware:** `/backend/src/middleware/security.js`

---

## HOW TO ADD VALIDATION TO ANY ENDPOINT

### Step 1: Import validators at top of route file

```javascript
const { body, query, param, handleValidationErrors, validators } = require('../middleware/validation');
```

### Step 2: Add validation middleware before route handler

```javascript
// BEFORE (no validation):
router.post('/hr-users', requireHrManageAccess, (req, res) => {
  // ... handler code
});

// AFTER (with validation):
router.post('/hr-users', requireHrManageAccess, [
  validators.text('username', 3, 50),
  validators.text('password', 8, 100),
  validators.office('office'),
  handleValidationErrors,
], (req, res) => {
  // ... handler code - now req.body.username/password/office are sanitized
});
```

### Step 3: Always call `handleValidationErrors` middleware

This returns 400 with details if validation fails; otherwise calls `next()`.

---

## VALIDATION PATTERNS BY ENDPOINT TYPE

### Create/Update User Endpoints

```javascript
// POST /api/admin/hr-users (create new HR account)
router.post('/hr-users', requireHrManageAccess, [
  validators.text('username', 3, 50),
  validators.text('password', 8, 100),
  validators.office('office'),
  handleValidationErrors,
], async (req, res) => {
  // Body is now: { username, password, office }
});

// PUT /api/admin/hr-users/:id/password (change password)
router.put('/hr-users/:id/password', requireAdmin, [
  validators.id('id'),
  validators.text('newPassword', 8, 100),
  handleValidationErrors,
], (req, res) => {
  // Params and body are validated
});

// PUT /api/admin/hr-users/:id/permissions (update permissions)
router.put('/hr-users/:id/permissions', requireAdmin, [
  validators.id('id'),
  validators.jsonObject('permissions'),
  handleValidationErrors,
], (req, res) => {
  // Permissions must be a valid JSON object
});
```

### Lead/Candidate Endpoints

```javascript
// PATCH /api/admin/leads/:id/interview-outcome (set outcome)
router.patch('/leads/:id/interview-outcome', requireSection('interviews'), [
  validators.id('id'),
  validators.enum('outcome', [
    'called_1st', 'called_2nd', 'called_3rd', 'called_4th',
    'not_interested', 'located_afar', 'under_18', 'hang_up',
    'busy', 'not_responding', 'scheduled', 'rescheduled',
    'graduated', 'rejected', 'shortlist', 'further_interview'
  ]),
  handleValidationErrors,
], (req, res) => {
  // req.params.id and req.body.outcome are validated
});

// PATCH /api/admin/leads/:id/interview-done (toggle completion)
router.patch('/leads/:id/interview-done', requireSection('interviews'), [
  validators.id('id'),
  body('done').isBoolean().withMessage('done must be boolean'),
  handleValidationErrors,
], (req, res) => {
  // Prevents invalid done value
});
```

### List Endpoints (with Pagination)

```javascript
// GET /api/admin/conversations (list inbox with pagination)
router.get('/conversations', requireSection('conversations'), [
  validators.limit(),  // ?limit=50 (optional, defaults to all)
  validators.offset(), // ?offset=0 (optional)
  query('channel').optional().isIn(['whatsapp', 'messenger', 'instagram']),
  handleValidationErrors,
], (req, res) => {
  const limit = Math.min(parseInt(req.query.limit || '500'), 500);
  const offset = parseInt(req.query.offset || '0');
  // Now safely use limit/offset without risk of injection
});
```

### File Upload Endpoints

```javascript
// POST /api/cv-submissions (public form submission)
router.post('/cv-submissions', [
  validators.text('name', 1, 100),
  validators.phone('phone'),
  validators.email('email'),
  validators.text('position_applied', 1, 200),
  validators.enum('gender', ['Male', 'Female', 'Other']),
  validators.city('city'),
  handleValidationErrors,
], async (req, res) => {
  // All fields are now validated before processing
});
```

---

## CUSTOM VALIDATORS (For Complex Logic)

```javascript
// Add to validators object in validation.js if needed:

// Office verification (check against hardcoded office list)
office: (field = 'city') =>
  param(field)
    .custom((value) => {
      const validOffices = ['Faisalabad', 'Lahore', 'Islamabad'];
      if (!validOffices.includes(value)) {
        throw new Error(`Office must be one of: ${validOffices.join(', ')}`);
      }
      return true;
    }),

// Interview outcome (must be one of known values)
interviewOutcome: (field = 'outcome') =>
  body(field)
    .custom((value) => {
      const validOutcomes = [
        'called_1st', 'called_2nd', 'called_3rd', 'called_4th',
        'not_interested', 'located_afar', 'under_18', 'hang_up',
        'busy', 'not_responding', 'scheduled', 'rescheduled',
        'graduated', 'rejected', 'shortlist', 'further_interview'
      ];
      if (!validOutcomes.includes(value)) {
        throw new Error(`Outcome must be one of: ${validOutcomes.join(', ')}`);
      }
      return true;
    }),

// CNIC (Pakistan format: 5-5-1 or 5-5-2)
cnic: (field = 'cnic') =>
  body(field)
    .matches(/^\d{5}-\d{5}-\d{1,2}$/)
    .withMessage('CNIC must be in format XXXXX-XXXXX-X or XXXXX-XXXXX-XX'),

// Date in YYYY-MM-DD format
dateString: (field) =>
  body(field)
    .matches(/^\d{4}-\d{2}-\d{2}$/)
    .withMessage(`${field} must be in YYYY-MM-DD format`),
```

---

## PRIORITY ORDER (For Rolling Implementation)

### Tier 1 (CRITICAL - User Management, ~3 hours)
1. `POST /api/admin/hr-users` - Create HR account
2. `POST /api/admin/admin-users` - Create admin account
3. `PUT /api/admin/hr-users/:id/password` - Change password
4. `PUT /api/admin/hr-users/:id/permissions` - Update permissions
5. `PUT /api/admin/admin-users/:id/permissions` - Update admin permissions

### Tier 2 (HIGH - Leads & Interviews, ~4 hours)
6. `PATCH /api/admin/leads/:id/interview-outcome` - Set outcome
7. `PATCH /api/admin/leads/:id/interview-done` - Toggle completion
8. `PATCH /api/admin/interview-evaluations/:id` - Update evaluation
9. `POST /api/cv-submissions` - Submit walk-in form
10. `PATCH /api/admin/cv-submissions/:id` - Update CV row

### Tier 3 (MEDIUM - Tardy & Operations, ~3 hours)
11. `POST /api/admin/tardy/day-overrides` - Create day override
12. `POST /api/admin/tardy/points-overrides` - Create points override
13. `POST /api/admin/tardy/daily-points-overrides` - Create daily override
14. `POST /api/admin/offices/:city/bot-enabled` - Toggle bot

### Tier 4 (LOW - Everything else, ~2 hours)
15. All remaining endpoints (similar pattern)

---

## TESTING VALIDATION

### Run tests after each tier:
```bash
cd backend
npm test
```

### Expected result:
- All 515 existing tests should still pass
- No new test failures (validation is transparent to tests)

### Manual testing:
```bash
# Test valid input (should work)
curl -X POST http://localhost:3000/api/admin/hr-users \
  -H "Authorization: Basic YWRtaW46Y2hhbmdlLXRoaXMtcGFzc3dvcmQ=" \
  -H "Content-Type: application/json" \
  -d '{"username":"testhr","password":"securepass123","office":"Islamabad"}'

# Test invalid input (should return 400)
curl -X POST http://localhost:3000/api/admin/hr-users \
  -H "Authorization: Basic YWRtaW46Y2hhbmdlLXRoaXMtcGFzc3dvcmQ=" \
  -H "Content-Type: application/json" \
  -d '{"username":"ab","password":"short","office":"InvalidCity"}'
# Should return: { error: "Validation failed", details: [...] }
```

---

## KNOWN LIMITATIONS

1. **No SQL injection risk:** All database queries use parameterized statements (no string interpolation)
2. **No file upload validation yet:** Multer middleware exists but has no file type/size limits
3. **No custom domain validation:** Cannot yet reject values like "admin';" or "../../../" in text fields
4. **No rate limiting per field:** Rate limiting is per-IP, not per username or action

---

## NEXT STEPS FOR COMPLETION

1. Apply Tier 1 validations (user management) - ~3 hours
2. Test with all 515 tests passing
3. Apply Tier 2 validations (leads/interviews) - ~4 hours
4. Test again
5. Apply Tier 3 & 4 (everything else) - ~5 hours
6. Final regression test

**Total:** ~12-15 hours to fully implement across all endpoints

---

## AUTO-GENERATED ENDPOINT VALIDATION CHECKLIST

Use this to track progress:

- [ ] POST /api/admin/hr-users
- [ ] POST /api/admin/admin-users
- [ ] PUT /api/admin/hr-users/:id/password
- [ ] PUT /api/admin/hr-users/:id/permissions
- [ ] PUT /api/admin/admin-users/:id/permissions
- [ ] PATCH /api/admin/leads/:id/interview-outcome
- [ ] PATCH /api/admin/leads/:id/interview-done
- [ ] PATCH /api/admin/interview-evaluations/:id
- [ ] POST /api/cv-submissions
- [ ] PATCH /api/admin/cv-submissions/:id
- [ ] POST /api/admin/tardy/day-overrides
- [ ] POST /api/admin/tardy/points-overrides
- [ ] POST /api/admin/tardy/daily-points-overrides
- [ ] POST /api/admin/offices/:city/bot-enabled
- [ ] (All remaining endpoints...)

---

## END OF VALIDATION IMPLEMENTATION GUIDE

The foundation (middleware) is complete. This guide provides the pattern and roadmap for the systematic rollout.

