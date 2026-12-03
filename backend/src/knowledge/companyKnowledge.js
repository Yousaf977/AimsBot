// Verified company knowledge base for Aims Technologies, sourced from
// https://aimstech.net/. Do not invent facts beyond what is written here -
// the LLM answerer is instructed to only use this content.
//
// Fields marked editable-in-admin (basicSalary, openRoles, workingHours,
// offices contact fields) are seeded here on first boot and then persisted
// in the DB `company_info` table, which is the source of truth after that.
// This module remains the fallback/default if the DB has no override yet.

const DEFAULT_COMPANY_KNOWLEDGE = {
  companyName: 'Aims Technologies (Aims Contact Technologies Pvt Ltd)',
  founded: '2009, in Faisalabad, by CEO Asad Javed',
  legacy:
    '18+ years of operations, 5,000+ "Aimsonian" employee stories, one of the largest BPO employers in the region',

  leadership: [
    { name: 'Asad Javed', title: 'Founder & CEO' },
    { name: 'Amjad Qureshi', title: 'Manager Operations' },
    { name: 'Abdul Samad Khan', title: 'Asst. Director, Training & Development' },
  ],

  coreServices: [
    { name: 'Customer Support', description: '24/7 inbound & outbound customer service' },
    { name: 'Technical Support', description: 'POS (Point of Sale) & IT troubleshooting' },
    { name: 'Back Office', description: 'Data entry, admin support, logistics/supply-chain management' },
    { name: 'Digital Solutions', description: 'Social media management and AI-driven growth strategies' },
  ],

  employeeBenefits: {
    womenEmpowerment: 'Additional 5% salary bonus for all female employees',
    fuelTransportAllowance:
      'Fuel & Transport Allowance (this is an allowance, NOT a pick-and-drop transport service)',
    growthLadder:
      'Internal promotions are common; over 700+ successful training batches completed; multiple current senior leaders (Operations, IT, QA, HR) started as entry-level Business Sales Executives (BSE)',
  },

  // UK campaign, most common shift
  workingHours: '3:00 PM to 12:00 AM, Monday to Saturday (Pakistan Standard Time)',

  // Stated explicitly (rather than left for the LLM to infer from office
  // addresses) so this answer is always grounded in a literal fact and never
  // varies in wording or confidence across different phrasings of the question.
  workArrangement:
    'All roles are 100% on-site at our physical offices in Faisalabad, Lahore, and Islamabad - there is no remote or work-from-home option for any position.',

  // Kept as its own clean fact (separate from companyPolicies.scheduleAdherence,
  // which bundles it with unrelated shift-discipline rules) so a simple
  // "what holidays do we get" question gets a direct answer, not a rules dump.
  holidaySchedule:
    'Sunday is the regular weekly off. In addition, the first Saturday of every month is a paid holiday - all other Saturdays are normal working days.',

  // interviewWindow/mapsLink feed the post-application interview-invite
  // message (see messages.interviewInvite) - editable per office in Admin.
  offices: {
    Faisalabad: {
      label: 'Faisalabad Office (Head Office, since 2009)',
      address: 'Main ChenOne Road, Regent Mall, 1st Floor, D-Ground, Faisalabad, Pakistan',
      landline: '041 8418473',
      whatsapp: '+92 328 0246789',
      callNumber: '+92 331 0246789',
      email: 'hr@aimstech.net',
      interviewWindow: '4:00 PM to 11:00 PM',
      mapsLink: '',
    },
    Lahore: {
      label: 'Lahore Office (since 2023)',
      address: 'Office # 301, 3rd Floor, Ali Trade Center, Main MM Alam Road, Lahore, Pakistan',
      landline: '042 35717423',
      whatsapp: '+92 332 0246789',
      callNumber: '+92 301 0246789',
      email: 'hr@aimstech.net',
      interviewWindow: '4:00 PM to 11:00 PM',
      mapsLink: '',
    },
    Islamabad: {
      label: 'Islamabad Office (since 2023)',
      address: 'Plot # 81, Street 10, I-9/2 I-9, Islamabad Capital Territory, Pakistan',
      landline: '051 4449293',
      whatsapp: '+92 371 9410840',
      callNumber: '+92 329 0246789',
      email: 'hr@aimstech.net',
      interviewWindow: '4:00 PM to 11:00 PM',
      mapsLink: 'https://goo.gl/maps/G2zSgVmVrEQrfDPy6',
    },
  },

  website: 'www.aimscontacttechnologies.com',

  // Editable in Admin Panel. This is the seed/default value only.
  basicSalary: 50000,
  basicSalaryNote:
    'Additional details like bonuses and increments are discussed during the interview.',

  // Eligibility answered when a candidate asks e.g. "minimum age to apply?"
  // - editable in Company Info. Empty = the bot has no answer and forwards
  // the question to HR instead of guessing.
  hiringRequirements: '',

  // Currently open job role(s) - editable in Admin Panel, not permanently hardcoded.
  openRoles: [
    {
      title: 'Business Sales Executive',
      shortName: 'BSE',
      englishLevel: 'Beginner/Intermediate/Expert/Native (not required to state unless asked)',
    },
  ],

  socialLinks: {
    facebook: 'https://facebook.com/profile.php?id=61583732927146',
    linkedin: 'https://pk.linkedin.com/company/aims-technologies',
    instagram: '@aimstech.official',
    youtube: '@aimstech-pu',
  },

  companyProfile: {
    mission: 'We exist to help you better understand and connect with your customers.',
    vision: 'Building relationships is at the core of what we do because of the value we place in our people.',
    philosophy: 'Hard work and consistency is the key to success.',
    goals:
      'To make sure that our team is developing and growing in all aspects of their professional and personal life.',
    employeeCount: '250+',
    departments: [
      'Operations', 'Processing', 'Quality Assurance (QA)', 'IT', 'Accounts', 'Admin',
      'HRM (Human Resource Management)', 'Training & Development', 'Social Media', 'Compliance',
    ],
    campaigns: 'Energy (Maxen Power), Merchant Services (Dojo, Clover, Teya), and a UK outbound B2B campaign.',
    certifications: 'Registered with SECP, ISO Certified, and holds a CTPS UK License.',
  },

  // Sourced from the internal Employee Orientation deck (June 2026) - shared
  // with candidates only when they ask, so they know what to expect before
  // joining. Numbers/thresholds kept exact rather than paraphrased.
  companyPolicies: {
    scheduleAdherence:
      'Employees must arrive 15 minutes before their shift, follow scheduled shift timings strictly, cannot leave company premises without management permission, and mobile phone usage is strictly prohibited during shift. The first Saturday of every month is an official paid holiday; all other Saturdays follow the normal schedule.',
    dressCode:
      'Men, Mon-Wed: business casuals, jeans/pants, collared polo shirt, casual or formal shoes. Men, Thu-Sat: round collar t-shirt, shalwar kameez, sandals/sneakers. Women, Mon-Wed: shalwar kameez or formal dress, jeans with long shirts, or formal trousers with shirts. Women, Thu-Sat: t-shirt/short shirt, business casuals. Not allowed at any time: chapals/slippers/joggers, shorts, 3-quarters, cargo trousers, or anything inappropriate.',
    leavePolicy:
      'Confirmed employees get 22 paid (annual/casual/medical) leaves per calendar year, not carried forward to the next year. During probation, every leave is unpaid, and an approved absence still costs 1 day salary; a not-approved absence costs 2 days. After confirmation, an approved absence has no deduction, while a not-approved absence costs 1 day salary. 1 uninformed absence results in a written corrective action (WCA); 2 consecutive uninformed absences lead to immediate termination with no compensation. Annual/casual leave needs written management approval at least 21 days in advance; marriage/exam leave needs 7 days advance approval. Leave requests are emailed to leaves@aimstech.net and HR coordinates approval with management.',
    gatePassAndHalfDay:
      'A short absence up to 1 hour during a shift needs a Gate Pass form (with management approval); anything longer than 60 minutes counts as a Half Day and needs a Half Leave form. Forms are available from the HR department.',
    leaveEncashmentAndSandwich:
      'Employees who take no annual/casual leave in a calendar year are entitled to leave encashment for that year (service period of 12 months, not carried forward). Leaves taken immediately before or after a public holiday or long weekend count as "sandwich leaves" - all those days, including Sunday, are deducted and unpaid for every employee, confirmed or on probation, unless the leave was already formally pre-approved.',
    tardyPolicy:
      'Late-arrival points: 1-15 minutes late = 1 point, 16-29 minutes = 2 points, 30-59 minutes = 4 points, 1 hour or more = 6 points. Points accumulate within the business month: 6 points = half-day salary deducted, 8 points = 1 day deducted, 12 points = 2 days deducted, 18 points = 3 days deducted, 24 points = a full week (7 days) deducted.',
    correctiveActionPolicy:
      'Corrective actions can be issued for performance, professional behavior, or quality issues, in 3 escalating levels: Verbal (VCA, no salary deduction), Written (WCA, 3 days salary deduction), and Final (FCA, 5 days salary deduction).',
    codeOfConduct:
      'Zero-tolerance policies (immediate termination, no compensation) cover: sexual harassment, insubordination, misuse or theft of company property or data, alcohol/drug use or being under the influence, falsifying company records, destroying company property, and breach of TCPA/TPS compliance standards (misrepresentation, abusive language or behavior). Also zero tolerance: skipping mandatory training, escalating a disagreement over a management decision, addressing personal issues on the floor, and any financial or non-financial bartering commitments made between employees.',
    itPolicy:
      'All IT equipment is company property and must be handled appropriately. Systems must be shut down or logged out during breaks and after the shift ends. External devices (USB drives, personal mobiles, smart watches, etc.) found in use will be confiscated. Internet access is limited to official work-related websites.',
    resignationPolicy:
      'Employees are encouraged to give 30 days prior written notice before resigning, which makes them eligible for a farewell treat and kit, a souvenir, and full & final settlement clearance. Leaving without a formal written resignation and management/HR approval forfeits any pending dues.',
    fullAndFinalSettlement:
      'Employees who resign with 30 days notice get their full & final settlement on the next salary date after their last working day. Employees laid off or terminated under eligible conditions (excluding zero-tolerance grounds) get their settlement within 90 days of their last working day.',
    performanceEvaluation:
      'Employees are assessed weekly and monthly against company-set objectives. On-the-job training - mandatory in the first 2 months of employment - is held during shifts (in short breaks, or at the start/end of shift) to help develop the skills needed for the job.',
    employeeRecognition:
      'Recognition programs include Employee of the Year, Department of the Year, Agent of the Year, Employee of the Month, Agent of the Month (nationwide and floor-level), and Team of the Month.',
    companyHistory:
      'Operating since 2009 (18+ years). Expanded operations to Lahore and Islamabad in 2023. Registered with SECP, ISO Certified, holds a CTPS UK License. Regular company events include an annual cricket tournament, annual bonfire, company anniversary celebrations, and national holiday celebrations.',
  },
};

