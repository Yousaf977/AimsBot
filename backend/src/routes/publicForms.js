// publicForms.js - The walk-in candidate check-in form (see db/index.js's
// comment on cv_submissions). Deliberately its own tiny router, entirely
// separate from the React admin dashboard bundle and from adminAuth - a
// candidate who scans the office QR code must NEVER see, or be one wrong
// click away from, the CRM/login interface. GET /apply/:city serves a
// single self-contained HTML page (inline CSS/JS, no external requests, no
// build step) with just the form; POST /api/cv-submissions is the public
// endpoint it submits to.
//
// Each office gets its OWN QR code (see CvDatabase.jsx "Get Check-In QR
// Code") pointing at /apply/<that office's city> - per explicit
// instruction, this is what actually segregates a submission to the right
// office's CV Database, NOT the candidate manually picking their city (too
// easy to get wrong/skip). The City field on the form itself just DISPLAYS
// that one city (a <select> with a single, pre-selected option - see
// cityOption below) so the candidate can visually confirm they're checking
// in at the right office, but there is nothing else for them to pick.
//
// Fields mirror the REAL "General Information Form" (AT/REC-II, Updated
// April 2025) HR already has candidates fill out on paper before their
// interview - same sections/questions, just digital. The one section NOT
// included here is "Acknowledgement by Interviewer" - that's filled out by
// STAFF after the interview, not by the candidate at check-in, so it has no
// place on this public-facing form.

const express = require('express');
const cvSubmissions = require('../services/cvSubmissions');

const router = express.Router();

const CITIES = ['Faisalabad', 'Lahore', 'Islamabad'];

