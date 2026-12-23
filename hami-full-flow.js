import http from 'k6/http';
import { SharedArray } from 'k6/data';
import exec from 'k6/execution';
import { check, sleep } from 'k6';
import { Counter, Rate } from 'k6/metrics';
import crypto, { sha256 } from 'k6/crypto';
import { runFinance, runQuickLogs } from './hami-patient-modules.js';

const bookableSlotsFound = new Counter('bookable_slots_found');
const backendErrors = new Rate('hami_backend_error');
const backendSent = new Counter('hami_backend_payload_sent');
const backendReceived = new Counter('hami_backend_payload_received');

// k6's built-in HTTP timing samples use the same stable route label.
function utf8Bytes(value) {
  if (typeof value !== 'string') return value?.byteLength ?? 0;
  let bytes = 0;
  for (const char of value) {
    const code = char.codePointAt(0);
    bytes += code < 128 ? 1 : code < 2048 ? 2 : code < 65536 ? 3 : 4;
  }
  return bytes;
}

export const handleSummary = __ENV.HAMI_SUMMARY_PATH
  ? data => ({[__ENV.HAMI_SUMMARY_PATH]: JSON.stringify(data)})
  : undefined;

const config = JSON.parse(open(__ENV.FLOW_CONFIG || './flow-config.json'));
const catalogRoutes = new SharedArray('Hami API routes', () => Object.keys(JSON.parse(open('./operations.json'))));
const catalog = new Set(catalogRoutes);
const financeReceipt = open('./hami-qa-receipt.png', 'b');
const doctorTestDocument = open('./hami-test-document.png', 'b');
const base = (__ENV.BASE_URL || '').replace(/\/+$/, '');
const domain = __ENV.TEST_EMAIL_DOMAIN || 'gmail.com';
const password = __ENV.TEST_PASSWORD || '';
const runId = __ENV.RUN_ID || '';
const vus = Number(__ENV.VUS || 1);
const spread = Number(__ENV.SPREAD_SECONDS || 0);
const kind = __ENV.FLOW || 'paired';
const paymentFlow = ['payment-order', 'payment-verify'].includes(kind);
const completed = new Counter('flows_completed');
const failed = new Counter('flows_failed');
const patientSignups = new Counter('patient_signups');
const patientOtpVerified = new Counter('patient_otp_verified');
const signupAccountResult = new Counter('signup_account_result');
const quickLogFormsUnavailable = new Counter('quick_log_forms_unavailable');
const batchPatientNames = [
  'Ananya Rao', 'Arjun Mehta', 'Meera Nair', 'Rohan Shah', 'Isha Patel',
  'Kabir Menon', 'Neha Iyer', 'Vikram Das', 'Kavya Joshi', 'Aarav Sethi',
];
const accepted = new Counter('appointments_accepted');
const profiles = ['child', 'adult', 'women'];
const steppedProfiles = ['child', 'adult'];
const approvalFlow = ['doctor-prepare', 'doctor-onboard', 'paired-resume'].includes(kind);
const prodLoad = kind === 'load-prod';
const stagingLoad = kind === 'load-staging';
const cloudStaging = stagingLoad && __ENV.HAMI_CLOUD_STAGING === '1';
const steppedProd = prodLoad && __ENV.HAMI_STEPPED_PROD === '1';
const steppedLoad = cloudStaging || steppedProd;
const patientOnly = steppedProd && __ENV.HAMI_BOOK_APPOINTMENTS !== '1';
const reusePatients = steppedProd && __ENV.HAMI_REUSE_PATIENTS === '1';
const completionMode = steppedProd && __ENV.HAMI_COMPLETE_JOURNEYS === '1';
const patientLogins = new Counter('patient_logins');
const existingLoginAttempts = new Counter('existing_patient_login_attempts');
const patientAccounts = reusePatients ? new SharedArray('existing Hami test patients', () => {
  if (!__ENV.HAMI_PATIENT_ROSTER) throw new Error('Set HAMI_PATIENT_ROSTER to the verified patient email list.');
  const emails = open(__ENV.HAMI_PATIENT_ROSTER).split(/\r?\n/).map(email => email.trim()).filter(Boolean);
  if (emails.some(email => !/^(?:user\d+@gmail\.com|k6-[a-z0-9-]+-patient-(?:child|adult|women)-\d+-[a-z0-9]+@[a-z0-9.-]+)$/i.test(email))) {
    throw new Error('The roster must contain previously generated k6 test patient emails, one per line.');
  }
  const unique = [...new Set(emails.map(email => email.toLowerCase()))];
  if (unique.length < vus) throw new Error('Only ' + unique.length + ' distinct test accounts in roster; need ' + vus + '.');
  return unique.slice(0,vus);
}) : null;
const loadFlow = kind === 'load-dev' || prodLoad || stagingLoad;
const batchSetting = __ENV.LOAD_BATCH_USERS ?? (prodLoad ? __ENV.PROD_BATCH_USERS : __ENV.DEV_BATCH_USERS);
const batchMode = batchSetting !== undefined;
const batchUsers = Number(batchSetting);
if (batchMode && (!loadFlow || !Number.isInteger(batchUsers) || batchUsers < 1 || batchUsers > 10)) {
  throw new Error('Set DEV_BATCH_USERS or PROD_BATCH_USERS to an integer from 1 to 10 for the matching load mode.');
}
const parallelBatch = batchMode && (kind === 'load-dev' || stagingLoad);
const doctorSetupOnly = prodLoad && __ENV.HAMI_DOCTOR_SETUP_ONLY === '1';
const timedDevSingle = kind === 'load-dev' && !batchMode && vus === 1 && Boolean(__ENV.HAMI_SINGLE_USER_DURATION);
const liveSlotLoad = prodLoad || stagingLoad || timedDevSingle;
const repeatedLoad = prodLoad || (!batchMode && (stagingLoad || timedDevSingle));
const cyclesPerPatient = prodLoad || steppedLoad ? 1 : repeatedLoad ? 5 : batchMode ? 10 : 1;
const patientCount = batchMode ? batchUsers : vus;
const expectedAppointments = patientCount * cyclesPerPatient;
const pairedFlow = ['paired', 'paired-resume'].includes(kind) || loadFlow;
const loadStage = steppedLoad ? 'booking' : (__ENV.LOAD_STAGE || 'paid');
const checkoutUrl = __ENV.SANDBOX_CHECKOUT_URL;
const registrationGate = __ENV.LOAD_REGISTRATION_GATE;
const registrationGateParams = {timeout:'300s',responseType:'text',tags:{name:'local registration gate',traffic:'helper'}};
let signupDrainUntil;
let loadSlots;
if (loadFlow) {
  const productionUrls = ['https://admin.hami.care/api/v1', 'https://23q4ztb9-8001.inc1.devtunnels.ms/api/v1'];
  const devUrl = 'https://dev.hami.care/api/v1';
  const matchingBase = stagingLoad
    ? /^https:\/\/[a-z0-9.-]+(?::\d+)?\/api\/v1$/i.test(base) && ![...productionUrls, devUrl].includes(base)
    : prodLoad ? productionUrls.includes(base) : base === devUrl;
  if (cloudStaging && (base !== 'https://staging.hami.care/api/v1' || batchMode || __ENV.LOAD_REGISTRATION_GATE || !__ENV.HAMI_STAGING_DOCTOR_EMAILS?.trim())) {
    throw new Error('Cloud staging requires the staging URL, an approved doctor roster and no local registration gate or batch settings.');
  }
  if (steppedProd && (base !== 'https://admin.hami.care/api/v1' || batchMode || registrationGate || (!patientOnly && !__ENV.HAMI_PROD_DOCTOR_EMAILS?.trim()))) {
    throw new Error('Stepped production requires the production URL and no local registration gate or batch settings. Booking mode also requires a doctor roster.');
  }
  if (!matchingBase || vus > (steppedLoad ? 10000 : 1000) ||
      !['booking', 'order', 'paid'].includes(loadStage) || (!liveSlotLoad && !batchMode && !__ENV.LOAD_SLOTS_FILE) ||
      (loadStage === 'paid' && !doctorSetupOnly && !/^(?:https:\/\/[^\s@]+|http:\/\/127\.0\.0\.1:\d+\/checkout)$/.test(checkoutUrl || ''))) {
    throw new Error('Load mode requires its matching URL, 1–1000 VUs, a slot file on dev, and a sandbox checkout URL in paid mode.');
  }
}
if (loadFlow && !liveSlotLoad && !batchMode) {
  loadSlots = JSON.parse(open(__ENV.LOAD_SLOTS_FILE));
  const seen = new Set();
  if (!Array.isArray(loadSlots) || loadSlots.length < vus) {
    throw new Error('Provide one future appointment timestamp per VU in LOAD_SLOTS_FILE.');
  }
  for (let i = 0; i < vus; i++) {
    const slot = loadSlots[i];
    const stamp = Date.parse(slot);
    const key = profiles[i % profiles.length] + ':' + stamp;
    if (typeof slot !== 'string' || !/(?:Z|[+-]\d{2}:\d{2})$/.test(slot) ||
        !Number.isFinite(stamp) || stamp <= Date.now() || seen.has(key)) {
      throw new Error('Invalid or duplicate doctor slot at row ' + (i + 1) + '.');
    }
    seen.add(key);
  }
}
const paid = new Counter('payments_verified');
const orders = new Counter('payment_orders_created');
let loadPatientToken;
let loadProfile;
const selection = __ENV.TEST_JOURNEY;
const journeys = (pairedFlow || approvalFlow) ? (selection ? [selection] : profiles) : [kind];
if (selection && (!approvalFlow || !profiles.includes(selection))) {
  throw new Error('TEST_JOURNEY is only supported for approval flows and must be child, adult, or women.');
}
if (approvalFlow && (vus !== 1 || base !== 'https://dev.hami.care/api/v1')) {
  throw new Error('Doctor approval flows require VUS=1 and the dev API URL.');
}