function officeNames() {
  return Object.keys(DEFAULT_COMPANY_KNOWLEDGE.offices);
}

// Salary and working hours for ONE open role at ONE specific office. Each
// office has its own hiring details for the same role (Company Info > Offices
// > "Hiring details") - a candidate in Islamabad and one in Lahore can be
// offered different pay for the same job. Falls back to the role's own value
// (older data) and then the company-wide default, so existing setups keep
// working unchanged until an office gets its own figures.
//
// Every field an office can set per position (Company Info > Offices >
// Hiring details): salary, workingHours, interviewWindow, jobDetails,
// requirements. Each falls back office+position -> position -> company-wide
// default, so a blank field never sends an empty value to a candidate.
function pick(...vals) {
  for (const v of vals) {
    if (v === 0) return v;
    if (v != null && String(v).trim() !== '') return v;
  }
  return '';
}

function roleTerms(k, city, role) {
  const office = k.offices?.[city] || {};
  const officeRole = office.roles?.[role?.title] || {};
  const baseRole = (k.openRoles || []).find((r) => r.title === role?.title) || role || {};
  return {
    salary: pick(officeRole.salary, baseRole.salary, k.basicSalary),
    workingHours: pick(officeRole.workingHours, baseRole.workingHours, k.workingHours),
    interviewWindow: pick(officeRole.interviewWindow, office.interviewWindow),
    jobDetails: pick(officeRole.jobDetails, baseRole.jobDetails),
    requirements: pick(officeRole.requirements, baseRole.requirements, k.hiringRequirements),
  };
}