function buildFormHtml(city) {
  const cityOption = city
    ? `<option value="${city}" selected>${city}</option>`
    : `<option value="">(no office selected)</option>`;
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>Aims Technologies - Candidate Check-In</title>
<style>
  * { box-sizing: border-box; }
  body {
    margin: 0; min-height: 100vh; background: #f4f5f8; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
    padding: 24px 16px; display: flex; justify-content: center;
  }
  .card { background: #fff; border-radius: 14px; padding: 26px 22px 30px; max-width: 480px; width: 100%; box-shadow: 0 4px 20px rgba(0,0,0,0.08); }
  h1 { font-size: 20px; margin: 0 0 2px; color: #171923; }
  p.sub { color: #6b7280; font-size: 13px; margin: 0 0 6px; }
  p.notice { background: #fbead0; border: 1px solid #e8a83c; border-radius: 8px; padding: 10px 12px; font-size: 12.5px; color: #171923; margin: 14px 0; }
  h2.section { font-size: 14px; text-transform: uppercase; letter-spacing: 0.03em; color: #171923; border-bottom: 2px solid #e8a83c; padding-bottom: 6px; margin: 24px 0 4px; }
  label { display: block; font-size: 13px; font-weight: 600; margin: 14px 0 5px; color: #171923; }
  label.inline { display: inline-flex; align-items: center; gap: 6px; font-weight: 500; margin: 0 18px 0 0; }
  .radio-row { display: flex; flex-wrap: wrap; gap: 4px 0; margin-top: 4px; }
  input[type="text"], input[type="tel"], input[type="email"], input[type="date"], input[type="number"], select {
    width: 100%; padding: 10px 12px; border: 1px solid #e7e9ee; border-radius: 8px; font-size: 14px; font-family: inherit; background: #fff;
  }
  .required::after { content: ' *'; color: #dc2626; }
  .conditional { display: none; margin-top: 8px; }
  .ack-row { display: flex; align-items: flex-start; gap: 8px; margin-top: 16px; font-size: 12.5px; color: #171923; }
  .ack-row input { margin-top: 3px; }
  button {
    width: 100%; margin-top: 22px; padding: 13px; border: none; border-radius: 8px;
    background: #e8a83c; color: #171923; font-weight: 700; font-size: 15px; cursor: pointer;
  }
  button:disabled { opacity: 0.6; cursor: default; }
  .error { color: #dc2626; font-size: 13px; margin-top: 10px; display: none; }
  .success { text-align: center; padding: 30px 0; display: none; }
  .success h2 { color: #16a34a; margin: 0 0 8px; }
  .success p { color: #6b7280; font-size: 14px; }
</style>
</head>
<body>
  <div class="card" id="card">
    <div id="formWrap">
      <h1>Aims Technologies</h1>
      <p class="sub">General Information Form - please fill this out before your interview.</p>
      <p class="notice">Aims Tech is Pakistan's Leading Business Process Outsourcing (BPO) operating in Faisalabad, Lahore and Islamabad, since 2009. Please answer based on your personal understanding.</p>

      <form id="checkinForm">
        <h2 class="section">Personal Details</h2>

        <label class="required">Full Name</label>
        <input type="text" name="name" required />

        <label>CNIC No</label>
        <input type="text" name="cnic" placeholder="XXXXX-XXXXXXX-X" maxlength="15" />

        <label>Date of Birth</label>
        <input type="date" name="dateOfBirth" id="dob" />

        <label>Age</label>
        <input type="number" name="age" id="age" min="16" max="80" />

        <label>Gender</label>
        <div class="radio-row">
          <label class="inline"><input type="radio" name="gender" value="Male" /> Male</label>
          <label class="inline"><input type="radio" name="gender" value="Female" /> Female</label>
        </div>

        <label class="required">Personal Contact No</label>
        <input type="tel" name="phone" required />

        <label>Email</label>
        <input type="email" name="email" />

        <label>City</label>
        <select name="city">
          ${cityOption}
        </select>

        <label>Qualification</label>
        <select name="qualification">
          <option value="">Select qualification</option>
          <option value="Matric">Matric</option>
          <option value="Intermediate">Intermediate</option>
          <option value="Diploma">Diploma</option>
          <option value="BBA">BBA</option>
          <option value="BS">BS</option>
          <option value="Masters">Masters</option>
          <option value="Other">Other</option>
        </select>

        <label>Department (if known)</label>
        <input type="text" name="department" placeholder="e.g. Operations" />

        <h2 class="section">Job Details</h2>

        <label>Current Employment Status</label>
        <div class="radio-row">
          <label class="inline"><input type="radio" name="employmentStatus" value="Unemployed" /> Unemployed</label>
          <label class="inline"><input type="radio" name="employmentStatus" value="Employed" /> Employed</label>
          <label class="inline"><input type="radio" name="employmentStatus" value="Student" id="empStudent" /> Student</label>
        </div>
        <div class="conditional" id="studentDetails">
          <label>Institute and Degree</label>
          <input type="text" name="studentInstituteDegree" placeholder="e.g. GC University - BSc Computer Science" />
        </div>

        <label>Position Applied</label>
        <div class="radio-row">
          <label class="inline"><input type="radio" name="positionApplied" value="Business Sales Executive for UK Campaign" checked /> Business Sales Executive for UK Campaign</label>
          <label class="inline"><input type="radio" name="positionApplied" value="Other" id="posOther" /> Other</label>
        </div>
        <div class="conditional" id="positionOtherDetails">
          <label>Please specify</label>
          <input type="text" name="positionAppliedOther" />
        </div>

        <label>Are you willing to sign a 1-year legal service contract?</label>
        <div class="radio-row">
          <label class="inline"><input type="radio" name="willingContract" value="yes" /> Yes</label>
          <label class="inline"><input type="radio" name="willingContract" value="no" /> No</label>
        </div>

        <label>Are you available/comfortable to work these timings (3pm-12am)?</label>
        <div class="radio-row">
          <label class="inline"><input type="radio" name="availableTimings" value="yes" /> Yes</label>
          <label class="inline"><input type="radio" name="availableTimings" value="no" /> No</label>
        </div>

        <label>Do you have any Chronic disease (Migraine, Heart, Kidney or any other)?</label>
        <div class="radio-row">
          <label class="inline"><input type="radio" name="chronicDisease" value="yes" id="chronicYes" /> Yes</label>
          <label class="inline"><input type="radio" name="chronicDisease" value="no" /> No</label>
        </div>
        <div class="conditional" id="chronicDetails">
          <label>Please mention</label>
          <input type="text" name="chronicDiseaseDetails" />
        </div>

        <h2 class="section">Referral (optional)</h2>
        <p class="sub" style="margin-top:2px">Know someone who'd be a great fit? Referral Bonus: Flat PKR 5,000 on a successful referral along with a 5% residual commission for up to 1 year.</p>
        <label>Referral Name</label>
        <input type="text" name="referralName" />
        <label>Referral Contact No</label>
        <input type="tel" name="referralContact" />

        <div class="ack-row">
          <input type="checkbox" name="acknowledged" id="ack" required />
          <label for="ack" style="margin:0; font-weight:500;">I hereby acknowledge that I am above 18 and have provided the right information regarding my personal details.</label>
        </div>

        <label class="required">Type your full name to sign</label>
        <input type="text" name="signatureName" required />

        <button type="submit" id="submitBtn">Submit</button>
        <p class="error" id="errorMsg"></p>
      </form>
    </div>
    <div class="success" id="successWrap">
      <h2>Thank you!</h2>
      <p>Your details have been received. Someone from our team will be with you shortly.</p>
    </div>
  </div>
  <script>
    // Conditional field reveals
    document.getElementById('empStudent').addEventListener('change', function () {
      document.getElementById('studentDetails').style.display = this.checked ? 'block' : 'none';
    });
    document.getElementById('posOther').addEventListener('change', function () {
      document.getElementById('positionOtherDetails').style.display = this.checked ? 'block' : 'none';
    });
    document.getElementById('chronicYes').addEventListener('change', function () {
      document.getElementById('chronicDetails').style.display = this.checked ? 'block' : 'none';
    });

    // Auto-calculate age from date of birth (candidate can still override it manually)
    document.getElementById('dob').addEventListener('change', function () {
      if (!this.value) return;
      const dob = new Date(this.value);
      const today = new Date();
      let age = today.getFullYear() - dob.getFullYear();
      const m = today.getMonth() - dob.getMonth();
      if (m < 0 || (m === 0 && today.getDate() < dob.getDate())) age--;
      if (age > 0 && age < 100) document.getElementById('age').value = age;
    });

    document.getElementById('checkinForm').addEventListener('submit', async function (e) {
      e.preventDefault();
      const btn = document.getElementById('submitBtn');
      const errorEl = document.getElementById('errorMsg');
      errorEl.style.display = 'none';
      btn.disabled = true;
      btn.textContent = 'Submitting…';
      try {
        const form = e.target;
        const data = new FormData(form);
        const payload = Object.fromEntries(data.entries());
        payload.acknowledged = form.elements.acknowledged.checked;
        const res = await fetch('/api/cv-submissions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        if (!res.ok) {
          const body = await res.json().catch(() => ({}));
          throw new Error(body.error || 'Something went wrong. Please try again.');
        }
        document.getElementById('formWrap').style.display = 'none';
        document.getElementById('successWrap').style.display = 'block';
      } catch (err) {
        errorEl.textContent = err.message;
        errorEl.style.display = 'block';
        btn.disabled = false;
        btn.textContent = 'Submit';
      }
    });
  </script>
</body>
</html>`;
}

// /apply/<city> is what each office's own QR code actually points to (see
// CvDatabase.jsx) - a candidate scanning it never has to pick their office
// themselves. An unrecognized city 404s rather than silently showing a
// blank/wrong-looking form. Bare /apply (no city) still works as a generic
// fallback with no office pre-filled - only really useful for testing, not
// something any real QR code points to.
router.get('/apply/:city', (req, res) => {
  if (!CITIES.includes(req.params.city)) {
    return res.status(404).send('Unknown office.');
  }
  res.type('html').send(buildFormHtml(req.params.city));
});

router.get('/apply', (req, res) => {
  res.type('html').send(buildFormHtml(null));
});

function toBool(value) {
  if (value === 'yes') return true;
  if (value === 'no') return false;
  return null;
}

// Public - no adminAuth. Basic validation only (name + phone are the bare
// minimum for this to be useful at all, plus the acknowledgement checkbox
// and typed signature, matching the paper form's own signed acknowledgement
// section) - deliberately no CAPTCHA/rate limiting for now since this is
// only ever reached via the office's own QR code, not linked publicly
// anywhere. Plain JSON body (see buildFormHtml's submit handler) - no file
// upload on this form, so no multipart parsing needed.
router.post('/api/cv-submissions', (req, res) => {
  const body = req.body || {};
  const { name, phone, acknowledged, signatureName } = body;
  if (!name || !phone) {
    return res.status(400).json({ error: 'Name and phone are required.' });
  }
  if (!acknowledged || !signatureName) {
    return res.status(400).json({ error: 'Please confirm the acknowledgement and type your name to sign.' });
  }

  const id = cvSubmissions.createSubmission({
    name,
    cnic: body.cnic,
    dateOfBirth: body.dateOfBirth,
    age: body.age ? parseInt(body.age, 10) : null,
    gender: body.gender,
    phone,
    email: body.email,
    city: body.city,
    qualification: body.qualification,
    department: body.department,
    employmentStatus: body.employmentStatus,
    studentInstituteDegree: body.studentInstituteDegree,
    positionApplied: body.positionApplied,
    positionAppliedOther: body.positionAppliedOther,
    willingContract: toBool(body.willingContract),
    availableTimings: toBool(body.availableTimings),
    chronicDisease: toBool(body.chronicDisease),
    chronicDiseaseDetails: body.chronicDiseaseDetails,
    referralName: body.referralName,
    referralContact: body.referralContact,
    signatureName,
    source: 'walk-in-qr',
  });
  res.json({ ok: true, id });
});

module.exports = router;
