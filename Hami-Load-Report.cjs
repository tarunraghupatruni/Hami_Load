const fs = require('node:fs');
const { join } = require('node:path');

const columns = [
  'Label', '# Samples', 'Average (ms)', 'Min (ms)', 'Median / 50% Line (ms)',
  '90% Line / p(90) (ms)', '95% Line / p(95) (ms)', 'Max (ms)', 'Error %',
  'Throughput (req/sec)', 'Received KB/sec', 'Sent KB/sec',
];
const glossary = [
  ['# Samples', 'The number of backend requests sent, including retries and failures. One patient journey can send many requests.'],
  ['Average, Min and Max', 'The mean, fastest and slowest request times. A few slow responses can raise the average.'],
  ['Median and 90%/95% lines', 'Half of requests finished within the median. 90% and 95% finished within their respective percentile times.'],
  ['Error %', 'Failed requests divided by samples, with the exact failure count in parentheses. Includes transport failures and rejected API responses. Expected responses defined by the test are treated as handled.'],
  ['Throughput', 'Requests per second over the interval from the first request start to the last response for each row. TOTAL uses the combined backend interval.'],
  ['Received and Sent KB/sec', 'Response and request payload bytes per second, using 1 KB = 1,024 bytes. These estimates exclude headers, TLS, and multipart framing. Response bodies are measured after decompression.'],
];
const escapeHtml = value => String(value).replace(/[&<>"']/g, char =>
  ({'&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;'})[char]);
const md = value => String(value).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
const fmt = value => Number.isFinite(value) ? value.toFixed(2) : '—';

function diagnose(row) {
  const notes = [];
  if (row.statuses?.['504']) notes.push('HTTP 504 gateway timeouts occurred. Check upstream timeouts and traces.');
  else if (row.p95 > 3000 && Math.abs(row.max - 30000) <= 1500) {
    notes.push('The slowest request was near 30 seconds. Check for a gateway or upstream timeout limit.');
  }
  if (row.median > 0 && row.p95 >= row.median * 10) {
    notes.push('The slowest 5% start at ten times the median or higher. Check request traces for queueing, connection pool waits or database locks.');
  }
  if (row.errorRate > 0.01) {
    const statuses = Object.entries(row.statuses || {}).map(([status, count]) =>
      (status === '0' ? 'transport failure' : 'HTTP ' + status) + ' × ' + count);
    notes.push('More than 1% of requests failed.' + (statuses.length ? ' Observed failures: ' + statuses.join(', ') + '.' : ''));
  }
  if (row.p95 > 3000 && !notes.length) notes.push('The 95th percentile exceeds 3 seconds. Inspect slow request traces to locate the delay.');
  return notes.join(' ');
}

function writeLoadReports(folder, summary, context, rows) {
  const metric = name => summary.metrics?.[name]?.values || summary.metrics?.[name] || {};
  const total = rows.at(-1);
  const duration = (summary.state?.testRunDurationMs ??
    (context.finishedAt - context.startedAt)) / 1000;
  const peak = metric('vus').max;
  const configured = context.patientTarget;
  const vuTarget = context.vuTarget ?? configured;
  const flagged = rows.filter(row => row.label !== 'TOTAL' && (row.p95 > 3000 || row.errorRate > 0.01));
  const reasons = [];
  const critical = !total?.samples || duration <= 0 || !(total.throughput > 0) || total.errorRate > 0.05;
  if (!total?.samples) reasons.push('No backend request samples were captured.');
  if (duration <= 0 || (total?.samples && !(total.throughput > 0))) reasons.push('The run did not produce a measurable backend request window.');
  if (total?.errorRate > 0.05) reasons.push('The overall backend error rate exceeded 5%.');
  else if (total?.errorRate > 0.01) reasons.push('The overall backend error rate exceeded 1%.');
  if (!Number.isFinite(peak)) reasons.push('Peak virtual-user count was unavailable.');
  else if (vuTarget > 0 && peak < vuTarget) reasons.push('The run did not reach the configured virtual-user target.');
  if (flagged.length) reasons.push(flagged.length + ' endpoint(s) breached at least one SLA.');
  if (context.exitCode !== 0 || context.interrupted) reasons.push('k6 stopped early, reported an error, or failed a configured threshold.');
  const verdict = critical ? 'CRITICAL' : reasons.length ? 'DEGRADED' : 'PASS';
  if (!reasons.length) reasons.push('The run reached the VU target, recorded backend traffic and stayed within the latency and error limits.');
  const overview = [
    ['Target API', context.apiBase],
    ...(context.scenario ? [['Scenario', context.scenario === 'signup' ? 'New account signup and OTP verification only' : context.scenario === 'new' ? 'New account and patient flow' : 'Existing account and patient activity']] : []),
    [vuTarget > 0 ? 'Peak VUs / target' : 'Peak VUs', vuTarget > 0 ? (peak ?? 'Unavailable') + ' / ' + vuTarget : (peak ?? 'Unavailable')],
    ['Total duration', fmt(duration) + ' seconds'],
    ['Backend samples', total?.samples ?? 0],
    ['Backend throughput', fmt(total?.throughput) + ' req/sec'],
    ['Overall backend error rate', total ? fmt(total.errorRate * 100) + '% (' + total.errors + ')' : 'Unavailable'],
    ...(summary.metrics?.patient_logins ? [['Existing patients logged in', (metric('patient_logins').count ?? 0) + ' / ' + configured], ['Login attempts', metric('existing_patient_login_attempts').count ?? 0]] : []),
    ...(summary.metrics?.patient_signups ? [['New patient signups', (metric('patient_signups').count ?? 0) + ' / ' + configured]] : []),
    [context.scenario === 'signup' ? 'OTP-verified new accounts' : 'Completed patient flows', (metric('flows_completed').count ?? 0) + ' / ' + configured],
    ...(context.appointmentTarget > 0 ? [['Accepted appointments', (metric('appointments_accepted').count ?? 0) + ' / ' + context.appointmentTarget]] : []),
    ...((context.paymentTarget ?? context.appointmentTarget) > 0 ? [['Verified sandbox payments', (metric('payments_verified').count ?? 0) + ' / ' + (context.paymentTarget ?? context.appointmentTarget)]] : []),
    ['k6 exit code', context.exitCode],
  ];
  const table = rows.map(row => [
    row.label, row.samples, fmt(row.average), fmt(row.min), fmt(row.median), fmt(row.p90),
    fmt(row.p95), fmt(row.max), fmt(row.errorRate * 100) + '% (' + row.errors + ')',
    fmt(row.throughput), fmt(row.receivedKbps), fmt(row.sentKbps),
  ]);
  const rowMd = row => '| ' + row.map(md).join(' | ') + ' |';
  const diagnosis = flagged.length ? flagged.map(row => [
    row.label, 'p(95) ' + fmt(row.p95) + ' ms, errors ' + fmt(row.errorRate * 100) + '%. ' + diagnose(row),
  ]) : [['SLA scan', rows.length ? 'No endpoint breached the configured limits.' : 'No samples available to assess.']];
  const rule = 'PASS requires the VU target and measurable backend traffic, no endpoint above 3,000 ms p(95) or 1% errors, and a successful k6 exit. CRITICAL means no measurable backend traffic or more than 5% overall errors. Other misses are DEGRADED.';
  const markdown = [
    '# Hami Care load test report', '', '**' + verdict + '**', '',
    ...overview.map(([key,value]) => '- **' + key + '** ' + md(value)), '',
    '## Backend request summary', '', rowMd(columns), rowMd(columns.map(() => '---')),
    ...table.map(row => rowMd(row[0] === 'TOTAL' ? row.map(value => '**' + value + '**') : row)), '',
    '## Report Explanation & Analysis', '', ...reasons.map(reason => '- ' + reason), '', rule, '',
    '### Bottleneck diagnosis', '', ...diagnosis.map(([key,value]) => '- **' + md(key) + '** ' + md(value)), '',
    '### How to Read This Report', '', ...glossary.map(([key,value]) => '- **' + key + '** ' + value), '',
  ].join('\n');
  const list = pairs => '<ul>' + pairs.map(([key,value]) =>
    '<li><strong>' + escapeHtml(key) + '</strong> ' + escapeHtml(value) + '</li>').join('') + '</ul>';
  const html = '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<title>Hami Care load test report</title><style>' +
    ':root{color-scheme:light dark;--line:#64748b66;--panel:#64748b12}body{font-family:system-ui,sans-serif;margin:clamp(16px,4vw,48px);line-height:1.55}h1,h2,h3{line-height:1.2}li{margin:.35em 0}.badge{display:inline-block;color:white;background:#9f2635;border-radius:5px;padding:.2em .65em;font-weight:700}.PASS{background:#146554}.DEGRADED{background:#89530d}.scroll{overflow:auto}table{border-collapse:collapse;width:100%;font-variant-numeric:tabular-nums}th,td{border-bottom:1px solid var(--line);text-align:right;padding:.5em}th:first-child,td:first-child{text-align:left}th,tfoot{background:var(--panel)}tfoot{font-weight:bold}@media print{@page{size:landscape;margin:11mm}body{margin:0;font-size:10pt;color:black}table{font-size:8pt}tr{break-inside:avoid}.badge{color:black;background:none;border:1px solid}.scroll{overflow:visible}}' +
    '</style></head><body><h1>Hami Care load test report</h1><p class="badge ' + verdict + '">' + verdict + '</p>' +
    list(overview) + '<h2>Backend request summary</h2><div class="scroll"><table><thead><tr>' +
    columns.map(name => '<th scope="col">' + escapeHtml(name) + '</th>').join('') + '</tr></thead><tbody>' +
    table.filter(row => row[0] !== 'TOTAL').map(row => '<tr>' +
      row.map(value => '<td>' + escapeHtml(value) + '</td>').join('') + '</tr>').join('') +
    '</tbody>' + (table.length ? '<tfoot><tr>' + table.at(-1).map(value => '<td>' + escapeHtml(value) + '</td>').join('') + '</tr></tfoot>' : '') +
    '</table></div><h2>Report Explanation &amp; Analysis</h2><ul>' + reasons.map(reason => '<li>' + escapeHtml(reason) + '</li>').join('') +
    '</ul><p>' + escapeHtml(rule) + '</p><h3>Bottleneck diagnosis</h3>' + list(diagnosis) +
    '<h3>How to Read This Report</h3>' + list(glossary) + '</body></html>';
  fs.mkdirSync(folder, {recursive:true});
  const parts = new Intl.DateTimeFormat('en-GB', {timeZone:'Asia/Kolkata', year:'numeric', month:'2-digit',
    day:'2-digit', hour:'2-digit', minute:'2-digit', second:'2-digit', hourCycle:'h23'})
    .formatToParts(context.finishedAt);
  const time = Object.fromEntries(parts.map(part => [part.type, part.value]));
  const stem = join(folder, 'hami-load-report-' + time.year + '-' + time.month + '-' + time.day +
    '_' + time.hour + '-' + time.minute + '-' + time.second);
  fs.writeFileSync(stem + '.html', html);
  fs.writeFileSync(stem + '.md', markdown);
  console.log('Backend request summary · ' + verdict);
  if (table.length) console.table(table.map(row => Object.fromEntries(columns.map((name, index) => [name,row[index]]))));
  else console.log('No backend samples captured.');
  console.log('HTML report  ' + stem + '.html');
  console.log('Markdown report  ' + stem + '.md');
}

module.exports = {writeLoadReports};
