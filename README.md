# Hami Load

Hami Care performance test suite using open-source Grafana k6. The stepped booking test runs on a Windows workstation or a dedicated Linux EC2 load generator. It needs no Grafana Cloud account.

## Requirements

- k6 2.4 or compatible
- An approved test environment, synthetic test doctors and enough distinct bookable slots
- A fresh run ID and the shared test password

The stepped scenario creates one appointment attempt per patient and continues signed-in profile activity during the hold. Payment checkout is excluded from this scenario. The regular Node runner supports the sandbox checkout and JMeter-style reports.

## Stepped production test on Linux (EC2)

Install k6 using the official installation instructions at https://grafana.com/docs/k6/latest/set-up/install-k6/. Transfer the approved doctor roster separately and keep it private. Supply the actual test account email list as a comma-separated value. Start with a small staging pilot and measure generator resources before using the production target below.

From the repository directory:

```bash
mkdir -p reports
read -r -p 'Approved production doctor emails (comma-separated): ' HAMI_PROD_DOCTOR_EMAILS
export HAMI_PROD_DOCTOR_EMAILS
read -r -s -p 'Shared production test password: ' TEST_PASSWORD
printf '\n'
export TEST_PASSWORD
export RUN_ID="$(date +%Y%m%d-%H%M%S)"
export HAMI_STEPPED_PROD=1 FLOW=load-prod
export BASE_URL=https://admin.hami.care/api/v1
export VUS=10000 HAMI_PEAK_HOLD=2h HAMI_STEP_LOGS=0
export K6_WEB_DASHBOARD=true K6_WEB_DASHBOARD_PORT=-1
export K6_WEB_DASHBOARD_EXPORT="reports/k6-prod-$RUN_ID.html"
k6 run --log-output=none --summary-export "reports/k6-prod-$RUN_ID.json" hami-cloud.js
```

The target ramps in 2,000-VU increments and holds 10,000 VUs for two hours. Setup must find 10,000 bookable slots across the roster. A completed test writes the HTML dashboard and JSON summary to reports/. The configuration specifies the target, and success depends on measured generator and backend capacity.

For staging, use FLOW=load-staging, HAMI_CLOUD_STAGING=1, BASE_URL=https://staging.hami.care/api/v1 and HAMI_STAGING_DOCTOR_EMAILS. Clear HAMI_STEPPED_PROD for staging and select a smaller VUS value for validation.

## Regular runner (Windows or Linux)

Install Node.js, run npm install, and install the Playwright Chromium browser with npx playwright-core install chromium. Copy .env.example to .env, configure the approved environment, and provide its test password and doctor roster through the environment or .env. The roster can also be stored locally as data/production-doctors.csv or data/staging-doctors.csv. Configure K6_BINARY or CHROME_EXECUTABLE if the binaries are not available through the default lookup.

Run node run-hami.cjs. Reports are saved under reports/. The regular runner supports up to 1,000 users. Larger stepped booking tests use hami-cloud.js.

Keep .env, doctor CSVs, generated reports and checkout screenshots outside version control.
