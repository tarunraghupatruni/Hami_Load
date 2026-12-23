const { spawn } = require('node:child_process');
const { readFileSync, mkdirSync, existsSync, createReadStream, writeFileSync } = require('node:fs');
const { createInterface } = require('node:readline');
const { createGunzip, constants } = require('node:zlib');
const { join } = require('node:path');
const { parseEnv } = require('node:util');
const { requestStats } = require('./request-stats.cjs');
const { writeLoadReports } = require('./Hami-Load-Report.cjs');

async function saveSignupResults(samplesPath,runId) {
  const folder = join(__dirname,'data');
  mkdirSync(folder,{recursive:true});
  const results = new Map();
  if (existsSync(samplesPath)) {
    const input = createReadStream(samplesPath).pipe(createGunzip({finishFlush:constants.Z_SYNC_FLUSH}));
    for await (const line of createInterface({input,crlfDelay:Infinity})) {
      let point;
      try { point = JSON.parse(line); } catch (_) { continue; }
      if (point.type !== 'Point' || point.metric !== 'signup_account_result') continue;
      const {email,outcome} = point.data.tags || {};
      if (/^(?:user\d+@gmail\.com|k6-[a-z0-9-]+-patient-(?:child|adult|women)-\d+-signup@[a-z0-9.-]+)$/i.test(email || '') &&
          ['verified','failed'].includes(outcome)) results.set(email,outcome);
    }
  }
  const accounts = join(folder,'signup-'+runId+'.csv');
  writeFileSync(accounts,'email,status\n'+[...results].map(([email,status])=>email+','+status).join('\n')+'\n');
  const verified = [...results].filter(([,status])=>status==='verified').map(([email])=>email);
  const roster = join(folder,'patient-emails-otp-verified.txt');
  const existing = process.env.HAMI_RESET_SIGNUP_ROSTER !== '1' && existsSync(roster) ? readFileSync(roster,'utf8').split(/\r?\n/).filter(Boolean) : [];
  writeFileSync(roster,[...new Set([...existing,...verified])].join('\n')+'\n');
  console.log('OTP-verified new accounts: '+verified.length+'; recorded outcomes: '+results.size);
  console.log('Signup outcomes: '+accounts);
  console.log('OTP-verified patient roster: '+roster);
}

