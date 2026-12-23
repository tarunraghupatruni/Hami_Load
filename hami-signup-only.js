import { options as baseOptions, signupOnly } from './hami-full-flow.js';

const target = Number(__ENV.VUS);
if (__ENV.BASE_URL !== 'https://admin.hami.care/api/v1' ||
    __ENV.FLOW !== 'load-prod' || __ENV.HAMI_BOOK_APPOINTMENTS !== '0' ||
    __ENV.HAMI_REUSE_PATIENTS !== '0' || __ENV.HAMI_STEPPED_PROD !== '1' ||
    !Number.isInteger(target) || target < 1 || target > 10000) {
  throw new Error('Signup-only mode requires the production patient-only configuration.');
}

export const options = {
  ...baseOptions,
  scenarios: {
    signup_only: {
      executor:'constant-arrival-rate', rate:target, timeUnit:'14m', duration:'14m',
      preAllocatedVUs:Math.min(100,target), maxVUs:Math.min(300,target), gracefulStop:'1m',
    },
  },
  thresholds: {
    checks:['rate>0.99'],
    dropped_iterations:['count==0'],
    patient_signups:['count==' + target],
    patient_otp_verified:['count==' + target],
  },
};

export default signupOnly;