let onboarding;
const onboardingFiles = {};
if (kind === 'doctor-onboard') {
  if (!__ENV.DOCTOR_ONBOARD_CONFIG) throw new Error('Set DOCTOR_ONBOARD_CONFIG to an approved dev fixture JSON file.');
  onboarding = JSON.parse(open(__ENV.DOCTOR_ONBOARD_CONFIG));
  for (const name of journeys) {
    const steps = onboarding[name];
    if (!Array.isArray(steps) || steps.length !== 5 ||
        !steps.every((entry, index) => entry.step === index + 1 && Boolean(entry.body) !== Boolean(entry.files))) {
      throw new Error('Provide five ordered registration steps, each with body or files, for ' + name + '.');
    }
    for (const entry of steps) {
      for (const file of Object.values(entry.files || {})) {
        onboardingFiles[file.path] = open(file.path, 'b');
      }
    }
  }
}

if (!/^https?:\/\/[^/?#@]+\/api\/v1$/.test(base) ||
    (!paymentFlow && (!/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(domain) || !password ||
      !/^[a-z0-9-]{1,24}$/i.test(runId))) || !Number.isInteger(vus) || vus < 1 ||
    !Number.isFinite(spread) || spread < 0 || !['paired', 'doctor-only', 'doctor-register', 'doctor-prepare', 'doctor-onboard', 'paired-resume', 'payment-order', 'payment-verify', 'load-dev', 'load-prod', 'load-staging'].includes(kind)) {
  throw new Error('Set BASE_URL, TEST_EMAIL_DOMAIN, TEST_PASSWORD, RUN_ID, and valid VUS, SPREAD_SECONDS and FLOW.');
}
if (paymentFlow) {
  if (base !== 'https://dev.hami.care/api/v1' || vus !== 1 || !__ENV.PATIENT_TOKEN) {
    throw new Error('Payment flows require the dev API URL, VUS=1 and the booking patient PATIENT_TOKEN.');
  }
  if (kind === 'payment-order' && !__ENV.APPOINTMENT_ID) {
    throw new Error('Set APPOINTMENT_ID to an accepted appointment.');
  }
  if (kind === 'payment-verify') {
    buildRazorpayVerificationPayload(
      __ENV.PAYMENT_ORDER_ID, __ENV.PAYMENT_ID, __ENV.HAMI_RAZORPAY_SIGNATURE || __ENV.PAYMENT_SIGNATURE,
    );
  }
}
if (!['approved', 'new'].includes(config.doctor.mode)) {
  throw new Error('Set doctor.mode to approved or new.');
}
if (kind === 'doctor-only' && config.doctor.mode !== 'new') {
  throw new Error('The doctor-only flow requires doctor.mode=new.');
}
if (kind === 'paired' && config.doctor.mode === 'approved' &&
    !(__ENV.DOCTOR_TOKEN || (__ENV.DOCTOR_EMAIL && __ENV.DOCTOR_PASSWORD))) {
  throw new Error('Set DOCTOR_TOKEN or DOCTOR_EMAIL and DOCTOR_PASSWORD for an approved test doctor.');
}
if (pairedFlow) {
  if (!['GENERAL', 'ILLNESS', 'VACCINATION'].includes(config.appointment.body.consultationType)) {
    throw new Error('Set appointment.body.consultationType to GENERAL, ILLNESS, or VACCINATION.');
  }
}

export const options = {
  scenarios: doctorSetupOnly ? {
    doctor_setup: { executor: 'shared-iterations', vus: 1, iterations: 1 },
  } : batchMode ? {
    [prodLoad ? 'prod_batch' : stagingLoad ? 'staging_batch' : 'dev_batch']: { executor: 'per-vu-iterations', vus: patientCount, iterations: 1, maxDuration: '5h' },
  } : loadFlow ? {
    [prodLoad ? 'prod_load' : stagingLoad ? 'staging_load' : 'dev_load']: {
      ...(vus === 1 && __ENV.HAMI_SINGLE_USER_DURATION ? {
        executor: 'constant-vus', vus: 1, duration: __ENV.HAMI_SINGLE_USER_DURATION, gracefulStop: '0s',
      } : {
      executor: 'ramping-vus', startVUs: 0,
      stages: prodLoad ? [
        { duration: '3m', target: Math.ceil(vus * 0.2) },
        { duration: '4m', target: Math.ceil(vus * 0.5) },
        { duration: '5m', target: vus },
        { duration: '10m', target: vus },
        { duration: '2m', target: 0 },
      ] : [
        { duration: '2m', target: Math.ceil(vus * 0.1) },
        { duration: '3m', target: Math.ceil(vus * 0.5) },
        { duration: '5m', target: vus },
        { duration: '15m', target: vus },
        { duration: '2m', target: 0 },
      ],
      }),
    },
  } : {
    journey: {
      executor: 'per-vu-iterations',
      vus,
      iterations: 1,
      maxDuration: __ENV.MAX_DURATION || '30m',
    },
  },
  ...(loadFlow ? { setupTimeout: repeatedLoad && !doctorSetupOnly ? '20m' : '5m' } : {}),
  discardResponseBodies: true,
  thresholds: doctorSetupOnly ? { checks: ['rate==1'] } : loadFlow ? {
    checks: ['rate>0.99'],
    'http_req_duration{traffic:backend}': ['min>=0'],
    ...(!patientOnly ? { 'http_req_duration{name:POST /user/appointments}': ['p(95)<2000'] } : {}),
    ...(reusePatients ? { patient_logins: ['count==' + patientCount] } : batchMode || repeatedLoad ? { patient_signups: ['count==' + patientCount] } : {}),
    flows_completed: ['count==' + patientCount],
    ...(!patientOnly ? { appointments_accepted: ['count==' + expectedAppointments] } : {}),
    ...(loadStage !== 'booking' ? { payment_orders_created: ['count==' + expectedAppointments] } : {}),
    ...(loadStage === 'paid' ? { payments_verified: ['count==' + expectedAppointments] } : {}),
  } : {
    checks: ['rate==1'],
    flows_completed: ['count==' + vus * journeys.length],
    ...(pairedFlow ? { appointments_accepted: ['count==' + vus * journeys.length] } : {}),
  },
};

function valueAt(value, path) {
  return path.split('.').reduce((node, field) => node == null ? undefined : node[field], value);
}

function extract(body, field) {
  const candidates = config.responsePaths[field];
  for (const path of candidates || []) {
    const value = valueAt(body, path);
    if ((typeof value === 'string' && value) || typeof value === 'number') return String(value);
  }
  throw new Error('Could not extract ' + field + '. Set responsePaths.' + field + ' from the actual response.');
}

function redact(message, secrets) {
  const stripped = String(message).replace(/[\r\n]+/g, ' ');
  return secrets.reduce((text, value) => value ? text.split(String(value)).join('[redacted]') : text,
    stripped).slice(0, 200);
}

function logApiResult(route, response) {
  if (__ENV.HAMI_STEP_LOGS === '0') return;
  console.log(route + ' | ' + (response.status ? 'HTTP ' + response.status : 'No HTTP response'));
}
function api(method, pathPattern, step, input = {}) {
  if (steppedProd && !reusePatients && exec.vu.idInTest > 0) thinkTime();
  if (!catalog.has(method + ' ' + pathPattern)) throw new Error(step + ': operation missing from Swagger catalog');
  const path = pathPattern.replace(/\{([^{}]+)\}/g, (_, field) => {
    const value = (input.path || {})[field];
    if (!value) throw new Error(step + ': missing path value ' + field);
    return encodeURIComponent(value);
  });
  const queryPairs = Object.entries(input.query || {}).map(([field, value]) =>
    encodeURIComponent(field) + '=' + encodeURIComponent(value));
  const headers = {};
  if (input.token) headers.Authorization = 'Bearer ' + input.token;
  if (input.body !== undefined) headers['Content-Type'] = 'application/json';
  const payload = input.multipart || (input.body === undefined ? null : JSON.stringify(input.body));
  const tags = {name:method + ' ' + pathPattern, step, traffic:'backend'};
  const response = http.request(method, base + path + (queryPairs.length ? '?' + queryPairs.join('&') : ''),
    payload, {
      headers, redirects: 0, responseType: 'text', tags,
      ...(input.expectedConflict ? {responseCallback:http.expectedStatuses({min:200,max:299},409)} : {}),
      ...(input.doctorCredentialProbe ? {responseCallback:http.expectedStatuses({min:200,max:299},401)} : {}),
    });

  logApiResult(method + ' ' + pathPattern, response);
  let body = null;
  try { body = response.json(); } catch (_) { /* Status checks cover non-JSON failures. */ }
  const unauthorizedProbe = input.doctorCredentialProbe && response.status === 401;
  const passed = check(response, {
    [step + (input.doctorCredentialProbe ? ' handled' : ' succeeds')]: (r) =>
      (r.status >= 200 && r.status < 300 && body?.status !== false) ||
      (r.status === 409 && input.expectedConflict && body?.message === input.expectedConflict) ||
      Boolean(unauthorizedProbe),
  });
  if (loadFlow) {
    backendErrors.add(!passed, {...tags, status:String(response.status)});
    const sentBytes = input.multipart
      ? Object.values(payload).reduce((total, field) => total + utf8Bytes(field?.data ?? field), 0)
      : utf8Bytes(payload);
    backendSent.add(sentBytes, tags);
    backendReceived.add(utf8Bytes(response.body), tags);
  }
  if (!passed || unauthorizedProbe) {
    const sent = input.body || {};
    const message = body && typeof body.message === 'string'
      ? redact(body.message, [sent.email, sent.password, sent.otp, sent.signature, input.token, password]) : '';
    const otpRequest = ['/signup', '/verify_otp', '/doctor/signup', '/doctor/verify_otp'].includes(pathPattern);
    let context = '';
    let retryAfterSeconds;
    if (loadFlow && response.status === 429 && otpRequest) {
      const retryAfter = body?.data?.retryAfterSeconds ?? body?.data?.retryAfter ??
        response.headers?.['Retry-After'];
      if (/^\d{1,8}$/.test(String(retryAfter))) retryAfterSeconds = Number(retryAfter);
      else if (typeof retryAfter === 'string' && Number.isFinite(Date.parse(retryAfter))) {
        retryAfterSeconds = Math.max(0, Math.ceil((Date.parse(retryAfter) - Date.now()) / 1000));
      }
      const code = body?.code;
      const requestId = response.headers?.['X-Request-Id'] || response.headers?.['X-Correlation-Id'];
      const fields = [];
      if (typeof sent.email === 'string' && /^k6-[a-z0-9-]+@[a-z0-9.-]+$/i.test(sent.email)) {
        fields.push('testEmail=' + sent.email);
      }
      if (typeof code === 'string' && /^[A-Z0-9_]{1,60}$/.test(code)) fields.push('code=' + code);
      if (retryAfterSeconds !== undefined) fields.push('retryAfterSeconds=' + retryAfterSeconds);
      if (typeof requestId === 'string' && /^[a-z0-9_-]{1,100}$/i.test(requestId)) {
        fields.push('requestId=' + requestId);
      }
      if (fields.length) context = ' [' + fields.join(', ') + ']';
    }
    const error = new Error(step + ' returned HTTP ' + response.status + (message ? ' — ' + message : '') + context);
    error.httpStatus = response.status;
    error.retryAfterSeconds = retryAfterSeconds;
    throw error;
  }
  return body;
}

function approvalDoctorEmail(profile) {
  const emailDomain = kind === 'doctor-prepare' ? domain :
    __ENV.APPROVED_DOCTOR_EMAIL_DOMAIN || (runId === '20261210-141725' ? 'analogue.com' : domain);
  return ['k6', runId, 'doctor', profile].join('-') + '@' + emailDomain;
}

function requestOtpStep(path, step, body) {
  const retries = completionMode ? 3 : batchMode ? (stagingLoad ? 5 : 1) : 0;
  for (let attempt = 0; ; attempt++) {
    try {
      return api('POST', path, step, {body});
    } catch (error) {
      if (error.httpStatus !== 429 || attempt >= retries ||
          (!stagingLoad && !Number.isFinite(error.retryAfterSeconds))) throw error;
      const seconds = signupCooldown(error);
      console.warn(error.message + ' — waiting ' + seconds + ' seconds before retrying the same request.');
      sleep(seconds);
    }
  }
}

function extractSignupOtp(response, label) {
  const configured = config.responsePaths.otp || [];
  const paths = [...new Set([...configured, 'data.otp', 'otp', 'data.otpCode', 'otpCode',
    'data.otp_code', 'otp_code', 'data.verificationCode', 'verificationCode',
    'data.verification_code', 'verification_code', 'data.otp.code', 'otp.code'])];
  for (const path of paths) {
    const otp = valueAt(response, path);
    if ((typeof otp === 'string' || typeof otp === 'number') && /^\d{4,10}$/.test(String(otp))) {
      return String(otp);
    }
  }
  const keys = value => Object.keys(value && typeof value === 'object' ? value : {})
    .filter(key => /^[a-zA-Z_][a-zA-Z_0-9]{0,39}$/.test(key)).slice(0,20).join(', ') || '(none)';
  throw new Error(label + ' signup succeeded, but no OTP was returned in the JSON. ' +
    'Check the test inbox or use a server-approved OTP fixture. Response keys: ' + keys(response) +
    '; data keys: ' + keys(response?.data) + '.');
}
function registerAndVerify(role, profile, fixedEmail, userNumber = exec.vu.idInTest) {
  const doctor = role === 'doctor';
  const label = profile ? role + ' ' + profile : role;
  const prefix = doctor ? '/doctor' : '';
  const email = fixedEmail || (completionMode && !doctor ? 'user' + runId + String(userNumber).padStart(5, '0') + '@gmail.com' : ['k6', runId, role, profile || null, userNumber, Math.random().toString(36).slice(2, 9)].filter(Boolean).join('-') + '@' + domain);
  const registration = requestOtpStep(prefix + '/signup', label + ' signup', {
      email,
      password,
      name: doctor ? 'Test Doctor' : batchMode
        ? batchPatientNames[userNumber - 1] + ' ' + userNumber
        : 'Test Patient',
      gender: doctor ? config.doctor.signupGender : config.patient.signupGender,
      ...(doctor && config.doctor.sendConfirmPassword ? { confirmPassword: password } : {}),
  });
  if (!doctor && (batchMode || repeatedLoad)) {
    patientSignups.add(1);
  }
  const otp = extractSignupOtp(registration, label);
  requestOtpStep(prefix + '/verify_otp', label + ' verify OTP', { email, otp, device: 'android' });
  return email;
}

function registerAndLogin(role, profile, fixedEmail, userNumber = exec.vu.idInTest) {
  const email = registerAndVerify(role,profile,fixedEmail,userNumber);
  const prefix = role === 'doctor' ? '/doctor' : '';
  const label = profile ? role + ' ' + profile : role;
  return extract(api('POST', prefix + '/login', label + ' login', {
    body: { email, password, device: 'android' },
  }), 'accessToken');
}

function loginApprovedDoctor(profileName, email) {
  const login = (address, step) => extract(api('POST', '/doctor/login', step, {
    doctorCredentialProbe:true,
    body: {email:address, password, device:'android'},
  }), 'accessToken');
  try {
    return login(email, 'approved ' + profileName + ' doctor login');
  } catch (error) {
    if (error.httpStatus !== 401) throw error;
  }

  const replacement = 'k6-replacement-doctor-' + sha256(base + ':' + email, 'hex').slice(0,16) + '@gmail.com';
  let token;
  try {
    token = login(replacement, 'replacement ' + profileName + ' doctor login');
  } catch (error) {
    if (error.httpStatus !== 401) throw error;
    console.warn('Approved doctor login returned HTTP 401. Registering replacement: ' + replacement);
    token = registerAndLogin('doctor', profileName, replacement, 1);
  }

  const initial = api('GET', '/doctor/register', 'check replacement doctor approval', {token});
  if (isDoctorApproved(initial)) return token;
  const registration = saveDoctorRegistration(token, 'replacement ' + profileName,
    replacementRegistrationSteps(replacement), initial);
  if (isDoctorApproved(registration)) return token;
  throw new Error('Replacement doctor registration submitted and waiting for manual admin approval: ' + replacement);
}
function openDoctorSession(profileName, approvedEmail, useRosterOnly = false) {
  let token;
  if (kind === 'paired-resume' || loadFlow) {
    token = useRosterOnly
      ? extract(api('POST', '/doctor/login', 'roster ' + profileName + ' login', {
        body: {email:approvedEmail,password,device:'android'},
      }), 'accessToken')
      : loginApprovedDoctor(profileName, approvedEmail || approvalDoctorEmail(profileName));
  } else if (config.doctor.mode === 'new') token = registerAndLogin('doctor', profileName);
  else if (__ENV.DOCTOR_TOKEN) token = __ENV.DOCTOR_TOKEN;
  else token = extract(api('POST', '/doctor/login', 'approved doctor login', {
    body: { email: __ENV.DOCTOR_EMAIL, password: __ENV.DOCTOR_PASSWORD, device: 'android' },
  }), 'accessToken');

  if (prodLoad || cloudStaging || (kind === 'load-dev' && useRosterOnly)) {
    const registration = api('GET', '/doctor/register', 'check test doctor approval', {token});
    if (!isDoctorApproved(registration)) throw new Error(approvedEmail + ' is awaiting admin approval.');
  }
  const profile = api('GET', '/doctor/profile', 'doctor profile', { token });
  api('PATCH', '/doctor/availability', 'doctor goes online', {
    token, body: { ...config.doctor.availability, isOnlineAvailable: true },
  });
  const availability = api('GET', '/doctor/availability', 'doctor availability', { token });
  return { token, profile, availability };
}

function resolveDoctorId(doctor) {
  if (doctor.id) return doctor.id;
  const paths = config.responsePaths.doctorId || [];
  const explicitIds = ['data.doctorId', 'data.doctor_id', 'doctorId', 'doctor_id'];
  for (const [body, candidates] of [[doctor.profile, paths], [doctor.availability, explicitIds]]) {
    for (const path of candidates) {
      const value = valueAt(body, path);
      if ((typeof value === 'string' && value.trim()) || typeof value === 'number') return String(value);
    }
  }
  const keys = (value) => value && typeof value === 'object'
    ? Object.keys(value).filter((key) => /^[a-zA-Z_][a-zA-Z_]{0,38}$/.test(key)).slice(0, 20).join(', ') || '(none)'
    : '(none)';
  throw new Error('Could not extract doctorId before appointment booking. Doctor profile keys: ' +
    keys(doctor.profile) + '. data keys: ' + keys(doctor.profile?.data) + '. Values were omitted.');
}
function addProfile(token, name, patientNumber) {
  const profileDetails = {...config.patient.profile};
  if (batchMode && patientNumber) {
    const [firstName, ...lastName] = batchPatientNames[patientNumber - 1].split(' ');
    profileDetails.firstName = firstName;
    profileDetails.lastName = lastName.join(' ') + ' ' + patientNumber;
  }
  api('PATCH', '/user/profile', 'update ' + name + ' patient profile', { token, body: profileDetails });
  api('GET', '/user/profile', 'read ' + name + ' patient profile', { token });
  if (name === 'women') {
    const parent = api('GET', '/user/self', 'read parent profile', { token });
    const id = extract(api('POST', '/user/womens-health/profiles/adults', 'add womens-health profile', {
      token, body: config.patient.women,
    }), 'womenId');
    return { name, token, id, bookingId: extract(parent, 'parentId'), bookingProfile: parent };
  }

  const child = name === 'child';
  const path = child ? '/user/child' : '/user/elder';
  const created = api('POST', path, 'add ' + name, {
    token, body: config.patient[name],
  });
  const id = extract(created, child ? 'childId' : 'adultId');
  const records = api('GET', path, 'list ' + name + ' profiles', { token });
  const bookingProfile = listedProfile(records, child ? 'children' : 'adults', id) || created;
  return { name, token, id, bookingId: id, bookingProfile };
}
function childOrDependent(profile) {
  return profile.name === 'child' ? { childId: profile.id } : { dependentId: profile.id };
}

function listedProfile(body, field, createdId) {
  for (const path of config.responsePaths[field]) {
    const records = path ? valueAt(body, path) : body;
    if (!Array.isArray(records)) continue;
    const match = records.find((record) =>
      [record?.id, record?._id, record?.childId, record?.elderId, record?.dependentId]
        .some((id) => id != null && String(id) === createdId));
    if (match) return match;
  }
  return undefined;
}

function parseAvailableSlots(body, isoDate, offset, label, timezone) {
  const slots = config.responsePaths.slots
    .map((path) => path ? valueAt(body, path) : body).find(Array.isArray);
  if (!slots) throw new Error(label + 'slot list missing. Check responsePaths.slots.');
  const available = new Set();
  for (const entry of slots) {
    if (entry?.available === false || entry?.isAvailable === false ||
        entry?.booked === true || entry?.isBooked === true ||
        (entry?.status && !['available', 'open', 'free'].includes(String(entry.status).toLowerCase()))) continue;
    let start = typeof entry === 'string' ? entry :
      config.responsePaths.slotStart.map((path) => valueAt(entry, path)).find((value) => typeof value === 'string');
    if (typeof start === 'string' && /^\d{2}:\d{2}$/.test(start)) {
      if (!offset) throw new Error(label + 'unsupported slot timezone: ' + timezone);
      start = isoDate + 'T' + start + ':00' + offset;
    }
    if (typeof start !== 'string' || !/T.*(?:Z|[+-]\d{2}:?\d{2})$/i.test(start)) continue;
    const time = Date.parse(start);
    if (time > Date.now()) available.add(time);
  }
  return [...available];
}
function chooseSlot(token, doctorId, usedSlots, label, timezone, reservedSlot) {
  const now = Date.now();
  const offset = { 'Asia/Kolkata': '+05:30', 'Asia/Calcutta': '+05:30', UTC: 'Z' }[timezone];
  const localNow = now + (offset === '+05:30' ? 19800000 : 0);
  for (let day = 0; day < (reservedSlot ? 1 : 7); day++) {
    const isoDate = new Date(reservedSlot ? Date.parse(reservedSlot) + (offset === '+05:30' ? 19800000 : 0) : localNow + day * 86400000).toISOString().slice(0, 10);
    const date = isoDate.split('-').reverse().join('/');
    const body = api('GET', '/user/doctors/{doctorId}/slots', label + 'check doctor slots', {
      token, path: { doctorId }, query: { date },
    });
    const available = new Set(parseAvailableSlots(body, isoDate, offset, label, timezone)
      .filter((time) => !usedSlots.has(time) && (!reservedSlot || time === Date.parse(reservedSlot))));
    if (available.size) {
      const choices = [...available];
      return choices[Math.floor(Math.random() * choices.length)];
    }
  }
  throw new Error(label + (reservedSlot ? 'allocated slot is unavailable.' : 'no unused future slot returned for the next seven days.'));
}
function responseString(body, paths) {
  return paths.map((path) => valueAt(body, path))
    .find((value) => typeof value === 'string' && value.trim());
}

function appointmentAcceptAction(details) {
  const explicit = responseString(details, ['data.appointment.acceptAction', 'data.acceptAction', 'acceptAction']);
  if (explicit) return explicit;
  const paths = ['data.appointment.availableActions', 'data.availableActions', 'availableActions',
    'data.appointment.actions', 'data.actions', 'actions'];
  for (const path of paths) {
    const actions = valueAt(details, path);
    if (!Array.isArray(actions)) continue;
    for (const action of actions) {
      if (typeof action === 'string' && action.toLowerCase() === 'accept') return action;
      if (action?.enabled !== false && [action?.action, action?.name, action?.label, action?.value]
        .some((value) => typeof value === 'string' && value.toLowerCase() === 'accept')) {
        const value = responseString(action, ['value', 'action', 'name']);
        if (value) return value;
      }
    }
  }
  if (config.appointment.acceptAction) return config.appointment.acceptAction;
  throw new Error('Appointment details did not advertise an accept action.');
}
function addIllness(token, profile) {
  return extract(api('POST', '/user/illnesses', profile.name + ' add illness', {
    token, body: { ...config.illness, ...childOrDependent(profile), startedAt: new Date().toISOString() },
  }), 'illnessId');
}

function addSymptom(token, profile) {
  api('POST', '/user/illnesses/{illnessId}/symptoms', profile.name + ' add symptom', {
    token, path: { illnessId: profile.illnessId },
    body: { ...config.symptom, startedAt: new Date().toISOString() },
  });
}

function bookAppointment(token, doctorId, profile, usedSlots, timezone, reservedSlot) {
  const label = profile.name + ' ';
  const dependentType = responseString(profile.bookingProfile, [
    'dependentType', 'type', 'data.self.dependentType', 'data.self.type',
    'data.profile.dependentType', 'data.profile.type', 'data.dependentType', 'data.type',
    'data.child.dependentType', 'data.child.type', 'data.elder.dependentType', 'data.elder.type',
  ]) || config.dependentTypes?.[profile.name];
  const slot = chooseSlot(token, doctorId, usedSlots, label, timezone, reservedSlot);
  const appointmentId = extract(api('POST', '/user/appointments', label + 'book appointment', {
    token,
    body: {
      ...config.appointment.body,
      ...(profile.name === 'child' ? { childId: profile.bookingId } : { dependentId: profile.bookingId }),
      ...(dependentType ? { dependentType } : {}),
      ...((profile.generalConsultation || ['women','self'].includes(profile.name))
        ? { consultationType: 'GENERAL', consultationReason: 'GENERAL' }
        : { illnessId: profile.illnessId }),
      doctorId, scheduledAt: new Date(slot).toISOString(),
    },
  }), 'appointmentId');
  usedSlots.add(slot);
  return appointmentId;
}

function acceptAppointment(doctor, profile) {
  const label = profile.name + ' ';
  const path = { id: profile.appointmentId };
  const details = api('GET', '/doctor/appointment/details/{id}', label + 'doctor sees booking', {
    token: doctor.token, path,
  });
  api('PATCH', '/doctor/appointments/{id}', label + 'doctor accepts appointment', {
    token: doctor.token, path, query: { action: appointmentAcceptAction(details) },
  });
  accepted.add(1, { profile: profile.name });
}
function isDoctorApproved(record) {
  const registration = String(record?.data?.registrationStatus || '').toUpperCase();
  const verification = String(record?.data?.verificationStatus || '').toUpperCase();
  return registration === 'APPROVED' || ['APPROVED','VERIFIED'].includes(verification);
}

function saveDoctorRegistration(token, label, steps, initial) {
  const submitted = record => record?.data?.registrationStatus === 'SUBMITTED' || isDoctorApproved(record);
  if (submitted(initial)) return initial;

  const completedSteps = new Set((initial?.data?.completedSteps || []).map(Number));
  for (const [index, input] of steps.entries()) {
    const step = index + 1;
    if (!completedSteps.has(step)) {
      api('PATCH', '/doctor/register', label + ' save registration step ' + step, {
        token, query:{step}, ...input,
      });
    }
  }
  let registration = api('GET', '/doctor/register', label + ' read completed registration', {token});
  if (!submitted(registration)) {
    api('PATCH', '/doctor/register', label + ' submit registration', {token, query:{submit:'true'}});
    registration = api('GET', '/doctor/register', label + ' verify submitted registration', {token});
  }
  if (!submitted(registration)) throw new Error(label + ' doctor registration is not submitted.');
  return registration;
}

function replacementRegistrationSteps(email) {
  const sample = sha256(email, 'hex');
  const fixtureId = String(parseInt(sample.slice(0,8),16) % 10000000).padStart(7,'0');
  const name = 'QA Test Doctor ' + sample.slice(0,6);
  const bankAccount = '00000' + fixtureId;
  const document = http.file(doctorTestDocument,'hami-test-document.png','image/png');
  return [
    {body:{fullName:name,email,gender:'male',dob:'1990-01-01',mobile_number:'600'+fixtureId}},
    {body:{specialization:'General Medicine',yearsOfExperience:5,medicalRegistration:'QA-'+sample.slice(0,12),
      hospitalClinicName:'Hami QA Test Clinic',about:'Synthetic QA doctor profile.',languages:['English']}},
    {body:{address:'QA test address',city:'Bengaluru',state:'Karnataka',pincode:'560001'}},
    {multipart:{aadhaarDocument:document,medicalLicense:document}},
    {body:{accountHolderName:name,bankName:'QA Test Bank',accountNumber:bankAccount,
      confirmAccountNumber:bankAccount,ifsc:'TEST0000001'}},
  ];
}

function submitDoctorRegistration(name) {
  const email = approvalDoctorEmail(name);
  const token = extract(api('POST', '/doctor/login', name + ' doctor login for registration', {
    body:{email,password,device:'android'},
  }), 'accessToken');
  const initial = api('GET', '/doctor/register', name + ' read registration', {token});
  const steps = onboarding[name].map(entry => {
    if (!entry.files) return {body:entry.step === 1 ? {...entry.body,email} : entry.body};
    const multipart = {...entry.fields};
    for (const [field,file] of Object.entries(entry.files)) {
      multipart[field] = http.file(onboardingFiles[file.path],file.name,file.contentType);
    }
    return {multipart};
  });
  const registration = saveDoctorRegistration(token,name,steps,initial);
  console.log('Registration status [' + name + ']: ' + registration.data.registrationStatus + ' — ' + email);
}

function buildRazorpayVerificationPayload(orderId, explicitPaymentId, explicitSignature) {
  if (!orderId || !explicitPaymentId) {
    throw new Error('Provide the order ID and payment ID from the same completed Razorpay Test Mode checkout.');
  }
  if (explicitSignature) return {orderId, paymentId:explicitPaymentId, signature:explicitSignature};
  const testSecret = __ENV.RAZORPAY_TEST_SECRET;
  if (!testSecret || testSecret === 'your_razorpay_test_secret_here') {
    throw new Error('Set RAZORPAY_TEST_SECRET in .env and load .env before running k6, or provide the checkout signature.');
  }
  return {
    orderId,
    paymentId:explicitPaymentId,
    signature:crypto.hmac('sha256', testSecret, orderId + '|' + explicitPaymentId, 'hex'),
  };
}

function runPayment() {
  const token = __ENV.PATIENT_TOKEN;
  if (kind === 'payment-order') {
    const response = api('POST', '/user/appointments/{id}/order', 'create appointment payment order', {
      token, path: { id: __ENV.APPOINTMENT_ID },
    });
    const orderId = responseString(response, ['data.orderId', 'data.razorpayOrderId',
      'data.order.id', 'data.id', 'orderId', 'order.id', 'id']);
    if (!orderId) throw new Error('The order API succeeded but no order ID was found. Inspect the existing order before retrying.');
    console.log('Sandbox order ID: ' + orderId);
  } else {
    api('POST', '/user/payments/verify', 'verify sandbox payment', {
      token, body:buildRazorpayVerificationPayload(
        __ENV.PAYMENT_ORDER_ID, __ENV.PAYMENT_ID, __ENV.HAMI_RAZORPAY_SIGNATURE || __ENV.PAYMENT_SIGNATURE,
      ),
    });
  }
}
function addPatientModules(token, profile, cycle) {
  const unavailable = runQuickLogs(api, token, profile);
  if (unavailable) {
    quickLogFormsUnavailable.add(1, {journey:profile.name});
    console.warn(unavailable);
  }
  const receipt = http.file(financeReceipt, 'hami-qa-receipt.png', 'image/png');
  const label = runId + '-' + profile.id + (cycle === undefined ? '' : '-cycle-' + (cycle + 1));
  runFinance(api, token, receipt, label, cycle > 0);
}

function runPatientJourney(name) {
  const token = registerAndLogin('patient', name);
  const doctor = openDoctorSession(name);
  const profile = addProfile(token, name);
  addPatientModules(token, profile);
  if (name !== 'women') {
    profile.illnessId = addIllness(token, profile);
    addSymptom(token, profile);
  }
  const doctorId = kind === 'paired' && config.doctor.mode === 'approved' && __ENV.DOCTOR_ID
    ? __ENV.DOCTOR_ID : resolveDoctorId(doctor);
  profile.appointmentId = bookAppointment(token, doctorId, profile, new Set(), doctor.availability?.data?.timezone);
  acceptAppointment(doctor, profile);
}

const productionDoctors = Array.from({ length: 10 }, (_, index) =>
  'k6-prod-20261210-172615-doctor-' + String(index + 1).padStart(2, '0') + '@analogue.com');

function collectDoctorSlots(token, doctor, needed, email) {
  const doctorId = resolveDoctorId(doctor);
  const timezone = doctor.availability?.data?.timezone;
  const offset = { 'Asia/Kolkata': '+05:30', 'Asia/Calcutta': '+05:30', UTC: 'Z' }[timezone];
  if (!offset) throw new Error('Unrecognized timezone for ' + email);
  const localNow = Date.now() + (offset === '+05:30' ? 19800000 : 0);
  const pool = new Set();
  const searchDays = steppedProd ? 75 : repeatedLoad ? 60 : 35;
  for (let day = 1; day <= searchDays && pool.size < needed; day++) {
    const isoDate = new Date(localNow + day * 86400000).toISOString().slice(0, 10);
    const body = api('GET', '/user/doctors/{doctorId}/slots', 'find test slots', {
      token, path: { doctorId }, query: { date: isoDate.split('-').reverse().join('/') },
    });
    for (const time of parseAvailableSlots(body, isoDate, offset, email + ' ', timezone)) pool.add(time);
  }
  if (!steppedLoad && pool.size < needed) throw new Error(email + ' offers ' + pool.size + ' distinct slots, but needs ' + needed + '.');
  const slots = [...pool];
  for (let i = slots.length - 1; i > 0; i--) {
    const other = Math.floor(Math.random() * (i + 1));
    [slots[i], slots[other]] = [slots[other], slots[i]];
  }
  return slots.slice(0, needed).map((time) => new Date(time).toISOString());
}

function signupCooldown(error) {
  return Number.isFinite(error.retryAfterSeconds) ? error.retryAfterSeconds + 1 : 60;
}

function patientForSlotDiscovery() {
  if (reusePatients) {
    existingLoginAttempts.add(1);
    const token = extract(api('POST', '/login', 'existing patient login for slot discovery', {
      body:{email:patientAccounts[0],password,device:'android'},
    }), 'accessToken');
    patientLogins.add(1);
    return {token,index:0};
  }
  for (let index = 0; index < (batchMode ? patientCount : 1); index++) {
    const name = profiles[index % profiles.length];
    try {
      return {token:registerAndLogin('patient', name, undefined, index + 1), index};
    } catch (error) {
      if (!batchMode || error.httpStatus !== 429 || index + 1 >= patientCount) throw error;
      failed.add(1, {journey:name});
      const cooldown = signupCooldown(error);
      console.warn('Patient ' + (index + 1) + ' setup: ' + error.message +
        ' — waiting ' + cooldown + ' seconds before attempting the next patient.');
      sleep(cooldown);
    }
  }
}
function setupLoadWithLiveSlots() {
  const stagingEmails = stagingLoad && __ENV.HAMI_STAGING_DOCTOR_EMAILS
    ? [...new Set(__ENV.HAMI_STAGING_DOCTOR_EMAILS.split(',').map(email => email.trim()).filter(Boolean))]
    : null;
  const productionRoster = __ENV.HAMI_PROD_DOCTOR_EMAILS
    ? [...new Set(__ENV.HAMI_PROD_DOCTOR_EMAILS.split(',').map(email => email.trim()).filter(Boolean))]
    : productionDoctors;
  const devEmail = kind === 'load-dev' && __ENV.HAMI_DEV_DOCTOR_EMAIL?.trim();
  const roster = prodLoad ? productionRoster : stagingEmails || (devEmail ? [devEmail] : profiles.map(approvalDoctorEmail));
  const emails = roster.slice(0, prodLoad ? roster.length : batchMode && !stagingEmails ? 1 : patientCount);
  if (!emails.length) throw new Error('No approved test doctor emails are configured for this environment.');
  const singleProductionPatient = prodLoad && patientCount === 1 && !doctorSetupOnly;
  const doctors = [];
  const readyEmails = [];
  const errors = [];
  for (const [i, email] of emails.entries()) {
    try {
      const doctor = openDoctorSession('test doctor ' + (i + 1), email, prodLoad || Boolean(stagingEmails || devEmail));
      const id = resolveDoctorId(doctor);
      doctors.push(steppedLoad ? {
        id, token: doctor.token, availability: {data: {timezone: doctor.availability?.data?.timezone}},
      } : doctor);
      readyEmails.push(email);
      if (singleProductionPatient) break;
    } catch (error) {
      if (!prodLoad) throw error;
      const detail = email + ': ' + error.message;
      errors.push(detail);
      if (singleProductionPatient) console.warn(detail);
    }
  }
  if (errors.length && (!singleProductionPatient || !doctors.length)) throw new Error('Production doctor setup failed:\n' + errors.join('\n'));
  if (doctorSetupOnly) return;
  const seed = patientForSlotDiscovery();
  const firstPatient = seed.token;
  if (steppedLoad) {
    const pools = doctors.map((doctor, index) =>
      collectDoctorSlots(firstPatient, doctor, expectedAppointments, readyEmails[index]));
    const available = pools.reduce((sum, pool) => sum + pool.length, 0);
    bookableSlotsFound.add(available);
    if (available < expectedAppointments) {
      throw new Error('Found ' + available + ' distinct bookable doctor slots across the roster in the next ' + (steppedProd ? 75 : 60) + ' days. Required: ' + expectedAppointments + '.');
    }

    const slots = [];
    const doctorIndexes = [];
    for (let offset = 0; slots.length < expectedAppointments; offset++) {
      for (const [doctorIndex, pool] of pools.entries()) {
        if (slots.length === expectedAppointments) break;
        if (offset < pool.length) {
          slots.push(pool[offset]);
          doctorIndexes.push(doctorIndex);
        }
      }
    }
    return {doctors, slots, doctorIndexes, firstPatient, firstPatientIndex:seed.index};
  }
  const patientsPerDoctor = doctors.map((_, i) => Math.floor((patientCount - 1 - i) / doctors.length) + 1);
  const perDoctor = doctors.map((doctor, i) => collectDoctorSlots(firstPatient, doctor,
    patientsPerDoctor[i] * cyclesPerPatient, readyEmails[i]));
  const slots = Array.from({ length: expectedAppointments }, (_, index) => {
    const patient = index % patientCount;
    const cycle = Math.floor(index / patientCount);
    const doctor = patient % doctors.length;
    return perDoctor[doctor][cycle * patientsPerDoctor[doctor] + Math.floor(patient / doctors.length)];
  });
  return {doctors, slots, firstPatient, firstPatientIndex:seed.index};
}

export function setup() {
  if (patientOnly) return {};
  if (liveSlotLoad || batchMode) return setupLoadWithLiveSlots();
  if (loadFlow) {
    const slots = loadSlots.slice(0, vus);
    for (let group = 0; group < profiles.length; group++) {
      for (let i = group + 3 * Math.floor((slots.length - 1 - group) / 3); i > group; i -= 3) {
        const other = group + 3 * Math.floor(Math.random() * ((i - group) / 3 + 1));
        [slots[i], slots[other]] = [slots[other], slots[i]];
      }
    }
    return { doctors: profiles.map((name) => openDoctorSession(name)), slots };
  }
}

function verifyLoadPayment(token, doctor, profile) {
  if (loadStage === 'booking') return;
  const path = { id: profile.appointmentId };
  const order = api('POST', '/user/appointments/{id}/order', 'create load payment order', {token, path});
  orders.add(1, { profile: profile.name });
  if (loadStage === 'order') return;
  const data = order.data || order;
  const nested = data.order || data.razorpayOrder || data;
  const key = data.keyId || data.razorpayKeyId || data.razorpayKey || data.key || data.razorpay_key_id;
  const orderId = data.orderId || data.razorpayOrderId || nested.id;
  if (typeof key !== 'string' || !key.startsWith('rzp_test_') || !orderId) {
    exec.test.abort('Order response did not confirm Razorpay Test Mode. Stopping before checkout.');
  }
  const payload = JSON.stringify({
    orderId, keyId: key, amount: nested.amount || data.amount,
    currency: nested.currency || data.currency || 'INR',
  });
  const options = {headers:{'Content-Type':'application/json',Connection:'close'}, redirects:0,
    timeout:'240s', responseType:'text', tags:{name:'sandbox checkout adapter',traffic:'helper'}};
  const started = Date.now();
  let response = http.post(checkoutUrl, payload, options);
  const remaining = 240000 - (Date.now() - started);
  if (checkoutUrl.startsWith('http://127.0.0.1:') && response.status === 0 &&
      response.error_code === 1220 && remaining > 5000) {
    response = http.post(checkoutUrl,payload,{...options,timeout:remaining + 'ms'});
  }
  logApiResult('POST /checkout', response);
  if (response.status === 0) {
    throw new Error('Sandbox checkout transport failed (no HTTP response): ' +
      (response.error || 'unknown transport error') + ' [k6 ' + response.error_code + ']');
  }
  if (response.status !== 200) {
    let reason;
    try { reason = response.json()?.error; } catch (_) { /* Non-JSON adapter error. */ }
    throw new Error('Sandbox checkout adapter HTTP ' + response.status + (reason ? ': ' + reason : ''));
  }
  const receipt = response.json();
  if (receipt.orderId !== orderId || !receipt.paymentId || !receipt.signature) {
    throw new Error('Sandbox checkout adapter did not return a signed receipt for the same order.');
  }
  api('POST', '/user/payments/verify', 'verify load payment', {
    token, body:buildRazorpayVerificationPayload(orderId, receipt.paymentId, receipt.signature),
  });
  const details = api('GET', '/doctor/appointment/details/{id}', 'check paid appointment', {
    token:doctor.token, path,
  });
  if (details.data?.paymentStatus !== 'Paid' || details.data?.status !== 'Confirmed') {
    throw new Error('The API did not confirm the appointment as paid.');
  }
  paid.add(1, { profile: profile.name });
}

const patientReadGroups = [
  ['/user/profile'],
  ['/user/child', '/user/elder'],
  ['/user/quick_logs'],
  ['/user/hami-finance/members','/user/hami-finance/budgets/{month}'],
];
let existingPatientLoggedIn = false;
let existingPatientCompleted = false;
let existingPatientRejected = false;
let existingPatientLoginAttempts = 0;
let existingPatientBookingAttempted = false;
let existingPatientBookingAccepted = false;
let existingPatientFinanceAttempted = false;
let existingPatientFinanceCompleted = false;

function thinkTime() {
  if (!completionMode) sleep(3 + Math.random() * 5);
}

function existingBookingProfile(token) {
  for (const [name, path, listKey] of [
    ['child', '/user/child', 'allChilds'],
    ['adult', '/user/elder', 'allElders'],
  ]) {
    const response = api('GET', path, 'find existing booking profile', {token});
    thinkTime();
    const records = (response.data || response)[listKey];
    const record = Array.isArray(records) && records.find(item => item.id || item._id || item.childId || item.elderId || item.dependentId);
    if (record) {
      const id = String(record.id || record._id || record.childId || record.elderId || record.dependentId);
      return {name, id, bookingId:id, bookingProfile:record, generalConsultation:true};
    }
  }
  const created = api('POST', '/user/child', 'create test booking profile', {token, body:config.patient.child});
  const id = extract(created, 'childId');
  return {name:'child', id, bookingId:id, bookingProfile:created, generalConsultation:true};
}

function runExistingPatient(data, index) {
  if (index >= patientAccounts.length) exec.test.abort('No test account assigned to VU ' + exec.vu.idInTest);
  if (existingPatientRejected || (!loadPatientToken && existingPatientLoginAttempts >= 2)) { sleep(30); return; }

  try {
    if (!existingPatientLoggedIn && data.firstPatientIndex === index && data.firstPatient) {
      loadPatientToken = data.firstPatient;
      existingPatientLoginAttempts = 1;
      existingPatientLoggedIn = true;
      thinkTime();
    }
    if (!loadPatientToken) {
      existingPatientLoginAttempts++;
      existingLoginAttempts.add(1);
      loadPatientToken = extract(api('POST', '/login', 'existing patient login', {
        body:{email:patientAccounts[index], password, device:'android'},
      }), 'accessToken');
      if (!existingPatientLoggedIn) {
        patientLogins.add(1);
        existingPatientLoggedIn = true;
      }
      thinkTime();
    }

    if (!patientOnly && !existingPatientBookingAttempted) {
      existingPatientBookingAttempted = true;
      const profile = existingBookingProfile(loadPatientToken);
      const doctor = data.doctors[data.doctorIndexes[index]];
      thinkTime();
      profile.appointmentId = bookAppointment(loadPatientToken,resolveDoctorId(doctor),profile,new Set(),
        doctor.availability?.data?.timezone,data.slots[index]);
      thinkTime();
      acceptAppointment(doctor,profile);
      existingPatientBookingAccepted = true;
      thinkTime();
    }

    if (!existingPatientFinanceAttempted) {
      existingPatientFinanceAttempted = true;
      const pacedApi = (method, path, step, input) => {
        const response = api(method, path, step, input);
        thinkTime();
        return response;
      };
      const receipt = http.file(financeReceipt, 'hami-qa-receipt.png', 'image/png');
      runFinance(pacedApi, loadPatientToken, receipt, runId + '-existing-' + (index + 1), true);
      existingPatientFinanceCompleted = true;
    }

    // Different users start in different modules and rotate across the modules.
    const group = patientReadGroups[(index + exec.vu.iterationInScenario) % patientReadGroups.length];
    for (const path of group) {
      const params = path.endsWith('/{month}') ? {month:new Date().toISOString().slice(0,7)} : undefined;
      api('GET', path, 'existing patient activity', {token:loadPatientToken,path:params});
      thinkTime();
    }
    if (!existingPatientCompleted && existingPatientFinanceCompleted && (patientOnly || existingPatientBookingAccepted)) {
      completed.add(1, {journey:'existing-patient'});
      existingPatientCompleted = true;
    }
  } catch (error) {
    failed.add(1, {journey:'existing-patient'});
    console.warn('VU ' + exec.vu.idInTest + ': ' + error.message);
    if (error.httpStatus === 401 || error.httpStatus === 403) {
      if (!loadPatientToken) existingPatientRejected = true;
      else loadPatientToken = undefined;
    }
    if (!loadPatientToken && ![0,408,429,500,502,503,504].includes(error.httpStatus)) existingPatientRejected = true;
    // Legacy looping modes may retry a transient failure in a later iteration.
    if (!completionMode) sleep(30 + Math.random() * 30);
  }
}

function runLoadIteration(data, index) {
  if (steppedLoad && !patientOnly && !data.slots[index]) {
    exec.test.abort('No preassigned appointment slot for VU ' + exec.vu.idInTest + '.');
  }
  if (reusePatients) return runExistingPatient(data,index);
  const profileChoices = steppedProd ? steppedProfiles : profiles;
  const profileIndex = index % profileChoices.length;
  const name = profileChoices[profileIndex];
  try {
    if (exec.vu.iterationInScenario === 0) {
      if (registrationGate && !(liveSlotLoad && index === 0)) {
        const gate = http.get(registrationGate, registrationGateParams);
        if (gate.status !== 200) throw new Error('Local signup gate unavailable; signup was skipped.');
        const state = gate.json();
        if (state.closed) {
          if (Date.now() > state.drainUntil) exec.test.abort('Signup quota blocked this run; existing checkouts had time to finish.');
          sleep(2);
          return;
        }
      }
      const doctorIndex = patientOnly ? undefined : steppedLoad ? data.doctorIndexes[index] : liveSlotLoad ? index % data.doctors.length : profileIndex;
      const doctor = patientOnly ? undefined : data.doctors[doctorIndex];
      const token = !patientOnly && liveSlotLoad && index === 0 ? data.firstPatient : registerAndLogin('patient', name);
      const profile = addProfile(token, name);
      if (repeatedLoad) {
        if (steppedLoad) {
          loadPatientToken = token;
          loadProfile = name;
        }
        runPatientCycles(token, profile, doctor, data, index, 'Patient ' + (index + 1) + ' [' + name + ']');
        return;
      }
      addPatientModules(token, profile);
      loadPatientToken = token;
      loadProfile = name;
      if (name !== 'women') {
        profile.illnessId = addIllness(token, profile);
        addSymptom(token, profile);
      }
      const doctorId = resolveDoctorId(doctor);
      profile.appointmentId = bookAppointment(token, doctorId, profile, new Set(),
        doctor.availability?.data?.timezone, data.slots[index]);
      acceptAppointment(doctor, profile);
      verifyLoadPayment(token, doctor, profile);
      completed.add(1, { journey: name });
    } else if (signupDrainUntil && Date.now() > signupDrainUntil) {
      exec.test.abort('Signup quota blocked this run; existing checkouts had time to finish.');
    } else if ((!prodLoad || steppedProd) && loadPatientToken) {
      api('GET', '/user/profile', 'read signed-in patient', {token:loadPatientToken});
      api('GET', {child:'/user/child', adult:'/user/elder', women:'/user/womens-health/profiles'}[loadProfile],
        'read assigned patient profiles', {token:loadPatientToken});
    }
  } catch (error) {
    failed.add(1, {journey:name});
    if (exec.vu.iterationInScenario === 0) console.warn('VU ' + exec.vu.idInTest + ' [' + name + ']: ' + error.message);
    if (/signup|verify OTP/.test(error.message) && /HTTP 429\b/.test(error.message)) {
      if (registrationGate) {
        const gate = http.post(registrationGate, null, registrationGateParams);
        if (gate.status === 200) signupDrainUntil = gate.json().drainUntil;
        else console.warn('Could not close the signup gate; stop this run if new signups continue.');
      } else if (!completionMode) {
        exec.test.abort('OTP rate limit reached. Coordinate a higher test quota before rerunning.');
      }
    }
  }
  if (!completionMode) sleep(2 + Math.random() * 3);
}
function registerBatchPatient(name, userNumber) {
  if (!registrationGate) return registerAndLogin('patient', name, undefined, userNumber);
  const lease = registrationGate + '?reserve=' + userNumber;
  const params = registrationGateParams;
  while (true) {
    const response = http.get(lease, params);
    if (response.status !== 200) throw new Error('Local signup queue unavailable.');
    const state = response.json();
    if (state.closed) throw new Error('The coordinator stopped new signups.');
    if (state.granted) break;
    sleep(Math.max(0.25, Math.min(state.waitSeconds || 1, 15)) + Math.random() * 0.5);
  }
  let cooldown = 0;
  try {
    return registerAndLogin('patient', name, undefined, userNumber);
  } catch (error) {
    if (error.httpStatus === 429) {
      cooldown = signupCooldown(error);
      console.warn('Patient ' + userNumber + ' could not sign up; delaying remaining signups by at least ' +
        cooldown + ' seconds.');
    }
    throw error;
  } finally {
    const released = http.del(lease + '&cooldown=' + cooldown, null, params);
    if (released.status !== 200) throw new Error('Failed to release the local signup queue.');
  }
}

function runStaggeredPatient(data, index) {
  if (index < data.firstPatientIndex) return;
  if (!parallelBatch) {
    const startSeconds = 1 + index * 10;
    const delay = startSeconds - (Date.now() - exec.scenario.startTime) / 1000;
    if (delay > 0) sleep(delay);
  }

  const name = profiles[index % profiles.length];
  const doctor = data.doctors[index % data.doctors.length];
  const label = 'Patient ' + (index + 1) + ' [' + name + ']';
  let token, profile;
  try {
    token = index === data.firstPatientIndex ? data.firstPatient :
      parallelBatch && !stagingLoad ? registerAndLogin('patient', name, undefined, index + 1) :
        registerBatchPatient(name, index + 1);
    profile = addProfile(token, name, index + 1);
    if (!parallelBatch && !prodLoad) addPatientModules(token, profile);
  } catch (error) {
    failed.add(1, {journey:name});
    console.warn(label + ' setup: ' + error.message);
    if (!parallelBatch && !registrationGate && error.httpStatus === 429) {
      exec.test.abort('OTP rate limit reached; no local registration gate is configured.');
    }
    return;
  }

  runPatientCycles(token, profile, doctor, data, index, label);
}

function runPatientCycles(token, profile, doctor, data, index, label) {
  const name = profile.name;
  const doctorId = patientOnly ? undefined : resolveDoctorId(doctor);
  let successful = 0;
  const usedSlots = new Set();
  for (let cycle = 0; cycle < cyclesPerPatient; cycle++) {
    try {
      if (parallelBatch || repeatedLoad) addPatientModules(token, profile, cycle);
      if (name !== 'women') {
        profile.illnessId = addIllness(token, profile);
        addSymptom(token, profile);
      }
      if (!patientOnly) {
        profile.appointmentId = bookAppointment(token, doctorId, profile, usedSlots,
          doctor.availability?.data?.timezone, data.slots[cycle * patientCount + index]);
        acceptAppointment(doctor, profile);
        verifyLoadPayment(token, doctor, profile);
      }
      successful++;
    } catch (error) {
      failed.add(1, {journey:name});
      console.warn(label + ' cycle ' + (cycle + 1) + ': ' + error.message);
    }
  }
  if (successful === cyclesPerPatient) completed.add(1, {journey:name});
}

export function signupOnly() {
  const index = exec.scenario.iterationInTest;
  const profile = steppedProfiles[index % steppedProfiles.length];
  const email = 'user' + runId + String(index + 1).padStart(5, '0') + '@gmail.com';
  try {
    registerAndVerify('patient',profile,email,index+1);
    patientOtpVerified.add(1);
    signupAccountResult.add(1,{email,outcome:'verified'});
    completed.add(1,{journey:'signup-only'});
  } catch (error) {
    signupAccountResult.add(1,{email,outcome:'failed'});
    failed.add(1,{journey:'signup-only'});
    console.warn('Signup-only iteration ' + (index+1) + ': ' + error.message);
    sleep(error.httpStatus === 429 ? signupCooldown(error) : 30 + Math.random()*30);
  }
}

export default function (data) {
  if (doctorSetupOnly) return;
  const index = exec.vu.idInTest - 1;
  if (batchMode) return runStaggeredPatient(data, index);
  if (loadFlow) return runLoadIteration(data, index);
  if (vus > 1 && spread) sleep(spread * index / (vus - 1));
  for (const [position, name] of journeys.entries()) {
    if (approvalFlow && kind !== 'doctor-onboard' && position > 0) sleep(65);
    try {
      if (kind === 'doctor-prepare') {
        const email = approvalDoctorEmail(name);
        console.log('Preparing ' + name + ' doctor: ' + email);
        registerAndLogin('doctor', name, email);
        console.log('Ready for approval [' + name + ']: ' + email);
      } else if (kind === 'doctor-onboard') submitDoctorRegistration(name);
      else if (pairedFlow) runPatientJourney(name);
      else if (paymentFlow) runPayment();
      else if (kind === 'doctor-register') registerAndLogin('doctor');
      else openDoctorSession();
      completed.add(1, { journey: name });
    } catch (error) {
      failed.add(1, { journey: name });
      console.warn('VU ' + exec.vu.idInTest + ' [' + name + ']: ' + error.message);
      if (/returned HTTP 429\b/.test(error.message)) break;
    }
  }
}