// Whether `city` is currently hiring for this position (Company Info >
// Offices > Hiring details > "Hiring at <city>"). Defaults to open, so
// existing setups are unchanged until HR switches a city off.
function isRoleOpenAt(k, city, title) {
  return k.offices?.[city]?.roles?.[title]?.hiring !== false;
}

// Open positions at one city - or, with no city, positions open in at least
// one office (what's offered before the candidate has picked their city).
function openRolesAt(k, city) {
  const roles = k.openRoles || [];
  if (city) return roles.filter((r) => isRoleOpenAt(k, city, r.title));
  const cities = Object.keys(k.offices || {});
  return roles.filter((r) => cities.some((c) => isRoleOpenAt(k, c, r.title)));
}

// Every office x open-role combination, flattened - what the salary and
// working-hours answers list, so each office's figures are always shown
// separately instead of one number standing in for all of them. Positions an
// office isn't hiring for are left out.
function officeRoleRows(k) {
  const rows = [];
  for (const city of Object.keys(k.offices || {})) {
    for (const role of k.openRoles || []) {
      if (!isRoleOpenAt(k, city, role.title)) continue;
      rows.push({ city, title: role.title, ...roleTerms(k, city, role) });
    }
  }
  return rows;
}

// Renders the full knowledge base as a compact text block for use as the
// Groq LLM system-prompt context (kept under ~30-word ANSWER constraint
// separately - this is just the source material, not the answer format).
// `includePolicies: false` leaves out the long employee-policy section (about
// half the text) - the Groq account's per-minute token budget is small, so
// it's only sent when the question is actually about rules/leave/late etc.
function toKnowledgeText(knowledge, { includePolicies = true } = {}) {
  const k = knowledge || DEFAULT_COMPANY_KNOWLEDGE;
  const offices = Object.entries(k.offices)
    .map(
      ([city, o]) =>
        `${city}: ${o.address} | Landline: ${o.landline} | WhatsApp (for interview scheduling/HR): ${o.whatsapp} | Call: ${o.callNumber} | Email: ${o.email}`
    )
    .join('\n');
  const services = k.coreServices.map((s) => `${s.name} - ${s.description}`).join('; ');
  const roles = openRolesAt(k).map((r) => r.title).join(', ');
  // Each role can optionally override the company-wide default salary/hours
  // (see CompanyInfoEditor.jsx) - spelled out per role here so the LLM can
  // answer "what's the salary for X" correctly even when roles differ,
  // rather than only ever knowing the one global figure.
  const rolesDetail = officeRoleRows(k)
    .map((r) => {
      const parts = [`salary PKR ${r.salary}`, `working hours ${r.workingHours}`];
      if (r.interviewWindow) parts.push(`walk-in interview timing ${r.interviewWindow}`);
      if (r.jobDetails) parts.push(`job details: ${r.jobDetails}`);
      if (r.requirements) parts.push(`requirements/eligibility: ${r.requirements}`);
      return `${r.city} - ${r.title}: ${parts.join(', ')}`;
    })
    .join('\n');
  const hiringRequirements = k.hiringRequirements
    ? `\nGeneral hiring requirements / eligibility (age, education, etc.): ${k.hiringRequirements}`
    : '';

  const profile = k.companyProfile;
  const policies = k.companyPolicies;

  const profileText = profile
    ? `Mission: ${profile.mission} Vision: ${profile.vision} Philosophy: ${profile.philosophy} Goals: ${profile.goals}
Employees: ${profile.employeeCount}. Departments: ${profile.departments.join(', ')}.
Campaigns: ${profile.campaigns}
Certifications: ${profile.certifications}`
    : '';

  const policiesText = !policies
    ? ''
    : includePolicies
      ? Object.entries(policies)
          .map(([, text]) => text)
          .join('\n')
      : '(Detailed employee policies - leave, late arrival, dress code, resignation, conduct, IT - exist but are not included here. If the question is about them, reply NOT_RELEVANT.)';

  return `Company: ${k.companyName}
Founded: ${k.founded}
Legacy: ${k.legacy}
Leadership: ${k.leadership.map((l) => `${l.name} (${l.title})`).join(', ')}
Core Services: ${services}
Employee Benefits: Women empowerment - ${k.employeeBenefits.womenEmpowerment}. ${k.employeeBenefits.fuelTransportAllowance}. Growth: ${k.employeeBenefits.growthLadder}.
Working Hours: see "Salary and working hours by office and role" below (those per-office figures always take priority)
Work Arrangement: ${k.workArrangement}
Holiday Schedule: ${k.holidaySchedule}
Offices:
${offices}
Salary note: ${k.basicSalaryNote}
Open Roles: ${roles} (only the office/role combinations listed below are currently hiring)
Salary and working hours by office and role (each office can offer different pay for the same role - when asked about a salary or role, answer with the figure for the office the candidate means, and list each office if they didn't name one):
${rolesDetail}${hiringRequirements}
Social Links: Facebook ${k.socialLinks.facebook}, LinkedIn ${k.socialLinks.linkedin}, Instagram ${k.socialLinks.instagram}, YouTube ${k.socialLinks.youtube}
${profileText}
Company Policies (share when a candidate asks about rules/culture/what it's like to work here):
${policiesText}`;
}

module.exports = {
  DEFAULT_COMPANY_KNOWLEDGE,
  officeNames,
  toKnowledgeText,
  roleTerms,
  officeRoleRows,
  isRoleOpenAt,
  openRolesAt,
};
