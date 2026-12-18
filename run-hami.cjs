const http = require('node:http');
const { spawn } = require('node:child_process');
const { createReadStream, existsSync, mkdirSync, readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { createInterface } = require('node:readline');
const { parseEnv } = require('node:util');
const { writeLoadReports } = require('./Hami-Load-Report.cjs');
const { chromium } = require('playwright-core');

const k6 = process.env.K6_BINARY || 'k6';
const suite = __dirname;
const envPath = join(suite, '.env');
const envText = readFileSync(envPath, 'utf8');

function readRunnerEnv(name) {
  if (typeof parseEnv === 'function') return parseEnv(envText)[name];
  const entry = envText.split(/\r?\n/).reverse()
    .map(line => line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/))
    .find(match => match?.[1] === name);
  if (!entry) return undefined;
  const value = entry[2].trim();
  const quoted = value.match(/^(["'])(.*?)\1\s*(?:#.*)?$/);
  if (quoted) return quoted[2];
  if (/^["']/.test(value)) throw Error('Invalid .env value for ' + name);
  return value.split('#', 1)[0].trim();
}

if (typeof process.loadEnvFile === 'function') {
  process.loadEnvFile(envPath);
} else {
  for (const name of ['BASE_URL', 'RAZORPAY_TEST_SECRET']) {
    const value = readRunnerEnv(name);
    if (value !== undefined && process.env[name] === undefined) process.env[name] = value;
  }
}

function readTarget() {
  const configured = readRunnerEnv('BASE_URL');
  if (!configured) throw Error('Set BASE_URL in the .env file in the k6 folder.');
  const parsed = new URL(configured);
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.search || parsed.hash ||
      !/^\/api\/v1\/?$/.test(parsed.pathname)) {
    throw Error('BASE_URL must be an HTTPS API base URL ending in /api/v1.');
  }
  const apiBase = parsed.origin + '/api/v1';
  const productionUrls = ['https://admin.hami.care/api/v1', 'https://23q4ztb9-8001.inc1.devtunnels.ms/api/v1'];
  const target = productionUrls.includes(apiBase) ? 'prod' :
    apiBase === 'https://dev.hami.care/api/v1' ? 'dev' : 'staging';
  return {target, apiBase};
}
const {target, apiBase} = readTarget();
const doctorRosterFile = {
  staging: 'data/staging-doctors.csv',
  prod: 'data/production-doctors.csv',
}[target];

function readDoctorRoster() {
  if (!doctorRosterFile) return {};
  const key = target === 'prod' ? 'HAMI_PROD_DOCTOR_EMAILS' : 'HAMI_STAGING_DOCTOR_EMAILS';
  const explicit = readRunnerEnv(key) || process.env[key];
  if (explicit?.trim()) return {[key]:explicit.trim()};
  const rows = readFileSync(join(__dirname, doctorRosterFile), 'utf8').trim().split(/\r?\n/).slice(1);
  const emails = [...new Set(rows.flatMap(row => {
    const match = row.match(/^"([^"\s]+@[^"\s]+)","(?:SUBMITTED|APPROVED)",/);
    return match ? [match[1]] : [];
  }))];
  if (!emails.length) throw Error('No submitted or approved doctors in ' + doctorRosterFile);
  return {[key]: emails.join(',')};
}
const batch = process.env.HAMI_BATCH_USERS ||
  (target === 'prod' ? process.env.PROD_BATCH_USERS : process.env.DEV_BATCH_USERS);
const doctorSetupOnly = process.argv.includes('--doctor-setup');
const loadUsers = Number(readRunnerEnv('HAMI_LOAD_USERS') ?? process.env.HAMI_LOAD_USERS ?? 1000);
const singleUserDuration = readRunnerEnv('HAMI_SINGLE_USER_DURATION') ?? '';
const timedSingle = !batch && loadUsers === 1 && Boolean(singleUserDuration);
const cycles = target === 'prod' ? 1 : !batch && (target === 'staging' || timedSingle) ? 5 : batch ? 10 : 1;
const slots = target !== 'dev' || batch || timedSingle ? '' :
  join(__dirname, 'data/dev-bookable-slots.json').replace(/\\/g,'/');
const chrome = process.env.CHROME_EXECUTABLE || undefined;
const workers = Number(process.env.HAMI_CHECKOUT_WORKERS || 4);
const sdk = 'https://checkout.razorpay.com/v1/checkout.js';

function validOrder(order) {
  return /^order_[\w]+$/.test(order?.orderId || '') &&
    /^rzp_test_[\w]+$/.test(order?.keyId || '') &&
    Number.isInteger(order.amount) && order.amount > 0 && order.currency === 'INR';
}

const sandboxPhone = '9856587458';
const sandboxEmail = 'checkout@example.com';
const visible = locator => locator.filter({visible:true}).first();

function checkoutOption(frame, name) {
  return visible(frame.getByRole('button',{name,disabled:false})
    .or(frame.getByRole('radio',{name,disabled:false}))
    .or(frame.getByText(name,{exact:true})));
}

const checkoutStepTimeout = 15000;
const paymentOptions = /^All Payment Options$/i;
const payLabel = /^(?:Continue|Verify and Pay|Verify & Pay|Pay(?: Now)?|Proceed to Pay)(?:\s+.*)?$/i;

async function clickPaymentRow(frame, label) {
  const text = visible(frame.getByText(label,{exact:true}));
  const row = text.locator('xpath=ancestor-or-self::*[self::button or @role="button" or @role="radio" or @aria-expanded or @tabindex="0"][1]');
  await text.waitFor({timeout:checkoutStepTimeout});
  const target = await row.isVisible() ? row : text;
  try {
    await target.click({timeout:checkoutStepTimeout});
  } catch (error) {
    if (error.name !== 'TimeoutError' || !/<(?:svg|path)\b[^\n]*intercepts pointer events/i.test(error.message)) throw error;
    await target.click({force:true,timeout:checkoutStepTimeout});
  }
}

async function fillSandboxContact(frame, setPhase) {
  const options = visible(frame.getByText(paymentOptions));
  const phone = visible(frame.locator('input[type="tel"], input[autocomplete="tel"], input[name="contact"]'));
  const email = visible(frame.locator('input[type="email"], input[autocomplete="email"]'));
  const proceed = checkoutOption(frame,/^(?:Proceed|Continue)(?:\s+to\s+pay)?$/i);
  setPhase('wait for checkout contact or All Payment Options');
  await visible(options.or(phone).or(email)).waitFor({timeout:checkoutStepTimeout});
  if (!await options.isVisible()) {
    setPhase('submit sandbox contact form');
    const hasPhone = await phone.isVisible();
    const hasEmail = await email.isVisible();
    if (hasPhone) await phone.fill(sandboxPhone);
    if (hasEmail) await email.fill(sandboxEmail);
    await proceed.click({timeout:checkoutStepTimeout});
    if (!hasEmail) {
      await visible(options.or(email)).waitFor({timeout:checkoutStepTimeout});
      if (!await options.isVisible() && await email.isVisible()) {
        await email.fill(sandboxEmail);
        await proceed.click({timeout:checkoutStepTimeout});
      }
    }
  }
  setPhase('wait for All Payment Options');
  await options.waitFor({timeout:checkoutStepTimeout});
}

async function selectBob(frame, setPhase) {
  setPhase('open Netbanking accordion');
  const bob = visible(frame.getByText('BOB',{exact:true}));
  if (!await bob.isVisible()) await clickPaymentRow(frame,'Netbanking');
  setPhase('select BOB bank card');
  await clickPaymentRow(frame,'BOB');
}

function sandboxPopup(page) {
  const url = new URL(page.url());
  const key = url.searchParams.get('key_id');
  return url.protocol === 'https:' && /(?:^|\.)razorpay\.com$/i.test(url.hostname) &&
    (!key || key.startsWith('rzp_test_'));
}

async function confirmSandboxPayment(checkout, frame, payButton, receipt, deadline, setPhase, beforePay, selectBank) {
  const popups = new Set(checkout.context().pages().filter(page => page !== checkout));
  const onPopup = popup => popups.add(popup);
  checkout.on('popup',onPopup);
  let settled = false;
  let timer;
  const timeout = new Promise((_,reject) => {
    timer = setTimeout(() => {
      throwTimeout(reject);
    }, Math.max(1,deadline-Date.now()));
  });
  function throwTimeout(reject) {
    reject(Object.assign(Error('Razorpay did not deliver a signed callback'),{name:'TimeoutError'}));
  }
  async function confirm() {
    await selectBank();
    let submitted = false;
    while (!settled) {
      for (const page of popups) {
        if (page.isClosed() || !sandboxPopup(page)) continue;
        const success = checkoutOption(page,/^Success$/i);
        if (await success.isVisible()) {
          setPhase('confirm Razorpay sandbox popup');
          beforePay();
          await success.click({timeout:checkoutStepTimeout});
          return receipt;
        }
      }
      const inFrame = checkoutOption(frame,/^Success$/i);
      const success = await inFrame.isVisible() ? inFrame : checkoutOption(checkout,/^Success$/i);
      if (await success.isVisible()) {
        setPhase('confirm Razorpay sandbox checkout');
        beforePay();
        await success.click({timeout:checkoutStepTimeout});
        return receipt;
      }
      if (!submitted && !popups.size && await payButton.isVisible()) {
        setPhase('submit Razorpay sandbox payment');
        beforePay();
        await payButton.click({timeout:checkoutStepTimeout});
        submitted = true;
        setPhase('wait for sandbox confirmation or signed receipt');
      }
      await new Promise(resolve => setTimeout(resolve,150));
    }
  }
  try {
    return await Promise.race([receipt,timeout,confirm()]);
  } finally {
    settled = true;
    clearTimeout(timer);
    checkout.off('popup',onPopup);
  }
}

async function captureCheckoutTimeout(context, checkout, orderId) {
  const directory = join(suite,'work','checkout-debug',orderId,Date.now().toString());
  mkdirSync(directory,{recursive:true});
  const page = context.pages().find(candidate => candidate !== checkout && !candidate.isClosed()) || checkout;
  const path = join(directory,'sandbox-checkout-error.png');
  await page.screenshot({path,timeout:3000});
  console.warn('Sandbox checkout screenshot: ' + path);
}

async function pay(browser, origin, order, timeLeft) {
  const context = await browser.newContext({viewport:{width:900,height:780}});
  const checkout = await context.newPage();
  checkout.setDefaultTimeout(Math.max(1,Math.min(timeLeft,checkoutStepTimeout)));
  const started = Date.now();
  const beforePay = () => { paymentAttempted = true; };
  let finishCheckout;
  const receipt = new Promise(resolve => { finishCheckout = resolve; });
  await checkout.exposeFunction('sandboxCheckoutResult', finishCheckout);
  await checkout.route(origin + '/local-checkout', route => route.fulfill({
    contentType:'text/html',
    body:'<!doctype html><button id="pay">Open sandbox checkout</button><script src="' + sdk + '"></script>',
  }));
  let phase = 'open checkout page';
  let paymentAttempted = false;
  try {
    await checkout.goto(origin + '/local-checkout');
    await checkout.evaluate(({order,phone,email}) => {
      document.querySelector('#pay').onclick = () => {
        const session = new Razorpay({
          key:order.keyId, order_id:order.orderId, amount:order.amount, currency:order.currency,
          name:'Hami Care sandbox test', prefill:{contact:phone,email},
          handler: data => window.sandboxCheckoutResult({data}),
          modal: { ondismiss: () => window.sandboxCheckoutResult({error:'Checkout dismissed before receipt'}) },
        });
        session.on('payment.failed', event => window.sandboxCheckoutResult({
          error:'Razorpay declined the test payment (' + (event.error?.code || 'unknown') + ')',
        }));
        session.open();
      };
    }, {order,phone:sandboxPhone,email:sandboxEmail});
    await checkout.getByRole('button',{name:'Open sandbox checkout'}).click();
    phase = 'confirm Razorpay Test Mode';
    await checkout.getByText('Test Mode',{exact:true}).waitFor();
    const rzp = checkout.frameLocator('iframe[src*="razorpay"], iframe.razorpay-checkout-frame').first();
    const setPhase = value => { phase = value; };
    await fillSandboxContact(rzp,setPhase);
    const payButton = checkoutOption(rzp,payLabel);
    const outcome = await confirmSandboxPayment(checkout,rzp,payButton,receipt,
      Math.min(started+timeLeft,Date.now()+60000),setPhase,beforePay,() => selectBob(rzp,setPhase));
    if (outcome.error) throw Error(outcome.error);
    const result = outcome.data;
    if (result.razorpay_order_id !== order.orderId ||
        !/^pay_[\w]+$/.test(result.razorpay_payment_id || '') ||
        !/^[a-f0-9]{64}$/i.test(result.razorpay_signature || '')) {
      throw Error('Razorpay callback did not contain a signed receipt for the same order');
    }
    return {orderId:order.orderId,paymentId:result.razorpay_payment_id,signature:result.razorpay_signature};
  } catch (error) {
    if (error.name === 'TimeoutError') {
      await captureCheckoutTimeout(context,checkout,order.orderId).catch(() => {});
    }
    throw Object.assign(Error(phase + ': ' + error.message.split('\n')[0]), {safeToRetry:!paymentAttempted});
  } finally {
    await context.close();
  }
}

async function requestStats(samplesPath) {
  const group = label => ({
    label, times:[], errors:0, httpErrors:0, errorSamples:0, statuses:{},
    sent:0, received:0, sentSamples:0, receivedSamples:0, started:Infinity, ended:-Infinity,
  });
  const groups = new Map();
  const total = group('TOTAL');
  const metrics = new Set(['http_req_duration','http_req_failed','hami_backend_error',
    'hami_backend_payload_sent','hami_backend_payload_received']);
  const lines = createInterface({input:createReadStream(samplesPath),crlfDelay:Infinity});
  for await (const line of lines) {
    if (!line) continue;
    let sample;
    try { sample = JSON.parse(line); } catch (_) { continue; }
    if (sample.type !== 'Point' || !metrics.has(sample.metric)) continue;
    const {tags, value, time} = sample.data;
    const label = tags?.name;
    if (!label || tags.traffic !== 'backend' || !Number.isFinite(value)) continue;
    for (const bucket of [groups.get(label) || group(label),total]) {
      if (bucket !== total && !groups.has(label)) groups.set(label,bucket);
      switch (sample.metric) {
        case 'http_req_duration': {
          const end = Date.parse(time);
          bucket.times.push(value);
          if (Number.isFinite(end)) {
            bucket.started = Math.min(bucket.started,end-value);
            bucket.ended = Math.max(bucket.ended,end);
          }
          break;
        }
        case 'http_req_failed':
          bucket.httpErrors += value;
          break;
        case 'hami_backend_error':
          bucket.errorSamples++;
          bucket.errors += value;
          if (value) {
            const status = /^\d{1,3}$/.test(tags.status) ? tags.status : '0';
            bucket.statuses[status] = (bucket.statuses[status] || 0) + 1;
          }
          break;
        case 'hami_backend_payload_sent':
          bucket.sent += value;
          bucket.sentSamples++;
          break;
        case 'hami_backend_payload_received':
          bucket.received += value;
          bucket.receivedSamples++;
          break;
      }
    }
  }
  function stats(item) {
    const {label,times,started,ended,statuses} = item;
    const samples = times.length;
    if (!samples) return null;
    times.sort((a,b) => a-b);
    const average = times.reduce((sum,value) => sum+value,0) / samples;
    const percentile = fraction => {
      const rank = (samples-1)*fraction;
      return times[Math.floor(rank)] + (times[Math.ceil(rank)]-times[Math.floor(rank)])*(rank%1);
    };
    const seconds = (ended-started)/1000;
    const errors = item.errorSamples === samples ? item.errors : item.httpErrors;
    return {label,samples,average,min:times[0],max:times[samples-1],
      median:percentile(0.5),p90:percentile(0.9),p95:percentile(0.95),
      stdDev:Math.sqrt(times.reduce((sum,value) => sum+(value-average)**2,0)/samples),
      errors,errorRate:errors/samples,statuses,
      throughput:seconds>0 ? samples/seconds : null,
      receivedKbps:seconds>0 && item.receivedSamples===samples ? item.received/1024/seconds : null,
      sentKbps:seconds>0 && item.sentSamples===samples ? item.sent/1024/seconds : null,
    };
  }
  return [...groups.values()].sort((a,b)=>a.label.localeCompare(b.label)).concat(total).map(stats).filter(Boolean);
}

function requestSummaryHtml(summary, capturedRows) {
  const values = name => summary.metrics?.[name]?.values || summary.metrics?.[name] || {};
  const booking = values('http_req_duration{name:POST /user/appointments}');
  const bookingChecks = Object.values(summary.root_group?.checks || {})
    .filter(item => /^(child|adult|women) book appointment succeeds$/.test(item.name));
  const bookingSamples = bookingChecks.reduce((sum, check) => sum + check.passes + check.fails, 0);
  const all = values('http_req_duration{traffic:backend}');
  const received = values('data_received').rate;
  const sent = values('data_sent').rate;
  const fromAggregate = (label, trend, extra) => ({
    label,average:trend.avg,min:trend.min,max:trend.max,p95:trend['p(95)'],...extra,
  });
  const rows = capturedRows?.length ? capturedRows : [
    ...(bookingSamples ? [fromAggregate('POST /user/appointments',booking,{
      samples:bookingSamples,errorRate:bookingChecks.reduce((sum,check)=>sum+check.fails,0)/bookingSamples,
    })] : []),
    fromAggregate('TOTAL',all,{}),
  ];
  const escape = text => String(text).replace(/[&<>"']/g, c => ({
    '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;',
  })[c]);
  const number = n => Number.isFinite(n) ? n.toFixed(2) : '—';
  const records = rows.map(row => {
    const overall = row.label === 'TOTAL';
    const cells = [row.samples,number(row.average),number(row.min),number(row.max),
      number(row.stdDev),number(row.p95),Number.isFinite(row.errorRate)?number(row.errorRate*100)+'%':'—',
      number(row.throughput),overall?number(received/1024):'—',overall?number(sent/1024):'—'];
    return '<tr><th scope="row">'+escape(row.label)+'</th>'+cells.map(value=>'<td>'+escape(value ?? '—')+'</td>').join('')+'</tr>';
  }).join('');
  const columns = ['Label','# Samples','Average (ms)','Min (ms)','Max (ms)','Std. Dev. (ms)',
    'p95 (ms)','Error %','Throughput (req/s)','Received (KB/s)','Sent (KB/s)'];
  const note = capturedRows?.length
    ? 'Grouped by k6 request label. Error % is the HTTP failure rate. Throughput uses each label’s observed request interval; k6 exports bandwidth as a run total.'
    : 'This completed run retained aggregate HTTP timings and booking timings. Individual request timings, standard deviation, and per-label bandwidth were not captured.';
  const glossary = [
    ['Samples','Number of requests recorded for the label.'],
    ['Average','Mean response time.'],
    ['Min','Fastest response time recorded.'],
    ['Max','Slowest response time recorded.'],
    ['Std. Dev.','Spread of response times around the mean. Higher values mean less consistent timing.'],
    ['p95','Response time that 95% of samples finished at or below.'],
    ['Error %','Percentage of requests classified as failed by k6.'],
    ['Throughput','Requests completed per second over the observed interval.'],
    ['Received','Average kilobytes per second received by k6. Shown for the run total.'],
    ['Sent','Average kilobytes per second sent by k6. Shown for the run total.'],
  ];
  const definitions = '<h3>What the metrics mean</h3><dl>' +
    glossary.map(([label, definition]) => '<dt><strong>'+label+'</strong></dt><dd>'+definition+'</dd>').join('') +
    '</dl>';
  return '<h2>Request summary (JMeter-style)</h2><p>'+note+'</p><div style="overflow-x:auto"><table>'+
    '<thead><tr>'+columns.map(column=>'<th scope="col">'+column+'</th>').join('')+'</tr></thead>'+
    '<tbody>'+records+'</tbody></table></div>'+definitions;
}
function reportStatus(summary, context) {
  if (context.interrupted) return 'Stopped';
  if (context.summaryAvailable === false) return 'Failed';
  if ((context.exitCode ?? 0) === 0) return 'Passed';
  if (context.exitCode !== 99) return 'Failed';

  const metrics = summary.metrics || {};
  const count = name => (metrics[name]?.values || metrics[name])?.count ?? 0;
  const failedThresholds = Object.entries(metrics).filter(([,metric]) =>
    Object.values(metric.thresholds || {}).some(result => result === true || result?.ok === false));
  const failedChecks = Object.values(summary.root_group?.checks || {}).filter(check => check.fails > 0);
  const onlyPaymentChecks = failedChecks.length > 0 && failedChecks.every(check =>
    ['verify load payment succeeds','check paid appointment succeeds'].includes(check.name));
  const onlyPaymentThresholds = failedThresholds.every(([name]) =>
    ['payments_verified','flows_completed'].includes(name) || (name === 'checks' && onlyPaymentChecks));
  return onlyPaymentThresholds &&
    (!(context.batch || context.target !== 'dev') || count('patient_signups') === context.patientTarget) &&
    count('appointments_accepted') === context.appointmentTarget &&
    count('payment_orders_created') === context.appointmentTarget &&
    count('payments_verified') < context.appointmentTarget
    ? 'Payment verification incomplete' : 'Failed';
}
function writeSuccessReport(summary, context, destination, capturedRows) {
  const metrics = summary.metrics || {};
  const values = name => metrics[name]?.values || metrics[name] || {};
  const count = name => values(name).count ?? (context.summaryAvailable === false ? 'Unavailable' : 0);
  const {patientTarget, appointmentTarget, startedAt, finishedAt, target, apiBase, batch} = context;
  const totals = [
    ['Patient signups', batch || target !== 'dev' ? count('patient_signups') : count('flows_completed'), patientTarget],
    ['Quick Logs cycles without a usable form', count('quick_log_forms_unavailable'), 0],
    ['Completed patient flows', count('flows_completed'), patientTarget],
    ['Accepted appointments', count('appointments_accepted'), appointmentTarget],
    ['Sandbox payment orders created', count('payment_orders_created'), appointmentTarget],
    ['Sandbox payments verified', count('payments_verified'), appointmentTarget],
  ];
  const status = reportStatus(summary, context);
  const passed = status === 'Passed';
  if (passed && totals.some(([, actual, expected]) => actual !== expected)) {
    throw Error('The result counts did not meet the report targets. No success report was generated.');
  }
  const checks = values('checks');
  const reqs = values('http_reqs');
  const booking = values('http_req_duration{name:POST /user/appointments}');
  const percent = value => Number.isFinite(value) ? (value * 100).toFixed(2) + '%' : 'Unavailable';
  const ms = value => Number.isFinite(value) ? value.toFixed(2) + ' ms' : 'Unavailable';
  const duration = ((finishedAt - startedAt) / 60000).toFixed(2) + ' minutes';
  const rows = totals.map(([label, actual, expected]) =>
    '<tr><th scope="row">' + label + '</th><td>' + actual + '</td><td>' + expected + '</td></tr>').join('');
  const title = 'Hami Care ' + (target === 'prod' ? 'production' : target) + ' test report';
  const html = '<!doctype html><html lang="en"><meta charset="utf-8"><title>' + title + '</title>' +
    '<style>body{font:16px/1.55 system-ui,sans-serif;color:#172334;max-width:820px;margin:40px auto;padding:0 20px}' +
    'h1,h2{line-height:1.2}table{border-collapse:collapse;width:100%}th,td{text-align:left;padding:.6em;border-bottom:1px solid #d4dbe3}' +
    'thead{background:#edf3f7}strong{color:#135739}code{overflow-wrap:anywhere}</style>' +
    '<h1>' + title + '</h1>' + (passed
      ? '<p><strong>Passed</strong> · All configured k6 thresholds met.</p>'
      : status === 'Payment verification incomplete'
        ? '<p><strong style="color:#815200">Payment verification incomplete</strong> · Booking and payment order targets were met. See the verified payment count below.</p>'
        : '<p><strong style="color:#981d27">' + status +
          '</strong> · ' + (context.summaryAvailable === false
            ? 'k6 did not export a complete summary. Available request samples are shown below.'
            : 'The run did not pass all k6 thresholds. See actual and target counts below.') + '</p>') +
    '<p>API <code>' + apiBase + '</code><br>Started ' + startedAt.toISOString() +
    '<br>Finished ' + finishedAt.toISOString() + '<br>Elapsed ' + duration + '</p>' +
    '<h2>Scope</h2><p>' + (target === 'prod' ? patientTarget + ' patient journeys, one appointment per patient. ' : cycles === 5 ? patientTarget + ' patient journeys, five API cycles per patient. Quick Logs and Finance run in each cycle. ' : batch ? patientTarget + (target !== 'prod' ? ' parallel patient journeys, 10 API cycles per patient. Quick Logs and Finance run in each cycle. ' : ' staggered patient journeys, 10 cycles per patient. ') :
      'Ramp to ' + patientTarget + ' virtual users, one booking journey per patient. ') +
    'Child, adult and women’s-health journeys used the approved test doctor pool. Women’s-health cycles skipped illness and symptom creation. Payments used Razorpay Test Mode.</p>' +
    '<h2>Results</h2><table><thead><tr><th>Metric</th><th>Actual</th><th>Target</th></tr></thead><tbody>' +
    rows + '</tbody></table>' +
    '<h2>Performance</h2><ul><li>k6 checks passed: ' + percent(checks.value) + ' (' + (checks.passes ?? '—') +
    ' passed, ' + (checks.fails ?? '—') + ' failed)</li><li>Appointment booking p95: ' + ms(booking['p(95)']) +
    '</li><li>Total k6 HTTP requests: ' + (reqs.count ?? 'Unavailable') +
    ' (includes the local test coordinator when used)</li></ul>' + requestSummaryHtml(summary,capturedRows) + '</html>';
  writeFileSync(destination, html, 'utf8');
}
function createSignupGate() {
  let closedUntil = null;
  let owner = null;
  let nextAt = 0;
  return (method, reservation = null, now = Date.now(), cooldownSeconds = 0) => {
    if (method === 'POST' && closedUntil === null) closedUntil = now + 255000;
    const state = {closed:closedUntil !== null,drainUntil:closedUntil};
    if (!reservation) return state;
    if (method === 'DELETE') {
      if (owner === reservation) {
        if (Number.isFinite(cooldownSeconds) && cooldownSeconds > 0) {
          nextAt = Math.max(nextAt,now + cooldownSeconds * 1000);
        }
        owner = null;
      }
      return state;
    }
    if (method !== 'GET' || state.closed) return state;
    if (owner === reservation) return {...state,granted:true};
    if (owner !== null || now < nextAt) return {...state,granted:false,waitSeconds:owner ? 1 : (nextAt-now)/1000};
    owner = reservation;
    nextAt = now + 10000;
    return {...state,granted:true};
  };
}
async function main({reportDirectory = join(suite, 'reports')} = {}) {
  if (!batch && !doctorSetupOnly && (!Number.isInteger(loadUsers) || loadUsers < 1 || loadUsers > 1000)) {
    throw Error('Set HAMI_LOAD_USERS to an integer from 1 to 1000.');
  }
  if (!process.env.TEST_PASSWORD) throw Error('Set TEST_PASSWORD to the shared test password');
  const rosterEnv = readDoctorRoster();
  if (doctorSetupOnly) {
    if (target !== 'prod') throw Error('Production doctor setup requires the production BASE_URL in .env.');
    process.exitCode = await new Promise((resolve, reject) => {
      const child = spawn(k6, ['run', '--no-color', './hami-full-flow.js'], {
        cwd:suite, stdio:'inherit',
        env:{...process.env, ...rosterEnv, BASE_URL:apiBase, TEST_EMAIL_DOMAIN:'gmail.com',
          RUN_ID:'prod-doctor-setup', FLOW:'load-prod', VUS:'10', LOAD_STAGE:'paid',
          TEST_JOURNEY:'', HAMI_DOCTOR_SETUP_ONLY:'1'},
      });
      child.once('error',reject);
      child.once('close',code => resolve(code ?? 1));
    });
    return;
  }
  if (![chrome,k6,...(slots ? [slots] : [])].every(existsSync)) throw Error('Chrome, k6, or the dev slot inventory is missing');
  if (!Number.isInteger(workers) || workers < 1 || workers > 32) throw Error('HAMI_CHECKOUT_WORKERS must be 1 to 32');
  const browser = await chromium.launch({executablePath:chrome,headless:true,args:['--no-sandbox','--disable-setuid-sandbox']});
  const queue = [];
  const checkoutJobs = new Map();
  let active = 0;
  const signupGate = createSignupGate();
  let origin;
  async function checkoutWithRetry(order, expires) {
    try {
      return await pay(browser,origin,order,expires-Date.now());
    } catch (error) {
      if (!error.safeToRetry || expires-Date.now() < 35000) throw error;
      console.warn('Sandbox checkout WARN',order.orderId,error.message,'— retrying the same unpaid order');
      return pay(browser,origin,order,expires-Date.now());
    }
  }
  function pump() {
    if (active >= workers || !queue.length) return;
    const {order,respond,expires} = queue.shift();
    if (Date.now() > expires) {
      respond(503,{error:'Checkout queue exceeded the payment window budget'});
      pump();
      return;
    }
    active++;
    checkoutWithRetry(order,expires).then(result => respond(200,result), error => {
      console.warn('Sandbox checkout WARN', order.orderId, error.message.split('\n')[0]);
      respond(502,{error:error.message.split('\n')[0].slice(0,180)});
    }).finally(() => { active--; pump(); });
  }
  const server = http.createServer(async (req,res) => {
    const respond = (status, body) => {
      if (res.destroyed || res.writableEnded) return;
      res.writeHead(status,{'Content-Type':'application/json',...(req.url === '/checkout' ? {Connection:'close'} : {})});
      res.end(JSON.stringify(body));
    };
    const requestUrl = new URL(req.url, origin || 'http://127.0.0.1');
    if (requestUrl.pathname === '/registration-gate' && ['GET','POST','DELETE'].includes(req.method)) {
      const reservation = requestUrl.searchParams.get('reserve');
      if (req.method === 'POST' && !signupGate('GET').closed) {
        console.warn('OTP quota reached: closed new signups and left in-flight checkouts running.');
      }
      const cooldown = Number(requestUrl.searchParams.get('cooldown'));
      return respond(200,signupGate(req.method,reservation,Date.now(),cooldown));
    }
    if (req.method !== 'POST' || req.url !== '/checkout') return respond(404,{error:'Not found'});
    try {
      let raw = '';
      for await (const part of req) {
        raw += part;
        if (raw.length > 2048) return respond(413,{error:'Order payload too large'});
      }
      const order = JSON.parse(raw);
      if (!validOrder(order)) return respond(400,{error:'Invalid Razorpay Test Mode order'});
      let job = checkoutJobs.get(order.orderId);
      if (job && (job.order.keyId !== order.keyId || job.order.amount !== order.amount ||
          job.order.currency !== order.currency)) return respond(409,{error:'Order parameters changed'});
      if (!job) {
        let resolve;
        const result = new Promise(done => { resolve = done; });
        job = {order,result};
        checkoutJobs.set(order.orderId,job);
        queue.push({order,respond:(status,body)=>resolve({status,body}),expires:Date.now()+160000});
        pump();
      }
      const result = await job.result;
      respond(result.status,result.body);
    } catch {
      respond(400,{error:'Invalid order JSON'});
    }
  });
  server.keepAliveTimeout = 30000;
  server.headersTimeout = 60000;
  server.requestTimeout = 310000;
  await new Promise((resolve,reject) => {
    server.on('error',reject);
    server.listen({port:0, host:'127.0.0.1', backlog:2048},resolve);
  });
  origin = 'http://127.0.0.1:' + server.address().port;
  console.log('Target API from .env: ' + apiBase + ' (' + target + ')');
  const startedAt = new Date();
  const stamp = startedAt.toISOString().replace(/[:.]/g, '-');
  const work = join(__dirname, 'work');
  mkdirSync(work, {recursive:true});
  const summaryPath = join(work, 'hami-' + target + '-' + stamp + '.json');
  const samplesPath = join(work, 'hami-' + target + '-' + stamp + '-requests.jsonl');
  const processK6 = spawn(k6,['run','--no-color','--out','json='+samplesPath,'./hami-full-flow.js'],{
    cwd:suite,stdio:'inherit',
    env:{...process.env, ...rosterEnv, HAMI_DEV_DOCTOR_EMAIL:readRunnerEnv('HAMI_DEV_DOCTOR_EMAIL') ?? '', TEST_JOURNEY:'', BASE_URL:apiBase, TEST_EMAIL_DOMAIN:'gmail.com',
      RUN_ID:stamp.slice(0,19).replace('T','-').replace(/-/g,''),
      HAMI_DOCTOR_SETUP_ONLY:'0', HAMI_SUMMARY_PATH:summaryPath, FLOW:'load-' + target, VUS:batch ? '1' : String(loadUsers), LOAD_STAGE:'paid',
      HAMI_SINGLE_USER_DURATION:singleUserDuration,
      ...(batch ? {LOAD_BATCH_USERS:batch} : {}),
      LOAD_SLOTS_FILE:slots, SANDBOX_CHECKOUT_URL:origin+'/checkout', LOAD_REGISTRATION_GATE:origin+'/registration-gate'},
  });
  let interrupted = false;
  let stopTimer;
  const handleStop = () => {
    interrupted = true;
    // The child also receives the terminal interrupt. Allow time for k6 to export.
    stopTimer = setTimeout(() => processK6.kill(), 15000);
    stopTimer.unref();
  };
  process.once('SIGINT',handleStop);
  const exitCode = await new Promise(resolve => {
    processK6.once('error',error => {console.error('Could not start k6: '+error.message); resolve(1);});
    processK6.once('close',(code) => resolve(code ?? (interrupted ? 130 : 1)));
  }).finally(async () => {
    clearTimeout(stopTimer);
    process.removeListener('SIGINT',handleStop);
    server.closeAllConnections();
    server.close();
    await browser.close().catch(error => console.warn('Browser shutdown:',error.message));
  });
  let summary;
  try { summary = JSON.parse(readFileSync(summaryPath,'utf8')); } catch (_) { /* No complete k6 export. */ }
  const summaryAvailable = Boolean(summary);
  const patientTarget = batch ? Number(batch) : loadUsers;
  const context = {
    target, apiBase, batch, patientTarget, appointmentTarget:patientTarget*cycles,
    startedAt, finishedAt:new Date(), exitCode, interrupted, summaryAvailable,
  };
  const rows = existsSync(samplesPath) ? await requestStats(samplesPath) : [];
  writeLoadReports(reportDirectory,summary || {},context,rows);
  process.exitCode = interrupted ? 130 : exitCode;
}
if (require.main === module) run();
module.exports = {run, writeSuccessReport, requestStats, createSignupGate, selectBob, reportStatus};
function run(options) { return main(options).catch(error => {console.error(error.message); process.exitCode = 1;}); }