async function main() {
  const settings = parseEnv(readFileSync(join(__dirname, '.env'), 'utf8'));
  const scenario = process.argv[2] || 'existing';
  if (!['new','existing','signup'].includes(scenario)) throw Error('Specify new, existing or signup after run-stepped-report.cjs.');
  const signupOnly = scenario === 'signup';
  const reusePatients = scenario === 'existing';
  const users = Number(settings.HAMI_LOAD_USERS);
  if (settings.BASE_URL !== 'https://admin.hami.care/api/v1') throw Error('Set the production BASE_URL in .env.');
  if (!Number.isInteger(users) || users < 1 || users > 10000) throw Error('Set HAMI_LOAD_USERS between 1 and 10000.');
  if (!process.env.TEST_PASSWORD) throw Error('Set TEST_PASSWORD before running.');
  const roster = process.env.HAMI_EXISTING_PATIENT_ROSTER || join(__dirname,'data','patient-emails-verified.txt');
  if (reusePatients) {
    if (!existsSync(roster)) throw Error('Run node validate-patient-roster.cjs first to confirm existing login credentials and create '+roster+'.');
    const unique = new Set(readFileSync(roster,'utf8').split(/\r?\n/).map(email=>email.trim().toLowerCase()).filter(Boolean));
    if (unique.size < users) throw Error('Roster contains '+unique.size+' distinct emails; need '+users+'. Adjust HAMI_LOAD_USERS to match available accounts.');
  }
  const doctorRoster = process.env.HAMI_PROD_DOCTOR_ROSTER || join(__dirname,'data','prod-doctors.csv');
  const explicitDoctors = process.env.HAMI_PROD_DOCTOR_EMAILS || settings.HAMI_PROD_DOCTOR_EMAILS;
  const doctorEmails = signupOnly ? [] : explicitDoctors ? [...new Set(explicitDoctors.split(',').map(email=>email.trim()).filter(Boolean))] : [...new Set(readFileSync(doctorRoster,'utf8').trim().split(/\r?\n/).slice(1)
    .flatMap(row => {
      const match = row.match(/^"([^"\s]+@[^"\s]+)","(?:SUBMITTED|APPROVED)",/);
      return match ? [match[1]] : [];
    }))];
  if (!signupOnly && doctorEmails.length !== 16) throw Error('Expected 16 approved test doctors in the roster.');
  const startedAt = new Date();
  const runId = startedAt.toISOString().replace(/[-:TZ.]/g, '').slice(0,17);
  const reports = join(__dirname, 'reports');
  mkdirSync(reports, {recursive:true});
  const stem = join(reports, 'k6-prod-' + scenario + '-' + users + '-' + runId);
  const summaryPath = stem + '.json';
  const samplesPath = stem + '-samples.json.gz';
  const dashboardPath = stem + '.html';
  const env = {...process.env,
    BASE_URL:settings.BASE_URL, FLOW:'load-prod', HAMI_STEPPED_PROD:'1', HAMI_COMPLETE_JOURNEYS:signupOnly ? '0' : '1',
    HAMI_BOOK_APPOINTMENTS:signupOnly ? '0' : '1', HAMI_PROD_DOCTOR_EMAILS:doctorEmails.join(','), HAMI_REUSE_PATIENTS:reusePatients ? '1' : '0', HAMI_PATIENT_ROSTER:roster.replace(/\\/g,'/'), VUS:String(users), RUN_ID:runId, HAMI_STEP_LOGS:'0',
    HAMI_SINGLE_USER_DURATION:settings.HAMI_SINGLE_USER_DURATION || '2m',
    HAMI_STEP_RAMP:process.env.HAMI_STEP_RAMP || '2m',
    HAMI_STEP_HOLD:process.env.HAMI_STEP_HOLD || '1m',
    HAMI_PEAK_HOLD:process.env.HAMI_PEAK_HOLD || '14m',
    HAMI_RAMP_DOWN:process.env.HAMI_RAMP_DOWN || '2m',
    K6_WEB_DASHBOARD:'true', K6_WEB_DASHBOARD_PORT:'-1', K6_WEB_DASHBOARD_EXPORT:dashboardPath,
  };
  for (const key of ['HAMI_BATCH_USERS','DEV_BATCH_USERS','PROD_BATCH_USERS','LOAD_BATCH_USERS','LOAD_REGISTRATION_GATE']) delete env[key];
  const child = spawn(process.env.K6_BINARY || 'k6',[
    'run','--log-output=none','--summary-export',summaryPath,'--out','json='+samplesPath,signupOnly ? './hami-signup-only.js' : './hami-cloud.js',
  ],{cwd:__dirname,env,stdio:'inherit'});
  let interrupted = false;
  const onInterrupt = () => { interrupted = true; };
  process.on('SIGINT',onInterrupt);
  const exitCode = await new Promise((resolve,reject)=>{
    child.once('error',reject);
    child.once('close',code=>resolve(code ?? 1));
  }).finally(()=>process.off('SIGINT',onInterrupt));
  const finishedAt = new Date();
  let summary = {};
  if (existsSync(summaryPath)) {
    try { summary = JSON.parse(readFileSync(summaryPath,'utf8')); } catch (_) {}
  }
  if (signupOnly) await saveSignupResults(samplesPath,runId);
  const rows = existsSync(samplesPath) ? await requestStats(samplesPath) : [];
  writeLoadReports(reports,summary,{
    apiBase:settings.BASE_URL, patientTarget:users, appointmentTarget:signupOnly ? 0 : users, paymentTarget:0, scenario, vuTarget:signupOnly ? 0 : users,
    startedAt,finishedAt,exitCode,interrupted,
  },rows);
  if (existsSync(dashboardPath)) console.log('Grafana k6 dashboard: '+dashboardPath);
  if (existsSync(summaryPath)) console.log('k6 JSON summary: '+summaryPath);
  process.exitCode = interrupted ? 130 : exitCode;
}
main().catch(error=>{console.error(error.message);process.exitCode=1;});
