# Hami Load

Hami Care performance test suite using open-source Grafana k6. The stepped booking test runs on a Windows workstation or a dedicated Linux EC2 load generator. It needs no Grafana Cloud account.

## Requirements

- k6 2.4 or compatible
- An approved test environment, synthetic test doctors and enough distinct bookable slots
- A fresh run ID and the shared test password

The production stepped scenario defaults to patient-only load: signup, OTP, login, profile, health and finance operations followed by ongoing signed-in profile reads. Set HAMI_BOOK_APPOINTMENTS=1 to enable one appointment attempt per patient through doctor acceptance. Payment checkout is excluded from the stepped scenario. The regular Node runner supports the sandbox checkout and JMeter-style reports.

## Stepped production test on Linux (EC2)

Install k6 using the official installation instructions at https://grafana.com/docs/k6/latest/set-up/install-k6/. Supply the shared test password. For optional appointment booking, transfer the approved doctor roster separately and provide its email list through HAMI_PROD_DOCTOR_EMAILS. Start with a small staging pilot and measure generator resources before using the production target below.

From the repository directory:

```bash
mkdir -p reports
read -r -s -p 'Shared production test password: ' TEST_PASSWORD
printf '\n'
export TEST_PASSWORD
export RUN_ID="$(date +%Y%m%d-%H%M%S)"
export HAMI_STEPPED_PROD=1 HAMI_BOOK_APPOINTMENTS=0 FLOW=load-prod
export BASE_URL=https://admin.hami.care/api/v1
export VUS=1000 HAMI_PEAK_HOLD=30m HAMI_STEP_LOGS=0
export K6_WEB_DASHBOARD=true K6_WEB_DASHBOARD_PORT=-1
export K6_WEB_DASHBOARD_EXPORT="reports/k6-prod-$RUN_ID.html"
k6 run --log-output=none --summary-export "reports/k6-prod-$RUN_ID.json" hami-cloud.js
```

The example ramps in 200-VU increments and holds 1,000 VUs for 30 minutes. Set VUS=10000 and HAMI_PEAK_HOLD=2h for the larger target. Patient-only mode needs no doctor roster or slot discovery. Booking mode requires one distinct bookable slot per patient. A completed test writes the HTML dashboard and JSON summary to reports/. The configuration specifies the target, and success depends on measured generator and backend capacity.

For staging, use FLOW=load-staging, HAMI_CLOUD_STAGING=1, BASE_URL=https://staging.hami.care/api/v1 and HAMI_STAGING_DOCTOR_EMAILS. Clear HAMI_STEPPED_PROD for staging and select a smaller VUS value for validation.

## Regular runner (Windows or Linux)

Install Node.js, run npm install, and install the Playwright Chromium browser with npx playwright-core install chromium. Copy .env.example to .env, configure the approved environment, and provide its test password and doctor roster through the environment or .env. The roster can also be stored locally as data/production-doctors.csv or data/staging-doctors.csv. Configure K6_BINARY or CHROME_EXECUTABLE if the binaries are not available through the default lookup.

Run node run-hami.cjs. Reports are saved under reports/. The regular runner supports up to 1,000 users. Larger stepped booking tests use hami-cloud.js.

Keep .env, doctor CSVs, generated reports and checkout screenshots outside version control.

## Completion-based production scenarios

Use Node.js 22 or later, configure BASE_URL and HAMI_LOAD_USERS in .env, and supply TEST_PASSWORD through the environment. Set HAMI_PROD_DOCTOR_EMAILS to the comma-separated 16 approved test doctor emails, or place their roster in data/prod-doctors.csv. Alternatively set HAMI_PROD_DOCTOR_ROSTER to its path. Set K6_BINARY if k6 is not on PATH.

- node run-stepped-report.cjs new creates accounts and executes one patient journey per VU.
- node run-stepped-report.cjs existing uses the verified roster at data/patient-emails-verified.txt, or HAMI_EXISTING_PATIENT_ROSTER.
- node run-stepped-report.cjs signup creates and verifies accounts only, using the dedicated scheduled signup scenario.

The new and existing scenarios run a single iteration per VU with a 24-hour maximum. Each journey uses synchronous API requests and the configured appointment and finance flow. Reports are saved in reports/ as the Grafana HTML dashboard, k6 JSON, and JMeter-style HTML and Markdown. Keep patient rosters and credentials local.



--------5000 users 30 min--------

change env user = 5000


Set-Location 'C:\Users\Tarun\Downloads\Hami_Care_k6_End_to_End_Flows'

Remove-Item Env:HAMI_BATCH_USERS,Env:DEV_BATCH_USERS,Env:PROD_BATCH_USERS,Env:LOAD_BATCH_USERS -ErrorAction SilentlyContinue

$env:TEST_PASSWORD = Read-Host 'Enter production test password' -MaskInput

node .\run-stepped-report.cjs


-------with login -----
Set-Location 'C:\Users\Tarun\Downloads\Hami_Care_k6_End_to_End_Flows'

Remove-Item Env:HAMI_BATCH_USERS,Env:DEV_BATCH_USERS,Env:PROD_BATCH_USERS,Env:LOAD_BATCH_USERS -ErrorAction SilentlyContinue

$env:TEST_PASSWORD = Read-Host 'Enter shared production test password' -MaskInput

node .\run-stepped-report.cjs


------with scenario -1 create account and then flow --------
Scenario 1 — Create new users and complete patient flow
Set-Location 'C:\Users\Tarun\Downloads\Hami_Care_k6_End_to_End_Flows'
$env:TEST_PASSWORD = Read-Host 'Enter test password' -MaskInput
node .\run-stepped-report.cjs new

------with scenario -2 use existing login credentials -------
Scenario 2 — Use existing user credentials
Set-Location 'C:\Users\Tarun\Downloads\Hami_Care_k6_End_to_End_Flows'

$env:HAMI_EXISTING_PATIENT_ROSTER = Join-Path (Get-Location) 'data\patient-emails-latest-5000.txt'

node .\run-stepped-report.cjs existing



-----with existing 5000 users for 1h30min------
Set-Location 'C:\Users\Tarun\Downloads\Hami_Care_k6_End_to_End_Flows'

$env:HAMI_EXISTING_PATIENT_ROSTER = Join-Path (Get-Location) 'data\patient-emails-latest-5000.txt'

$env:HAMI_STEP_RAMP = '10m'
$env:HAMI_STEP_HOLD = '0s'
$env:HAMI_PEAK_HOLD = '35m'
$env:HAMI_RAMP_DOWN = '5m'

node .\run-stepped-report.cjs existing
