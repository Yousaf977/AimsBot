# 🚀 Deployment Instructions for bot.aimstech.net

## Live Domain Setup

**Live URL:** `https://bot.aimstech.net/`

## What to Deploy

Only update the **Backend** and **Frontend** folders from:
```
aimsbot-VPS-UPDATE-tardy-points/
```

### Files to Upload:
1. ✅ `aimsbot-VPS-UPDATE-tardy-points/backend/` → Replace on server
2. ✅ `aimsbot-VPS-UPDATE-tardy-points/frontend/` → Replace on server
3. ❌ Do NOT replace database or other files

---

## Deployment Steps

### Step 1: Upload to VPS

Connect to your VPS (ssh into bot.aimstech.net server):

```bash
# Copy the updated backend
scp -r aimsbot-VPS-UPDATE-tardy-points/backend/* root@bot.aimstech.net:/path/to/aimsbot/backend/

# Copy the updated frontend
scp -r aimsbot-VPS-UPDATE-tardy-points/frontend/* root@bot.aimstech.net:/path/to/aimsbot/frontend/
```

### Step 2: Install Dependencies (on server)

```bash
# Backend
cd /path/to/aimsbot/backend
npm install

# Frontend  
cd /path/to/aimsbot/frontend
npm install
```

### Step 3: Build Frontend (on server)

```bash
cd /path/to/aimsbot/frontend
npm run build
```

### Step 4: Restart Services (on server)

```bash
# Kill existing processes
pkill -f "npm start"
pkill -f "npm run dev"

# Restart backend
cd /path/to/aimsbot/backend
npm start &

# Restart frontend (if using separate service)
cd /path/to/aimsbot/frontend
npm run build
# Serve with: pm2 start "npm run preview" --name frontend
```

---

## What's New in This Update

### ✅ Multi-Select Interview Outcomes
- **Scheduled Interviews:** Multiple outcomes per candidate with individual remove buttons
- **Leads Section:** Multi-select dropdown in Interview Outcome column
- **Auto-Sync:** Changes sync across all sections automatically
- **Google Sheets:** Outcomes exported as comma-separated values
- **Excel:** All selected outcomes displayed in Excel downloads

### Files Changed:
1. `backend/src/routes/admin.js` - API endpoint updated
2. `backend/src/services/leads.js` - Database sync updated
3. `backend/src/services/interviewsExcelExport.js` - Excel formatting updated
4. `frontend/src/components/InterviewScheduler.jsx` - UI component updated
5. `frontend/src/components/LeadsViewer.jsx` - UI component updated

---

## Database
✅ **NO DATABASE CHANGES NEEDED**
- Uses existing `interview_outcome` column
- Backward compatible with single-value outcomes
- Automatically handles both old and new formats

---

## Verification After Deployment

Once deployed to https://bot.aimstech.net/:

1. **Login** to the admin panel
2. **Go to Scheduled Interviews** → Select a date with interviews
3. **Click "Add outcome..."** on any candidate
4. **Select multiple outcomes** → Should appear as badges
5. **Switch to Leads** → Same outcomes should appear in the table
6. **Test remove button** → Click ✕ on any badge
7. **Download Excel** → Check that all outcomes appear comma-separated
8. **Check Google Sheets** → Verify outcomes in Notes column

---

## Rollback Plan (if needed)

Keep a backup of the previous backend and frontend folders:
```bash
# On server, before updating:
cp -r backend backend.backup.$(date +%Y%m%d_%H%M%S)
cp -r frontend frontend.backup.$(date +%Y%m%d_%H%M%S)

# To rollback:
rm -rf backend frontend
cp -r backend.backup.YYYYMMDD_HHMMSS backend
cp -r frontend.backup.YYYYMMDD_HHMMSS frontend
```

---

## Support Notes

- Multi-select outcomes stored as JSON arrays in database
- System automatically parses JSON for display
- Existing single outcomes continue to work
- No data loss or migration needed
- All exports (Excel, Sheets) handle multiple outcomes

---

**Status:** ✅ Ready for deployment to bot.aimstech.net

Upload the files and restart services for all changes to go live!
