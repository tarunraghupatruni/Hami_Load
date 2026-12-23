import journey, { options as journeyOptions, setup } from './hami-full-flow.js';

const target = Number(__ENV.VUS);
const staging = __ENV.HAMI_CLOUD_STAGING === '1' && __ENV.FLOW === 'load-staging' &&
  __ENV.BASE_URL === 'https://staging.hami.care/api/v1';
const production = __ENV.HAMI_STEPPED_PROD === '1' && __ENV.FLOW === 'load-prod' &&
  __ENV.BASE_URL === 'https://admin.hami.care/api/v1';
if ((!staging && !production) || !Number.isInteger(target) || target < 1 || target > 10000) {
  throw new Error('Select a matching staging or production stepped load mode and VUS between 1 and 10000.');
}

const stages = [];
for (let step = 1; step <= 5; step++) {
  const users = Math.ceil(target * step / 5);
  stages.push({ duration: __ENV.HAMI_STEP_RAMP || '3m', target: users });
  stages.push({ duration: step === 5 ? (__ENV.HAMI_PEAK_HOLD || '10m') : (__ENV.HAMI_STEP_HOLD || '2m'), target: users });
}
stages.push({ duration: __ENV.HAMI_RAMP_DOWN || '3m', target: 0 });

export const options = {
  ...journeyOptions,
  setupTimeout: '20m',
  cloud: { name: production && __ENV.HAMI_BOOK_APPOINTMENTS !== '1' ? 'Hami Care concurrent patient journey' : 'Hami Care concurrent appointment journey' },
  scenarios: {
    [production ? 'prod_stepped' : 'staging_cloud']: __ENV.HAMI_COMPLETE_JOURNEYS === '1'
      ? { executor: 'per-vu-iterations', vus: target, iterations: 1, maxDuration: '24h', gracefulStop: '5m' }
      : target === 1
      ? { executor: 'constant-vus', vus: 1, duration: __ENV.HAMI_SINGLE_USER_DURATION || __ENV.HAMI_PEAK_HOLD || '2m', gracefulStop: '0s' }
      : { executor: 'ramping-vus', startVUs: 0, stages, gracefulRampDown: '30s' },
  },
};

export { setup };
export default journey;
